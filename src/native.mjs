import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureLedgerHeader, verdictToZh } from "./engine.mjs";
import {
  buildDuplicateProofText,
  checkDuplicateFile,
  computeFileSha256,
  loadFingerprintIndex,
  recordAuditFingerprint,
  saveFingerprintIndex,
} from "./fingerprint.mjs";
import { applyMechanicalGuards, checkSilentFinishedVideo, mergeChannelVerdicts } from "./guards.mjs";
import { detectAudioVolume, extractAudioWav, extractKeyframes } from "./media.mjs";
import { compareElapsedTime, estimateNativeTokens, resolvePricing } from "./metering.mjs";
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
  const startedAtMs = Date.now();
  const localWhisperReady = hasLocalWhisper(config.providers?.asr);
  const fpIndex = loadFingerprintIndex(outputDir);
  const items = [];

  for (let i = 0; i < files.length; i++) {
    const absPath = path.resolve(files[i]);
    const baseStem = path.basename(absPath, path.extname(absPath)).replace(/[^\w\u4e00-\u9fa5-]/g, "_");
    const itemId = `native_${i + 1}_${baseStem}`;
    const dupCheck = checkDuplicateFile(absPath, fpIndex, {
      reusedHistory: !options.force,
      rulesVerifiedAt: bundle.verifiedAt,
      withVision: Boolean(options.withVision),
    });

    if (dupCheck.isDuplicate && dupCheck.canReuse && !options.force) {
      const orig = dupCheck.original;
      items.push({
        id: itemId,
        file: absPath,
        fileName: path.basename(absPath),
        safelisted: false,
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
          firstVerdict: orig.latestVerdict || orig.firstVerdict,
          firstRules: Array.isArray(orig.latestRules) ? orig.latestRules : orig.firstRules || [],
          proofText: dupCheck.proofText,
          shareProofText: dupCheck.shareProofText,
        },
        frameStatus: "skipped_duplicate",
        frames: [],
        thumbRel: "",
        audioStatus: "skipped_duplicate",
        silentNote: "",
        asrStatus: "skipped_duplicate",
        asrText: "",
        duration: 0,
      });
      continue;
    }

    if (!options.ignoreSafelist && bundle.safelist.has(absPath)) {
      items.push({
        id: itemId,
        file: absPath,
        fileName: path.basename(absPath),
        safelisted: true,
        sha256: dupCheck.sha256,
        sizeBytes: dupCheck.sizeBytes,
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
      sha256: dupCheck.sha256,
      sizeBytes: dupCheck.sizeBytes,
      duplicateInfo: dupCheck.isDuplicate
        ? {
            isDuplicate: true,
            duplicateCount: dupCheck.duplicateCount,
            samePath: dupCheck.samePath,
            sha256: dupCheck.sha256,
            shortHash: dupCheck.shortHash,
            sizeBytes: dupCheck.sizeBytes,
            firstFile: dupCheck.original.firstFile,
            firstFileName: dupCheck.original.firstFileName,
            firstSeenAt: dupCheck.original.firstSeenAt,
            firstVerdict: dupCheck.original.firstVerdict,
            firstRules: dupCheck.original.firstRules || [],
            proofText: dupCheck.proofText,
          }
        : null,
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

  const activeItems = items.filter((it) => !it.safelisted && it.frameStatus !== "skipped_duplicate");
  const totalDurationSec = +activeItems.reduce((s, it) => s + Number(it.duration || 0), 0).toFixed(1);
  const totalFrames = activeItems.reduce((s, it) => s + (Array.isArray(it.frames) ? it.frames.length : 0), 0);
  const pricing = resolvePricing(config);
  const nativeEst = estimateNativeTokens({ videoCount: activeItems.length, totalFrames, pricing });
  const estSeconds =
    Number(options.plan?.estSeconds || 0) ||
    (activeItems.length === 0 ? 0 : +Math.max(1, activeItems.length * 8).toFixed(1));
  const prepareMetering = {
    mode: "native",
    count: items.length,
    activeCount: activeItems.length,
    safelistHits: items.length - activeItems.length,
    totalDurationSec,
    totalFrames,
    estSeconds,
    ...nativeEst,
  };

  const manifestPath = path.join(outputDir, "native-prepare.json");
  const payload = {
    mode: "native",
    batchId,
    startedAtMs,
    generatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    rulesVerifiedAt: bundle.verifiedAt,
    packNames: bundle.packNames,
    disclaimer: bundle.disclaimer,
    metering: prepareMetering,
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
  return { outputDir, manifestPath, batchId, items, metering: prepareMetering };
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
  const autoSkippedItems = manifest.items.filter((it) => it.safelisted || it.frameStatus === "skipped_duplicate");
  if (!Array.isArray(rawItems) || (rawItems.length === 0 && autoSkippedItems.length === 0)) {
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
  // Auto-include any skipped_duplicate or safelisted items not explicitly echoed back by the host model
  for (const skipped of autoSkippedItems) {
    if (!seenManifestIds.has(skipped.id)) {
      seenManifestIds.add(skipped.id);
      boundPairs.push({ raw: {}, prep: skipped });
    }
  }
  // P0-2 Fix: Re-verify file existence & SHA-256 on disk before committing so swapped/missing files never receive stale judgments
  for (const { prep } of boundPairs) {
    if (prep.sha256 && prep.file) {
      if (!fs.existsSync(prep.file)) {
        throw new Error(`素材 ${path.basename(prep.file)} 在 prepare 后已消失，已拒绝写入旧判罚，请重新 prepare。`);
      }
      const currentFp = computeFileSha256(prep.file);
      if (currentFp.sha256 !== prep.sha256) {
        throw new Error(`素材 ${path.basename(prep.file)} 在 prepare 后被修改或替换（SHA-256 变化），已拒绝写入旧判罚，请重新 prepare。`);
      }
    }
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
  const stats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0, duplicate: 0 };
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  const fpIndex = loadFingerprintIndex(outputDir);

  for (let i = 0; i < boundPairs.length; i++) {
    const { raw, prep } = boundPairs[i];
    // Always trust the canonical manifest file path, never an arbitrary unverified raw.file
    const absFile = path.resolve(prep.file);
    const fileName = path.basename(absFile);

    if (prep.frameStatus === "skipped_duplicate" && prep.duplicateInfo?.isDuplicate) {
      const d = prep.duplicateInfo;
      const liveEntry = fpIndex.byHash?.[d.sha256];
      const liveVerdict = liveEntry?.latestVerdict || d.firstVerdict || "gray";
      const liveRules = Array.isArray(liveEntry?.latestRules) ? liveEntry.latestRules : d.firstRules || [];
      const refreshedProof = liveEntry
        ? buildDuplicateProofText({
            currentFile: absFile,
            currentTime: ts,
            original: liveEntry,
            sha256: d.sha256,
            sizeBytes: d.sizeBytes,
            duplicateCount: d.duplicateCount,
            reusedHistory: true,
            redactPaths: false,
          })
        : d.proofText;
      const refreshedShareProof = liveEntry
        ? buildDuplicateProofText({
            currentFile: absFile,
            currentTime: ts,
            original: liveEntry,
            sha256: d.sha256,
            sizeBytes: d.sizeBytes,
            duplicateCount: d.duplicateCount,
            reusedHistory: true,
            redactPaths: true,
          })
        : d.shareProofText;
      const refreshedDupInfo = { ...d, proofText: refreshedProof, shareProofText: refreshedShareProof };
      const dupItem = {
        id: `item_${Date.now()}_${i + 1}`,
        file: absFile,
        fileName,
        verdict: liveVerdict,
        rules: [...new Set([...liveRules, "DUPLICATE_UPLOAD"])],
        legalRefs: [],
        quote: "",
        evidence: `🔁 重复上传（第 ${d.duplicateCount} 次，SHA-256 ${d.shortHash} 与首审「${d.firstFileName}」比特级一致，已零积分复用最新结论）`,
        fixHint: "该视频与往期已审素材完全一致，请核对是否重复上传。",
        ocrText: "",
        asrText: "",
        silentNote: "",
        thumbRel: "",
        samplingNote: `SHA-256: ${d.shortHash} ｜ 大小: ${d.sizeBytes} 字节 ｜ 零积分复用`,
        guardTags: [`重复上传第${d.duplicateCount}次`],
        sha256: d.sha256,
        sizeBytes: d.sizeBytes,
        duplicateInfo: refreshedDupInfo,
      };
      results.push(dupItem);
      stats[dupItem.verdict] = (stats[dupItem.verdict] || 0) + 1;
      stats.duplicate++;
      existingMap.set(absFile, dupItem);
      recordAuditFingerprint(fpIndex, {
        file: absFile,
        sha256: d.sha256,
        sizeBytes: d.sizeBytes,
        verdict: dupItem.verdict,
        rules: dupItem.rules,
        evidence: dupItem.evidence,
        timestamp: ts,
        type: "duplicate_reused",
        updateLatest: false,
      });
      ledgerRows.push(
        [
          ts,
          verdictToZh(dupItem.verdict),
          sanitizeTsvCell(dupItem.rules.join(",")),
          sanitizeTsvCell(dupItem.evidence),
          sanitizeTsvCell(absFile),
          sanitizeTsvCell(`重复上传#${d.duplicateCount} SHA256:${d.shortHash} 原件:${d.firstFileName}`),
        ].join("\t")
      );
      continue;
    }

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
      sha256: prep.sha256 || "",
      sizeBytes: prep.sizeBytes || 0,
      duplicateInfo: prep.duplicateInfo || null,
    };

    if (prep.sha256) {
      recordAuditFingerprint(fpIndex, {
        file: absFile,
        sha256: prep.sha256,
        sizeBytes: prep.sizeBytes || 0,
        verdict: item.verdict,
        rules: item.rules,
        evidence: item.evidence,
        rulesVerifiedAt: bundle.verifiedAt,
        withVision: visEnabled,
        timestamp: ts,
        type: prep.duplicateInfo?.isDuplicate ? "duplicate_reaudited" : "initial",
      });
    }

    results.push(item);
    stats[item.verdict] = (stats[item.verdict] || 0) + 1;
    if (silentNote) stats.silent++;
    if (item.duplicateInfo?.isDuplicate) stats.duplicate++;
    existingMap.set(absFile, item);
    ledgerRows.push(
      [
        ts,
        verdictToZh(item.verdict),
        sanitizeTsvCell(item.rules.join(",")),
        sanitizeTsvCell(item.evidence),
        sanitizeTsvCell(absFile),
        prep.sha256 ? `SHA256:${prep.sha256.slice(0, 12)}` : "",
      ].join("\t")
    );
  }

  saveFingerprintIndex(outputDir, fpIndex);

  // Commit queue + report + ledger together after full validation
  const allItems = [...existingMap.values()];
  const allStats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0, duplicate: 0 };
  for (const it of allItems) {
    if (it.verdict in allStats) allStats[it.verdict]++;
    if (it.silentNote) allStats.silent++;
    if (it.duplicateInfo?.isDuplicate) allStats.duplicate++;
  }

  const prepMetering = manifest.metering || null;
  const elapsedSec =
    typeof manifest.startedAtMs === "number" && manifest.startedAtMs > 0
      ? Math.max(0.01, (Date.now() - manifest.startedAtMs) / 1000)
      : null;
  const timing =
    prepMetering && elapsedSec !== null
      ? compareElapsedTime({
          estSeconds: prepMetering.estSeconds || 0,
          actualSeconds: elapsedSec,
          context: {
            mode: "native",
            count: boundPairs.length,
            safelistHits: prepMetering.safelistHits || 0,
            avgDurationSec: prepMetering.activeCount > 0 ? prepMetering.totalDurationSec / prepMetering.activeCount : 0,
            includesUserWait: true,
          },
        })
      : null;
  const finalMetering = prepMetering ? { ...prepMetering, timing } : null;

  const queuePayload = {
    generatedAt: ts,
    rulesVerifiedAt: bundle.verifiedAt,
    packNames: bundle.packNames,
    disclaimer: bundle.disclaimer,
    stats: allStats,
    metering: finalMetering,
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
    metering: finalMetering,
  });

  return { outputDir, ledgerPath, queuePath, htmlPath, stats, results, allStats, allItems, metering: finalMetering };
}
