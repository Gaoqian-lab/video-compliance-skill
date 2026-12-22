import fs from "node:fs";
import path from "node:path";
import {
  checkDuplicateFile,
  loadFingerprintIndex,
  recordAuditFingerprint,
  saveFingerprintIndex,
} from "./fingerprint.mjs";
import {
  applyMechanicalGuards,
  checkSilentFinishedVideo,
  mergeChannelVerdicts,
} from "./guards.mjs";
import {
  cleanupDir,
  createTempWorkDir,
  detectAudioVolume,
  extractAudioWav,
  extractKeyframes,
} from "./media.mjs";
import {
  calculateCostRmb,
  compareElapsedTime,
  createEmptyUsage,
  estimateBatchPlan,
  recordUsage,
  resolvePricing,
} from "./metering.mjs";
import { callTextLLM, callVisionModel, transcribeAudio } from "./providers/index.mjs";

const BLIND_OCR_PROMPT = [
  "你是纯 OCR 字幕转写工具。请逐字转写这组视频画面中的【所有可见文字】（重点是烧录字幕、贴纸、价格标语）。",
  "硬性要求：",
  "- 只输出你真正看清的字；看不清的字符一律写成 [模糊]，禁止猜测、禁止补全。",
  "- 不要评价、不要判断合规与否、不要联想。",
  '- 严格输出 JSON：{"text":"逐字转写结果，每处文字换行","any_text":true}',
].join("\n");

function buildVisionRedlinePrompt(bundle) {
  const visRules = bundle.rules.filter((r) => Array.isArray(r.channel) && r.channel.includes("vision"));
  const lines = visRules.map((r) => `- ${r.id} ${r.name}：${r.description}`).join("\n");
  return (
    "你是短视频画面红线审核员，只判断【纯画面类】违规元素（不要评价文字）：\n" +
    lines +
    "\n若画面仅为正常商品展示、手部演示、包装、居家日常场景，一律判 pass。\n" +
    '- 严格输出 JSON：{"verdict":"pass|violation|gray","rules":[],"evidence":"30字以内说明"}'
  );
}

function buildJudgeSystemPrompt(bundle) {
  const ruleLines = bundle.rules
    .map((r) => `- ${r.id} ${r.name}（${r.severity}）：${r.description}｜依据：${r.legalRef}`)
    .join("\n");

  const safeLines =
    bundle.safePhrases.length > 0
      ? "\n\n【用户已验证安全话术白名单（以下表述不得判违规或标灰）】\n" +
        bundle.safePhrases.map((p) => `- ${p.phrase}（${p.note || "已确认合规"}）`).join("\n")
      : "";

  return (
    "你是严谨的电商短视频合规审核员。你只看到【画面文字转写】与【口播语音转写】，看不到画面。\n" +
    "请【仅依据这两份转写文本】对照下方规则清单进行判定。\n\n" +
    "【规则清单】\n" +
    ruleLines +
    safeLines +
    "\n\n【硬性要求】\n" +
    "1. 转写文本中未出现的字句，一律不得作为违规依据，禁止脑补。\n" +
    "2. 判 violation 必须提供 quote 字段，且 quote 必须逐字出自转写文本；给不出逐字原文就判 gray。\n" +
    "3. 转写为空、或只有零星噪声/正常商品包装参数且未命中规则时，必须判 pass。\n" +
    "4. evidence 控制在 60 字以内；fix_hint 给出一句话实操修改建议（pass 时留空）。\n" +
    '5. 严格输出 JSON：{"verdict":"pass|violation|gray","rules":["R3"],"quote":"逐字原文","evidence":"判定说明","fix_hint":"一句修改建议"}'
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
  let totalFramesCount = 0;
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

    // 2. Keyframe extraction
    const { duration, frames } = extractKeyframes(absPath, tmpDir, {
      count: config.media.frames || 6,
      width: config.media.frameWidth || 1280,
      sharpen: true,
      prefix: "ocr_",
    });
    if (frames.length === 0) {
      throw new Error("抽帧失败（视频文件可能已损坏或编码不受支持）");
    }
    totalFramesCount += frames.length;

    let thumbRel = "";
    if (thumbsDir) {
      fs.mkdirSync(thumbsDir, { recursive: true });
      const midFrame = frames[Math.floor(frames.length / 2)] || frames[0];
      const safeName = `${path.basename(absPath, path.extname(absPath)).replace(/[^\w\u4e00-\u9fa5-]/g, "_")}_${Date.now()}.jpg`;
      const dstThumb = path.join(thumbsDir, safeName);
      fs.copyFileSync(midFrame.path, dstThumb);
      thumbRel = `thumbs/${safeName}`;
    }

    // 3. Pass 1A: Blind OCR (explicit status tracking so failures NEVER become clean pass)
    let ocrText = "";
    let ocrStatus = "disabled";
    if (config.providers.vision?.enabled === false || options.noVisionOcr) {
      ocrStatus = "disabled";
      channelIssues.push("画面OCR通道未启用");
    } else {
      try {
        const ocrRes = await callVisionModel(
          config,
          BLIND_OCR_PROMPT,
          frames.map((f) => f.path),
          { onUsage }
        );
        ocrText = String(ocrRes?.text || "").trim();
        ocrStatus = ocrText ? "completed" : "confirmed_empty";
      } catch (e) {
        ocrStatus = "failed";
        channelIssues.push(`画面OCR失败(${String(e.message || e).slice(0, 80)})`);
      }
    }

    // 4. Pass 1B: ASR voiceover transcription (explicit status tracking)
    let asrText = "";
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
      asrText = asrRes.text || "";
      asrEngine = asrRes.engine || "unknown";
      if (asrEngine === "cloud-asr" && Number.isFinite(duration) && duration > 0) {
        usage.asrDurationSec += Number(duration);
        if (typeof options.onAsrSeconds === "function") options.onAsrSeconds(Number(duration));
      }
      if (asrRes.status === "ok") {
        asrStatus = asrText ? "completed" : "confirmed_empty";
      } else {
        asrStatus = asrRes.status || "failed";
        channelIssues.push(`口播ASR未完成(${asrRes.error || asrRes.status})`);
      }
    }

    // 5. Pass 2: Blind Text Judge (never sees pixels!)
    const systemPrompt = buildJudgeSystemPrompt(bundle);
    const userPrompt =
      `【画面文字转写 · OCR (${ocrStatus})】\n${ocrText || "(无可见文字)"}\n\n` +
      `【口播语音转写 · ASR (${asrEngine})】\n${asrText || "(无口播 / 静音)"}`;

    let rawJudge = { verdict: "gray", rules: [], quote: "", evidence: "文本判罚未返回有效 JSON" };
    if (ocrText || asrText) {
      rawJudge = await callTextLLM(config, systemPrompt, userPrompt, { onUsage });
    } else if (channelIssues.length === 0) {
      skippedAsrOrLlm = true;
      rawJudge = { verdict: "pass", rules: ["NO_SUBTITLE"], quote: "", evidence: "确认无字幕且无口播" };
    } else {
      skippedAsrOrLlm = true;
      rawJudge = { verdict: "gray", rules: ["CHANNEL_INCOMPLETE"], quote: "", evidence: "部分检测通道未完成，不能直接判通过" };
    }

    // 6. Code-level mechanical guards
    const guarded = applyMechanicalGuards({
      rawJudge,
      ocrText,
      asrText,
      keywordsByRule: bundle.keywordsByRule,
      safeLabelPatterns: bundle.safeLabelPatterns,
      safePhrases: bundle.safePhrases,
    });

    // Enforce configured rule severity (e.g. gray-only rules like P_DRAMA cannot escalate to violation alone)
    if (guarded.verdict === "violation") {
      const knownRules = guarded.rules.map((id) => bundle.rulesById[id]).filter(Boolean);
      if (knownRules.length > 0 && knownRules.every((r) => r.severity === "gray")) {
        guarded.verdict = "gray";
      }
    }

    // 7. Pass 3 (Optional): Visual red-line check
    const wantVision = Boolean(options.withVision);
    let visVerdict = "pass";
    let visRules = [];
    let visEv = "";
    let visStatus = "disabled";
    if (wantVision) {
      if (config.providers.vision?.enabled === false) {
        visStatus = "disabled";
        visVerdict = "gray";
        visRules = ["VIS_DISABLED"];
        channelIssues.push("已请求 --with-vision 但视觉模型已禁用");
      } else {
        try {
          const { frames: visFrames } = extractKeyframes(absPath, tmpDir, {
            count: Math.min(4, config.media.frames || 4),
            width: config.media.visionFrameWidth || 720,
            sharpen: false,
            prefix: "vis_",
          });
          totalFramesCount += visFrames.length;
          const vj = await callVisionModel(
            config,
            buildVisionRedlinePrompt(bundle),
            visFrames.map((f) => f.path),
            { onUsage }
          );
          visVerdict = String(vj?.verdict || "gray").toLowerCase();
          visRules = Array.isArray(vj?.rules) ? vj.rules : [];
          visEv = String(vj?.evidence || "").slice(0, 100);
          visStatus = "completed";
        } catch (e) {
          visStatus = "failed";
          visVerdict = "gray";
          visRules = ["VIS_ERROR"];
          visEv = String(e.message || e).slice(0, 80);
          channelIssues.push(`画面红线检查失败(${visEv})`);
        }
      }
    }

    const merged = mergeChannelVerdicts(guarded.verdict, visVerdict, wantVision);
    let finalVerdict = merged.verdict;
    const finalRules = [...new Set([...guarded.rules, ...(merged.visionTag ? visRules.concat(merged.visionTag) : [])])];

    // P0-1 Fix: NEVER issue a clean "pass" if any required channel failed or was unconfigured
    if (finalVerdict === "pass" && channelIssues.length > 0) {
      finalVerdict = "gray";
      if (!finalRules.includes("CHANNEL_INCOMPLETE")) finalRules.push("CHANNEL_INCOMPLETE");
    }

    const legalRefs = [...new Set(finalRules.map((id) => bundle.rulesById[id]?.legalRef).filter(Boolean))];
    let fixHint = guarded.fixHint;
    if (!fixHint && finalVerdict !== "pass") {
      const matchedRule = bundle.rules.find((r) => finalRules.includes(r.id));
      if (matchedRule?.fixHint) fixHint = matchedRule.fixHint;
    }

    const evParts = [
      guarded.evidence,
      guarded.quote ? `引用: 「${guarded.quote}」` : "",
      visEv ? `画面: ${visEv}` : "",
      channelIssues.length ? `通道缺口: ${channelIssues.join("; ")}` : "",
      guarded.noiseDropped ? `丢噪:${guarded.noiseDropped}` : "",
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
      quote: guarded.quote,
      evidence: evParts.join(" ｜ ").slice(0, 400),
      fixHint,
      ocrText: ocrText.slice(0, 500),
      asrText: asrText.slice(0, 500),
      silentNote: silentCheck.flagged ? silentCheck.note : "",
      thumbRel,
      samplingNote: `抽样 ${frames.length} 帧 / 时长 ${Number(duration).toFixed(1)}s`,
      channels: { ocr: ocrStatus, asr: asrStatus, vision: visStatus },
      guardTags: guarded.guardTags,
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
              withVision: Boolean(options.withVision),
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
        withVision: Boolean(options.withVision),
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
        withVision: options.withVision,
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
        withVision: Boolean(options.withVision) && r.channels?.vision === "completed",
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
