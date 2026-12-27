import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { appendSafePhrase, appendSafelist, isLoopbackUrl, loadConfig, loadRulesBundle, saveModeToConfig, STANDARD_DISCLAIMER, VALID_MODES } from "./config.mjs";
import { verdictToZh } from "./engine.mjs";
import { computeFileSha256, getFingerprintIndexPath, updateFingerprintDecision } from "./fingerprint.mjs";
import { isolateSingleFile, validateSourceVideo } from "./isolate.mjs";
import { checkFfmpeg } from "./media.mjs";
import { formatPostAuditSummary } from "./metering.mjs";
import { checkOllamaReachable, hasLocalWhisper, resolveApiKey } from "./providers/index.mjs";
import { releaseFindings, resolveTimelineVerdict, summarizeTimeline } from "./timeline.mjs";
import { getWatchLogPath, readWatchLog } from "./watch.mjs";

const MAX_BODY_BYTES = 64 * 1024;
const MIME_MAP = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".flv": "video/x-flv",
  ".wmv": "video/x-ms-wmv",
};

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (!ct.startsWith("application/json")) {
      return reject(Object.assign(new Error("Content-Type must be application/json"), { statusCode: 415 }));
    }
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function streamVideoFile(req, res, filePath) {
  try {
    validateSourceVideo(filePath);
  } catch (e) {
    res.writeHead(404);
    res.end(String(e.message || "Video unavailable"));
    return;
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404);
    res.end("Video not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_MAP[ext] || "application/octet-stream";
  const range = req.headers.range;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m || (!m[1] && !m[2])) {
      res.writeHead(416, { "content-range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    let start, end;
    if (!m[1]) {
      const suffix = parseInt(m[2], 10);
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
      res.writeHead(416, { "content-range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "content-range": `bytes ${start}-${end}/${stat.size}`,
      "accept-ranges": "bytes",
      "content-length": end - start + 1,
      "content-type": mime,
    });
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on("error", () => res.destroy());
    req.on("close", () => stream.destroy());
    stream.pipe(res);
  } else {
    res.writeHead(200, { "content-length": stat.size, "content-type": mime, "accept-ranges": "bytes" });
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => res.destroy());
    req.on("close", () => stream.destroy());
    stream.pipe(res);
  }
}

function sanitizeTsvCell(v) {
  return String(v || "").replace(/[\t\r\n]+/g, " ").trim();
}

/**
 * Releases one finding (once) or one phrase (permanent) and re-derives the item verdict from what is left.
 * Unreleased findings and unfinished channels keep blocking the video.
 */
export function applyFindingRelease(item, { findingId = "", phrase = "", keywords = [] }) {
  // Results written by v0.3 have no timeline: nothing proves the rest of the video is clean, so they stay unreleased
  if (!Array.isArray(item.timeline) || item.timeline.length === 0) return { released: 0, remaining: 1 };
  const { timeline, released } = releaseFindings(item.timeline, { findingId, phrase, keywords });
  if (released > 0) {
    const next = resolveTimelineVerdict(timeline, {
      channelIssues: item.channelIssues || [],
      hasVisualTrack: Boolean(item.visualReview),
      visualStatus: item.visualReview?.status || "",
    });
    const summary = summarizeTimeline(timeline);
    item.timeline = timeline;
    item.verdict = next.verdict;
    item.rules = next.rules;
    item.quote = summary.quote;
    item.fixHint = next.verdict === "pass" ? "" : summary.fixHint;
    item.evidence =
      [summary.evidence, item.channelIssues?.length ? `通道缺口: ${item.channelIssues.join("; ")}` : ""].filter(Boolean).join(" ｜ ") ||
      "命中项已全部人工放行";
  }
  return { released, remaining: timeline.filter((f) => !f.whitelisted).length };
}

// Pure DOM rendering (ZERO innerHTML for untrusted data) + strict CSP
const REVIEW_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>本地交互式审片台 · Video Compliance Guard</title>
  <style>
    :root { --bg:#0f172a; --panel:#1e293b; --text:#f8fafc; --muted:#94a3b8; --p:#22c55e; --g:#f59e0b; --v:#ef4444; --e:#64748b; --acc:#3b82f6; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--text); }
    .top { padding:16px 24px; background:#0b1220; border-bottom:1px solid #334155; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; }
    .top h1 { margin:0; font-size:20px; }
    .meta-bar { font-size:12px; color:var(--muted); }
    .disclaimer { margin:14px 24px 0; padding:10px 14px; border-radius:8px; background:#451a03; border:1px solid #b45309; color:#fde68a; font-size:12px; line-height:1.5; }
    .toolbar { padding:14px 24px; display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
    .pill { padding:6px 14px; border-radius:999px; background:var(--panel); color:var(--text); border:1px solid #334155; cursor:pointer; font-size:13px; }
    .pill.active { background:var(--acc); border-color:var(--acc); }
    .grid { padding:0 24px 48px; display:grid; grid-template-columns:repeat(auto-fill,minmax(460px,1fr)); gap:16px; }
    .card { background:var(--panel); border-radius:12px; padding:16px; border:1px solid #334155; display:flex; flex-direction:column; gap:10px; }
    .card.violation { border-top:3px solid var(--v); } .card.gray { border-top:3px solid var(--g); } .card.pass { border-top:3px solid var(--p); } .card.error { border-top:3px solid var(--e); }
    .row { display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .badge { padding:2px 10px; border-radius:999px; font-size:12px; font-weight:600; color:#fff; }
    .badge.violation { background:var(--v); } .badge.gray { background:var(--g); } .badge.pass { background:var(--p); } .badge.error { background:var(--e); }
    video { width:100%; max-height:280px; border-radius:8px; background:#000; }
    .ev { font-size:13px; color:#e2e8f0; line-height:1.5; word-break:break-word; }
    .quote { background:#450a0a; color:#fecaca; padding:6px 10px; border-radius:6px; font-size:13px; }
    .fix { background:#172554; color:#bfdbfe; padding:6px 10px; border-radius:6px; font-size:13px; }
    .tl { display:flex; flex-direction:column; gap:6px; }
    .tl-row { border:1px solid #334155; border-left:3px solid var(--g); border-radius:6px; padding:6px 10px; font-size:12px; line-height:1.5; }
    .tl-row.violation { border-left-color:var(--v); } .tl-row.released { border-left-color:var(--p); opacity:.6; }
    .tl-row .pill { padding:2px 10px; font-size:12px; margin-right:6px; }
    .actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:4px; }
    button.act { border:none; padding:7px 12px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; color:#fff; }
    .btn-pass { background:#16a34a; } .btn-safe { background:#0284c7; } .btn-iso { background:#dc2626; } .btn-phrase { background:#7c3aed; }
    .status-msg { font-size:12px; color:#86efac; }
    .mode-btn { padding:7px 14px; border-radius:8px; background:#1e293b; border:1px solid #475569; color:#f8fafc; cursor:pointer; font-size:13px; }
    .modal-mask { position:fixed; inset:0; background:rgba(0,0,0,.65); display:none; align-items:center; justify-content:center; z-index:99; padding:16px; }
    .modal-mask.open { display:flex; }
    .modal-box { background:#1e293b; border:1px solid #475569; border-radius:14px; max-width:680px; width:100%; padding:20px; display:flex; flex-direction:column; gap:12px; }
    .mode-card { border:2px solid #334155; border-radius:10px; padding:12px 14px; cursor:pointer; background:#0f172a; text-align:left; color:#f8fafc; width:100%; }
    .mode-card.active { border-color:#3b82f6; background:#172554; }
    .mode-card .mc-title { display:block; margin:0 0 4px; font-size:15px; font-weight:700; }
    .mode-card .mc-desc { display:block; margin:0; font-size:12px; color:#cbd5e1; line-height:1.5; }
    .path-bar { background:#111827; border-bottom:1px solid #1e293b; padding:8px 20px; font-size:12px; color:#cbd5e1; display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
    .path-code { background:#0f172a; border:1px solid #334155; padding:3px 8px; border-radius:6px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; color:#93c5fd; word-break:break-all; }
    .meter-bar { background:#172554; border-bottom:1px solid #1d4ed8; padding:10px 20px; font-size:12px; color:#dbeafe; white-space:pre-line; display:none; }
    .search-box { background:#1e293b; border:1px solid #475569; color:#f8fafc; border-radius:999px; padding:6px 14px; font-size:13px; min-width:260px; flex:1; max-width:420px; }
    .dup-box { background:#3b0764; border:1px solid #7e22ce; border-radius:8px; padding:8px 10px; font-size:12px; color:#f3e8ff; white-space:pre-line; line-height:1.5; }
    .btn-dup { background:#9333ea; }
    .log-wrap { padding:16px 20px 60px; max-width:1400px; margin:0 auto; }
    .log-table { width:100%; border-collapse:collapse; font-size:12px; background:#1e293b; border-radius:10px; overflow:hidden; }
    .log-table th, .log-table td { border-bottom:1px solid #334155; padding:8px 10px; text-align:left; vertical-align:top; word-break:break-all; }
    .log-table th { background:#0f172a; color:#94a3b8; font-weight:600; }
  </style>
</head>
<body>
  <header class="top">
    <div>
      <h1>本地可视化交互审片台（MIT 开源版）</h1>
      <div class="meta-bar" id="meta">加载中...</div>
    </div>
    <div style="display:flex;align-items:center;gap:10px;">
      <button class="mode-btn" id="openModeBtn">⚙️ 切换审核模式</button>
      <div class="meta-bar">仅限 127.0.0.1 · 会话令牌鉴权</div>
    </div>
  </header>
  <div class="path-bar" id="pathBar"></div>
  <div class="meter-bar" id="meterBar"></div>
  <div class="modal-mask" id="modeModal">
    <div class="modal-box">
      <div class="row"><strong>⚙️ 选择默认审核模式（三档自由切换）</strong><button class="pill" id="closeModeBtn">关闭</button></div>
      <div class="meta-bar">安全提示：网页端仅展示各模式环境就绪状态并切换默认模式，绝不在此输入或明文存储任何 API Key。</div>
      <div id="modeList" style="display:flex;flex-direction:column;gap:10px;"></div>
      <div class="status-msg" id="modeStatus"></div>
    </div>
  </div>
  <div class="disclaimer" id="disclaimer"></div>
  <div class="toolbar" id="toolbar"></div>
  <main class="grid" id="grid"></main>
  <section class="log-wrap" id="logWrap" style="display:none;"></section>

  <script>
    const TOKEN = new URLSearchParams(location.search).get('token') || '';
    const VERDICT_LABEL = { violation: '高风险违规', gray: '灰色待复核', pass: '已通过', error: '处理出错' };
    let DATA = null;
    let FILTER = 'pending';
    let SEARCH = '';
    let LOG_REQ_SEQ = 0;

    function authHeaders(extra) {
      return Object.assign({ 'x-vcg-token': TOKEN }, extra || {});
    }

    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    async function copyText(text, btn, doneLabel) {
      try {
        await navigator.clipboard.writeText(text);
        const old = btn.textContent;
        btn.textContent = doneLabel || '✅ 已复制';
        setTimeout(() => { btn.textContent = old; }, 1600);
      } catch {
        prompt('请手动复制以下内容：', text);
      }
    }

    function renderPathBar() {
      const bar = document.getElementById('pathBar');
      bar.replaceChildren();
      const paths = DATA?.paths;
      if (!paths) return;
      bar.appendChild(el('span', '', '📊 审核台账：'));
      bar.appendChild(el('span', 'path-code', paths.ledgerPath || ''));
      const copyLedgerBtn = el('button', 'pill', '📋 复制台账路径');
      copyLedgerBtn.addEventListener('click', () => copyText(paths.ledgerPath || '', copyLedgerBtn, '✅ 已复制路径'));
      bar.appendChild(copyLedgerBtn);
      bar.appendChild(el('span', '', '指纹库：'));
      bar.appendChild(el('span', 'path-code', paths.fingerprintPath || ''));
    }

    function buildToolbar() {
      const bar = document.getElementById('toolbar');
      bar.replaceChildren();
      const dupCount = (DATA?.items || []).filter(x => x.duplicateInfo && x.duplicateInfo.isDuplicate).length;
      const filters = [
        ['pending', '待复核（违规 + 灰色 + 出错）'],
        ['violation', '🔴 仅看违规'],
        ['gray', '🟡 仅看灰色'],
        ['duplicate', '🔁 重复上传 (' + dupCount + ')'],
        ['error', '❌ 仅看出错'],
        ['all', '全部素材'],
        ['ledger', '📜 往期台账记录'],
        ['watch', '📂 文件夹监控日志'],
      ];
      for (const [key, label] of filters) {
        const btn = el('button', 'pill' + (FILTER === key ? ' active' : ''), label);
        btn.addEventListener('click', () => { FILTER = key; buildToolbar(); renderView(); });
        bar.appendChild(btn);
      }
      const input = el('input', 'search-box');
      input.type = 'search';
      input.placeholder = '🔍 搜索文件名、路径、规则、引文或 SHA-256 指纹...';
      input.value = SEARCH;
      input.addEventListener('input', (e) => {
        SEARCH = String(e.target.value || '').trim();
        renderView();
      });
      bar.appendChild(input);
    }

    async function load() {
      const res = await fetch('/api/queue', { headers: authHeaders() });
      if (!res.ok) {
        document.getElementById('meta').textContent = '鉴权失败：请通过终端输出的完整带 token 链接打开。';
        return;
      }
      DATA = await res.json();
      document.getElementById('disclaimer').textContent = DATA.disclaimer || '';
      document.getElementById('meta').textContent =
        '规则库更新日期：' + (DATA.rulesVerifiedAt || '-') + ' ｜ 规则包：' + (DATA.packNames || []).join(' + ');
      renderPathBar();
      const mb = document.getElementById('meterBar');
      if (DATA.meteringSummary) {
        mb.textContent = DATA.meteringSummary;
        mb.style.display = 'block';
      } else {
        mb.style.display = 'none';
      }
      buildToolbar();
      renderView();
    }

    function renderView() {
      const grid = document.getElementById('grid');
      const logWrap = document.getElementById('logWrap');
      if (FILTER === 'ledger') {
        grid.style.display = 'none';
        logWrap.style.display = 'block';
        loadLedgerView();
        return;
      }
      if (FILTER === 'watch') {
        grid.style.display = 'none';
        logWrap.style.display = 'block';
        loadWatchView();
        return;
      }
      logWrap.style.display = 'none';
      grid.style.display = 'grid';
      render();
    }

    async function loadLedgerView() {
      const seq = ++LOG_REQ_SEQ;
      const wrap = document.getElementById('logWrap');
      wrap.replaceChildren(el('p', 'meta-bar', '正在加载往期台账记录...'));
      const res = await fetch('/api/ledger?limit=300&q=' + encodeURIComponent(SEARCH), { headers: authHeaders() });
      if (seq !== LOG_REQ_SEQ || FILTER !== 'ledger') return;
      if (!res.ok) {
        wrap.replaceChildren(el('p', 'meta-bar', '台账加载失败'));
        return;
      }
      const data = await res.json();
      if (seq !== LOG_REQ_SEQ || FILTER !== 'ledger') return;
      wrap.replaceChildren();
      wrap.appendChild(el('p', 'meta-bar', '📜 台账文件：' + (data.ledgerPath || '') + ' ｜ 匹配记录 ' + (data.total || 0) + ' 条（按时间倒序）'));
      if (!data.rows || !data.rows.length) {
        wrap.appendChild(el('p', 'meta-bar', '暂无匹配的往期台账记录。'));
        return;
      }
      const table = el('table', 'log-table');
      const thead = el('thead');
      const hr = el('tr');
      for (const h of ['审核时间', '结论', '命中规则', '判定说明', '文件路径', '指纹/备注']) hr.appendChild(el('th', '', h));
      thead.appendChild(hr);
      table.appendChild(thead);
      const tbody = el('tbody');
      for (const r of data.rows) {
        const tr = el('tr');
        tr.appendChild(el('td', '', r.time));
        tr.appendChild(el('td', '', r.verdict));
        tr.appendChild(el('td', '', r.rules));
        tr.appendChild(el('td', '', r.evidence));
        tr.appendChild(el('td', '', r.file));
        tr.appendChild(el('td', '', r.note));
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
    }

    async function loadWatchView() {
      const seq = ++LOG_REQ_SEQ;
      const wrap = document.getElementById('logWrap');
      wrap.replaceChildren(el('p', 'meta-bar', '正在加载文件夹监控日志...'));
      const res = await fetch('/api/watch-log?limit=300&q=' + encodeURIComponent(SEARCH), { headers: authHeaders() });
      if (seq !== LOG_REQ_SEQ || FILTER !== 'watch') return;
      if (!res.ok) {
        wrap.replaceChildren(el('p', 'meta-bar', '监控日志加载失败'));
        return;
      }
      const data = await res.json();
      if (seq !== LOG_REQ_SEQ || FILTER !== 'watch') return;
      wrap.replaceChildren();
      wrap.appendChild(el('p', 'meta-bar', '📂 监控日志：' + (data.logPath || '') + ' ｜ 共 ' + (data.total || 0) + ' 条事件（启动监控：node src/cli.mjs watch <待审目录>）'));
      if (!data.events || !data.events.length) {
        wrap.appendChild(el('p', 'meta-bar', '暂无文件夹监控记录。可运行 node src/cli.mjs watch <待审目录> 开启实时变动与重复上传监控。'));
        return;
      }
      const table = el('table', 'log-table');
      const thead = el('thead');
      const hr = el('tr');
      for (const h of ['发生时间', '事件类型', '文件名', '文件路径', '指纹 / 大小', '说明 / 铁证']) hr.appendChild(el('th', '', h));
      thead.appendChild(hr);
      table.appendChild(thead);
      const tbody = el('tbody');
      for (const ev of data.events) {
        const tr = el('tr');
        tr.appendChild(el('td', '', ev.at || ''));
        tr.appendChild(el('td', '', ev.event || ''));
        tr.appendChild(el('td', '', ev.fileName || ''));
        tr.appendChild(el('td', '', ev.file || ''));
        tr.appendChild(el('td', '', (ev.shortHash ? ev.shortHash + ' / ' : '') + (ev.sizeBytes ? ev.sizeBytes + 'B' : '-')));
        const noteTd = el('td', '', ev.note || '');
        if (ev.proofText) {
          const btn = el('button', 'pill', '📋 复制重复铁证');
          btn.style.marginLeft = '8px';
          btn.addEventListener('click', () => copyText(ev.proofText, btn, '✅ 已复制'));
          noteTd.appendChild(btn);
        }
        tr.appendChild(noteTd);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
    }

    function render() {
      const grid = document.getElementById('grid');
      grid.replaceChildren();
      const q = SEARCH.toLowerCase();
      const items = (DATA?.items || []).filter(x => {
        const matchFilter =
          FILTER === 'pending'
            ? (x.verdict === 'violation' || x.verdict === 'gray' || x.verdict === 'error')
            : FILTER === 'duplicate'
              ? Boolean(x.duplicateInfo && x.duplicateInfo.isDuplicate)
              : FILTER === 'all'
                ? true
                : x.verdict === FILTER;
        if (!matchFilter) return false;
        if (!q) return true;
        return [x.fileName, x.file, (x.rules || []).join(','), x.quote, x.evidence, x.sha256, x.duplicateInfo?.firstFileName]
          .some(v => String(v || '').toLowerCase().includes(q));
      });
      if (!items.length) {
        const p = el('p', '', '当前筛选下没有素材。');
        p.style.color = '#94a3b8';
        grid.appendChild(p);
        return;
      }
      for (const it of items) {
        const verdict = VERDICT_LABEL[it.verdict] ? it.verdict : 'error';
        const card = el('div', 'card ' + verdict);

        const head = el('div', 'row');
        head.appendChild(el('strong', '', it.fileName || '(未命名)'));
        head.appendChild(el('span', 'badge ' + verdict, VERDICT_LABEL[verdict]));
        card.appendChild(head);

        const vid = el('video');
        vid.controls = true;
        vid.preload = 'metadata';
        vid.src = '/api/video?id=' + encodeURIComponent(it.id) + '&token=' + encodeURIComponent(TOKEN);
        card.appendChild(vid);

        card.appendChild(el('div', 'ev', it.evidence || ''));
        if (it.duplicateInfo && it.duplicateInfo.isDuplicate) {
          card.appendChild(el('div', 'dup-box', it.duplicateInfo.proofText || ''));
        }
        const hasTimeline = Boolean(it.timeline && it.timeline.length);
        if (hasTimeline) card.appendChild(renderTimeline(it, vid));
        if (!hasTimeline && it.quote) card.appendChild(el('div', 'quote', '逐字引文：「' + it.quote + '」'));
        if (!hasTimeline && it.fixHint) card.appendChild(el('div', 'fix', '修改建议：' + it.fixHint));

        const actions = el('div', 'actions');
        if (it.duplicateInfo && it.duplicateInfo.proofText) {
          const bDup = el('button', 'act btn-dup', '📋 复制重复上传铁证');
          bDup.addEventListener('click', () => copyText(it.duplicateInfo.proofText, bDup, '✅ 铁证已复制'));
          actions.appendChild(bDup);
        }
        const bPass = el('button', 'act btn-pass', '✅ 整条视频改判通过');
        bPass.addEventListener('click', () => decide(it.id, 'pass'));
        actions.appendChild(bPass);

        const bSafe = el('button', 'act btn-safe', '🛡️ 通过并加白文件');
        bSafe.addEventListener('click', () => decide(it.id, 'safelist'));
        actions.appendChild(bSafe);

        if (!hasTimeline && it.quote) {
          const bPhrase = el('button', 'act btn-phrase', '💬 把此引文加入安全话术白名单');
          bPhrase.addEventListener('click', () => allowPhrase(it, it.quote));
          actions.appendChild(bPhrase);
        }

        const bIso = el('button', 'act btn-iso', '🚫 确认违规并安全隔离');
        bIso.addEventListener('click', () => decide(it.id, 'isolate'));
        actions.appendChild(bIso);
        card.appendChild(actions);

        if (it.reviewNote) card.appendChild(el('div', 'status-msg', it.reviewNote));
        grid.appendChild(card);
      }
    }

    const CHANNEL_LABEL = { audio: '口播', ocr: '字幕', visual: '画面' };

    function renderTimeline(it, vid) {
      const box = el('div', 'tl');
      for (const f of it.timeline || []) {
        const row = el('div', 'tl-row ' + (f.whitelisted ? 'released' : f.verdict));
        const hasTime = typeof f.timeSec === 'number';
        const jump = el('button', 'pill', hasTime ? '▶ ' + (f.timeSource === 'exact' ? '' : '约 ') + f.timeSec.toFixed(2) + 's' : '未定位');
        jump.disabled = !hasTime;
        jump.addEventListener('click', () => { vid.currentTime = f.timeSec; vid.play(); });
        row.appendChild(jump);
        const state = f.whitelisted ? (f.whitelistScope === 'once' ? '已放行·仅本条' : '已放行·永久白名单') : (f.verdict === 'violation' ? '违规' : '存疑');
        const channels = (f.channels || [f.channel]).map(c => CHANNEL_LABEL[c] || c).join('+');
        row.appendChild(el('strong', '', state + ' ｜ ' + channels + ' ｜ ' + (f.ruleIds || [f.ruleId]).join(',')));
        row.appendChild(el('div', '', f.quote || ''));
        row.appendChild(el('div', '', '原因：' + (f.reason || '')));
        if (f.suggestion) row.appendChild(el('div', '', '怎么改：' + f.suggestion));
        if (!f.whitelisted) {
          const once = el('button', 'pill', '✅ 只放行这一条');
          once.addEventListener('click', () => releaseOne(it.id, f.id));
          row.appendChild(once);
          if (f.channel !== 'visual' && f.quote) {
            const forever = el('button', 'pill', '💬 永久加白这句');
            forever.addEventListener('click', () => allowPhrase(it, f.quote));
            row.appendChild(forever);
          }
        }
        box.appendChild(row);
      }
      return box;
    }

    async function releaseOne(id, findingId) {
      const res = await fetch('/api/decide', {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ id, action: 'release_finding', findingId })
      });
      const j = await res.json();
      if (!res.ok) return alert(j.error || '操作失败');
      await load();
    }

    async function decide(id, action) {
      if (action === 'isolate' && !confirm('确认将该视频移入当前目录下的「违规不可用/」文件夹？')) return;
      const res = await fetch('/api/decide', {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ id, action, confirmed: action === 'isolate' })
      });
      const j = await res.json();
      if (!res.ok) return alert(j.error || '操作失败');
      await load();
    }

    async function allowPhrase(it, quote) {
      const phrase = prompt('确认将以下话术加入永久安全白名单（以后所有视频只放行这句话，同片其他问题照常保留）：', quote);
      if (!phrase) return;
      const res = await fetch('/api/decide', {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ id: it.id, action: 'allow_phrase', phrase })
      });
      const j = await res.json();
      if (!res.ok) return alert(j.error || '操作失败');
      await load();
    }

    async function loadModePanel() {
      const list = document.getElementById('modeList');
      const st = document.getElementById('modeStatus');
      const res = await fetch('/api/mode', { headers: authHeaders() });
      if (!res.ok) {
        st.textContent = '❌ 无法加载模式配置（HTTP ' + res.status + '），请检查鉴权链接。';
        return;
      }
      const info = await res.json();
      list.replaceChildren();
      const defs = [
        { id: 'native', title: '🟢 原生免配模式 (native · 推荐小白)', desc: '零 API Key 配置，直接用 WorkBuddy/AI 自带模型审核（消耗客户端积分），8GB 电脑开箱即用。', ready: info.readiness.native },
        { id: 'lite', title: '🔵 云端 API 批量模式 (lite · 适合 20 条以上批量)', desc: '使用你自己在 .env 配置的 DeepSeek / 通义千问等 API Key 自动批跑，省客户端积分。', ready: info.readiness.lite },
        { id: 'strict', title: '🔴 本地离线严苛模式 (strict · 零费用不出内网)', desc: '使用本机 Ollama + whisper-cli 100% 离线审核（建议 ≥16GB 内存）。', ready: info.readiness.strict },
      ];
      for (const d of defs) {
        const card = el('button', 'mode-card' + (info.mode === d.id ? ' active' : ''));
        card.type = 'button';
        card.appendChild(el('span', 'mc-title', d.title + (info.mode === d.id ? '  [当前已选]' : '')));
        card.appendChild(el('span', 'mc-desc', d.desc + ' ｜ 环境状态：' + d.ready));
        card.addEventListener('click', async () => {
          const r = await fetch('/api/mode', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ mode: d.id })
          });
          const out = await r.json();
          st.textContent = r.ok ? ('✅ 已切换默认模式为 ' + out.mode) : (out.error || '切换失败');
          await loadModePanel();
        });
        list.appendChild(card);
      }
    }

    document.getElementById('openModeBtn').addEventListener('click', () => {
      document.getElementById('modeModal').classList.add('open');
      loadModePanel();
    });
    document.getElementById('closeModeBtn').addEventListener('click', () => {
      document.getElementById('modeModal').classList.remove('open');
    });

    load();
  </script>
</body>
</html>`;

export function startReviewServer({ outputDir, port = 8911, configPath = null }) {
  // P0-3 Fix: Always bind strictly to loopback 127.0.0.1 with per-session random token
  const host = "127.0.0.1";
  const token = crypto.randomBytes(16).toString("hex");
  const absOut = path.resolve(outputDir);
  const queuePath = path.join(absOut, "review-queue.json");
  const ledgerPath = path.join(absOut, "audit-ledger.tsv");

  function loadQueue() {
    if (!fs.existsSync(queuePath)) {
      return { disclaimer: STANDARD_DISCLAIMER, items: [], rulesVerifiedAt: "-", packNames: [] };
    }
    return JSON.parse(fs.readFileSync(queuePath, "utf8"));
  }

  function saveQueue(q) {
    const tmp = `${queuePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(q, null, 2), "utf8");
    fs.renameSync(tmp, queuePath);
  }

  function isValidHost(req, actualPort) {
    const h = String(req.headers.host || "").toLowerCase();
    return h === `127.0.0.1:${actualPort}` || h === `localhost:${actualPort}`;
  }

  function isAuthorized(req, url, { headerOnly = false } = {}) {
    const provided = headerOnly
      ? String(req.headers["x-vcg-token"] || "")
      : String(req.headers["x-vcg-token"] || url.searchParams.get("token") || "");
    if (!provided) return false;
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(token, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function isSameOriginPost(req, actualPort) {
    const origin = String(req.headers.origin || "").toLowerCase();
    const expectedHost = String(req.headers.host || "").toLowerCase();
    if (!origin) return true; // non-browser CLI/test with header token
    return origin === `http://${expectedHost}` && (expectedHost === `127.0.0.1:${actualPort}` || expectedHost === `localhost:${actualPort}`);
  }

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    if (!isValidHost(req, actualPort)) {
      res.writeHead(403);
      res.end("Forbidden host");
      return;
    }

    const url = new URL(req.url, `http://${host}:${actualPort}`);

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; media-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      });
      res.end(REVIEW_PAGE_HTML);
      return;
    }

    const isWrite = req.method === "POST";
    if (!isAuthorized(req, url, { headerOnly: isWrite })) {
      return sendJson(res, 401, { error: "未授权：请通过终端输出的完整带 token 链接访问" });
    }

    if (req.method === "GET" && url.pathname === "/api/queue") {
      try {
        const q = loadQueue();
        return sendJson(res, 200, {
          ...q,
          meteringSummary: q.metering ? formatPostAuditSummary(q.metering) : "",
          paths: {
            outputDir: absOut,
            ledgerPath,
            fingerprintPath: getFingerprintIndexPath(absOut),
            watchLogPath: getWatchLogPath(absOut),
          },
        });
      } catch (e) {
        return sendJson(res, 500, { error: String(e.message || e) });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/ledger") {
      try {
        const qStr = String(url.searchParams.get("q") || "").trim().toLowerCase();
        const limit = Math.max(1, Math.min(1000, parseInt(url.searchParams.get("limit") || "200", 10) || 200));
        if (!fs.existsSync(ledgerPath)) {
          return sendJson(res, 200, { ledgerPath, total: 0, rows: [] });
        }
        const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/).filter(Boolean);
        const rows = [];
        for (let i = 1; i < lines.length; i++) {
          const parts = lines[i].split("\t");
          if (parts.length < 5) continue;
          const row = {
            time: parts[0] || "",
            verdict: parts[1] || "",
            rules: parts[2] || "",
            evidence: parts[3] || "",
            file: parts[4] || "",
            note: parts[5] || "",
          };
          if (!qStr || Object.values(row).some((v) => v.toLowerCase().includes(qStr))) {
            rows.push(row);
          }
        }
        rows.reverse();
        return sendJson(res, 200, { ledgerPath, total: rows.length, rows: rows.slice(0, limit) });
      } catch (e) {
        return sendJson(res, 500, { error: String(e.message || e) });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/watch-log") {
      try {
        const qStr = String(url.searchParams.get("q") || "").trim();
        const limit = Math.max(1, Math.min(1000, parseInt(url.searchParams.get("limit") || "200", 10) || 200));
        const result = readWatchLog(absOut, { limit, query: qStr });
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, 500, { error: String(e.message || e) });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/mode") {
      try {
        const { config } = loadConfig(configPath);
        const hasFfmpeg = checkFfmpeg();
        const llmOk = Boolean(resolveApiKey(config.providers.llm));
        const visOk = Boolean(resolveApiKey(config.providers.vision));
        const asrOk = hasLocalWhisper(config.providers.asr) || Boolean(resolveApiKey({ apiKeyEnv: config.providers.asr.apiKeyEnv, apiKey: config.providers.asr.apiKey }));
        const ollamaUrl = config.providers.ollama.baseUrl;
        const ollama = isLoopbackUrl(ollamaUrl) ? await checkOllamaReachable(ollamaUrl) : { ok: false, models: [] };
        const whisperOk = hasLocalWhisper(config.providers.asr);
        return sendJson(res, 200, {
          mode: config.mode,
          readiness: {
            native: hasFfmpeg ? "✅ 随时可用" : "⚠️ 首次运行自动补齐静态 ffmpeg",
            lite: hasFfmpeg && llmOk && visOk && asrOk ? "✅ 已配置就绪" : "⚠️ 需在 .env 配置 API Key",
            strict: hasFfmpeg && ollama.ok && whisperOk ? "✅ 本地离线就绪" : "⚠️ 需启动 Ollama 并配置 whisper-cli",
          },
        });
      } catch (e) {
        return sendJson(res, 500, { error: String(e.message || e) });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/mode") {
      if (!isSameOriginPost(req, actualPort)) {
        return sendJson(res, 403, { error: "Forbidden origin" });
      }
      try {
        const body = await readJsonBody(req);
        if (!VALID_MODES.includes(body.mode)) {
          return sendJson(res, 400, { error: `不支持的模式: ${body.mode}` });
        }
        const saved = saveModeToConfig(body.mode, configPath);
        return sendJson(res, 200, { ok: true, mode: saved.config.mode });
      } catch (e) {
        return sendJson(res, e.statusCode || 500, { error: String(e.message || e) });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/video") {
      const id = url.searchParams.get("id");
      const q = loadQueue();
      const item = (q.items || []).find((x) => x.id === id);
      if (!item || !item.file) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      return streamVideoFile(req, res, item.file);
    }

    if (req.method === "POST" && url.pathname === "/api/decide") {
      if (!isSameOriginPost(req, actualPort)) {
        return sendJson(res, 403, { error: "Forbidden origin" });
      }
      try {
        const body = await readJsonBody(req);
        const q = loadQueue();
        const item = (q.items || []).find((x) => x.id === body.id);
        if (!item) return sendJson(res, 404, { error: "条目不存在" });

        const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
        const safeEv = sanitizeTsvCell(item.evidence);
        const safeFile = sanitizeTsvCell(item.file);

        const shaTag = item.sha256 ? `SHA256:${item.sha256}` : "";

        if (body.action === "pass") {
          item.verdict = "pass";
          item.reviewNote = `已人工复核放行 (${ts})`;
          fs.appendFileSync(ledgerPath, [ts, "通过", "HUMAN_REVIEW_PASS", `人工复核放行｜原证据: ${safeEv}`, safeFile, shaTag].join("\t") + "\n", "utf8");
          updateFingerprintDecision(absOut, item.sha256, { verdict: "pass", rules: ["HUMAN_REVIEW_PASS"], evidence: item.reviewNote, file: item.file, humanDecided: true });
        } else if (body.action === "safelist") {
          appendSafelist(item.file);
          item.verdict = "pass";
          item.reviewNote = `已放行并加入文件白名单 (${ts})`;
          fs.appendFileSync(ledgerPath, [ts, "通过", "SAFELIST_CONFIRMED", `人工放行并加白文件｜原证据: ${safeEv}`, safeFile, shaTag].join("\t") + "\n", "utf8");
          updateFingerprintDecision(absOut, item.sha256, { verdict: "pass", rules: ["SAFELIST_CONFIRMED"], evidence: item.reviewNote, file: item.file, humanDecided: true });
        } else if (body.action === "allow_phrase") {
          const phrase = sanitizeTsvCell(body.phrase || item.quote || "");
          if (!phrase) return sendJson(res, 400, { error: "安全话术不能为空" });
          appendSafePhrase(phrase, item.fileName, "审片台人工确认合规");
          const { config } = loadConfig(configPath);
          const keywords = Object.values(loadRulesBundle(config).keywordsByRule).flat();
          const { released, remaining } = applyFindingRelease(item, { phrase, keywords });
          item.reviewNote =
            released > 0
              ? `已将「${phrase}」永久加白，放行 ${released} 条，剩余 ${remaining} 条未放行 (${ts})`
              : `已将「${phrase}」永久加白；本条结果未能按句定位，整片结论不变，请用 --force 重审 (${ts})`;
          // P1-08 Fix: Preserve full SHA-256 in the ledger column so batch isolation never loses file identity.
          fs.appendFileSync(ledgerPath, [ts, verdictToZh(item.verdict), sanitizeTsvCell(item.rules.join(",")), `安全话术永久加白「${phrase}」｜剩余 ${remaining} 条｜原证据: ${safeEv}`, safeFile, shaTag].join("\t") + "\n", "utf8");
          const hasOnce = Array.isArray(item.timeline) && item.timeline.some((f) => f?.whitelisted && f?.whitelistScope === "once");
          if (!hasOnce) {
            updateFingerprintDecision(absOut, item.sha256, { verdict: item.verdict, rules: item.rules, evidence: item.reviewNote, file: item.file, timeline: item.timeline });
          }
        } else if (body.action === "release_finding") {
          const { released, remaining } = applyFindingRelease(item, { findingId: String(body.findingId || "") });
          if (released === 0) return sendJson(res, 404, { error: "未找到可放行的命中项" });
          item.reviewNote = `本次单条放行 ${body.findingId}，剩余 ${remaining} 条未放行（未写入永久白名单） (${ts})`;
          // P0-05 Fix: One-off release stays scoped to this review item & ledger only; NEVER overwrite shared fingerprint cache!
          // P1-08 Fix: Preserve full SHA-256 in the ledger column so batch isolation keeps hash verification.
          fs.appendFileSync(ledgerPath, [ts, verdictToZh(item.verdict), sanitizeTsvCell(item.rules.join(",")), `本次单条放行 ${sanitizeTsvCell(body.findingId)}｜剩余 ${remaining} 条｜原证据: ${safeEv}`, safeFile, shaTag].join("\t") + "\n", "utf8");
        } else if (body.action === "isolate") {
          if (body.confirmed !== true) {
            return sendJson(res, 400, { error: "隔离操作需要显式确认 (confirmed: true)" });
          }
          if (item.sha256 && fs.existsSync(item.file)) {
            const curFp = computeFileSha256(item.file);
            if (curFp.sha256 !== item.sha256) {
              return sendJson(res, 409, { error: "文件在审核后已被修改或替换（SHA-256 不一致），已中止隔离以防误删新素材。" });
            }
          }
          const moved = isolateSingleFile(item.file, ledgerPath, (item.rules || []).join(",") || "VIOLATION");
          item.verdict = "violation";
          item.file = moved.dst;
          item.reviewNote = `已安全隔离至 ${moved.dst} (${ts})`;
          updateFingerprintDecision(absOut, item.sha256, { verdict: "violation", rules: item.rules, evidence: item.reviewNote, file: moved.dst });
        } else {
          return sendJson(res, 400, { error: "未知操作" });
        }

        saveQueue(q);
        return sendJson(res, 200, { ok: true, item });
      } catch (e) {
        return sendJson(res, e.statusCode || 500, { error: String(e.message || e) });
      }
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  server.listen(port, host, () => {
    const addr = server.address();
    const p = typeof addr === "object" && addr ? addr.port : port;
    console.log(`\n🎬 本地交互式审片台已启动: http://${host}:${p}/?token=${token}`);
    console.log(`   台账目录: ${absOut}`);
    console.log("   安全提示: 仅绑定 127.0.0.1 并启用一次性会话令牌，按 Ctrl+C 停止服务。\n");
  });
  return { server, token };
}
