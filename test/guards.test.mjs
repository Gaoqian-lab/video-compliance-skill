import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyMechanicalGuards,
  checkSilentFinishedVideo,
  isNoiseLine,
  mergeChannelVerdicts,
} from "../src/guards.mjs";
import { isolateSingleFile, runBatchIsolation } from "../src/isolate.mjs";
import { assertSafePackId, loadConfig, loadRulesBundle, parseEnvValue, DEFAULT_CONFIG } from "../src/config.mjs";
import { getManagedBinDir, getPinnedAssetInfo, resolveFfmpegBins } from "../src/ffmpeg-bootstrap.mjs";
import { canReuseFingerprint, checkDuplicateFile, loadFingerprintIndex, recordAuditFingerprint, saveFingerprintIndex } from "../src/fingerprint.mjs";
import { calculateCostRmb, compareElapsedTime, estimateBatchPlan, estimateNativeTokens, formatPostAuditSummary, formatPreAuditSummary, resolvePricing } from "../src/metering.mjs";
import { finalizeNativeBatch } from "../src/native.mjs";
import { transcribeAudio } from "../src/providers/index.mjs";
import { startReviewServer } from "../src/review-server.mjs";
import { readWatchLog, scanDirectoryDiff } from "../src/watch.mjs";

const KEYWORDS = {
  R2: ["杀菌", "抑菌", "消毒"],
  R3: ["最好", "第一", "国家级", "100%"],
  R10: ["纯天然", "无毒", "食品级"],
};

test("isNoiseLine drops digits, latin garbage, single/double chars, keeps strong keywords", () => {
  assert.equal(isNoiseLine("20010", ["杀菌", "第一"]), true);
  assert.equal(isNoiseLine("XWLKDENY", ["杀菌", "第一"]), true);
  assert.equal(isNoiseLine("品品", ["杀菌", "第一"]), true);
  assert.equal(isNoiseLine("杀菌", ["杀菌", "第一"]), false);
  assert.equal(isNoiseLine("限时特惠买二送一", ["杀菌", "第一"]), false);
});

test("QUOTE_UNVERIFIED downgrades hallucinated violation quote to gray", () => {
  const res = applyMechanicalGuards({
    rawJudge: { verdict: "violation", rules: ["R2"], quote: "强效杀菌99%", evidence: "宣称杀菌" },
    ocrText: "原生木浆柔软舒适",
    asrText: "这款纸巾特别柔软好用",
    keywordsByRule: KEYWORDS,
  });
  assert.equal(res.verdict, "gray");
  assert.ok(res.rules.includes("QUOTE_UNVERIFIED"));
});

test("Traditional/Simplified folding matches verbatim quote across ASR", () => {
  const res = applyMechanicalGuards({
    rawJudge: { verdict: "violation", rules: ["R3"], quote: "全网第一好用", evidence: "极限词" },
    ocrText: "",
    asrText: "這是全網第一好用的抽紙",
    keywordsByRule: KEYWORDS,
  });
  assert.equal(res.verdict, "violation");
  assert.ok(res.rules.includes("R3"));
});

test("QUOTE_NO_KEYWORD stops OCR garble from triggering violation", () => {
  const res = applyMechanicalGuards({
    rawJudge: { verdict: "violation", rules: ["R2"], quote: "県談各菌", evidence: "违规" },
    ocrText: "県談各菌",
    asrText: "",
    keywordsByRule: KEYWORDS,
  });
  assert.equal(res.verdict, "gray");
  assert.ok(res.rules.includes("QUOTE_NO_KEYWORD"));
});

test("MODEL_GUESSING downgrades hedging evidence to gray", () => {
  const res = applyMechanicalGuards({
    rawJudge: { verdict: "violation", rules: ["R2"], quote: "杀菌护理", evidence: "疑似杀菌的乱码误识别" },
    ocrText: "杀菌护理",
    asrText: "",
    keywordsByRule: KEYWORDS,
  });
  assert.equal(res.verdict, "gray");
  assert.ok(res.rules.includes("MODEL_GUESSING"));
});

test("NEG_OCR_TRUNC rescues violation when OCR dropped negation prefix present in ASR", () => {
  const res = applyMechanicalGuards({
    rawJudge: { verdict: "violation", rules: ["R10"], quote: "添加无毒剂", evidence: "宣称无毒" },
    ocrText: "添加无毒剂",
    asrText: "这款产品零添加无毒剂更安心",
    keywordsByRule: KEYWORDS,
  });
  assert.equal(res.verdict, "pass");
  assert.ok(res.rules.includes("NEG_OCR_TRUNC"));
});

test("NO_SUBTITLE passes empty or noise-only video with no voiceover", () => {
  const res = applyMechanicalGuards({
    rawJudge: { verdict: "gray", rules: [], quote: "", evidence: "无内容" },
    ocrText: "12345\n[模糊]\nAB",
    asrText: "",
    keywordsByRule: KEYWORDS,
  });
  assert.equal(res.verdict, "pass");
  assert.ok(res.rules.includes("NO_SUBTITLE"));
  assert.equal(res.noiseDropped, 3);
});

test("USER_SAFE_PHRASE allowlists verified expressions", () => {
  const res = applyMechanicalGuards({
    rawJudge: { verdict: "gray", rules: ["R2"], quote: "湿水依旧柔韧", evidence: "边界表述" },
    ocrText: "湿水依旧柔韧",
    asrText: "",
    keywordsByRule: KEYWORDS,
    safePhrases: [{ phrase: "湿水依旧柔韧", note: "平台已放行" }],
  });
  assert.equal(res.verdict, "pass");
  assert.ok(res.rules.includes("USER_SAFE_PHRASE"));
});

test("mergeChannelVerdicts merges strictly by severity (not voting)", () => {
  assert.equal(mergeChannelVerdicts("pass", "violation", true).verdict, "violation");
  assert.equal(mergeChannelVerdicts("pass", "gray", true).verdict, "gray");
  assert.equal(mergeChannelVerdicts("pass", "pass", true).verdict, "pass");
  assert.equal(mergeChannelVerdicts("pass", "gray", false).verdict, "pass");
});

test("checkSilentFinishedVideo flags missing audio or silent finished clips", () => {
  assert.equal(checkSilentFinishedVideo({ noAudio: true, meanDb: -99, maxDb: -99 }, true).flagged, true);
  assert.equal(checkSilentFinishedVideo({ noAudio: false, meanDb: -60, maxDb: -55 }, true).flagged, true);
  assert.equal(checkSilentFinishedVideo({ noAudio: false, meanDb: -20, maxDb: -5 }, true).flagged, false);
  assert.equal(checkSilentFinishedVideo({ noAudio: true, meanDb: -99, maxDb: -99 }, false).flagged, false);
});

test("isolateSingleFile and runBatchIsolation safely move with collision -v2 protection", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-iso-test-"));
  try {
    const src1 = path.join(tmp, "demo.mp4");
    const ledger = path.join(tmp, "audit-ledger.tsv");
    fs.writeFileSync(src1, "video-bytes-v1");
    fs.writeFileSync(ledger, `时间\t判定\t规则ID\t证据\t原路径\t现路径\n2026-12-21\t违规\tR3\t测试\t${src1}\t\n`);

    const dry = runBatchIsolation(ledger, { apply: false });
    assert.equal(dry.todo.length, 1);
    assert.equal(fs.existsSync(src1), true);

    const applied = runBatchIsolation(ledger, { apply: true });
    assert.equal(applied.moved.length, 1);
    assert.equal(fs.existsSync(src1), false);
    assert.equal(fs.existsSync(path.join(tmp, "违规不可用", "违规-demo.mp4")), true);

    // Second file with same name gets -v2 without overwriting
    fs.writeFileSync(src1, "video-bytes-v2-longer");
    const moved2 = isolateSingleFile(src1, ledger, "R3");
    assert.ok(moved2.dst.endsWith("违规-demo-v2.mp4"));
    assert.equal(fs.readFileSync(path.join(tmp, "违规不可用", "违规-demo.mp4"), "utf8"), "video-bytes-v1");
    // Reject re-isolating an already quarantined file
    assert.throws(() => isolateSingleFile(moved2.dst, ledger, "R3"), /禁止重复嵌套隔离/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseEnvValue strips unquoted inline comments and assertSafePackId blocks traversal", () => {
  assert.equal(parseEnvValue("abc123   # inline comment"), "abc123");
  assert.equal(parseEnvValue('"abc#123"'), "abc#123");
  assert.throws(() => assertSafePackId("../../etc/passwd", "region"));
  assert.doesNotThrow(() => assertSafePackId("cn-general", "region"));
});

test("Strict mode never falls back to cloud ASR even when API key is present", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-strict-"));
  const wav = path.join(tmp, "a.wav");
  fs.writeFileSync(wav, "RIFF");
  try {
    const res = await transcribeAudio(
      {
        mode: "strict",
        media: { maxAudioUploadMb: 25 },
        providers: {
          asr: { type: "auto", whisperBin: "whisper-cli", whisperModelPath: "/nonexistent/model.bin", apiKey: "fake-key" },
        },
      },
      wav
    );
    assert.equal(res.status, "failed");
    assert.equal(res.engine, "whisper-cli-missing");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("review server enforces session token, loopback, CSP, POST mode persistence, and malformed token safety", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-rev-"));
  const cfgFile = path.join(tmp, "compliance.config.json");
  const { server, token } = startReviewServer({ outputDir: tmp, port: 0, configPath: cfgFile });
  try {
    await new Promise((r) => server.once("listening", r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // Unauthorized and malformed multi-byte token rejected cleanly without crashing
    assert.equal((await fetch(`${base}/api/queue`)).status, 401);
    assert.equal((await fetch(`${base}/api/queue?token=${encodeURIComponent("中文异常令牌".repeat(4))}`)).status, 401);

    // Authorized GET succeeds
    assert.equal((await fetch(`${base}/api/queue`, { headers: { "x-vcg-token": token } })).status, 200);
    const rHtml = await fetch(`${base}/?token=${token}`);
    assert.ok(rHtml.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));

    // Mode GET & POST persistence + reject URL-only token on POST
    assert.equal((await fetch(`${base}/api/mode`)).status, 401);
    const rPostNoHeader = await fetch(`${base}/api/mode?token=${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "lite" }),
    });
    assert.equal(rPostNoHeader.status, 401);

    const rPostOk = await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vcg-token": token, origin: base },
      body: JSON.stringify({ mode: "lite" }),
    });
    assert.equal(rPostOk.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, "utf8")).mode, "lite");
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("native finalizeNativeBatch enforces manifest binding, channel completeness, and mechanical guards", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-native-"));
  try {
    const bundle = loadRulesBundle(DEFAULT_CONFIG);
    const f1 = path.join(tmp, "sample1.mp4");
    const f2 = path.join(tmp, "sample2.mp4");
    const f3 = path.join(tmp, "sample3.mp4");

    // Reject missing manifest
    assert.throws(() => finalizeNativeBatch({ items: [{ id: "n1" }] }, DEFAULT_CONFIG, bundle, { outputDir: tmp }), /未找到预处理清单/);

    // Write prepared manifest
    fs.writeFileSync(
      path.join(tmp, "native-prepare.json"),
      JSON.stringify({
        mode: "native",
        batchId: "batch_test_1",
        items: [
          { id: "n1", file: f1, frameStatus: "ok", frames: ["f0.jpg"], asrStatus: "completed", asrText: "这款纸巾特别好用", silentNote: "" },
          { id: "n2", file: f2, frameStatus: "ok", frames: ["f0.jpg"], asrStatus: "confirmed_empty", asrText: "", silentNote: "成品无声音: 无音轨" },
          { id: "n3", file: f3, frameStatus: "ok", frames: ["f0.jpg"], asrStatus: "probe_failed", asrText: "", silentNote: "" },
        ],
      }),
      "utf8"
    );

    // Reject ID/path mismatch
    assert.throws(
      () => finalizeNativeBatch({ batchId: "batch_test_1", items: [{ id: "n1", file: f2 }] }, DEFAULT_CONFIG, bundle, { outputDir: tmp }),
      /指向不同素材/
    );

    const res = finalizeNativeBatch(
      {
        batchId: "batch_test_1",
        items: [
          { id: "n1", ocrStatus: "completed", ocrText: "原生木浆柔软舒适", asrStatus: "completed", asrText: "这款纸巾特别好用", verdict: "violation", rules: ["R2"], quote: "强效杀菌99%", evidence: "宣称杀菌" },
          { id: "n2", ocrStatus: "completed", ocrText: "全网第一好用", asrStatus: "confirmed_empty", asrText: "", verdict: "violation", rules: ["R3"], quote: "全网第一好用", evidence: "极限词" },
          { id: "n3", ocrStatus: "confirmed_empty", ocrText: "", verdict: "pass", rules: ["NO_SUBTITLE"], evidence: "无字幕" },
        ],
      },
      DEFAULT_CONFIG,
      bundle,
      { outputDir: tmp }
    );
    assert.equal(res.stats.gray, 2); // n1 hallucinated quote + n3 incomplete ASR channel must NOT pass!
    assert.equal(res.stats.violation, 1);
    assert.equal(res.stats.silent, 1);
    assert.ok(res.results[2].rules.includes("CHANNEL_INCOMPLETE"));
    assert.equal(fs.existsSync(res.htmlPath), true);
    assert.equal(fs.existsSync(res.ledgerPath), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ffmpeg bootstrap supports all 5 pinned OS/arch targets and rejects unsupported ones", () => {
  for (const [osName, arch] of [["darwin", "arm64"], ["darwin", "x64"], ["win32", "x64"], ["linux", "x64"], ["linux", "arm64"]]) {
    const a = getPinnedAssetInfo(osName, arch);
    assert.ok(a && a.binaryUrl.includes("b6.0") && a.sha256Url.endsWith(".sha256"));
  }
  assert.equal(getPinnedAssetInfo("freebsd", "riscv64"), null);
  const info = resolveFfmpegBins();
  assert.equal(info.managedBinDir, getManagedBinDir());
});

test("metering calculates 3-mode estimates, API cost, and >5% time-variance explanations", () => {
  const litePlan = estimateBatchPlan([{ duration: 30 }, { duration: 45 }], { ...DEFAULT_CONFIG, mode: "lite" }, { probeDuration: false });
  assert.equal(litePlan.totalDurationSec, 75);
  assert.equal(litePlan.totalFrames, 300); // v0.4.0: 4fps => 30s*4 + 45s*4 (was 6 frames per video)
  const legacyPlan = estimateBatchPlan(
    [{ duration: 30 }, { duration: 45 }],
    { ...DEFAULT_CONFIG, mode: "lite", media: { ...DEFAULT_CONFIG.media, sampling: "count", frames: 6 } },
    { probeDuration: false }
  );
  assert.equal(legacyPlan.totalFrames, 12); // explicit opt-in keeps the old numbers
  assert.ok(litePlan.estCostRmb > 0);
  assert.ok(litePlan.estSeconds > 0);
  assert.ok(formatPreAuditSummary(litePlan).includes("审前预估质检耗时"));

  const nativePlan = estimateBatchPlan(
    [{ duration: 20 }],
    { ...DEFAULT_CONFIG, mode: "native", pricing: { ...DEFAULT_CONFIG.pricing, nativePointsPer10kTokens: 10 } },
    { probeDuration: false }
  );
  assert.ok(nativePlan.estTotalTokens > 0);
  assert.ok(nativePlan.estNativePoints > 0);

  const strictPlan = estimateBatchPlan([{ duration: 20 }], { ...DEFAULT_CONFIG, mode: "strict" }, { probeDuration: false });
  assert.equal(strictPlan.estCostRmb, 0);

  const cost = calculateCostRmb({
    mode: "lite",
    llmPromptTokens: 500000,
    llmCompletionTokens: 100000,
    visionPromptTokens: 0,
    visionCompletionTokens: 0,
    pricing: { llm: { inputPerMillion: 2, outputPerMillion: 8 }, vision: { inputPerMillion: 3, outputPerMillion: 9 }, asrPerMinute: 0 },
  });
  assert.equal(cost, 1.8);

  const okTiming = compareElapsedTime({ estSeconds: 100, actualSeconds: 103, context: { mode: "lite", count: 5 } });
  assert.equal(okTiming.exceedsThreshold, false);
  assert.equal(okTiming.explanation, "");

  const slowTiming = compareElapsedTime({
    estSeconds: 20,
    actualSeconds: 30,
    context: { mode: "lite", count: 2, withVision: true, errorCount: 1 },
  });
  assert.equal(slowTiming.exceedsThreshold, true);
  assert.equal(slowTiming.deltaPct, 50);
  assert.ok(slowTiming.explanation.includes("--with-vision"));
  assert.ok(slowTiming.explanation.includes("1 条素材触发报错"));

  const summary = formatPostAuditSummary({
    mode: "lite",
    totalDurationSec: 75,
    totalTokens: 12000,
    llmPromptTokens: 4000,
    llmCompletionTokens: 1000,
    visionPromptTokens: 6000,
    visionCompletionTokens: 1000,
    costRmb: 0.04,
    unreportedCalls: 0,
    timing: slowTiming,
  });
  assert.ok(summary.includes("超 5% 原因说明"));
});

test("SHA-256 fingerprint catches renamed/moved duplicate video uploads with ironclad proof", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-fp-"));
  try {
    const outDir = path.join(tmp, "out");
    const origFile = path.join(tmp, "周一实拍01.mp4");
    const renamedFile = path.join(tmp, "周四新拍爆款.mp4");
    const payload = Buffer.from("fake-mp4-binary-stream-identical-content-1234567890");
    fs.writeFileSync(origFile, payload);
    fs.writeFileSync(renamedFile, payload);

    const idx = loadFingerprintIndex(outDir);
    const first = checkDuplicateFile(origFile, idx);
    assert.equal(first.isDuplicate, false);
    recordAuditFingerprint(idx, {
      file: origFile,
      sha256: first.sha256,
      sizeBytes: first.sizeBytes,
      verdict: "violation",
      rules: ["R3"],
      evidence: "命中极限词",
      timestamp: "2026-12-20 10:00:00",
    });
    saveFingerprintIndex(outDir, idx);

    const reloaded = loadFingerprintIndex(outDir);
    const dup = checkDuplicateFile(renamedFile, reloaded);
    assert.equal(dup.isDuplicate, true);
    assert.equal(dup.samePath, false);
    assert.equal(dup.duplicateCount, 2);
    assert.equal(dup.sha256, first.sha256);
    assert.ok(dup.proofText.includes("周一实拍01.mp4"));
    assert.ok(dup.proofText.includes("周四新拍爆款.mp4"));
    assert.ok(dup.proofText.includes("SHA-256 完全一致"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("folder snapshot diff logs additions, duplicate uploads, and removals to folder-watch.jsonl", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-watch-"));
  try {
    const watchDir = path.join(tmp, "inbox");
    const outDir = path.join(tmp, "out");
    fs.mkdirSync(watchDir, { recursive: true });

    const v1 = path.join(watchDir, "a.mp4");
    fs.writeFileSync(v1, Buffer.from("video-content-alpha"));
    // Seed fingerprint index for v1
    const idx = loadFingerprintIndex(outDir);
    const fp1 = checkDuplicateFile(v1, idx);
    recordAuditFingerprint(idx, { file: v1, sha256: fp1.sha256, sizeBytes: fp1.sizeBytes, verdict: "pass", rules: ["NO_SUBTITLE"] });
    saveFingerprintIndex(outDir, idx);

    // Baseline snapshot
    const d1 = scanDirectoryDiff(watchDir, outDir);
    assert.equal(d1.fileCount, 1);

    // Employee copies v1 under a new name, adds a genuinely new file, and deletes v1
    fs.writeFileSync(path.join(watchDir, "a-renamed.mp4"), Buffer.from("video-content-alpha"));
    fs.writeFileSync(path.join(watchDir, "b-new.mp4"), Buffer.from("video-content-beta"));
    fs.unlinkSync(v1);

    const d2 = scanDirectoryDiff(watchDir, outDir);
    const types = d2.events.map((e) => e.event).sort();
    assert.deepEqual(types, ["added", "duplicate_upload", "removed"]);

    const log = readWatchLog(outDir);
    assert.ok(log.total >= 4);
    assert.ok(log.events.some((e) => e.event === "duplicate_upload" && e.proofText.includes("SHA-256 完全一致")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("review server exposes ledger path, history search /api/ledger, and /api/watch-log", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-rev-v3-"));
  const cfgPath = path.join(tmp, "compliance.config.json");
  fs.writeFileSync(cfgPath, JSON.stringify(DEFAULT_CONFIG), "utf8");
  fs.writeFileSync(
    path.join(tmp, "audit-ledger.tsv"),
    "审核时间\t结论\t命中规则\t判定说明\t文件路径\t备注\n2026-12-20 10:00:00\t违规\tR3\t命中极限词\t/tmp/old-clip.mp4\tSHA256:abcdef123456\n",
    "utf8"
  );
  fs.writeFileSync(path.join(tmp, "review-queue.json"), JSON.stringify({ items: [], stats: {} }), "utf8");
  const { server, token } = startReviewServer({ outputDir: tmp, port: 0, configPath: cfgPath });
  try {
    await new Promise((r) => server.once("listening", r));
    const port = server.address().port;

    const qRes = await fetch(`http://127.0.0.1:${port}/api/queue`, { headers: { "x-vcg-token": token } });
    assert.equal(qRes.status, 200);
    const qJson = await qRes.json();
    assert.ok(qJson.paths.ledgerPath.endsWith("audit-ledger.tsv"));
    assert.ok(qJson.paths.fingerprintPath.endsWith("fingerprint-index.json"));

    const lRes = await fetch(`http://127.0.0.1:${port}/api/ledger?q=old-clip`, { headers: { "x-vcg-token": token } });
    assert.equal(lRes.status, 200);
    const lJson = await lRes.json();
    assert.equal(lJson.total, 1);
    assert.equal(lJson.rows[0].rules, "R3");

    const wRes = await fetch(`http://127.0.0.1:${port}/api/watch-log`, { headers: { "x-vcg-token": token } });
    assert.equal(wRes.status, 200);
    const wJson = await wRes.json();
    assert.ok(wJson.logPath.endsWith("folder-watch.jsonl"));
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v0.3.0 security & edge regressions: invalid mode, raw >5% threshold, zero points, reuse gate, count >50", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-reg-"));
  try {
    // 1. Invalid mode in config must throw
    const badCfg = path.join(tmp, "bad.json");
    fs.writeFileSync(badCfg, JSON.stringify({ mode: "unknown-cloud" }), "utf8");
    assert.throws(() => loadConfig(badCfg), /无效/);

    // 2. Raw +5.04% exceeds 5% threshold even though rounded display is 5.0%
    const t504 = compareElapsedTime({ estSeconds: 1000, actualSeconds: 1050.4, context: { mode: "lite", count: 10 } });
    assert.equal(t504.exceedsThreshold, true);
    assert.ok(t504.explanation.length > 0);

    // 3. Zero nativePointsPer10kTokens returns 0 (not null)
    const zeroNat = estimateNativeTokens({ videoCount: 1, totalFrames: 6, pricing: resolvePricing({ pricing: { nativePointsPer10kTokens: 0 } }) });
    assert.equal(zeroNat.estNativePoints, 0);

    // 4. Disabled vision plans 0 frames even with --with-vision
    const noVisPlan = estimateBatchPlan(
      [{ duration: 30 }],
      { ...DEFAULT_CONFIG, mode: "lite", providers: { ...DEFAULT_CONFIG.providers, vision: { enabled: false } } },
      { probeDuration: false, withVision: true }
    );
    assert.equal(noVisPlan.totalFrames, 0);

    // 5. Fingerprint reuse blocks vision/rule upgrade bypass and increments past 50
    const f = path.join(tmp, "sample.mp4");
    fs.writeFileSync(f, Buffer.from("sample-binary-payload"));
    const idx = { byHash: {} };
    const fp = checkDuplicateFile(f, idx);
    recordAuditFingerprint(idx, { file: f, sha256: fp.sha256, sizeBytes: fp.sizeBytes, verdict: "pass", rules: ["NO_SUBTITLE"], rulesVerifiedAt: "2026-12-21", withVision: false });
    assert.equal(canReuseFingerprint(idx.byHash[fp.sha256], { rulesVerifiedAt: "2026-12-21", withVision: false }), true);
    assert.equal(canReuseFingerprint(idx.byHash[fp.sha256], { rulesVerifiedAt: "2026-12-21", withVision: true }), false);
    assert.equal(canReuseFingerprint(idx.byHash[fp.sha256], { rulesVerifiedAt: "2026-12-25", withVision: false }), false);

    for (let i = 0; i < 52; i++) {
      recordAuditFingerprint(idx, { file: f, sha256: fp.sha256, sizeBytes: fp.sizeBytes, verdict: "pass", updateLatest: false });
    }
    const nextDup = checkDuplicateFile(f, idx, { rulesVerifiedAt: "2026-12-21", withVision: false });
    assert.equal(nextDup.duplicateCount, 54);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
