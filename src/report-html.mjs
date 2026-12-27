import fs from "node:fs";
import path from "node:path";
import { formatPostAuditSummary } from "./metering.mjs";
import { formatSec } from "./timeline.mjs";

const CHANNEL_LABEL = { audio: "口播", ocr: "字幕", visual: "画面" };

function esc(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function redactAbsPaths(s) {
  return String(s || "")
    .replace(/（(?:[A-Za-z]:[\\/]|\/)[^）\r\n\u2028\u2029]*）/g, "（[本地路径已脱敏]）")
    .replace(/「(?:[A-Za-z]:[\\/]|\/)[^」\r\n\u2028\u2029]*」/g, "「[本地路径已脱敏]」")
    .replace(/《(?:[A-Za-z]:[\\/]|\/)[^》\r\n\u2028\u2029]*》/g, "《[本地路径已脱敏]》")
    .replace(/\((?:[A-Za-z]:[\\/]|\/)(?:[^()\r\n\u2028\u2029]|\([^()\r\n\u2028\u2029]*\))*\)/g, "([本地路径已脱敏])")
    .replace(/"(?:[A-Za-z]:[\\/]|\/)(?:\\.|[^"\r\n\u2028\u2029])*"/g, '"[本地路径已脱敏]"')
    .replace(/'(?:[A-Za-z]:[\\/]|\/)(?:\\.|'(?=[^\r\n\u2028\u2029']*(?:[\\/]|\.[A-Za-z0-9]{1,8})[^\r\n\u2028\u2029']*')|'(?=[\p{L}\p{N}_])|[^'\r\n\u2028\u2029])*'/gu, "'[本地路径已脱敏]'")
    .replace(/`(?:[A-Za-z]:[\\/]|\/)(?:\\.|[^`\r\n\u2028\u2029])*`/g, "`[本地路径已脱敏]`")
    .replace(
      /(^|[ \t\r\n\u2028\u2029:：'"`])(?:[A-Za-z]:[\\/]|\/)(?:[^\r\n\u2028\u2029"'`<>」，;；｜| \t]|(?:[ \t]+(?!(?:与|和|失败|已|未|被)|[A-Za-z]:[\\/]|\/)))*/g,
      "$1[本地路径已脱敏]"
    );
}

function embedThumb(outputDir, thumbRel) {
  if (!thumbRel || typeof thumbRel !== "string") return "";
  try {
    const realRoot = fs.realpathSync(path.resolve(outputDir));
    const candidate = path.resolve(realRoot, thumbRel);
    if (!candidate.startsWith(realRoot + path.sep) || !fs.existsSync(candidate)) return "";
    const lst = fs.lstatSync(candidate);
    if (!lst.isFile() || lst.isSymbolicLink()) return "";
    const realFull = fs.realpathSync(candidate);
    if (!realFull.startsWith(realRoot + path.sep)) return "";
    const b64 = fs.readFileSync(realFull).toString("base64");
    return `data:image/jpeg;base64,${b64}`;
  } catch {
    return "";
  }
}

function renderTimeline(timeline) {
  if (!Array.isArray(timeline) || timeline.length === 0) return "";
  const rows = timeline
    .map((f) => {
      const state = f.whitelisted
        ? f.whitelistScope === "once"
          ? "已放行（仅本条）"
          : "已放行（白名单）"
        : f.verdict === "violation"
          ? "违规"
          : "存疑";
      const cls = f.whitelisted ? "p" : f.verdict === "violation" ? "v" : "g";
      const approx = f.timeSource === "exact" || f.timeSec === null ? "" : "约 ";
      const channels = (f.channels || [f.channel]).map((c) => CHANNEL_LABEL[c] || c).join("+");
      return `<tr><td>${approx}${esc(formatSec(f.timeSec))}</td><td><span class="badge ${cls}">${state}</span></td><td>${esc(channels)}</td><td>${esc(redactAbsPaths(f.quote))}</td><td>${esc((f.ruleIds || [f.ruleId]).join(","))}</td><td>${esc(redactAbsPaths(f.reason))}</td><td>${esc(redactAbsPaths(f.suggestion))}</td></tr>`;
    })
    .join("");
  return `<table class="tl"><thead><tr><th>时间</th><th>状态</th><th>来源</th><th>原话 / 画面</th><th>规则</th><th>原因</th><th>怎么改</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function generateStaticHtmlReport({ outputDir, bundle, stats, results, metering = null }) {
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const reportPath = path.join(outputDir, "compliance-report.html");
  const meteringText = metering ? formatPostAuditSummary(metering) : "";
  const dupTotal = results.filter((r) => r.duplicateInfo?.isDuplicate).length;

  const cardsHtml = results
    .map((r) => {
      const cls = r.verdict === "violation" ? "v" : r.verdict === "pass" ? "p" : r.verdict === "gray" ? "g" : "e";
      const label =
        r.verdict === "violation"
          ? "高风险违规"
          : r.verdict === "pass"
            ? "通过"
            : r.verdict === "gray"
              ? "灰色待复核"
              : "处理出错";
      const imgData = embedThumb(outputDir, r.thumbRel);
      const tags = (r.rules || []).map((t) => `<span class="tag">${esc(t)}</span>`).join("");
      const silentBadge = r.silentNote ? `<span class="tag silent">🔇 ${esc(r.silentNote)}</span>` : "";
      const dupBadge = r.duplicateInfo?.isDuplicate
        ? `<span class="tag dup">🔁 重复上传 #${esc(r.duplicateInfo.duplicateCount)}</span>`
        : "";
      const hasTranscript = Boolean(r.asrText || r.ocrText);
      const legalText = Array.isArray(r.legalRefs) && r.legalRefs.length ? r.legalRefs.join("；") : "";

      return `
      <article class="card ${cls}" data-verdict="${esc(r.verdict)}" data-silent="${r.silentNote ? "1" : "0"}" data-dup="${r.duplicateInfo?.isDuplicate ? "1" : "0"}">
        <div class="card-head">
          <span class="badge ${cls}">${label}</span>
          <strong class="fname">${esc(r.fileName)}</strong>
          <div class="tags">${tags}${silentBadge}${dupBadge}</div>
        </div>
        <div class="card-body">
          ${imgData ? `<img class="thumb" src="${imgData}" alt="keyframe" />` : ""}
          <div class="meta">
            <p><strong>判定说明：</strong>${esc(redactAbsPaths(r.evidence))}</p>
            ${r.duplicateInfo?.shareProofText ? `<pre class="dup-proof">${esc(r.duplicateInfo.shareProofText)}</pre>` : r.duplicateInfo?.proofText ? `<pre class="dup-proof">${esc(redactAbsPaths(r.duplicateInfo.proofText))}</pre>` : ""}
            ${r.quote ? `<p class="quote"><strong>逐字引文：</strong>「${esc(redactAbsPaths(r.quote))}」</p>` : ""}
            ${renderTimeline(r.timeline)}
            ${legalText ? `<p><strong>参考依据：</strong>${esc(redactAbsPaths(legalText))}</p>` : ""}
            ${r.fixHint ? `<p class="fix"><strong>修改建议：</strong>${esc(redactAbsPaths(r.fixHint))}</p>` : ""}
            ${hasTranscript ? `<details><summary>展开口播与字幕原文</summary><pre>【口播】${esc(redactAbsPaths(r.asrText || "无"))}\n【字幕】${esc(redactAbsPaths(r.ocrText || "无"))}</pre></details>` : ""}
            <p class="path">${r.samplingNote ? `${esc(redactAbsPaths(r.samplingNote))} ｜ ` : ""}文件名：${esc(r.fileName)}</p>
          </div>
        </div>
      </article>`;
    })
    .join("\n");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>短视频合规预审报告 - ${esc(now)}</title>
  <style>
    :root { --bg:#f6f7f9; --card:#fff; --text:#1f2937; --muted:#6b7280; --p:#16a34a; --g:#d97706; --v:#dc2626; --e:#6b7280; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--text); line-height:1.6; }
    .wrap { max-width:1100px; margin:0 auto; padding:24px 16px 60px; }
    h1 { margin:0 0 8px; font-size:24px; }
    .sub { color:var(--muted); font-size:13px; margin-bottom:16px; }
    .disclaimer { background:#fffbeb; border:1px solid #fde68a; border-left:4px solid #f59e0b; padding:12px 16px; border-radius:8px; font-size:13px; color:#78350f; margin-bottom:20px; }
    .metering { background:#eff6ff; border:1px solid #bfdbfe; border-left:4px solid #2563eb; padding:10px 14px; border-radius:8px; font-size:13px; color:#1e3a8a; margin-bottom:18px; white-space:pre-line; }
    .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:12px; margin-bottom:18px; }
    .kpi { background:var(--card); border-radius:10px; padding:14px 16px; box-shadow:0 1px 3px rgba(0,0,0,.06); cursor:pointer; border:2px solid transparent; }
    .kpi.active { border-color:#2563eb; }
    .kpi .num { font-size:28px; font-weight:700; }
    .kpi .lab { font-size:13px; color:var(--muted); }
    .kpi.p .num { color:var(--p); } .kpi.g .num { color:var(--g); } .kpi.v .num { color:var(--v); }
    .card { background:var(--card); border-radius:10px; padding:16px; margin-bottom:12px; box-shadow:0 1px 3px rgba(0,0,0,.06); border-left:4px solid #d1d5db; }
    .card.v { border-left-color:var(--v); } .card.g { border-left-color:var(--g); } .card.p { border-left-color:var(--p); }
    .card-head { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:10px; }
    .badge { padding:2px 10px; border-radius:999px; font-size:12px; font-weight:600; color:#fff; }
    .badge.v { background:var(--v); } .badge.g { background:var(--g); } .badge.p { background:var(--p); } .badge.e { background:var(--e); }
    .fname { font-size:15px; }
    .tags { display:flex; flex-wrap:wrap; gap:6px; margin-left:auto; }
    .tag { background:#f3f4f6; color:#374151; font-size:12px; padding:2px 8px; border-radius:6px; }
    .tag.silent { background:#fef2f2; color:#991b1b; border:1px solid #fecaca; }
    .tag.dup { background:#f3e8ff; color:#6b21a8; border:1px solid #d8b4fe; }
    .dup-proof { background:#faf5ff; border:1px solid #d8b4fe; color:#581c87; font-size:12px; white-space:pre-wrap; padding:8px 10px; border-radius:6px; margin:6px 0; }
    .card-body { display:flex; gap:14px; align-items:flex-start; }
    .thumb { width:120px; height:160px; object-fit:cover; border-radius:8px; background:#111; flex-shrink:0; }
    .meta { flex:1; font-size:14px; }
    .meta p { margin:4px 0; }
    .quote { background:#fef2f2; padding:6px 10px; border-radius:6px; color:#991b1b; }
    .fix { background:#eff6ff; padding:6px 10px; border-radius:6px; color:#1e40af; }
    .tl { width:100%; border-collapse:collapse; font-size:12px; margin:8px 0; }
    .tl th, .tl td { border:1px solid #e5e7eb; padding:4px 6px; text-align:left; vertical-align:top; word-break:break-word; }
    .tl th { background:#f9fafb; } .tl .badge { white-space:nowrap; }
    .path { font-size:12px; color:var(--muted); word-break:break-all; }
    details { margin-top:6px; font-size:12px; color:var(--muted); }
    pre { white-space:pre-wrap; background:#f9fafb; padding:8px; border-radius:6px; border:1px solid #e5e7eb; color:#374151; }
    @media (max-width:640px) { .card-body { flex-direction:column; } .thumb { width:100%; height:180px; } }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>短视频合规预审报告（只读静态版）</h1>
    <div class="sub">
      生成时间：${esc(now)} ｜ 规则包：${esc(bundle.packNames.join(" + "))} ｜ <strong>规则库核验更新时间：${esc(bundle.verifiedAt)}</strong>${bundle.isStale ? " ⚠️ 距今已超期，建议拉取最新规则库" : ""}<br />
      🔒 静态报告已自动隐藏本机绝对路径（完整台账与指纹库路径请在本地交互审片台查看）
    </div>
    <div class="disclaimer">${esc(bundle.disclaimer)}</div>
    ${meteringText ? `<div class="metering">${esc(meteringText)}</div>` : ""}

    <div class="kpis">
      <div class="kpi active" onclick="filterCards('all', this)"><div class="num">${results.length}</div><div class="lab">全部素材</div></div>
      <div class="kpi v" onclick="filterCards('violation', this)"><div class="num">${stats.violation}</div><div class="lab">🔴 高风险违规</div></div>
      <div class="kpi g" onclick="filterCards('gray', this)"><div class="num">${stats.gray}</div><div class="lab">🟡 灰色待复核</div></div>
      <div class="kpi p" onclick="filterCards('pass', this)"><div class="num">${stats.pass}</div><div class="lab">🟢 通过</div></div>
      <div class="kpi" onclick="filterCards('silent', this)"><div class="num">${stats.silent}</div><div class="lab">🔇 无声成品提醒</div></div>
      <div class="kpi" onclick="filterCards('dup', this)"><div class="num">${dupTotal}</div><div class="lab">🔁 重复上传拦截</div></div>
    </div>

    <section id="list">${cardsHtml || "<p>本次无新审核素材。</p>"}</section>
  </div>
  <script>
    function filterCards(v, el) {
      document.querySelectorAll('.kpi').forEach(k => k.classList.remove('active'));
      if (el) el.classList.add('active');
      document.querySelectorAll('.card').forEach(c => {
        if (v === 'all') c.style.display = '';
        else if (v === 'silent') c.style.display = c.dataset.silent === '1' ? '' : 'none';
        else if (v === 'dup') c.style.display = c.dataset.dup === '1' ? '' : 'none';
        else c.style.display = c.dataset.verdict === v ? '' : 'none';
      });
    }
  </script>
</body>
</html>`;

  fs.writeFileSync(reportPath, html, "utf8");
  return reportPath;
}
