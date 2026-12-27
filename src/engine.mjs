import fs from "node:fs";
import path from "node:path";
import { ENGINE_VERSION } from "./config.mjs";
import {
  checkDuplicateFile,
  loadFingerprintIndex,
  recordAuditFingerprint,
  saveFingerprintIndex,
} from "./fingerprint.mjs";
import { checkSilentFinishedVideo, normalizeText } from "./guards.mjs";
import {
  cleanupDir,
  createTempWorkDir,
  detectAudioVolume,
  extractAudioWav,
  extractSampledFrames,
  resolveSampling,
} from "./media.mjs";
import {
  calculateCostRmb,
  compareElapsedTime,
  createEmptyUsage,
  estimateBatchPlan,
  FRAMES_PER_CALL,
  recordUsage,
  resolvePricing,
} from "./metering.mjs";
import { callTextLLM, callVisionModel, transcribeAudio } from "./providers/index.mjs";
import {
  evaluateTranscript,
  formatSegmentsForPrompt,
  mergeFindings,
  mergeRepeatedSegments,
  normalizeSegments,
  normalizeVisualFindings,
  resolveTimelineVerdict,
  summarizeTimeline,
} from "./timeline.mjs";

const MAX_ASR_PROMPT_CHARS = 4000;
const MAX_OCR_PROMPT_CHARS = 6000;

const BLIND_OCR_PROMPT = [
  "你是纯 OCR 字幕转写工具。请逐字转写这组视频画面中的【所有可见文字】（重点是烧录字幕、贴纸、价格标语、水印和角落小字）。",
  "硬性要求：",
  "- 必须逐格看完每一格画面，不得只看前几格。",
  "- 只输出你真正看清的字；看不清的字符一律写成 [模糊]，禁止猜测、禁止补全。",
  "- 不要评价、不要判断合规与否、不要联想。",
  "- 同一处文字连续出现在多格时只写一条，startSec/endSec 填它首次和最后出现的秒数。",
  "- layer 只能填 subtitle（字幕/贴纸/标语）、package（商品包装上印刷的字）或 other。",
  '- 严格输出 JSON：{"lines":[{"startSec":1.25,"endSec":2.5,"text":"逐字转写","layer":"subtitle"}]}；确实没有任何文字时输出 {"lines":[]}',
].join("\n");

/** Tells the model which second every picture (or every cell of a 4x4 sheet) belongs to. */
function describeImageTimes(batch) {
  const lines = batch.map((img, i) =>
    img.times.length > 1
      ? `第 ${i + 1} 张图是 ${img.cols} 列×${img.rows} 行分镜拼图，从左到右、从上到下依次为：${img.times.map((t) => `${t}s`).join(", ")}（多余的黑格忽略；每格上方黑条里的黄色数字是秒数，不是画面文字）`
      : `第 ${i + 1} 张图是第 ${img.times[0]} 秒的画面`
  );
  return `\n\n【画面时间对照】\n${lines.join("\n")}`;
}

function buildVisionRedlinePrompt(bundle) {
  const visRules = bundle.rules.filter((r) => Array.isArray(r.channel) && r.channel.includes("vision"));
  const lines = visRules.map((r) => `- ${r.id} ${r.name}：${r.description}`).join("\n");
  return (
    "你是短视频画面红线审核员，只判断【纯画面类】违规元素（不要评价文字）：\n" +
    lines +
    "\n必须逐格看完每一格画面。若画面仅为正常商品展示、手部演示、包装、居家日常场景，一律判 pass。\n" +
    "每个有问题的时间点单独列一条 finding，timeSec 填该格对应的秒数。\n" +
    '- 严格输出 JSON：{"verdict":"pass|violation|gray","findings":[{"timeSec":1.25,"endSec":2.0,"verdict":"violation|gray","rules":["R9"],"evidence":"30字以内说明"}]}'
  );
}

function buildJudgeSystemPrompt(bundle) {
  const ruleLines = bundle.rules
    .map((r) => `- ${r.id} ${r.name}（${r.severity}）：${r.description}｜依据：${r.legalRef}`)
    .join("\n");

  const safeLines =
    bundle.safePhrases.length > 0
      ? "\n\n【用户已验证安全话术白名单（只放行这些表述本身，同片其他问题句照常列出）】\n" +
        bundle.safePhrases.map((p) => `- ${p.phrase}（${p.note || "已确认合规"}）`).join("\n")
      : "";

  return (
    "你是严谨的电商短视频合规审核员。你只看到【画面文字转写】与【口播语音转写】，看不到画面。\n" +
    "请【仅依据这两份转写文本】对照下方规则清单逐句判定，每个问题句单独列一条，不要合并成一个笼统结论。\n\n" +
    "【规则清单】\n" +
    ruleLines +
    safeLines +
    "\n\n【硬性要求】\n" +
    "1. 转写文本中未出现的字句，一律不得作为违规依据，禁止脑补。\n" +
    "2. 判 violation 必须提供 quote 字段，且 quote 必须逐字出自转写文本；给不出逐字原文就判 gray。\n" +
    "3. 转写为空、或只有零星噪声/正常商品包装参数且未命中规则时，必须判 pass。\n" +
    "4. evidence 控制在 60 字以内；fix_hint 给出一句话实操修改建议或替换说法。\n" +
    "5. 每行转写前的 [起-止] 是秒数，timeSec 填问题句的起始秒数；channel 填 audio（口播）或 ocr（画面文字）。\n" +
    '6. 严格输出 JSON：{"verdict":"pass|violation|gray","findings":[{"timeSec":3.5,"channel":"audio","verdict":"violation|gray","rules":["R3"],"quote":"逐字原文","evidence":"判定说明","fix_hint":"一句修改建议"}]}；没有问题时 findings 为空数组。'
  );
}

export function loadAlreadyJudged(ledgerPath) {
  const set = new Set();
  if (!fs.existsSync(ledgerPath)) return set;
  const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/).slice(1);
  for (const line of lines) {
    const cols = line.split("\t");
    if (cols.length >= 5 && cols[4]) set.add(path.resolve(cols[4]));
  }
  return set;
}

export function ensureLedgerHeader(ledgerPath) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  if (!fs.existsSync(ledgerPath)) {
    fs.writeFileSync(ledgerPath, "时间\t判定\t规则ID\t证据\t原路径\t现路径\n", "utf8");
  }
}

export function verdictToZh(v) {
  if (v === "violation") return "违规";
  if (v === "pass") return "通过";
  return "灰色";
}

export function estimateAuditPlan(files, config, options = {}) {
  return estimateBatchPlan(files, config, options);
}

function sanitizeTsvCell(v) {
  return String(v || "").replace(/[\t\r\n]+/g, " ").trim();
}

/** Everything that makes an old conclusion comparable to a new one. Different profile = must be re-audited. */
export function buildAuditProfile(config, bundle) {
  const media = config?.media || {};
  const providers = config?.providers || {};
  const llmModel = config?.mode === "strict" ? providers.ollama?.textModel || "" : providers.llm?.model || "";
  const visModel = config?.mode === "strict" ? providers.ollama?.visionModel || "" : providers.vision?.model || "";
  return [
    ENGINE_VERSION,
    resolveSampling(media).label,
    bundle.lexiconHash || "",
    `w${Number(media.denseFrameWidth) || 720}`,
    media.contactSheet === false ? "nosheet" : `sheet${Number(media.sheetCellWidth) || 480}`,
    llmModel,
    visModel,
  ].join("|");
}

/** Sends every sampled picture to the vision model in small batches; failed batches are reported, never ignored. */
async function runVisionBatches(config, images, prompt, parse, onUsage) {
  const perCall =
    images[0]?.times.length > 1 ? Math.max(1, Math.round(Number(config.media.sheetsPerCall) || 2)) : FRAMES_PER_CALL;
  const batches = [];
  for (let i = 0; i < images.length; i += perCall) batches.push(images.slice(i, i + perCall));
  const items = [];
  let failed = 0;
  let consecutiveFailures = 0;
  let lastError = "";
  for (const batch of batches) {
    if (consecutiveFailures >= 2) {
      failed++; // service is down: stop paying for timeouts, remaining batches count as unreviewed
      continue;
    }
    try {
      const raw = await callVisionModel(config, prompt + describeImageTimes(batch), batch.map((b) => b.path), { onUsage });
      const range = { startSec: batch[0].times[0], endSec: batch[batch.length - 1].times.at(-1) };
      items.push(...parse(raw, range));
      consecutiveFailures = 0;
    } catch (e) {
      failed++;
      consecutiveFailures++;
      lastError = String(e.message || e).slice(0, 80);
    }
  }
  const status = failed === 0 ? "completed" : failed === batches.length ? "failed" : "partial";
  return { status, items, failed, total: batches.length, lastError };
}

/** Parses blind OCR output. Throws on unusable output so it can never be mistaken for "no text on screen". */
export function parseOcrBatch(raw, range) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("画面OCR返回格式无效");
  // P0-02 Fix: Reject explicit non-complete OCR status (e.g. { lines: [], status: "incomplete" }).
  if (raw.status !== undefined && raw.status !== null && String(raw.status).trim() !== "") {
    const st = String(raw.status).toLowerCase().trim();
    if (!["ok", "completed", "confirmed_empty"].includes(st)) {
      throw new Error(`画面OCR返回状态未完成(${st})`);
    }
  }
  const clamp = (seg) => {
    if (seg.startSec === null) return { ...seg, startSec: range.startSec, endSec: range.endSec, timeSource: "estimated" };
    const startSec = Math.min(range.endSec, Math.max(range.startSec, seg.startSec));
    return { ...seg, startSec, endSec: Math.min(range.endSec, Math.max(startSec, seg.endSec ?? startSec)) };
  };
  if (Array.isArray(raw?.lines)) {
    // P0-02 Fix: Validate every OCR entry strictly so malformed rows like {"typo":"杀菌"} never silently become confirmed_empty.
    for (const entry of raw.lines) {
      if (typeof entry === "string") continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.text !== "string") {
        throw new Error("画面OCR返回格式无效（lines 条目缺少字符串 text 字段）");
      }
    }
    return normalizeSegments(raw.lines, { channel: "ocr", strict: true }).map((s) => clamp({ ...s, channel: "ocr" }));
  }
  if (typeof raw?.text === "string") return normalizeSegments(raw.text, { channel: "ocr" }).map(clamp);
  throw new Error("画面OCR返回格式无效");
}

function parseVisualBatch(bundle) {
  return (raw, range) => {
    const { valid, findings } = normalizeVisualFindings(raw, bundle, range);
    if (!valid) throw new Error("画面红线返回格式无效");
    return findings;
  };
}

export function collectLegalRefs(rules, bundle) {
  return [...new Set(rules.map((id) => bundle.rulesById[id]?.legalRef).filter(Boolean))];
}

/** Builds the text-judge request; `truncated` means the model did not see the whole transcript. */
export function buildJudgeRequest({ audioSegments, ocrSegments, bundle, ocrStatus = "completed", asrEngine = "transcript" }) {
  const ocr = formatSegmentsForPrompt(ocrSegments, MAX_OCR_PROMPT_CHARS);
  const asr = formatSegmentsForPrompt(audioSegments, MAX_ASR_PROMPT_CHARS);
  return {
    systemPrompt: buildJudgeSystemPrompt(bundle),
    userPrompt:
      `【画面文字转写 · OCR (${ocrStatus})】\n${ocr.text || "(无可见文字)"}\n\n` +
      `【口播语音转写 · ASR (${asrEngine})】\n${asr.text || "(无口播 / 静音)"}`,
    truncated: ocr.truncated || asr.truncated,
  };
}

/**
 * Audits a script / timed lines without any video file. Same rules, prescan, guards and allowlist as video audits.
 *
 * input: plain text, SRT/VTT text, an array of lines, or { segments|lines|script: [{ startSec, endSec, text, channel }] }.
 * options.judge: optional async ({ systemPrompt, userPrompt }) => model JSON (bring your own LLM);
 * options.withLlm: use the configured text LLM; neither = zero-cost program-only prescan.
 * options.releaseOnce: phrases released for this call only (never written to the allowlist).
 */
export async function auditScript(input, config, bundle, options = {}) {
  const usage = createEmptyUsage();
  const segments = normalizeSegments(input, {
    channel: "audio",
    durationSec: Number(options.durationSec) || 0,
    estimate: true,
    strict: true,
  });
  if (segments.length === 0) throw new Error("台词内容为空，没有可审核的句子。");
  const audioSegments = segments.filter((s) => s.channel === "audio");
  const ocrSegments = segments.filter((s) => s.channel !== "audio").map((s) => ({ ...s, channel: "ocr" }));
  const safePhrases = [
    ...bundle.safePhrases,
    ...(options.releaseOnce || []).filter(Boolean).map((phrase) => ({ phrase, note: "本次放行", scope: "once" })),
  ];

  const channelIssues = [];
  let modelRaw;
  let semantic = "skipped";
  // P1-11 Fix: Never silently call external cloud APIs from native mode when --with-llm is requested.
  if (options.withLlm && !options.judge && config.mode === "native") {
    throw new Error("当前为 native 原生免配模式，不会自动调用外部云端 API。如需启用 --with-llm 语义判罚，请显式指定 --mode lite 或 --mode strict。");
  }
  const judge = options.judge || (options.withLlm ? (req) => callTextLLM(config, req.systemPrompt, req.userPrompt, { onUsage: (e) => recordUsage(usage, e) }) : null);
  if (judge) {
    const req = buildJudgeRequest({ audioSegments, ocrSegments, bundle: { ...bundle, safePhrases } });
    if (req.truncated) channelIssues.push("台词过长，模型未读完全文（程序词库已扫全文）");
    try {
      modelRaw = (await judge(req)) ?? null;
      semantic = "completed";
    } catch (e) {
      semantic = "failed";
      channelIssues.push(`语义判罚失败(${String(e.message || e).slice(0, 80)})`);
    }
  }

  const evaluated = evaluateTranscript({ audioSegments, ocrSegments, modelRaw, bundle, safePhrases });
  const timeline = evaluated.findings;
  const { verdict, rules } = resolveTimelineVerdict(timeline, { channelIssues });
  const summary = summarizeTimeline(timeline);
  const lines = segments.map((s, i) => {
    const textNorm = normalizeText(s.text);
    const lineChannel = s.channel === "audio" ? "audio" : "ocr";
    const own = timeline.filter((f) => {
      if (f.startSec === null) return false;
      if (!f.channels.includes(lineChannel)) return false;
      // P1-03 Fix: Use half-open time overlap so adjacent lines sharing a boundary second don't cross-attribute.
      const fEnd = f.endSec ?? f.startSec;
      const timeOverlaps =
        s.startSec === s.endSec
          ? f.startSec <= s.startSec && fEnd >= s.startSec
          : f.startSec < s.endSec && fEnd > s.startSec;
      if (!timeOverlaps) return false;
      const sameWords = textNorm && (textNorm.includes(normalizeText(f.matched || f.quote)) || normalizeText(f.quote).includes(textNorm));
      return Boolean(sameWords) || (f.startSec === s.startSec && fEnd === s.endSec);
    });
    const active = own.filter((f) => !f.whitelisted);
    return {
      index: i + 1,
      startSec: s.startSec,
      endSec: s.endSec,
      timeSource: s.timeSource,
      channel: s.channel === "audio" ? "audio" : "ocr",
      text: s.text,
      verdict: active.some((f) => f.verdict === "violation") ? "violation" : active.length > 0 ? "gray" : "pass",
      findingIds: own.map((f) => f.id),
    };
  });
  const passNote =
    semantic === "completed" ? "逐句词库扫描与语义判罚均未发现未放行问题" : "逐句词库扫描未命中（未做语义判罚，仅代表无违禁词）";
  return {
    type: "script",
    engineVersion: ENGINE_VERSION,
    file: options.file || "",
    fileName: options.file ? path.basename(options.file) : "",
    verdict,
    rules,
    legalRefs: collectLegalRefs(rules, bundle),
    quote: summary.quote,
    evidence: [summary.evidence || (verdict === "pass" ? passNote : ""), channelIssues.length ? `通道缺口: ${channelIssues.join("; ")}` : ""]
      .filter(Boolean)
      .join(" ｜ "),
    fixHint: verdict === "pass" ? "" : summary.fixHint,
    timeline,
    lines,
    stats: {
      lines: lines.length,
      violation: timeline.filter((f) => !f.whitelisted && f.verdict === "violation").length,
      gray: timeline.filter((f) => !f.whitelisted && f.verdict === "gray").length,
      whitelisted: timeline.filter((f) => f.whitelisted).length,
    },
    channels: { audio: "completed", ocr: ocrSegments.length > 0 ? "completed" : "not_applicable", vision: "not_applicable", semantic },
    channelIssues,
    guardTags: evaluated.guardTags,
    timeEstimated: segments.some((s) => s.timeSource === "estimated"),
    rulesVerifiedAt: bundle.verifiedAt,
    packNames: bundle.packNames,
    disclaimer: bundle.disclaimer,
    metering: {
      ...usage,
      costRmb: calculateCostRmb({
        mode: config.mode === "strict" ? "strict" : "lite",
        llmPromptTokens: usage.llmPromptTokens,
        llmCompletionTokens: usage.llmCompletionTokens,
        pricing: resolvePricing(config),
      }),
    },
  };
}

export async function auditSingleVideo(filePath, config, bundle, options = {}) {
  const absPath = path.resolve(filePath);
  const thumbsDir = options.thumbsDir;

  // 0. Safelist fast-pass (skipped if --ignore-safelist is set)
  if (!options.ignoreSafelist && bundle.safelist.has(absPath)) {
    return {
      file: absPath,
      fileName: path.basename(absPath),
      verdict: "pass",
      rules: ["SAFELIST_CONFIRMED"],
      legalRefs: [],
      quote: "",
      evidence: "已在本地白名单（safelist.txt）中确认合规，零模型调用直接放行",
      fixHint: "",
      ocrText: "",
      asrText: "",
      silentNote: "",
      thumbRel: "",
      timeline: [],
      channelIssues: [],
      channels: { ocr: "skipped_safelist", asr: "skipped_safelist", vision: "skipped_safelist" },
      guardTags: ["文件白名单秒过"],
      metering: {
        durationSec: 0,
        framesCount: 0,
        safelisted: true,
        skippedAsrOrLlm: true,
        ...createEmptyUsage(),
        costRmb: 0,
      },
    };
  }

  const tmpDir = createTempWorkDir("vc-item-");
  const usage = createEmptyUsage();
  const onUsage = (entry) => {
    recordUsage(usage, entry);
    if (typeof options.onUsage === "function") options.onUsage(entry);
  };
  let skippedAsrOrLlm = false;
  try {
    const channelIssues = [];

    // 1. Audio probe & silent finished video check
    const audioInfo = detectAudioVolume(absPath);
    if (audioInfo.status !== "ok") {
      channelIssues.push(`音频探测失败(${audioInfo.error || "ffprobe"})`);
    }
    const finishedHint = config.media.finishedDirHint || "成品";
    const isFinished = absPath.includes(`${path.sep}${finishedHint}${path.sep}`) || Boolean(options.markSilent);
    const silentCheck =
      audioInfo.status === "ok"
        ? checkSilentFinishedVideo(audioInfo, isFinished, config.media)
        : { flagged: false, note: "" };

    // 2. Dense frame sampling (default 4fps, packed into 4x4 sheets of 4 seconds)
    const { duration, frames, sheets, sampling, expectedFrames, complete } = extractSampledFrames(absPath, tmpDir, config.media, { prefix: "f_" });
    if (frames.length === 0) {
      throw new Error("抽帧失败（视频文件可能已损坏或编码不受支持）");
    }
    if (!complete) {
      channelIssues.push(`抽帧不完整(应抽约 ${expectedFrames} 帧，实得 ${frames.length} 帧)`);
    }
    const totalFramesCount = frames.length;
    const images = sheets.length > 0 ? sheets : frames.map((f) => ({ path: f.path, times: [f.timeSec] }));

    let thumbRel = "";
    if (thumbsDir) {
      fs.mkdirSync(thumbsDir, { recursive: true });
      const midFrame = frames[Math.floor(frames.length / 2)] || frames[0];
      const safeName = `${path.basename(absPath, path.extname(absPath)).replace(/[^\w\u4e00-\u9fa5-]/g, "_")}_${Date.now()}.jpg`;
      const dstThumb = path.join(thumbsDir, safeName);
      fs.copyFileSync(midFrame.path, dstThumb);
      thumbRel = `thumbs/${safeName}`;
    }

    // 3. Pass 1A: Blind OCR over every sampled frame (failures and partial reads NEVER become a clean pass)
    let ocrSegments = [];
    let ocrStatus = "disabled";
    if (config.providers.vision?.enabled === false || options.noVisionOcr) {
      channelIssues.push("画面OCR通道未启用");
    } else {
      const ocr = await runVisionBatches(config, images, BLIND_OCR_PROMPT, parseOcrBatch, onUsage);
      ocrSegments = mergeRepeatedSegments(ocr.items);
      ocrStatus = ocr.status === "completed" && ocrSegments.length === 0 ? "confirmed_empty" : ocr.status;
      if (ocr.failed > 0) channelIssues.push(`画面OCR失败 ${ocr.failed}/${ocr.total} 批(${ocr.lastError})`);
    }

    // 4. Pass 1B: ASR voiceover transcription (explicit status tracking)
    let audioSegments = [];
    let asrStatus = "confirmed_empty";
    let asrEngine = "silent";
    if (audioInfo.status !== "ok") {
      asrStatus = "failed";
    } else if (audioInfo.noAudio || audioInfo.meanDb < (config.media.silenceMeanDb ?? -55)) {
      asrStatus = "confirmed_empty";
      asrEngine = audioInfo.noAudio ? "no_audio" : "silent";
      skippedAsrOrLlm = true;
    } else {
      const wavPath = extractAudioWav(absPath, tmpDir);
      const asrRes = await transcribeAudio(config, wavPath);
      audioSegments =
        asrRes.segments?.length > 0
          ? asrRes.segments
          : normalizeSegments(asrRes.text || "", { channel: "audio", durationSec: duration, estimate: true });
      asrEngine = asrRes.engine || "unknown";
      if (asrEngine === "cloud-asr" && Number.isFinite(duration) && duration > 0) {
        usage.asrDurationSec += Number(duration);
        if (typeof options.onAsrSeconds === "function") options.onAsrSeconds(Number(duration));
      }
      if (asrRes.status === "ok") {
        asrStatus = audioSegments.length > 0 ? "completed" : "confirmed_empty";
      } else {
        asrStatus = asrRes.status || "failed";
        channelIssues.push(`口播ASR未完成(${asrRes.error || asrRes.status})`);
      }
    }

    // 5. Pass 2: Blind Text Judge (never sees pixels!). The program prescan in step 6 runs regardless of its answer.
    let modelRaw;
    if (ocrSegments.length > 0 || audioSegments.length > 0) {
      const req = buildJudgeRequest({ audioSegments, ocrSegments, bundle, ocrStatus, asrEngine });
      if (req.truncated) channelIssues.push("转写过长，模型未读完全文（程序词库已扫全文）");
      try {
        modelRaw = (await callTextLLM(config, req.systemPrompt, req.userPrompt, { onUsage })) ?? null;
      } catch (e) {
        channelIssues.push(`文本判罚失败(${String(e.message || e).slice(0, 80)})`);
      }
    } else {
      skippedAsrOrLlm = true;
    }

    // 6. Deterministic forbidden-word prescan + guarded model findings, merged per sentence
    const evaluated = evaluateTranscript({ audioSegments, ocrSegments, modelRaw, bundle });

    // 7. Pass 3: Visual red-line check over every sampled frame (on by default; skipping it caps the verdict at gray)
    let visStatus = "skipped";
    let visFindings = [];
    if (options.withVision === false) {
      channelIssues.push("已跳过画面红线审核");
    } else if (config.providers.vision?.enabled === false) {
      visStatus = "disabled";
      channelIssues.push("视觉模型已禁用，画面红线未审核");
    } else {
      const vis = await runVisionBatches(config, images, buildVisionRedlinePrompt(bundle), parseVisualBatch(bundle), onUsage);
      visStatus = vis.status;
      visFindings = vis.items;
      if (vis.failed > 0) channelIssues.push(`画面红线检查失败 ${vis.failed}/${vis.total} 批(${vis.lastError})`);
    }

    const visualStatus =
      complete && visStatus === "completed" && ["completed", "confirmed_empty"].includes(ocrStatus) ? "completed" : "incomplete";
    const timeline = mergeFindings(evaluated.findings, visFindings);
    const { verdict: finalVerdict, rules: finalRules } = resolveTimelineVerdict(timeline, {
      channelIssues,
      hasVisualTrack: true,
      visualStatus,
      noText: evaluated.noText,
    });
    const summary = summarizeTimeline(timeline);
    const legalRefs = collectLegalRefs(finalRules, bundle);

    const evParts = [
      summary.evidence || (evaluated.noText ? "无有效字幕与口播" : "字幕与口播逐句未发现未放行问题"),
      channelIssues.length ? `通道缺口: ${channelIssues.join("; ")}` : "",
      evaluated.noiseDropped ? `丢噪:${evaluated.noiseDropped}` : "",
      silentCheck.flagged ? silentCheck.note : "",
    ].filter(Boolean);

    const pricing = resolvePricing(config);
    const itemCostRmb = calculateCostRmb({
      mode: config.mode,
      llmPromptTokens: usage.llmPromptTokens,
      llmCompletionTokens: usage.llmCompletionTokens,
      visionPromptTokens: usage.visionPromptTokens,
      visionCompletionTokens: usage.visionCompletionTokens,
      asrDurationSec: usage.asrDurationSec,
      pricing,
    });

    return {
      file: absPath,
      fileName: path.basename(absPath),
      verdict: finalVerdict,
      rules: finalRules,
      legalRefs,
      quote: summary.quote,
      evidence: evParts.join(" ｜ ").slice(0, 400),
      fixHint: finalVerdict === "pass" ? "" : summary.fixHint,
      timeline,
      channelIssues,
      visualReview: { status: visualStatus, sampling: sampling.label, frames: frames.length, expectedFrames, sheets: sheets.length },
      ocrText: evaluated.ocrText.slice(0, 500),
      asrText: evaluated.asrText.slice(0, 500),
      silentNote: silentCheck.flagged ? silentCheck.note : "",
      thumbRel,
      samplingNote: `抽样 ${frames.length} 帧${sampling.mode === "fps" ? `（${sampling.fps} 帧/秒）` : ""} / 时长 ${Number(duration).toFixed(1)}s`,
      channels: { ocr: ocrStatus, asr: asrStatus, vision: visStatus },
      guardTags: evaluated.guardTags,
      metering: {
        durationSec: +Number(duration || 0).toFixed(1),
        framesCount: totalFramesCount,
        safelisted: false,
        skippedAsrOrLlm,
        ...usage,
        costRmb: itemCostRmb,
      },
    };
  } finally {
    cleanupDir(tmpDir);
  }
}

export async function runBatchAudit(files, config, bundle, options = {}) {
  const outputDir = path.resolve(options.outputDir || config.outputDir || "./output");
  const ledgerPath = path.join(outputDir, "audit-ledger.tsv");
  const queuePath = path.join(outputDir, "review-queue.json");
  const withVision = options.withVision !== false;
  const auditProfile = buildAuditProfile(config, bundle);
  const thumbsDir = path.join(outputDir, "thumbs");

  fs.mkdirSync(outputDir, { recursive: true });
  ensureLedgerHeader(ledgerPath);

  // Load existing queue so resume runs NEVER erase prior pending review items
  const existingMap = new Map();
  if (fs.existsSync(queuePath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(queuePath, "utf8"));
      for (const it of prev.items || []) {
        if (it && it.file) existingMap.set(path.resolve(it.file), it);
      }
    } catch {}
  }

  const results = [];
  const stats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0, duplicate: 0 };
  const startedAtMs = Date.now();
  const planEstSeconds = Number(options.plan?.estSeconds || 0);
  const pricing = resolvePricing(config);
  const fpIndex = loadFingerprintIndex(outputDir);
  const batchUsage = createEmptyUsage();
  let totalDurationSec = 0;
  let totalFrames = 0;
  let safelistHits = 0;
  let skippedAsrOrLlmCount = 0;

  function buildBatchMetering(finalElapsedMs = null) {
    const costRmb = calculateCostRmb({
      mode: config.mode,
      llmPromptTokens: batchUsage.llmPromptTokens,
      llmCompletionTokens: batchUsage.llmCompletionTokens,
      visionPromptTokens: batchUsage.visionPromptTokens,
      visionCompletionTokens: batchUsage.visionCompletionTokens,
      asrDurationSec: batchUsage.asrDurationSec,
      pricing,
    });
    const timing =
      finalElapsedMs !== null
        ? compareElapsedTime({
            estSeconds: planEstSeconds,
            actualSeconds: finalElapsedMs / 1000,
            context: {
              mode: config.mode,
              count: files.length,
              safelistHits,
              skippedAsrOrLlm: skippedAsrOrLlmCount,
              errorCount: stats.error,
              withVision,
              avgDurationSec: files.length > 0 ? totalDurationSec / files.length : 0,
              unprobedCount: Number(options.plan?.unprobedCount || 0),
            },
          })
        : null;
    return {
      mode: config.mode,
      count: files.length,
      totalDurationSec: +totalDurationSec.toFixed(1),
      totalFrames,
      ...batchUsage,
      costRmb,
      timing,
    };
  }

  function persistQueue(finalMetering = null) {
    const mergedItems = [...existingMap.values()];
    const mergedStats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0, duplicate: 0 };
    for (const it of mergedItems) {
      if (it.verdict in mergedStats) mergedStats[it.verdict]++;
      if (it.silentNote) mergedStats.silent++;
      if (it.duplicateInfo?.isDuplicate) mergedStats.duplicate++;
    }
    const queuePayload = {
      generatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
      rulesVerifiedAt: bundle.verifiedAt,
      packNames: bundle.packNames,
      disclaimer: bundle.disclaimer,
      stats: mergedStats,
      metering: finalMetering || buildBatchMetering(null),
      items: mergedItems,
    };
    const tmpQueue = `${queuePath}.tmp`;
    fs.writeFileSync(tmpQueue, JSON.stringify(queuePayload, null, 2), "utf8");
    fs.renameSync(tmpQueue, queuePath);
    return queuePayload;
  }

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const absFile = path.resolve(file);
    if (options.onProgress) {
      options.onProgress({ index: i + 1, total: files.length, file, stage: "start" });
    }
    try {
      const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
      const dupCheck = checkDuplicateFile(absFile, fpIndex, {
        timestamp: ts,
        reusedHistory: !options.force,
        rulesVerifiedAt: bundle.verifiedAt,
        withVision,
        auditProfile,
        ignoreSafelist: Boolean(options.ignoreSafelist),
      });

      if (dupCheck.isDuplicate && dupCheck.canReuse && !options.force) {
        const orig = dupCheck.original;
        const reusedVerdict = orig.latestVerdict || orig.firstVerdict || "gray";
        const reusedRules = Array.isArray(orig.latestRules) ? orig.latestRules : orig.firstRules || [];
        const reusedEvidence = orig.latestEvidence || orig.firstEvidence || "";
        const dupItem = {
          file: absFile,
          fileName: path.basename(absFile),
          verdict: reusedVerdict,
          rules: [...new Set([...reusedRules, "DUPLICATE_UPLOAD"])],
          legalRefs: [],
          quote: "",
          evidence: `🔁 重复上传（第 ${dupCheck.duplicateCount} 次，SHA-256 ${dupCheck.shortHash} 与首审「${orig.firstFileName}」比特级一致，已零费用复用最新结论） ｜ ${reusedEvidence}`.slice(0, 400),
          fixHint: "该视频与往期已审素材完全一致，请核对是否重复上传。",
          ocrText: "",
          asrText: "",
          silentNote: "",
          thumbRel: "",
          samplingNote: `SHA-256: ${dupCheck.shortHash} ｜ 大小: ${dupCheck.sizeBytes} 字节 ｜ 零费用复用`,
          timeline: Array.isArray(orig.latestTimeline) ? orig.latestTimeline : [],
          channelIssues: [],
          channels: { ocr: "skipped_duplicate", asr: "skipped_duplicate", vision: "skipped_duplicate" },
          guardTags: [`重复上传第${dupCheck.duplicateCount}次`],
          sha256: dupCheck.sha256,
          sizeBytes: dupCheck.sizeBytes,
          duplicateInfo: {
            isDuplicate: true,
            duplicateCount: dupCheck.duplicateCount,
            samePath: dupCheck.samePath,
            sha256: dupCheck.sha256,
            shortHash: dupCheck.shortHash,
            sizeBytes: dupCheck.sizeBytes,
            firstFile: orig.firstFile,
            firstFileName: orig.firstFileName,
            firstSeenAt: orig.firstSeenAt,
            firstVerdict: orig.firstVerdict,
            firstRules: orig.firstRules || [],
            proofText: dupCheck.proofText,
            shareProofText: dupCheck.shareProofText,
          },
          metering: {
            durationSec: 0,
            framesCount: 0,
            safelisted: false,
            skippedAsrOrLlm: true,
            ...createEmptyUsage(),
            costRmb: 0,
          },
        };
        recordAuditFingerprint(fpIndex, {
          file: absFile,
          sha256: dupCheck.sha256,
          sizeBytes: dupCheck.sizeBytes,
          verdict: dupItem.verdict,
          rules: dupItem.rules,
          evidence: dupItem.evidence,
          timestamp: ts,
          type: "duplicate_reused",
          updateLatest: false,
        });
        saveFingerprintIndex(outputDir, fpIndex);

        results.push(dupItem);
        stats[dupItem.verdict] = (stats[dupItem.verdict] || 0) + 1;
        stats.duplicate++;
        skippedAsrOrLlmCount++;

        fs.appendFileSync(
          ledgerPath,
          [
            ts,
            verdictToZh(dupItem.verdict),
            sanitizeTsvCell(dupItem.rules.join(",")),
            sanitizeTsvCell(dupItem.evidence),
            sanitizeTsvCell(dupItem.file),
            sanitizeTsvCell(`重复上传#${dupCheck.duplicateCount} SHA256:${dupCheck.shortHash} 原件:${orig.firstFileName}`),
          ].join("\t") + "\n",
          "utf8"
        );
        existingMap.set(absFile, { id: `item_${Date.now()}_${i + 1}`, ...dupItem });
        persistQueue();

        if (options.onProgress) {
          options.onProgress({ index: i + 1, total: files.length, file, stage: "done", result: dupItem });
        }
        continue;
      }

      const r = await auditSingleVideo(file, config, bundle, {
        thumbsDir,
        withVision,
        markSilent: options.markSilent,
        ignoreSafelist: options.ignoreSafelist,
        onUsage: (entry) => recordUsage(batchUsage, entry),
        onAsrSeconds: (sec) => { batchUsage.asrDurationSec += sec; },
      });
      r.sha256 = dupCheck.sha256;
      r.sizeBytes = dupCheck.sizeBytes;
      if (dupCheck.isDuplicate) {
        const orig = dupCheck.original;
        r.duplicateInfo = {
          isDuplicate: true,
          duplicateCount: dupCheck.duplicateCount,
          samePath: dupCheck.samePath,
          sha256: dupCheck.sha256,
          shortHash: dupCheck.shortHash,
          sizeBytes: dupCheck.sizeBytes,
          firstFile: orig.firstFile,
          firstFileName: orig.firstFileName,
          firstSeenAt: orig.firstSeenAt,
          firstVerdict: orig.firstVerdict,
          firstRules: orig.firstRules || [],
          proofText: dupCheck.proofText,
          shareProofText: dupCheck.shareProofText,
        };
        if (!r.rules.includes("DUPLICATE_UPLOAD")) r.rules.push("DUPLICATE_UPLOAD");
        stats.duplicate++;
      }

      recordAuditFingerprint(fpIndex, {
        file: absFile,
        sha256: dupCheck.sha256,
        sizeBytes: dupCheck.sizeBytes,
        verdict: r.verdict,
        rules: r.rules,
        evidence: r.evidence,
        rulesVerifiedAt: bundle.verifiedAt,
        withVision: withVision && r.channels?.vision === "completed",
        // An audit with gaps must be repeated next time instead of being reused as a final answer
        auditProfile: r.channelIssues?.length > 0 ? "incomplete" : auditProfile,
        timeline: r.timeline || [],
        timestamp: ts,
        type: dupCheck.isDuplicate ? "duplicate_reaudited" : "initial",
      });
      saveFingerprintIndex(outputDir, fpIndex);

      results.push(r);
      stats[r.verdict] = (stats[r.verdict] || 0) + 1;
      if (r.silentNote) stats.silent++;
      if (r.metering) {
        totalDurationSec += Number(r.metering.durationSec || 0);
        totalFrames += Number(r.metering.framesCount || 0);
        if (r.metering.safelisted) safelistHits++;
        if (r.metering.skippedAsrOrLlm) skippedAsrOrLlmCount++;
      }

      fs.appendFileSync(
        ledgerPath,
        [
          ts,
          verdictToZh(r.verdict),
          sanitizeTsvCell(r.rules.join(",")),
          sanitizeTsvCell(r.evidence),
          sanitizeTsvCell(r.file),
          sanitizeTsvCell(
            dupCheck.isDuplicate
              ? `重审#${dupCheck.duplicateCount} SHA256:${dupCheck.shortHash}`
              : `SHA256:${dupCheck.shortHash}`
          ),
        ].join("\t") + "\n",
        "utf8"
      );

      existingMap.set(path.resolve(r.file), { id: `item_${Date.now()}_${i + 1}`, ...r });
      persistQueue();

      if (options.onProgress) {
        options.onProgress({ index: i + 1, total: files.length, file, stage: "done", result: r });
      }
    } catch (e) {
      stats.error++;
      const errItem = {
        file: path.resolve(file),
        fileName: path.basename(file),
        verdict: "error",
        rules: ["AUDIT_ERROR"],
        legalRefs: [],
        quote: "",
        evidence: String(e.message || e).slice(0, 200),
        fixHint: "请检查视频文件是否损坏、ffmpeg 是否可用、以及 API Key / Ollama 是否就绪。",
        ocrText: "",
        asrText: "",
        silentNote: "",
        thumbRel: "",
        timeline: [],
        channelIssues: [],
        channels: { ocr: "error", asr: "error", vision: "error" },
        guardTags: [],
      };
      results.push(errItem);
      existingMap.set(path.resolve(file), { id: `item_${Date.now()}_${i + 1}`, ...errItem });
      persistQueue();

      if (options.onProgress) {
        options.onProgress({ index: i + 1, total: files.length, file, stage: "error", result: errItem });
      }
    }
  }

  const finalMetering = buildBatchMetering(Date.now() - startedAtMs);
  const finalQueue = persistQueue(finalMetering);
  return {
    outputDir,
    ledgerPath,
    queuePath,
    stats,
    results,
    allItems: finalQueue.items,
    allStats: finalQueue.stats,
    metering: finalMetering,
  };
}
