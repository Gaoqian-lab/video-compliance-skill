import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { appendSafePhrase, appendSafelist, loadConfig, saveModeToConfig, STANDARD_DISCLAIMER, VALID_MODES } from "./config.mjs";
import { isolateSingleFile, validateSourceVideo } from "./isolate.mjs";
import { checkFfmpeg } from "./media.mjs";
import { checkOllamaReachable, hasLocalWhisper, resolveApiKey } from "./providers/index.mjs";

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

  <script>
    const TOKEN = new URLSearchParams(location.search).get('token') || '';
    const VERDICT_LABEL = { violation: '高风险违规', gray: '灰色待复核', pass: '已通过', error: '处理出错' };
    let DATA = null;
    let FILTER = 'pending';

    function authHeaders(extra) {
      return Object.assign({ 'x-vcg-token': TOKEN }, extra || {});
    }

    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function buildToolbar() {
      const bar = document.getElementById('toolbar');
      bar.replaceChildren();
      const filters = [
        ['pending', '待复核（违规 + 灰色 + 出错）'],
        ['violation', '🔴 仅看违规'],
        ['gray', '🟡 仅看灰色'],
        ['error', '❌ 仅看出错'],
        ['all', '全部素材'],
      ];
      for (const [key, label] of filters) {
        const btn = el('button', 'pill' + (FILTER === key ? ' active' : ''), label);
        btn.addEventListener('click', () => { FILTER = key; buildToolbar(); render(); });
        bar.appendChild(btn);
      }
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
      buildToolbar();
      render();
    }

    function render() {
      const grid = document.getElementById('grid');
      grid.replaceChildren();
      const items = (DATA?.items || []).filter(x => {
        if (FILTER === 'pending') return x.verdict === 'violation' || x.verdict === 'gray' || x.verdict === 'error';
        if (FILTER === 'all') return true;
        return x.verdict === FILTER;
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
        if (it.quote) card.appendChild(el('div', 'quote', '逐字引文：「' + it.quote + '」'));
        if (it.fixHint) card.appendChild(el('div', 'fix', '修改建议：' + it.fixHint));

        const actions = el('div', 'actions');
        const bPass = el('button', 'act btn-pass', '✅ 改判通过');
        bPass.addEventListener('click', () => decide(it.id, 'pass'));
        actions.appendChild(bPass);

        const bSafe = el('button', 'act btn-safe', '🛡️ 通过并加白文件');
        bSafe.addEventListener('click', () => decide(it.id, 'safelist'));
        actions.appendChild(bSafe);

        if (it.quote) {
          const bPhrase = el('button', 'act btn-phrase', '💬 把此引文加入安全话术白名单');
          bPhrase.addEventListener('click', () => allowPhrase(it));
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

    async function allowPhrase(it) {
      const phrase = prompt('确认将以下话术加入永久安全白名单（后续同类话术自动放行）：', it.quote);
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
        return sendJson(res, 200, loadQueue());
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
        const ollama = await checkOllamaReachable(config.providers.ollama.baseUrl);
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
      const origin = String(req.headers.origin || "").toLowerCase();
      if (origin && origin !== `http://127.0.0.1:${actualPort}` && origin !== `http://localhost:${actualPort}`) {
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

        if (body.action === "pass") {
          item.verdict = "pass";
          item.reviewNote = `已人工复核放行 (${ts})`;
          fs.appendFileSync(ledgerPath, [ts, "通过", "HUMAN_REVIEW_PASS", `人工复核放行｜原证据: ${safeEv}`, safeFile, ""].join("\t") + "\n", "utf8");
        } else if (body.action === "safelist") {
          appendSafelist(item.file);
          item.verdict = "pass";
          item.reviewNote = `已放行并加入文件白名单 (${ts})`;
          fs.appendFileSync(ledgerPath, [ts, "通过", "SAFELIST_CONFIRMED", `人工放行并加白文件｜原证据: ${safeEv}`, safeFile, ""].join("\t") + "\n", "utf8");
        } else if (body.action === "allow_phrase") {
          const phrase = sanitizeTsvCell(body.phrase || item.quote || "");
          if (!phrase) return sendJson(res, 400, { error: "安全话术不能为空" });
          appendSafePhrase(phrase, item.fileName, "审片台人工确认合规");
          item.verdict = "pass";
          item.reviewNote = `已将「${phrase}」加入安全话术白名单并放行 (${ts})`;
          fs.appendFileSync(ledgerPath, [ts, "通过", "USER_SAFE_PHRASE", `安全话术加白「${phrase}」｜原证据: ${safeEv}`, safeFile, ""].join("\t") + "\n", "utf8");
        } else if (body.action === "isolate") {
          if (body.confirmed !== true) {
            return sendJson(res, 400, { error: "隔离操作需要显式确认 (confirmed: true)" });
          }
          const moved = isolateSingleFile(item.file, ledgerPath, (item.rules || []).join(",") || "VIOLATION");
          item.verdict = "violation";
          item.file = moved.dst;
          item.reviewNote = `已安全隔离至 ${moved.dst} (${ts})`;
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
