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
 * Extracts keyframes + detects silent finished clips + optional local whisper-cli ASR,
 * saving frames into outputDir/native-frames/ so the host Agent (WorkBuddy / Claude / Codex / DSH)
 * can read frames directly using its built-in multimodal model.
 */
export async function prepareNativeBatch(files, config, bundle, options = {}) {
  const outputDir = path.resolve(options.outputDir || config.outputDir || "./output");
  const framesRoot = path.join(outputDir, "native-frames");
  const thumbsDir = path.join(outputDir, "thumbs");
  fs.mkdirSync(framesRoot, { recursive: true });
  fs.mkdirSync(thumbsDir, { recursive: true });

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
        frames: [],
        thumbRel: "",
        audioStatus: "skipped_safelist",
        silentNote: "",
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

    let thumbRel = "";
    if (frames.length > 0) {
      const mid = frames[Math.floor(frames.length / 2)] || frames[0];
      const thumbName = `${itemId}.jpg`;
      fs.copyFileSync(mid.path, path.join(thumbsDir, thumbName));
      thumbRel = `thumbs/${thumbName}`;
    }

    let asrText = "";
    let asrStatus = audioInfo.noAudio || (audioInfo.meanDb ?? -99) < (config.media.silenceMeanDb ?? -55) ? "confirmed_empty" : "pending_agent";
    if (asrStatus === "pending_agent" && localWhisperReady) {
      const wavPath = extractAudioWav(absPath, itemDir);
      if (wavPath) {
        const res = await transcribeAudio({ ...config, mode: "strict" }, wavPath);
        if (res.status === "ok") {
          asrText = res.text || "";
          asrStatus = asrText ? "completed" : "confirmed_empty";
        }
      }
    }

    items.push({
      id: itemId,
      file: absPath,
      fileName: path.basename(absPath),
      safelisted: false,
      duration: Number(duration.toFixed(1)),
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
  fs.writeFileSync(manifestPath, JSON.stringify(payload, null, 2), "utf8");
  return { outputDir, manifestPath, items };
}

/**
 * Phase 2 of Native Mode:
 * Takes the host Agent's raw blind OCR + judge output JSON, enforces ALL 6 mechanical code guards,
 * appends the TSV ledger, updates review-queue.json, and builds compliance-report.html.
 */
export function finalizeNativeBatch(judgmentsInput, config, bundle, options = {}) {
  const outputDir = path.resolve(options.outputDir || config.outputDir || "./output");
  const ledgerPath = path.join(outputDir, "audit-ledger.tsv");
  const queuePath = path.join(outputDir, "review-queue.json");
  const manifestPath = path.join(outputDir, "native-prepare.json");

  fs.mkdirSync(outputDir, { recursive: true });
  ensureLedgerHeader(ledgerPath);

  const prepMap = new Map();
  if (fs.existsSync(manifestPath)) {
    try {
      const prep = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      for (const it of prep.items || []) {
        if (it.file) prepMap.set(path.resolve(it.file), it);
        if (it.id) prepMap.set(it.id, it);
      }
    } catch {}
  }

  const existingMap = new Map();
  if (fs.existsSync(queuePath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(queuePath, "utf8"));
      for (const it of prev.items || []) {
        if (it && it.file) existingMap.set(path.resolve(it.file), it);
      }
    } catch {}
  }

  const rawItems = Array.isArray(judgmentsInput) ? judgmentsInput : judgmentsInput?.items || [];
  const results = [];
  const stats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0 };

  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i] || {};
    const prep = prepMap.get(raw.id) || (raw.file ? prepMap.get(path.resolve(raw.file)) : null) || {};
    const absFile = path.resolve(raw.file || prep.file || `unknown_${i + 1}.mp4`);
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
      continue;
    }

    const ocrText = String(raw.ocrText ?? raw.ocr_text ?? "").trim();
    const asrText = String(raw.asrText ?? raw.asr_text ?? prep.asrText ?? "").trim();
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
    const finalRules = [...new Set([...guarded.rules, ...(merged.visionTag ? [merged.visionTag] : [])])];
    const legalRefs = [...new Set(finalRules.map((id) => bundle.rulesById[id]?.legalRef).filter(Boolean))];
    let fixHint = guarded.fixHint;
    if (!fixHint && merged.verdict !== "pass") {
      const matched = bundle.rules.find((r) => finalRules.includes(r.id));
      if (matched?.fixHint) fixHint = matched.fixHint;
    }

    const silentNote = raw.silentNote || prep.silentNote || "";
    const evParts = [
      guarded.evidence,
      guarded.quote ? `引用: 「${guarded.quote}」` : "",
      raw.visionEvidence ? `画面: ${raw.visionEvidence}` : "",
      guarded.noiseDropped ? `丢噪:${guarded.noiseDropped}` : "",
      silentNote,
    ].filter(Boolean);

    const item = {
      id: `item_${Date.now()}_${i + 1}`,
      file: absFile,
      fileName,
      verdict: merged.verdict,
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

    const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
    fs.appendFileSync(
      ledgerPath,
      [ts, verdictToZh(item.verdict), sanitizeTsvCell(item.rules.join(",")), sanitizeTsvCell(item.evidence), sanitizeTsvCell(item.file), ""].join("\t") + "\n",
      "utf8"
    );
  }

  const allItems = [...existingMap.values()];
  const allStats = { pass: 0, gray: 0, violation: 0, error: 0, silent: 0 };
  for (const it of allItems) {
    if (it.verdict in allStats) allStats[it.verdict]++;
    if (it.silentNote) allStats.silent++;
  }

  const queuePayload = {
    generatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    rulesVerifiedAt: bundle.verifiedAt,
    packNames: bundle.packNames,
    disclaimer: bundle.disclaimer,
    stats: allStats,
    items: allItems,
  };
  const tmpQ = `${queuePath}.tmp`;
  fs.writeFileSync(tmpQ, JSON.stringify(queuePayload, null, 2), "utf8");
  fs.renameSync(tmpQ, queuePath);

  const htmlPath = generateStaticHtmlReport({
    outputDir,
    bundle,
    stats: allStats,
    results: allItems,
  });

  return { outputDir, ledgerPath, queuePath, htmlPath, stats, results, allStats, allItems };
}
