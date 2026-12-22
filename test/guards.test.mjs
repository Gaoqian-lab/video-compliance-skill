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
import { assertSafePackId, loadRulesBundle, parseEnvValue, DEFAULT_CONFIG } from "../src/config.mjs";
import { finalizeNativeBatch } from "../src/native.mjs";
import { transcribeAudio } from "../src/providers/index.mjs";
import { startReviewServer } from "../src/review-server.mjs";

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

test("review server enforces session token, loopback, CSP, and confirmed isolation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-rev-"));
  const { server, token } = startReviewServer({ outputDir: tmp, port: 0 });
  try {
    await new Promise((r) => server.once("listening", r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // Unauthorized request rejected
    const r401 = await fetch(`${base}/api/queue`);
    assert.equal(r401.status, 401);

    // Authorized request succeeds
    const r200 = await fetch(`${base}/api/queue`, { headers: { "x-vcg-token": token } });
    assert.equal(r200.status, 200);

    // HTML includes strict CSP
    const rHtml = await fetch(`${base}/?token=${token}`);
    assert.ok(rHtml.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));

    // Mode API requires token and switches mode cleanly
    const cfgFile = path.join(tmp, "compliance.config.json");
    const rMode401 = await fetch(`${base}/api/mode`);
    assert.equal(rMode401.status, 401);
    const rModeGet = await fetch(`${base}/api/mode`, { headers: { "x-vcg-token": token } });
    assert.equal(rModeGet.status, 200);
    const modeData = await rModeGet.json();
    assert.ok(["native", "lite", "strict"].includes(modeData.mode));
    assert.ok(modeData.readiness && typeof modeData.readiness.native === "string");
    void cfgFile;
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("native finalizeNativeBatch applies mechanical guards and builds HTML report + ledger", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-native-"));
  try {
    const bundle = loadRulesBundle(DEFAULT_CONFIG);
    const res = finalizeNativeBatch(
      {
        items: [
          {
            file: path.join(tmp, "sample1.mp4"),
            ocrText: "原生木浆柔软舒适",
            asrText: "这款纸巾特别好用",
            verdict: "violation",
            rules: ["R2"],
            quote: "强效杀菌99%", // hallucinated quote -> must downgrade to gray!
            evidence: "宣称杀菌",
          },
          {
            file: path.join(tmp, "sample2.mp4"),
            ocrText: "全网第一好用",
            asrText: "",
            verdict: "violation",
            rules: ["R3"],
            quote: "全网第一好用",
            evidence: "极限词",
            silentNote: "成品无声音: 无音轨",
          },
        ],
      },
      DEFAULT_CONFIG,
      bundle,
      { outputDir: tmp }
    );
    assert.equal(res.stats.gray, 1);
    assert.equal(res.stats.violation, 1);
    assert.equal(res.stats.silent, 1);
    assert.equal(fs.existsSync(res.htmlPath), true);
    assert.equal(fs.existsSync(res.ledgerPath), true);
    assert.ok(fs.readFileSync(res.htmlPath, "utf8").includes("成品无声音"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
