"use strict";

/* ====== ユーティリティ ====== */
const $  = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmt(n) {
  if (n == null) return "—";
  if (n >= 1e8) return (n / 1e8).toFixed(1) + "億";
  if (n >= 1e4) return Math.round(n / 1e4).toLocaleString() + "万";
  return Math.round(n).toLocaleString();
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  if (btn) {
    const orig = btn.textContent;
    btn.textContent = "✅ コピー済";
    setTimeout(() => { btn.textContent = orig; }, 1200);
  }
}

/* ISO8601 (PT1H2M3S) → 秒 */
function parseDuration(iso) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || "");
  if (!m) return 0;
  return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
}

function fmtDuration(sec) {
  if (!sec) return "";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/* ====== 状態 ====== */
const state = {
  apiKey: localStorage.getItem("ytApiKey") || "",
  region: localStorage.getItem("ytRegion") || "JP",
  videoType: localStorage.getItem("ytVideoType") || "long", // long | short | all
  gameChip: "すべて",
  sortBy: "vpd",
  videos: [],
  mode: "sample",          // "sample" | "live" | "search"
  hotScores: {},
  ideas: [],
  lastIdeaTitle: "",
};

const REGION_LABEL = { JP: "日本", US: "アメリカ", GB: "イギリス", KR: "韓国" };
const SHORT_MAX_SEC = 180;       // これ以下はショート扱い（現行ショートは最長3分）
const LIVE_ARCHIVE_MIN_SEC = 4800; // 配信由来かつ80分超は生放送アーカイブとみなして除外

/* ====== YouTube Data API ====== */
async function ytGet(endpoint, params) {
  const q = new URLSearchParams({ ...params, key: state.apiKey });
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${endpoint}?${q}`);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json;
}

function normalizeVideo(item) {
  const sn = item.snippet, st = item.statistics || {};
  const durationSec = parseDuration(item.contentDetails?.duration);
  return {
    id: typeof item.id === "object" ? item.id.videoId : item.id,
    title: sn.title,
    channel: sn.channelTitle,
    channelId: sn.channelId,
    desc: (sn.description || "").slice(0, 120),
    views: +st.viewCount || 0,
    likes: +st.likeCount || 0,
    published: new Date(sn.publishedAt),
    thumb: sn.thumbnails?.medium?.url || sn.thumbnails?.default?.url || "",
    subs: null,
    durationSec,
    isShort: durationSec > 0 && durationSec <= SHORT_MAX_SEC,
    isLive: sn.liveBroadcastContent !== "none"
      || (!!item.liveStreamingDetails && durationSec >= LIVE_ARCHIVE_MIN_SEC),
  };
}

async function attachChannelStats(videos) {
  const ids = [...new Set(videos.map(v => v.channelId).filter(Boolean))];
  for (let i = 0; i < ids.length; i += 50) {
    const data = await ytGet("channels", { part: "statistics", id: ids.slice(i, i + 50).join(",") });
    const map = {};
    (data.items || []).forEach(c => { map[c.id] = +c.statistics?.subscriberCount || null; });
    videos.forEach(v => { if (map[v.channelId] != null) v.subs = map[v.channelId]; });
  }
  return videos;
}

const VIDEO_PARTS = "snippet,statistics,contentDetails,liveStreamingDetails";

async function fetchTrending(region) {
  let items = [], token = "";
  for (let page = 0; page < 2; page++) {  // 50件×2ページ = TOP100
    const params = {
      part: VIDEO_PARTS, chart: "mostPopular",
      videoCategoryId: "20", regionCode: region, maxResults: "50",
    };
    if (token) params.pageToken = token;
    const d = await ytGet("videos", params);
    items.push(...(d.items || []));
    token = d.nextPageToken;
    if (!token) break;
  }
  const videos = items.map(normalizeVideo).filter(v => !v.isLive); // 生放送・配信アーカイブ除外
  return attachChannelStats(videos);
}

const RELEVANCE_LANG = { JP: "ja", US: "en", GB: "en", KR: "ko" };

async function searchOnce(query, videoDuration) {
  // order=viewCount は翻訳メタデータ経由で海外動画が上位を独占するため、
  // relevance（地域言語の関連度順）で取得し、並び替えはアプリ側で行う
  const params = {
    part: "snippet", q: query, type: "video", order: "relevance",
    videoCategoryId: "20",
    publishedAfter: new Date(Date.now() - 30 * 864e5).toISOString(),
    regionCode: state.region,
    relevanceLanguage: RELEVANCE_LANG[state.region] || "ja",
    maxResults: "50",
  };
  if (videoDuration) params.videoDuration = videoDuration;
  const s = await ytGet("search", params);
  return (s.items || []).map(i => i.id.videoId).filter(Boolean);
}

async function fetchSearch(query) {
  let ids;
  if (state.videoType === "long") {
    // 横長のみ: 中編(4-20分)＋長編(20分超)を並列検索して母数を確保
    const [mid, long] = await Promise.all([searchOnce(query, "medium"), searchOnce(query, "long")]);
    ids = [...new Set([...mid, ...long])];
  } else if (state.videoType === "short") {
    ids = await searchOnce(query, "short");
  } else {
    ids = await searchOnce(query);
  }
  if (!ids.length) return [];
  let items = [];
  for (let i = 0; i < ids.length; i += 50) {
    const d = await ytGet("videos", { part: VIDEO_PARTS, id: ids.slice(i, i + 50).join(",") });
    items.push(...(d.items || []));
  }
  const videos = items.map(normalizeVideo).filter(v => !v.isLive && matchesRegionLang(v.title));
  return attachChannelStats(videos);
}

/* 検索結果を地域の言語に絞る（再生数順は海外巨大チャンネルが上位を独占するため）
   日本=かなを含む / 韓国=ハングルを含む / 英語圏=制限なし */
function matchesRegionLang(title) {
  if (state.region === "JP") return /[ぁ-んァ-ヶ]/.test(title);
  if (state.region === "KR") return /[가-힣]/.test(title);
  return true;
}

/* ====== サンプルデータ ====== */
function sampleFor(region) {
  const src = region === "JP" ? SAMPLE_VIDEOS_JP : SAMPLE_VIDEOS_EN;
  return src.map((v, i) => ({
    id: null,
    title: v.title,
    channel: v.channel,
    channelId: null,
    desc: "",
    views: v.views,
    likes: v.likes,
    published: new Date(Date.now() - v.daysAgo * 864e5),
    thumb: "",
    subs: v.subs,
    durationSec: v.durationSec,
    isShort: v.durationSec <= SHORT_MAX_SEC,
    isLive: false,
    _idx: i,
  }));
}

/* ====== 指標計算・企画判定 ====== */
function metricsOf(v) {
  const days = Math.max((Date.now() - v.published.getTime()) / 864e5, 0.3);
  return {
    days,
    vpd: v.views / days,
    engage: v.views ? (v.likes / v.views) * 100 : 0,
    buzz: v.subs ? v.views / v.subs : null,
  };
}

function detectPatterns(title) {
  return KIKAKU_PATTERNS.filter(p => p.keywords.some(re => re.test(title)));
}

function easinessStars(e) {
  return e === 3 ? "★★★ すぐ真似できる" : e === 2 ? "★★ 少し準備が必要" : "★ 上級者向け・長期戦";
}

function agoLabel(d) {
  const days = (Date.now() - d.getTime()) / 864e5;
  if (days < 1) return Math.max(1, Math.round(days * 24)) + "時間前";
  return Math.round(days) + "日前";
}

/* タイトルからキーワード抽出（詳細シート用） */
function extractKeywords(title) {
  const kws = new Set();
  (title.match(/【([^】]+)】/g) || []).forEach(m => kws.add(m.replace(/[【】]/g, "")));
  GAME_CHIPS.forEach(c => { if (c.match && c.match.test(title)) kws.add(c.label); });
  detectPatterns(title).forEach(p => kws.add(p.name));
  return [...kws].slice(0, 6);
}

/* ====== 表示対象のフィルタリング ====== */
function currentChip() {
  return GAME_CHIPS.find(c => c.label === state.gameChip) || GAME_CHIPS[0];
}

/* チップの検索クエリを地域の言語で選ぶ */
function chipQuery(chip) {
  if (!chip || !chip.qJP) return null;
  return state.region === "JP" ? chip.qJP : state.region === "KR" ? chip.qKR : chip.qEN;
}

function visibleVideos() {
  let vs = [...state.videos];
  if (state.videoType === "long") vs = vs.filter(v => !v.isShort);
  else if (state.videoType === "short") vs = vs.filter(v => v.isShort);
  // ゲーム別: ライブ検索結果（mode=search）はAPI側で絞り込み済み。それ以外はタイトルで絞る
  const chip = currentChip();
  if (chip.match && state.mode !== "search") vs = vs.filter(v => chip.match.test(v.title));
  return vs;
}

/* ====== データ読み込み ====== */
async function loadVideos(query = null) {
  const banner = $("#modeBanner");
  banner.className = "banner";
  banner.textContent = "⏳ 読み込み中…";
  try {
    if (state.apiKey) {
      state.videos = query ? await fetchSearch(query) : await fetchTrending(state.region);
      state.mode = query ? "search" : "live";
      banner.className = "banner live";
      const langNote = state.region === "JP" ? "・日本語のみ" : state.region === "KR" ? "・韓国語のみ" : "";
      banner.textContent = query
        ? `✅ 「${query.split(" OR ")[0]}」直近30日・再生数上位（${REGION_LABEL[state.region]}${langNote}）｜生放送除外済み`
        : `✅ YouTube急上昇・ゲームTOP${state.videos.length}（${REGION_LABEL[state.region]}）｜生放送除外済み`;
    } else {
      state.videos = sampleFor(state.region);
      state.mode = "sample";
      banner.className = "banner sample";
      banner.innerHTML = `📦 サンプルデータ表示中（架空の例）。⚙️設定でAPIキーを入れると本物の急上昇TOP100を取得できます（無料）。`;
    }
  } catch (e) {
    state.videos = sampleFor(state.region);
    state.mode = "sample";
    banner.className = "banner error";
    banner.textContent = `⚠️ API取得に失敗したためサンプルを表示中: ${e.message}`;
  }
  $("#updatedAt").textContent = "更新: " + new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  renderRanking();
  renderAnalysis();
}

/* ====== ランキング描画 ====== */
function renderRanking() {
  const list = $("#videoList");
  const vs = visibleVideos();
  const sorted = vs.sort((a, b) => {
    const ma = metricsOf(a), mb = metricsOf(b);
    switch (state.sortBy) {
      case "views":  return b.views - a.views;
      case "engage": return mb.engage - ma.engage;
      case "buzz":   return (mb.buzz ?? -1) - (ma.buzz ?? -1);
      default:       return mb.vpd - ma.vpd;
    }
  });

  if (!sorted.length) {
    list.innerHTML = `<p class="hint center">条件に合う動画がありません。フィルターを変えるか、APIキーを設定してゲーム別検索をお試しください。</p>`;
    return;
  }

  list.innerHTML = sorted.map((v, i) => {
    const m = metricsOf(v);
    const pats = detectPatterns(v.title);
    const buzzChip = m.buzz != null
      ? `<span class="chip ${m.buzz >= 1 ? "hot" : ""}">${m.buzz >= 3 ? "🚀" : m.buzz >= 1 ? "🔥" : "👥"} ×${m.buzz.toFixed(1)}</span>`
      : "";
    const thumbHtml = v.thumb
      ? `<img class="vthumb" src="${escapeHtml(v.thumb)}" alt="" loading="lazy">`
      : `<div class="vthumb ph ph${i % 6}">${pats[0]?.emoji || "🎮"}</div>`;
    const shortBadge = v.isShort ? `<span class="chip short-badge">⚡ ショート</span>` : "";

    return `<div class="vcard" data-vi="${state.videos.indexOf(v)}">
      <div class="rank r${i < 3 ? i + 1 : "n"}">${i + 1}</div>
      ${thumbHtml}
      <div class="vbody">
        <div class="vtitle">${escapeHtml(v.title)}</div>
        <div class="vmeta">${escapeHtml(v.channel)} ・ ${agoLabel(v.published)}${v.durationSec ? " ・ " + fmtDuration(v.durationSec) : ""}</div>
        <div class="chips">
          <span class="chip">👁 ${fmt(v.views)}</span>
          <span class="chip">⚡ ${fmt(m.vpd)}/日</span>
          <span class="chip">👍 ${m.engage.toFixed(1)}%</span>
          ${buzzChip}${shortBadge}
        </div>
        <div class="ptags">${pats.map(p => `<button class="ptag" data-pid="${p.id}">${p.emoji} ${p.name}</button>`).join("")}</div>
      </div>
    </div>`;
  }).join("");

  // 企画タグ → ジェネレーターへ（カードクリックより優先）
  list.querySelectorAll(".ptag").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      $("#patternSel").value = btn.dataset.pid;
      switchTab("generator");
      generateIdeas(false);
    });
  });

  // カードタップ → 詳細シート
  list.querySelectorAll(".vcard").forEach(card => {
    card.addEventListener("click", () => openDetail(state.videos[+card.dataset.vi]));
  });
}

/* ====== 動画詳細シート ====== */
function openDetail(v) {
  if (!v) return;
  const m = metricsOf(v);
  const pats = detectPatterns(v.title);
  const kws = extractKeywords(v.title);
  const vsAll = visibleVideos();
  const maxVpd = Math.max(...vsAll.map(x => metricsOf(x).vpd), 1);
  const maxEngage = Math.max(...vsAll.map(x => metricsOf(x).engage), 1);
  const maxBuzz = Math.max(...vsAll.map(x => metricsOf(x).buzz || 0), 1);

  const bar = (label, val, max, text) => `
    <div class="dbar">
      <div class="dbar-label"><span>${label}</span><b>${text}</b></div>
      <div class="dbar-track"><div class="dbar-fill" style="width:${Math.min(100, Math.round(val / max * 100))}%"></div></div>
    </div>`;

  $("#detailSheet").innerHTML = `
    <div class="sheet-grip"></div>
    ${v.thumb ? `<img class="dthumb" src="${escapeHtml(v.thumb)}" alt="">` : `<div class="dthumb ph ph1">${pats[0]?.emoji || "🎮"}</div>`}
    <h3 class="dtitle">${escapeHtml(v.title)}</h3>
    <p class="dmeta">${escapeHtml(v.channel)} ・ ${agoLabel(v.published)}${v.subs != null ? " ・ 登録者 " + fmt(v.subs) : ""}${v.durationSec ? " ・ " + fmtDuration(v.durationSec) : ""}</p>
    <div class="chips center">
      <span class="chip">👁 ${fmt(v.views)}回</span>
      <span class="chip">⚡ ${fmt(m.vpd)}/日</span>
      <span class="chip">👍 ${m.engage.toFixed(1)}%</span>
      ${m.buzz != null ? `<span class="chip ${m.buzz >= 1 ? "hot" : ""}">${m.buzz >= 3 ? "🚀" : m.buzz >= 1 ? "🔥" : "👥"} 登録者の${m.buzz.toFixed(1)}倍</span>` : ""}
    </div>
    ${v.desc ? `<div class="neu-inset ddesc">${escapeHtml(v.desc)}…</div>` : ""}
    <div class="neu-inset">
      <p class="dbar-head">ランキング内での強さ</p>
      ${bar("⚡ 伸び速度", m.vpd, maxVpd, fmt(m.vpd) + "/日")}
      ${bar("👍 高評価率", m.engage, maxEngage, m.engage.toFixed(1) + "%")}
      ${m.buzz != null ? bar("🔥 バズ度", m.buzz, maxBuzz, "×" + m.buzz.toFixed(1)) : ""}
    </div>
    ${kws.length ? `<p class="dkw-head">キーワード</p><div class="chips">${kws.map(k => `<span class="chip">${escapeHtml(k)}</span>`).join("")}</div>` : ""}
    <div class="btn-row">
      ${pats.length ? `<button class="primary" id="dGenBtn">💡 この企画で生成</button>` : ""}
      ${v.id ? `<a class="btn-link" href="https://www.youtube.com/watch?v=${escapeHtml(v.id)}" target="_blank" rel="noopener">▶ YouTubeで見る</a>` : ""}
      <button id="dCloseBtn">閉じる</button>
    </div>`;

  $("#sheetBackdrop").hidden = false;
  document.body.classList.add("noscroll");

  $("#dCloseBtn").addEventListener("click", closeDetail);
  $("#dGenBtn")?.addEventListener("click", () => {
    closeDetail();
    $("#patternSel").value = pats[0].id;
    switchTab("generator");
    generateIdeas(false);
  });
}

function closeDetail() {
  $("#sheetBackdrop").hidden = true;
  document.body.classList.remove("noscroll");
}

/* ====== 企画分析描画 ====== */
function renderAnalysis() {
  $("#analysisSource").textContent =
    (state.mode === "sample" ? "サンプル" : state.mode === "search" ? "検索結果" : "急上昇") +
    "・" + REGION_LABEL[state.region];

  const vs = visibleVideos();
  const stats = KIKAKU_PATTERNS.map(p => {
    const vids = vs.filter(v => p.keywords.some(re => re.test(v.title)));
    const avgVpd = vids.length ? vids.reduce((s, v) => s + metricsOf(v).vpd, 0) / vids.length : 0;
    const hot = vids.length ? avgVpd * Math.log2(vids.length + 1) : 0;
    return { p, count: vids.length, avgVpd, hot };
  });
  const maxHot = Math.max(...stats.map(s => s.hot), 1);
  stats.forEach(s => { s.hotPct = Math.round((s.hot / maxHot) * 100); });
  state.hotScores = Object.fromEntries(stats.map(s => [s.p.id, s.hotPct]));

  stats.sort((a, b) => (b.hotPct - a.hotPct) || (b.p.easiness - a.p.easiness));

  $("#patternGrid").innerHTML = stats.map(({ p, count, avgVpd, hotPct }) => `
    <div class="neu-card pcard">
      <div class="pcard-head">
        <span class="pemoji">${p.emoji}</span>
        <div>
          <div class="pname">${p.name}</div>
          <div class="pen">${p.en}</div>
        </div>
      </div>
      <div class="hotbar"><div class="hotfill" style="width:${hotPct}%"></div></div>
      <div class="pstats">今アツい度 ${hotPct} ・ ランキング内 ${count}本${count ? ` ・ 平均 ⚡${fmt(avgVpd)}/日` : ""}</div>
      <p class="pdesc">${p.desc}</p>
      <div class="pinfo">
        <div>真似しやすさ：<b>${easinessStars(p.easiness)}</b></div>
        <div>必要なもの：${p.needs}</div>
        <div class="pen-example">海外の例：“${escapeHtml(p.enExample)}”</div>
      </div>
      <button class="primary gen-from" data-pid="${p.id}">💡 この企画で生成</button>
    </div>
  `).join("");

  $("#patternGrid").querySelectorAll(".gen-from").forEach(btn => {
    btn.addEventListener("click", () => {
      $("#patternSel").value = btn.dataset.pid;
      switchTab("generator");
      generateIdeas(false);
    });
  });
}

/* ====== 企画ジェネレーター ====== */
function fillTemplate(tpl, game) {
  return tpl
    .replace(/\{game\}/g, game)
    .replace(/\{(thing|item|action|n|days|hours|money|rank|pct)\}/g, (_, key) => String(pick(FILLERS[key])));
}

function pickPatternWeighted() {
  const weighted = KIKAKU_PATTERNS.map(p => ({ p, w: Math.max(state.hotScores[p.id] || 0, 5) }));
  let r = Math.random() * weighted.reduce((s, x) => s + x.w, 0);
  for (const x of weighted) { r -= x.w; if (r <= 0) return x.p; }
  return weighted[weighted.length - 1].p;
}

function generateIdeas(append) {
  const game = $("#gameInput").value.trim() || "マイクラ";
  const sel = $("#patternSel").value;
  const seen = new Set(state.ideas.map(i => i.title));
  const fresh = [];

  for (let i = 0; i < 60 && fresh.length < 10; i++) {
    const p = sel === "auto" ? pickPatternWeighted() : KIKAKU_PATTERNS.find(x => x.id === sel);
    const title = fillTemplate(pick(p.titles), game);
    if (seen.has(title)) continue;
    seen.add(title);
    fresh.push({ title, thumb: fillTemplate(pick(p.thumbs), game), p });
  }

  state.ideas = append ? [...fresh, ...state.ideas] : fresh;
  renderIdeas();
}

function renderIdeas() {
  const list = $("#ideaList");
  if (!state.ideas.length) {
    list.innerHTML = `<p class="hint center">ゲーム名を入れて「🎲 10本生成」を押してください。<br>企画分析タブの「この企画で生成」でもOK。</p>`;
    return;
  }
  list.innerHTML = state.ideas.map((idea, i) => `
    <div class="neu-card icard">
      <div class="icard-top">
        <span class="ptag static">${idea.p.emoji} ${idea.p.name}</span>
        <span class="ieasiness">${easinessStars(idea.p.easiness)}</span>
      </div>
      <div class="ititle">${escapeHtml(idea.title)}</div>
      <div class="ithumb-preview">${escapeHtml(idea.thumb)}</div>
      <div class="btn-row">
        <button data-act="copy-title" data-i="${i}">📋 タイトル</button>
        <button data-act="copy-thumb" data-i="${i}">📋 サムネ文字</button>
        <button data-act="to-thumb" data-i="${i}" class="primary">🖼 サムネ作成へ</button>
      </div>
    </div>
  `).join("");

  list.querySelectorAll("button[data-act]").forEach(btn => {
    btn.addEventListener("click", () => {
      const idea = state.ideas[+btn.dataset.i];
      if (btn.dataset.act === "copy-title") copyText(idea.title, btn);
      else if (btn.dataset.act === "copy-thumb") copyText(idea.thumb, btn);
      else {
        $("#thumbText").value = idea.thumb.replace(/、/g, "\n");
        state.lastIdeaTitle = idea.title;
        switchTab("thumb");
        drawThumb();
        updateGptPrompt();
      }
    });
  });
}

/* ====== サムネ作成（Canvas） ====== */
const tc = { styleIdx: 0, bgIdx: 0, img: null, size: 150, pos: 50 };

function drawThumb() {
  const canvas = $("#thumbCanvas");
  const x = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;

  if (tc.img) {
    const r = Math.max(W / tc.img.width, H / tc.img.height);
    const w = tc.img.width * r, h = tc.img.height * r;
    x.drawImage(tc.img, (W - w) / 2, (H - h) / 2, w, h);
    x.fillStyle = "rgba(0,0,0,0.25)";
    x.fillRect(0, 0, W, H);
  } else {
    const bg = THUMB_BGS[tc.bgIdx];
    const g = x.createLinearGradient(0, 0, W, H);
    bg.colors.forEach((c, i) => g.addColorStop(i / (bg.colors.length - 1), c));
    x.fillStyle = g;
    x.fillRect(0, 0, W, H);
  }

  const st = THUMB_STYLES[tc.styleIdx];
  const lines = $("#thumbText").value.split("\n").filter(l => l.trim().length);
  x.font = `900 ${tc.size}px 'Yu Gothic','Hiragino Kaku Gothic StdN','Meiryo','Arial Black',sans-serif`;
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.lineJoin = "round";
  x.lineWidth = Math.max(8, tc.size * 0.16);

  const lh = tc.size * 1.15;
  const cy = H * (tc.pos / 100);
  const startY = cy - ((lines.length - 1) * lh) / 2;

  lines.forEach((line, i) => {
    const y = startY + i * lh;
    if (st.shadow) {
      x.shadowColor = "rgba(0,0,0,0.55)";
      x.shadowBlur = 24;
      x.shadowOffsetY = 10;
    }
    x.strokeStyle = st.stroke;
    x.strokeText(line, W / 2, y);
    x.shadowColor = "transparent";
    x.shadowBlur = 0;
    x.shadowOffsetY = 0;
    x.fillStyle = st.fill;
    x.fillText(line, W / 2, y);
  });
}

/* ====== ChatGPT連携 ====== */
function updateGptPrompt() {
  const text = $("#thumbText").value.trim().replace(/\n/g, " ");
  const game = ($("#gameInput")?.value || "").trim() || "ゲーム";
  const title = state.lastIdeaTitle || text;
  $("#gptPrompt").value =
`YouTubeのゲーム実況サムネイル用の背景画像を1枚生成してください。

・ゲーム: ${game}
・動画の内容: ${title}
・横長16:9（1280×720）
・画像の中に文字は一切入れないでください（後から「${text}」という文字を自分で載せるため、中央に余白を残してください）
・ゲーム実況のサムネらしい、派手で目を引く構図
・彩度高め、ドラマチックな照明、驚きや緊張感が伝わる雰囲気`;
}

function initGpt() {
  updateGptPrompt();
  $("#gptCopyBtn").addEventListener("click", () => copyText($("#gptPrompt").value, $("#gptCopyBtn")));
  $("#gptOpenBtn").addEventListener("click", () => {
    window.open("https://chatgpt.com/?q=" + encodeURIComponent($("#gptPrompt").value), "_blank");
  });
}

function initThumb() {
  $("#styleSel").innerHTML = THUMB_STYLES.map((s, i) => `<option value="${i}">${s.name}</option>`).join("");
  $("#bgSel").innerHTML = THUMB_BGS.map((b, i) => `<option value="${i}">${b.name}</option>`).join("");

  $("#thumbText").addEventListener("input", () => { drawThumb(); updateGptPrompt(); });
  $("#styleSel").addEventListener("change", e => { tc.styleIdx = +e.target.value; drawThumb(); });
  $("#bgSel").addEventListener("change", e => { tc.bgIdx = +e.target.value; tc.img = null; $("#bgFile").value = ""; drawThumb(); });
  $("#sizeRange").addEventListener("input", e => { tc.size = +e.target.value; $("#sizeVal").textContent = tc.size; drawThumb(); });
  $("#posRange").addEventListener("input", e => { tc.pos = +e.target.value; drawThumb(); });

  $("#bgFile").addEventListener("change", e => {
    const file = e.target.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => { tc.img = img; drawThumb(); };
    img.src = URL.createObjectURL(file);
  });

  $("#dlBtn").addEventListener("click", () => {
    const a = document.createElement("a");
    a.download = "thumbnail.png";
    a.href = $("#thumbCanvas").toDataURL("image/png");
    a.click();
  });

  drawThumb();
}

/* ====== 設定 ====== */
function initSettings() {
  $("#apiKeyInput").value = state.apiKey;

  $("#saveKeyBtn").addEventListener("click", async () => {
    const key = $("#apiKeyInput").value.trim();
    const status = $("#keyStatus");
    if (!key) { status.textContent = "キーを入力してください。"; return; }
    status.textContent = "⏳ テスト中…";
    state.apiKey = key;
    try {
      await ytGet("videos", { part: "id", chart: "mostPopular", regionCode: "JP", maxResults: "1" });
      localStorage.setItem("ytApiKey", key);
      status.textContent = "✅ 接続成功！キーを保存しました。ランキングタブで本物のデータが見られます。";
      loadVideos();
    } catch (e) {
      state.apiKey = localStorage.getItem("ytApiKey") || "";
      status.textContent = `❌ 接続失敗: ${e.message}`;
    }
  });

  $("#clearKeyBtn").addEventListener("click", () => {
    localStorage.removeItem("ytApiKey");
    state.apiKey = "";
    $("#apiKeyInput").value = "";
    $("#keyStatus").textContent = "キーを削除しました（サンプルデータに戻ります）。";
    loadVideos();
  });
}

/* ====== タブ切り替え ====== */
function switchTab(name) {
  $$(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
  $$(".panel").forEach(p => p.classList.toggle("active", p.id === "panel-" + name));
  window.scrollTo(0, 0);
  if (name === "thumb") { drawThumb(); updateGptPrompt(); }
}

/* ====== ゲーム別チップ ====== */
function renderGameChips() {
  $("#gameChips").innerHTML = GAME_CHIPS.map(c =>
    `<button class="gchip ${c.label === state.gameChip ? "active" : ""}" data-label="${c.label}">${c.label}</button>`
  ).join("");

  $("#gameChips").querySelectorAll(".gchip").forEach(btn => {
    btn.addEventListener("click", () => {
      state.gameChip = btn.dataset.label;
      renderGameChips();
      const chip = currentChip();
      const q = chipQuery(chip);
      // ジェネレーターのゲーム名も連動
      if (q) $("#gameInput").value = chip.label;
      if (q && state.apiKey) {
        loadVideos(q);               // ライブ: そのゲームの伸びてる動画を検索
      } else if (!q && state.mode === "search") {
        loadVideos();                // 「すべて」に戻したら急上昇を再取得
      } else {
        renderRanking();             // サンプル時などはローカル絞り込み
        renderAnalysis();
      }
    });
  });
}

/* ====== 初期化 ====== */
function init() {
  // 下部ナビ
  $("#tabs").addEventListener("click", e => {
    const btn = e.target.closest(".tab");
    if (btn) switchTab(btn.dataset.tab);
  });

  // 地域切替
  $("#regionSeg").addEventListener("click", e => {
    const btn = e.target.closest("button[data-region]");
    if (!btn) return;
    $$("#regionSeg button").forEach(b => b.classList.toggle("active", b === btn));
    state.region = btn.dataset.region;
    localStorage.setItem("ytRegion", state.region);
    const q = chipQuery(currentChip());
    loadVideos(q && state.apiKey ? q : null);
  });
  $$("#regionSeg button").forEach(b => b.classList.toggle("active", b.dataset.region === state.region));

  // 動画タイプ（横長/ショート）
  $("#typeSeg").addEventListener("click", e => {
    const btn = e.target.closest("button[data-type]");
    if (!btn) return;
    $$("#typeSeg button").forEach(b => b.classList.toggle("active", b === btn));
    state.videoType = btn.dataset.type;
    localStorage.setItem("ytVideoType", state.videoType);
    // ゲーム別検索中は検索条件（動画の長さ）が変わるので再検索
    const q = chipQuery(currentChip());
    if (state.mode === "search" && state.apiKey && q) loadVideos(q);
    else { renderRanking(); renderAnalysis(); }
  });
  $$("#typeSeg button").forEach(b => b.classList.toggle("active", b.dataset.type === state.videoType));

  // 並び替え
  $("#sortSel").addEventListener("change", e => { state.sortBy = e.target.value; renderRanking(); });

  // 再取得・検索
  $("#reloadBtn").addEventListener("click", () => { state.gameChip = "すべて"; renderGameChips(); loadVideos(); });
  $("#kwBtn").addEventListener("click", () => {
    const q = $("#kwInput").value.trim();
    if (!q) return;
    if (!state.apiKey) {
      const banner = $("#modeBanner");
      banner.className = "banner error";
      banner.textContent = "⚠️ キーワード検索にはAPIキーが必要です。⚙️設定タブから無料で取得できます。";
      return;
    }
    loadVideos(q);
  });
  $("#kwInput").addEventListener("keydown", e => { if (e.key === "Enter") $("#kwBtn").click(); });

  // 詳細シート
  $("#sheetBackdrop").addEventListener("click", e => { if (e.target === $("#sheetBackdrop")) closeDetail(); });

  // ジェネレーター
  const psel = $("#patternSel");
  psel.innerHTML = `<option value="auto">🎲 おまかせ（アツい企画を優先）</option>` +
    KIKAKU_PATTERNS.map(p => `<option value="${p.id}">${p.emoji} ${p.name}（${easinessStars(p.easiness).split(" ")[0]}）</option>`).join("");
  $("#genBtn").addEventListener("click", () => generateIdeas(false));
  $("#genMoreBtn").addEventListener("click", () => generateIdeas(true));
  $("#genClearBtn").addEventListener("click", () => { state.ideas = []; renderIdeas(); });
  $("#gameInput").addEventListener("input", updateGptPrompt);
  renderIdeas();

  renderGameChips();
  initThumb();
  initGpt();
  initSettings();
  loadVideos();

  // PWA: 本番(https)のみService Worker登録（開発中のキャッシュ事故防止）
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

document.addEventListener("DOMContentLoaded", init);
