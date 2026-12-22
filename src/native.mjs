import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureLedgerHeader, verdictToZh } from "./engine.mjs";
import { applyMechanicalGuards, checkSilentFinishedVideo, mergeChannelVerdicts } from "./guards.mjs";
import { detectAudioVolume, extractAudioWav, extractKeyframes } from "./media.mjs";
import { hasLocalWhisper, transcribeAudio } from "./providers/index.mjs";
import { generateStaticHtmlReport } from "./report-html.mjs";

function sanitizeTsvCell(v) {
  return String(v || "").replace(/[\t\r\n]+/g, " ").trim();
}

/**
 * Phase 1 of Native Mode (Zero API Key):
 * Extracts keyframes + detects silent finished clips + optional local whisper-cli ASR.
 */
export async function prepareNativeBatch(files, config, bundle, options = {}) {
  const outputDir = path.resolve(options.outputDir || config.outputDir || "./output");
  const framesRoot = path.join(outputDir, "native-frames");
  const thumbsDir = path.join(outputDir, "thumbs");
  fs.mkdirSync(framesRoot, { recursive: true });
  fs.mkdirSync(thumbsDir, { recursive: true });

  const batchId = `batch_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const localWhisperReady = hasLocalWhisper(config.providers?.asr);
  const items = [];

  for (let i = 0; i < files.length; i++) {
    const absPath = path.resolve(files[i]);
    const baseStem = path.basename(absPath, path.extname(absPath)).replace(/[^\w\u4e00-\u9fa5-]/g, "_");
    const itemId = `native_${i + 1}_${baseStem}`;

    if (!options.ignoreSafelist && bundle.safelist.has(absPath)) {
      items.push({
        id: itemId,
        file: absPath,
        fileName: path.basename(absPath),
        safelisted: true,
        frameStatus: "skipped_safelist",
        frames: [],
        thumbRel: "",
        audioStatus: "skipped_safelist",
        silentNote: "",
        asrStatus: "skipped_safelist",
        asrText: "",
        duration: 0,
      });
      continue;
    }

    const itemDir = path.join(framesRoot, itemId);
    const audioInfo = detectAudioVolume(absPath);
    const finishedHint = config.media.finishedDirHint || "成品";
    const isFinished = absPath.includes(`${path.sep}${finishedHint}${path.sep}`) || Boolean(options.markSilent);
    const silentCheck =
      audioInfo.status === "ok"
        ? checkSilentFinishedVideo(audioInfo, isFinished, config.media)
        : { flagged: false, note: "" };

    const { duration, frames } = extractKeyframes(absPath, itemDir, {
      count: config.media.frames || 6,
      width: config.media.frameWidth || 1280,
      sharpen: true,
      prefix: "f_",
    });
    const frameStatus = frames.length > 0 ? "ok" : "failed";

    let thumbRel = "";
    if (frames.length > 0) {
      const mid = frames[Math.floor(frames.length / 2)] || frames[0];
      const thumbName = `${itemId}.jpg`;
      fs.copyFileSync(mid.path, path.join(thumbsDir, thumbName));
      thumbRel = `thumbs/${thumbName}`;
    }

    // P0-1 Fix: Preserve audio probe failures instead of collapsing into confirmed_empty
    let asrText = "";
    let asrStatus = "failed";
    if (audioInfo.status !== "ok") {
      asrStatus = "probe_failed";
    } else if (audioInfo.noAudio || (typeof audioInfo.meanDb === "number" && audioInfo.meanDb < (config.media.silenceMeanDb ?? -55))) {
      asrStatus = "confirmed_empty";
    } else if (localWhisperReady) {
      const wavPath = extractAudioWav(absPath, itemDir);
      if (wavPath) {
        const res = await transcribeAudio({ ...config, mode: "strict" }, wavPath);
        if (res.status === "ok") {
          asrText = res.text || "";
          asrStatus = asrText ? "completed" : "confirmed_empty";
        } else {
          asrStatus = "failed";
        }
      } else {
        asrStatus = "failed";
      }
    } else {
      asrStatus = "pending_agent";
    }

    items.push({
      id: itemId,
      file: absPath,
      fileName: path.basename(absPath),
      safelisted: false,
      duration: Number(duration.toFixed(1)),
      frameStatus,
      frames: frames.map((f) => f.path),
      thumbRel,
      audioStatus: audioInfo.status,
      silentNote: silentCheck.flagged ? silentCheck.note : "",
      asrStatus,
      asrText,
    });
  }

  const manifestPath = path.join(outputDir, "native-prepare.json");
  const payload = {
    mode: "native",
    batchId,
    generatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    rulesVerifiedAt: bundle.verifiedAt,
    packNames: bundle.packNames,
    disclaimer: bundle.disclaimer,
    rulesSummary: bundle.rules.map((r) => ({
      id: r.id,
      name: r.name,
      severity: r.severity,
      description: r.description,
      legalRef: r.legalRef,
    })),
    safePhrases: bundle.safePhrases.map((p) => p.phrase),
    items,
  };
  const tmpManifest = `${manifestPath}.tmp`;
  fs.writeFileSync(tmpManifest, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmpManifest, manifestPath);
  return { outputDir, manifestPath, batchId, items };
}

/**
 * Phase 2 of Native Mode:
 * Strictly binds each judgment to a prepared manifest item, enforces channel completeness
 * and all 6 mechanical code guards, and atomically commits ledger + queue + HTML report.
 */
export function finalizeNativeBatch(judgmentsInput, config, bundle, options = {}) {
  const outputDir = path.resolve(options.outputDir || config.outputDir || "./output");
  const ledgerPath = path.join(outputDir, "audit-ledger.tsv");
  const queuePath = path.join(outputDir, "review-queue.json");
  const manifestPath = path.join(outputDir, "native-prepare.json");

  // P0-2 Fix: Require a valid prepared manifest before accepting any judgments
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`未找到预处理清单 ${manifestPath}，请先执行 prepare 生成待审清单再运行 finalize。`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest || !Array.isArray(manifest.items)) {
    throw new Error(`预处理清单格式无效: ${manifestPath}`);
  }
  if (judgmentsInput?.batchId && manifest.batchId && judgmentsInput.batchId !== manifest.batchId) {
    throw new Error(`batchId 不匹配: 清单为 ${manifest.batchId}，提交为 ${judgmentsInput.batchId}`);
  }

  const prepById = new Map();
  const prepByFile = new Map();
  for (const it of manifest.items) {
    if (it.id) prepById.set(it.id, it);
    if (it.file) prepByFile.set(path.resolve(it.file), it);
  }

  const rawItems = Array.isArray(judgmentsInput) ? judgmentsInput : judgmentsInput?.items || [];
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error("判罚 JSON 中未包含任何 items 条目。");
  }

  // Validate ALL bindings before touching disk (reject unknown IDs, ID/path mismatches, duplicates)
  const boundPairs = [];
  const seenManifestIds = new Set();
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i] || {};
    const byId = raw.id ? prepById.get(raw.id) : null;
    const byFile = raw.file ? prepByFile.get(path.resolve(raw.file)) : null;
    if (byId && byFile && byId.id !== byFile.id) {
      throw new Error(`第 ${i + 1} 条判罚的 id (${raw.id}) 与 file (${raw.file}) 指向不同素材，已拒绝写入。`);
    }
    const prep = byId || byFile;
    if (!prep) {
      throw new Error(`第 ${i + 1} 条判罚无法匹配预处理清单中的素材 (id=${raw.id || "-"}, file=${raw.file || "-"})。`);
    }
    if (seenManifestIds.has(prep.id)) {
      throw new Error(`判罚提交中存在重复条目: ${prep.id}`);
    }
    seenManifestIds.add(prep.id);
    boundPairs.push({ raw, prep });
  }

  fs.mkdirSync(outputDir, { recursive: true });
  ensureLedgerHeader(ledgerPath);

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
  const ledgerRows = [];
  const stats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0 };
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);

  for (let i = 0; i < boundPairs.length; i++) {
    const { raw, prep } = boundPairs[i];
    // Always trust the canonical manifest file path, never an arbitrary unverified raw.file
    const absFile = path.resolve(prep.file);
    const fileName = path.basename(absFile);

    if (prep.safelisted) {
      const safeItem = {
        id: `item_${Date.now()}_${i + 1}`,
        file: absFile,
        fileName,
        verdict: "pass",
        rules: ["SAFELIST_CONFIRMED"],
        legalRefs: [],
        quote: "",
        evidence: "已在本地白名单（safelist.txt）中确认合规，直接放行",
        fixHint: "",
        ocrText: "",
        asrText: "",
        silentNote: "",
        thumbRel: "",
        guardTags: ["文件白名单秒过"],
      };
      results.push(safeItem);
      stats.pass++;
      existingMap.set(absFile, safeItem);
      ledgerRows.push([ts, "通过", "SAFELIST_CONFIRMED", safeItem.evidence, sanitizeTsvCell(absFile), ""].join("\t"));
      continue;
    }

    // P0-1 Fix: Explicitly track required channel completion in native mode
    const channelIssues = [];
    if (prep.frameStatus !== "ok" || !Array.isArray(prep.frames) || prep.frames.length === 0) {
      channelIssues.push("视频抽帧失败或0帧");
    }
    const ocrText = String(raw.ocrText ?? raw.ocr_text ?? "").trim();
    const ocrStatus = raw.ocrStatus || raw.ocr_status || (ocrText ? "completed" : "unspecified");
    if (!["completed", "confirmed_empty"].includes(ocrStatus)) {
      channelIssues.push(`OCR通道状态未确认(${ocrStatus})`);
    }

    const asrText = String(raw.asrText ?? raw.asr_text ?? prep.asrText ?? "").trim();
    const asrStatus =
      raw.asrStatus ||
      raw.asr_status ||
      (asrText ? "completed" : prep.asrStatus === "confirmed_empty" ? "confirmed_empty" : prep.asrStatus || "unspecified");
    if (!["completed", "confirmed_empty"].includes(asrStatus)) {
      channelIssues.push(`口播ASR通道未完成(${asrStatus})`);
    }

    const guarded = applyMechanicalGuards({
      rawJudge: {
        verdict: raw.verdict,
        rules: raw.rules,
        quote: raw.quote,
        evidence: raw.evidence,
        fix_hint: raw.fixHint || raw.fix_hint,
      },
      ocrText,
      asrText,
      keywordsByRule: bundle.keywordsByRule,
      safeLabelPatterns: bundle.safeLabelPatterns,
      safePhrases: bundle.safePhrases,
    });

    if (guarded.verdict === "violation") {
      const known = guarded.rules.map((id) => bundle.rulesById[id]).filter(Boolean);
      if (known.length > 0 && known.every((r) => r.severity === "gray")) {
        guarded.verdict = "gray";
      }
    }

    const visEnabled = Boolean(raw.visionVerdict || raw.vision_verdict);
    const merged = mergeChannelVerdicts(guarded.verdict, raw.visionVerdict || raw.vision_verdict, visEnabled);
    let finalVerdict = merged.verdict;
    const finalRules = [...new Set([...guarded.rules, ...(merged.visionTag ? [merged.visionTag] : [])])];

    // Never issue a clean pass when any required channel failed or was left unconfirmed
    if (finalVerdict === "pass" && channelIssues.length > 0) {
      finalVerdict = "gray";
      if (!finalRules.includes("CHANNEL_INCOMPLETE")) finalRules.push("CHANNEL_INCOMPLETE");
    }

    const legalRefs = [...new Set(finalRules.map((id) => bundle.rulesById[id]?.legalRef).filter(Boolean))];
    let fixHint = guarded.fixHint;
    if (!fixHint && finalVerdict !== "pass") {
      const matched = bundle.rules.find((r) => finalRules.includes(r.id));
      if (matched?.fixHint) fixHint = matched.fixHint;
    }

    const silentNote = prep.silentNote || "";
    const evParts = [
      guarded.evidence,
      guarded.quote ? `引用: 「${guarded.quote}」` : "",
      raw.visionEvidence ? `画面: ${raw.visionEvidence}` : "",
      channelIssues.length ? `通道缺口: ${channelIssues.join("; ")}` : "",
      guarded.noiseDropped ? `丢噪:${guarded.noiseDropped}` : "",
      silentNote,
    ].filter(Boolean);

    const item = {
      id: `item_${Date.now()}_${i + 1}`,
      file: absFile,
      fileName,
      verdict: finalVerdict,
      rules: finalRules,
      legalRefs,
      quote: guarded.quote,
      evidence: evParts.join(" ｜ ").slice(0, 400),
      fixHint,
      ocrText: ocrText.slice(0, 500),
      asrText: asrText.slice(0, 500),
      silentNote,
      thumbRel: prep.thumbRel || "",
      samplingNote: prep.frames ? `抽样 ${prep.frames.length} 帧 / 时长 ${prep.duration || 0}s` : "",
      guardTags: guarded.guardTags,
    };

    results.push(item);
    stats[item.verdict] = (stats[item.verdict] || 0) + 1;
    if (silentNote) stats.silent++;
    existingMap.set(absFile, item);
    ledgerRows.push(
      [ts, verdictToZh(item.verdict), sanitizeTsvCell(item.rules.join(",")), sanitizeTsvCell(item.evidence), sanitizeTsvCell(absFile), ""].join("\t")
    );
  }

  // Commit queue + report + ledger together after full validation
  const allItems = [...existingMap.values()];
  const allStats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0 };
  for (const it of allItems) {
    if (it.verdict in allStats) allStats[it.verdict]++;
    if (it.silentNote) allStats.silent++;
  }

  const queuePayload = {
    generatedAt: ts,
    rulesVerifiedAt: bundle.verifiedAt,
    packNames: bundle.packNames,
    disclaimer: bundle.disclaimer,
    stats: allStats,
    items: allItems,
  };
  const tmpQ = `${queuePath}.tmp`;
  fs.writeFileSync(tmpQ, JSON.stringify(queuePayload, null, 2), "utf8");
  fs.renameSync(tmpQ, queuePath);

  if (ledgerRows.length > 0) {
    fs.appendFileSync(ledgerPath, ledgerRows.join("\n") + "\n", "utf8");
  }

  const htmlPath = generateStaticHtmlReport({
    outputDir,
    bundle,
    stats: allStats,
    results: allItems,
  });

  return { outputDir, ledgerPath, queuePath, htmlPath, stats, results, allStats, allItems };
}
