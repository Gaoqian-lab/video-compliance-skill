import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG, ENGINE_VERSION, loadRulesBundle, parseForbiddenRegistry, PKG_ROOT } from "../src/config.mjs";
import { auditScript, buildAuditProfile, parseOcrBatch } from "../src/engine.mjs";
import { canReuseFingerprint } from "../src/fingerprint.mjs";
import { applyMechanicalGuards, enforceVisualReview } from "../src/guards.mjs";
import { buildTimestampFilter, extractSampledFrames, planContactSheets, planFrameCount, resolveSampling } from "../src/media.mjs";
import { estimateBatchPlan } from "../src/metering.mjs";
import { finalizeNativeBatch } from "../src/native.mjs";
import { resolveFfmpegBins } from "../src/ffmpeg-bootstrap.mjs";
import { parseJsonLoose } from "../src/providers/index.mjs";
import { generateStaticHtmlReport } from "../src/report-html.mjs";
import { applyFindingRelease, startReviewServer } from "../src/review-server.mjs";
import { runBatchIsolation } from "../src/isolate.mjs";
import {
  evaluateTranscript,
  mergeFindings,
  mergeRepeatedSegments,
  normalizeSegments,
  normalizeVisualFindings,
  parseTimedText,
  releaseFindings,
  resolveTimelineVerdict,
} from "../src/timeline.mjs";

const REGISTRY = {
  schema_version: "1.0",
  rules: [
    { word: "不掉屑", category: "绝对化承诺", severity: "block", safe_replacement: "不易掉屑", status: "active" },
    { word: "全网最低", category: "广告法极限词", severity: "block", safe_replacement: "整箱囤货划算", status: "active" },
    { word: "停用词甲", category: "测试", severity: "block", safe_replacement: "", status: "inactive" },
    { word: "观察词乙", category: "测试", severity: "warn", safe_replacement: "", status: "active" },
  ],
};

/** Runs `fn` with an isolated user directory so the tester's own allowlist / registry never leaks in. */
async function withUserDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-v040-"));
  const oldDir = process.env.VCG_USER_DIR;
  const oldWords = process.env.VCG_FORBIDDEN_WORDS;
  process.env.VCG_USER_DIR = path.join(tmp, "user");
  delete process.env.VCG_FORBIDDEN_WORDS;
  fs.mkdirSync(process.env.VCG_USER_DIR, { recursive: true });
  try {
    const registryPath = path.join(tmp, "forbidden_words_registry.json");
    fs.writeFileSync(registryPath, JSON.stringify(REGISTRY), "utf8");
    const config = { ...structuredClone(DEFAULT_CONFIG), forbiddenWordsPath: registryPath };
    return await fn({ tmp, config, bundle: loadRulesBundle(config), registryPath });
  } finally {
    if (oldDir === undefined) delete process.env.VCG_USER_DIR;
    else process.env.VCG_USER_DIR = oldDir;
    if (oldWords !== undefined) process.env.VCG_FORBIDDEN_WORDS = oldWords;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function seg(startSec, endSec, text, channel = "audio") {
  return { startSec, endSec, text, channel, timeSource: "exact" };
}

// ---------------------------------------------------------------- 1. 4fps sampling

test("v0.4.0 sampling defaults to 4fps and a leftover v0.3 `frames: 6` cannot bring the gap back", () => {
  assert.equal(ENGINE_VERSION, "0.4.0");
  assert.deepEqual(resolveSampling(DEFAULT_CONFIG.media), { mode: "fps", fps: 4, label: "fps4" });
  assert.equal(resolveSampling({ frames: 6 }).fps, 4);
  assert.equal(resolveSampling({}).fps, 4);
  assert.equal(resolveSampling({ fps: 0 }).fps, 4);
  assert.equal(resolveSampling({ fps: 2 }).fps, 2);
  assert.deepEqual(resolveSampling({ sampling: "count", frames: 6 }), { mode: "count", count: 6, label: "count6" });
  assert.equal(planFrameCount(1.5, resolveSampling({})), 6);
  assert.equal(planFrameCount(60, resolveSampling({})), 240);
});

test("v0.4.0 contact sheets hold 16 frames = 4 seconds with exact cell times", () => {
  const frames = Array.from({ length: 40 }, (_, i) => ({ path: `f_${i}.jpg`, timeSec: i * 0.25 }));
  const sheets = planContactSheets(frames);
  assert.equal(sheets.length, 3);
  assert.equal(sheets[0].times.length, 16);
  assert.equal(sheets[0].startSec, 0);
  assert.equal(sheets[0].endSec, 3.75);
  assert.equal(sheets[1].startSec, 4);
  assert.equal(sheets[2].times.length, 8);
  assert.ok(buildTimestampFilter(4).startsWith("pad=iw:ih+44"));
});

test("v0.4.0 cost plan counts frames once and charges sheets per vision pass", () => {
  const cfg = { ...DEFAULT_CONFIG, mode: "lite" };
  const plan = estimateBatchPlan([{ duration: 30 }], cfg, { probeDuration: false });
  assert.equal(plan.totalFrames, 120);
  assert.equal(plan.totalSheets, 8);
  const withVision = estimateBatchPlan([{ duration: 30 }], cfg, { probeDuration: false, withVision: true });
  assert.equal(withVision.totalFrames, 120);
  assert.ok(withVision.estCostRmb > plan.estCostRmb);
});

const ffmpegBins = resolveFfmpegBins();
test("v0.4.0 real ffmpeg run: 5s clip gives ~20 frames and 2 stamped sheets", { skip: ffmpegBins.ready ? false : "ffmpeg not installed" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-ff-"));
  try {
    const clip = path.join(tmp, "clip.mp4");
    const made = spawnSync(
      ffmpegBins.ffmpeg,
      ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x568:rate=25:duration=5", "-pix_fmt", "yuv420p", clip],
      { encoding: "utf8" }
    );
    assert.equal(made.status, 0, made.stderr);
    const outDir = path.join(tmp, "100% frames");
    const res = extractSampledFrames(clip, outDir, DEFAULT_CONFIG.media);
    assert.ok(res.frames.length >= 19 && res.frames.length <= 21, `frames=${res.frames.length}`);
    assert.equal(res.frames[1].timeSec, 0.25);
    assert.equal(res.complete, true);
    assert.equal(res.sheets.length, 2);
    assert.equal(res.sheets[0].timestampBurned, true);
    assert.ok(res.sheets.every((s) => fs.existsSync(s.path)));
    // A second run in the same folder must not count stale pictures
    assert.equal(extractSampledFrames(clip, outDir, DEFAULT_CONFIG.media).frames.length, res.frames.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 2. timeline

test("v0.4.0 parses SRT, whisper and bracket timestamps without dropping text", () => {
  const srt = parseTimedText("1\n00:00:01,500 --> 00:00:03,000\n第一句\n\n2\n00:00:03,000 --> 00:00:04,000\n第二句\n");
  assert.deepEqual(srt.map((s) => [s.startSec, s.endSec, s.text]), [[1.5, 3, "第一句"], [3, 4, "第二句"]]);
  const whisper = parseTimedText("[00:00:00.000 --> 00:00:02.500]   这款纸很好用");
  assert.deepEqual([whisper[0].startSec, whisper[0].endSec, whisper[0].text], [0, 2.5, "这款纸很好用"]);
  assert.equal(parseTimedText("[12.5s] 点这里")[0].startSec, 12.5);
  assert.equal(parseTimedText("没有时间的一句。还有一句").length, 2);
  assert.equal(parseTimedText("[3]层加厚")[0].text, "[3]层加厚");
});

test("v0.4.0 every finding carries seconds, quote, channel, verdict, rule, reason, suggestion and allowlist state", async () => {
  await withUserDir(({ bundle }) => {
    const res = evaluateTranscript({
      audioSegments: [seg(0, 2, "这款纸柔软好用"), seg(2, 5, "而且擦完不掉屑"), seg(8, 10, "强力杀菌")],
      ocrSegments: [seg(20, 21, "国家级品质", "ocr")],
      bundle,
    });
    assert.equal(res.findings.length, 3);
    const [a, b, c] = res.findings;
    assert.equal(a.startSec, 2);
    assert.equal(a.endSec, 5);
    assert.ok(a.timeSec >= 2 && a.timeSec <= 5);
    assert.equal(a.quote, "而且擦完不掉屑");
    assert.equal(a.verdict, "violation");
    assert.equal(a.replacement, "不易掉屑");
    assert.ok(a.suggestion.includes("不易掉屑"));
    assert.equal(a.whitelisted, false);
    assert.equal(b.ruleId, "R2");
    assert.equal(b.channel, "audio");
    assert.equal(c.channel, "ocr");
    assert.equal(c.timeSec, 20);
    assert.ok(res.findings.every((f) => f.id && f.reason && f.suggestion));
  });
});

test("v0.4.0 model findings are located by quote, merged with prescan hits, and semantic ones kept", async () => {
  await withUserDir(({ bundle }) => {
    const res = evaluateTranscript({
      audioSegments: [seg(0, 3, "全网最低就在今天"), seg(6, 9, "孩子病了我实在没钱了")],
      modelRaw: {
        verdict: "violation",
        findings: [
          { timeSec: 99, channel: "audio", verdict: "violation", rules: ["R4"], quote: "全网最低", evidence: "价格断言" },
          { timeSec: 6, channel: "audio", verdict: "gray", rules: ["R1"], quote: "实在没钱了", evidence: "苦情叙事" },
        ],
      },
      bundle,
    });
    assert.equal(res.findings.length, 2);
    assert.equal(res.findings[0].source, "prescan+model");
    assert.equal(res.findings[0].startSec, 0);
    assert.equal(res.findings[1].ruleId, "R1");
    assert.equal(res.findings[1].startSec, 6);
  });
});

test("v0.4.0 the same words spoken and subtitled at one moment become a single finding", async () => {
  await withUserDir(({ bundle }) => {
    const res = evaluateTranscript({
      audioSegments: [seg(1, 3, "强力杀菌")],
      ocrSegments: [seg(1.5, 3.25, "强力杀菌", "ocr")],
      bundle,
    });
    assert.equal(res.findings.length, 1);
    assert.deepEqual(res.findings[0].channels, ["audio", "ocr"]);
  });
});

test("v0.4.0 consecutive OCR frames collapse into one range, later repeats stay separate", () => {
  const merged = mergeRepeatedSegments([
    seg(1, 1.25, "限时特惠", "ocr"),
    seg(1.25, 1.5, "限时特惠", "ocr"),
    seg(9, 9.25, "限时特惠", "ocr"),
  ]);
  assert.deepEqual(merged.map((s) => [s.startSec, s.endSec]), [[1, 1.5], [9, 9.25]]);
});

// ---------------------------------------------------------------- 3. deterministic prescan

test("v0.4.0 registry parser honours status and severity, and rejects a broken file", () => {
  const words = parseForbiddenRegistry(REGISTRY);
  assert.deepEqual(words.map((w) => w.word), ["不掉屑", "全网最低", "观察词乙"]);
  assert.equal(words[2].verdict, "gray");
  assert.deepEqual(parseForbiddenRegistry(["甲词"]).map((w) => w.word), ["甲词"]);
  assert.throws(() => parseForbiddenRegistry({ foo: 1 }), /格式无效/);
  assert.throws(() => loadRulesBundle({ ...DEFAULT_CONFIG, forbiddenWordsPath: "/nonexistent/words.json" }), /未找到指定的外部违禁词表/);
});

test("v0.4.0 prescan catches banned words even when the model says pass", async () => {
  await withUserDir(({ bundle }) => {
    const res = evaluateTranscript({ audioSegments: [seg(0, 2, "真的不掉屑")], modelRaw: { verdict: "pass", findings: [] }, bundle });
    assert.equal(resolveTimelineVerdict(res.findings).verdict, "violation");
  });
});

test("v0.4.0 prescan sees through spacing, full-width characters and a word cut between two ASR lines", async () => {
  await withUserDir(({ bundle }) => {
    const scan = (...audioSegments) => evaluateTranscript({ audioSegments, bundle }).findings;
    assert.equal(scan(seg(0, 1, "杀 菌效果好"))[0].ruleId, "R2");
    assert.equal(scan(seg(0, 1, "１００％好纸"))[0].ruleId, "R3");
    const cut = scan(seg(0, 1, "这价格国家"), seg(1, 2, "级的"));
    assert.equal(cut.length, 1);
    assert.equal(cut[0].verdict, "gray");
    // A finished sentence is never glued to the next one
    assert.equal(scan(seg(0, 1, "这价格国家。"), seg(1, 2, "级的")).length, 0);
  });
});

test("v0.4.0 prescan avoids everyday false positives and treats negated clauses as gray", async () => {
  await withUserDir(({ bundle }) => {
    const scan = (text) => evaluateTranscript({ audioSegments: [seg(0, 2, text)], bundle }).findings;
    assert.equal(scan("我第一次用这个纸").length, 0);
    assert.equal(scan("来个暴力测试").length, 0);
    assert.equal(scan("口感QQ弹弹").length, 0);
    assert.equal(scan("全网第一")[0].verdict, "violation");
    assert.equal(scan("它没有杀菌功能")[0].verdict, "gray");
    assert.equal(scan("它不仅杀菌还柔软")[0].verdict, "violation");
    assert.equal(scan("价格不贵，杀菌还强")[0].verdict, "violation");
    assert.equal(scan("特别杀菌")[0].verdict, "violation");
  });
});

test("v0.4.0 text printed on packaging is flagged gray, not violation", async () => {
  await withUserDir(({ bundle }) => {
    const ocrSegments = [{ ...seg(0, 2, "医用级", "ocr"), layer: "package" }];
    assert.equal(evaluateTranscript({ ocrSegments, bundle }).findings[0].verdict, "gray");
  });
});

// ---------------------------------------------------------------- 4. visual review guard

test("v0.4.0 unfinished visual review can never be pass", () => {
  for (const visualStatus of ["", "skipped", "failed", "partial", "incomplete", "disabled"]) {
    const r = enforceVisualReview({ verdict: "pass", hasVisualTrack: true, visualStatus });
    assert.equal(r.verdict, "gray");
    assert.ok(r.rules.includes("VISUAL_UNREVIEWED"));
  }
  assert.equal(enforceVisualReview({ verdict: "pass", hasVisualTrack: true, visualStatus: "completed" }).verdict, "pass");
  assert.equal(enforceVisualReview({ verdict: "violation", hasVisualTrack: true, visualStatus: "failed" }).verdict, "violation");
  assert.equal(enforceVisualReview({ verdict: "pass", hasVisualTrack: false }).verdict, "pass");
});

test("v0.4.0 unusable vision / OCR output counts as not reviewed", async () => {
  await withUserDir(({ bundle }) => {
    assert.equal(normalizeVisualFindings({}, bundle).valid, false);
    assert.equal(normalizeVisualFindings(null, bundle).valid, false);
    assert.equal(normalizeVisualFindings({ verdict: "pass" }, bundle).valid, true);
    assert.throws(() => parseOcrBatch({}, { startSec: 0, endSec: 4 }), /格式无效/);
    assert.deepEqual(parseOcrBatch({ lines: [] }, { startSec: 0, endSec: 4 }), []);
    // Seconds outside the pictures of this batch are pulled back into range
    assert.equal(parseOcrBatch({ lines: [{ startSec: 50, text: "你好呀" }] }, { startSec: 4, endSec: 7.75 })[0].startSec, 7.75);
    const vis = normalizeVisualFindings(
      { verdict: "violation", findings: [{ timeSec: 5.25, verdict: "violation", rules: ["R9"], evidence: "出现国旗" }] },
      bundle,
      { startSec: 4, endSec: 7.75 }
    ).findings;
    assert.equal(vis[0].timeSec, 5.25);
    assert.equal(vis[0].channel, "visual");
    assert.equal(resolveTimelineVerdict(mergeFindings(vis)).verdict, "violation");
  });
});

test("v0.4.0 native finalize passes only when every sheet is confirmed and the red-line verdict exists", async () => {
  await withUserDir(({ tmp, config, bundle }) => {
    const base = { frameStatus: "ok", frames: ["a.jpg"], framesComplete: true, duration: 8, asrStatus: "completed", asrText: "这款纸巾柔软好用", silentNote: "" };
    const sheets = [{ index: 1, path: "/x/sheet_1.jpg" }, { index: 2, path: "/x/sheet_2.jpg" }];
    const ids = ["ok", "half", "novis", "badframes", "banned"];
    const items = ids.map((id) => ({ ...base, id, file: path.join(tmp, `${id}.mp4`), sheets }));
    items[3].framesComplete = false;
    items[4].asrText = "这款纸巾不掉屑";
    fs.writeFileSync(path.join(tmp, "native-prepare.json"), JSON.stringify({ engineVersion: ENGINE_VERSION, batchId: "b1", items }), "utf8");
    const judged = { ocrStatus: "confirmed_empty", verdict: "pass", findings: [], visionVerdict: "pass", reviewedSheets: [1, 2] };
    const res = finalizeNativeBatch(
      {
        batchId: "b1",
        items: [
          { ...judged, id: "ok" },
          { ...judged, id: "half", reviewedSheets: [1, 1, 7] },
          { ...judged, id: "novis", visionVerdict: undefined, visionFindings: [] },
          { ...judged, id: "badframes" },
          // The host model "forgot" the banned sentence and handed in a cleaned transcript
          { ...judged, id: "banned", asrText: "这款纸巾很好" },
        ],
      },
      config,
      bundle,
      { outputDir: tmp }
    );
    const verdicts = Object.fromEntries(res.results.map((r) => [path.basename(r.file, ".mp4"), r.verdict]));
    assert.deepEqual(verdicts, { ok: "pass", half: "gray", novis: "gray", badframes: "gray", banned: "violation" });
    assert.equal(res.results[0].visualReview.status, "completed");
    assert.ok(fs.readFileSync(res.htmlPath, "utf8").includes("不易掉屑"));
  });
});

test("v0.4.0 conclusions from the 6-frame engine are not reused, human decisions are", async () => {
  await withUserDir(({ config, bundle }) => {
    const auditProfile = buildAuditProfile(config, bundle);
    assert.ok(auditProfile.startsWith("0.4.0|fps4|"));
    const old = { latestVerdict: "pass", latestRules: ["NO_SUBTITLE"], latestRulesVerifiedAt: "2026-12-21", latestWithVision: true };
    const opts = { rulesVerifiedAt: "2026-12-21", withVision: true, auditProfile };
    assert.equal(canReuseFingerprint(old, opts), false);
    assert.equal(canReuseFingerprint({ ...old, latestAuditProfile: "incomplete" }, opts), false);
    assert.equal(canReuseFingerprint({ ...old, latestAuditProfile: auditProfile }, opts), true);
    assert.equal(canReuseFingerprint({ ...old, latestRules: ["HUMAN_REVIEW_PASS"] }, opts), false); // forged rule without trusted provenance
    assert.equal(canReuseFingerprint({ ...old, latestRules: ["HUMAN_REVIEW_PASS"], latestHumanDecided: true }, opts), true);
  });
});

// ---------------------------------------------------------------- 5. allowlist granularity

test("v0.4.0 an allowlisted phrase releases its own sentence only", async () => {
  await withUserDir(({ bundle }) => {
    const safePhrases = [{ phrase: "全网第一好用" }];
    const res = evaluateTranscript({ audioSegments: [seg(0, 2, "全网第一好用"), seg(3, 5, "还能杀菌")], bundle, safePhrases });
    assert.deepEqual(res.findings.map((f) => [f.whitelisted, f.whitelistScope]), [[true, "permanent"], [false, null]]);
    const out = resolveTimelineVerdict(res.findings);
    assert.equal(out.verdict, "violation");
    assert.ok(out.rules.includes("R2") && !out.rules.includes("R3"));
    // The word alone, outside the approved sentence, is still a hit
    assert.equal(evaluateTranscript({ audioSegments: [seg(0, 2, "销量第一")], bundle, safePhrases }).findings[0].whitelisted, false);
    // Everything released -> pass
    const only = evaluateTranscript({ audioSegments: [seg(0, 2, "全网第一好用")], bundle, safePhrases });
    assert.deepEqual(resolveTimelineVerdict(only.findings), { verdict: "pass", rules: ["USER_SAFE_PHRASE"] });
  });
});

test("v0.4.0 single-judgment guard no longer clears a video that has other hits", () => {
  const KEYWORDS = { R2: ["杀菌"], R3: ["第一"] };
  const run = (quote, ocrText) =>
    applyMechanicalGuards({
      rawJudge: { verdict: "violation", rules: ["R2"], quote, evidence: "测试" },
      ocrText,
      keywordsByRule: KEYWORDS,
      safePhrases: [{ phrase: "湿水依旧柔韧" }],
    });
  assert.equal(run("湿水依旧柔韧", "湿水依旧柔韧").verdict, "pass");
  assert.equal(run("湿水依旧柔韧", "湿水依旧柔韧\n强力杀菌").verdict, "gray");
  // A quote that smuggles a banned word next to the approved phrase is not released
  assert.equal(run("湿水依旧柔韧还杀菌", "湿水依旧柔韧还杀菌").verdict, "violation");
});

test("v0.4.0 review station separates one-off release from the permanent allowlist", async () => {
  await withUserDir(async ({ tmp, bundle }) => {
    const res = evaluateTranscript({ audioSegments: [seg(0, 2, "全网第一"), seg(3, 5, "还能杀菌")], bundle });
    const item = {
      id: "v1",
      file: path.join(tmp, "v1.mp4"),
      fileName: "v1.mp4",
      verdict: "violation",
      rules: ["R3", "R2"],
      evidence: "x",
      timeline: res.findings,
      channelIssues: [],
      visualReview: { status: "completed" },
    };
    const gap = structuredClone({ ...item, visualReview: { status: "incomplete" } });
    for (const f of gap.timeline) applyFindingRelease(gap, { findingId: f.id });
    assert.equal(gap.verdict, "gray"); // releasing sentences does not replace the missing visual review

    const legacy = { verdict: "violation", rules: ["R3"], quote: "全网第一" };
    assert.equal(applyFindingRelease(legacy, { phrase: "全网第一" }).released, 0);
    assert.equal(legacy.verdict, "violation");

    fs.writeFileSync(path.join(tmp, "audit-ledger.tsv"), "时间\t判定\t规则ID\t证据\t原文件路径\t隔离路径\n", "utf8");
    fs.writeFileSync(path.join(tmp, "review-queue.json"), JSON.stringify({ items: [item] }), "utf8");
    const cfg = path.join(tmp, "compliance.config.json");
    fs.writeFileSync(cfg, JSON.stringify(DEFAULT_CONFIG), "utf8");
    const { server, token } = startReviewServer({ outputDir: tmp, port: 0, configPath: cfg });
    try {
      await new Promise((r) => server.once("listening", r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const decide = async (body) => {
        const r = await fetch(`${base}/api/decide`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-vcg-token": token },
          body: JSON.stringify({ id: "v1", ...body }),
        });
        return { status: r.status, json: await r.json() };
      };
      const phraseFile = path.join(process.env.VCG_USER_DIR, "safe-phrases.tsv");
      const once = await decide({ action: "release_finding", findingId: "f1" });
      assert.equal(once.status, 200);
      assert.equal(once.json.item.timeline[0].whitelistScope, "once");
      assert.equal(once.json.item.verdict, "violation");
      assert.equal(fs.existsSync(phraseFile), false);
      assert.equal((await decide({ action: "release_finding", findingId: "f99" })).status, 404);

      const forever = await decide({ action: "allow_phrase", phrase: "还能杀菌" });
      assert.equal(forever.json.item.timeline[1].whitelistScope, "permanent");
      assert.equal(forever.json.item.verdict, "pass");
      assert.ok(fs.readFileSync(phraseFile, "utf8").includes("还能杀菌"));
    } finally {
      server.close();
    }
  });
});

// ---------------------------------------------------------------- 6. script audit

test("v0.4.0 auditScript judges timed JSON lines without any video file", async () => {
  await withUserDir(async ({ config, bundle }) => {
    const report = await auditScript(
      { segments: [
        { startSec: 0, endSec: 2, text: "姐妹们看这款纸" },
        { startSec: 2, endSec: 4.5, text: "擦完真的不掉屑" },
        { startSec: 4.5, endSec: 6, text: "点下方小黄车" },
      ] },
      config,
      bundle
    );
    assert.equal(report.type, "script");
    assert.equal(report.verdict, "violation");
    assert.deepEqual(report.lines.map((l) => l.verdict), ["pass", "violation", "pass"]);
    assert.equal(report.timeline[0].startSec, 2);
    assert.equal(report.timeline[0].replacement, "不易掉屑");
    assert.equal(report.timeEstimated, false);
    assert.equal(report.channels.semantic, "skipped");
  });
});

test("v0.4.0 auditScript supports plain text, one-off release, custom judge and judge failure", async () => {
  await withUserDir(async ({ config, bundle }) => {
    const plain = await auditScript("这款纸很柔软。全网第一好用！", config, bundle, { durationSec: 6 });
    assert.equal(plain.timeEstimated, true);
    assert.equal(plain.timeline[0].timeSource, "estimated");
    assert.equal(plain.lines.at(-1).endSec, 6);

    const once = await auditScript("全网第一好用", config, bundle, { releaseOnce: ["全网第一好用"] });
    assert.equal(once.verdict, "pass");
    assert.equal(once.timeline[0].whitelistScope, "once");
    assert.equal(loadRulesBundle(config).safePhrases.length, 0);

    const judged = await auditScript("家里实在揭不开锅了", config, bundle, {
      judge: async () => ({ verdict: "gray", findings: [{ verdict: "gray", rules: ["R1"], quote: "实在揭不开锅了", evidence: "苦情" }] }),
    });
    assert.equal(judged.verdict, "gray");
    assert.equal(judged.channels.semantic, "completed");

    const failed = await auditScript("这款纸很柔软", config, bundle, { judge: async () => { throw new Error("boom"); } });
    assert.equal(failed.verdict, "gray");
    assert.ok(failed.rules.includes("CHANNEL_INCOMPLETE"));

    await assert.rejects(() => auditScript("", config, bundle), /台词内容为空/);
    await assert.rejects(() => auditScript([{ startSec: 1 }], config, bundle), /缺少 text/);
  });
});

test("v0.4.0 untimed OCR text is reported as not located instead of a made-up second", async () => {
  await withUserDir(({ bundle }) => {
    const ocrSegments = normalizeSegments("国家级品质", { channel: "ocr" });
    const f = evaluateTranscript({ ocrSegments, bundle }).findings[0];
    assert.equal(f.timeSec, null);
    assert.equal(f.timeSource, "none");
  });
});

test("v0.4.0 CLI audit-script prints pure JSON and reads stdin", async () => {
  await withUserDir(({ tmp, registryPath }) => {
    const cli = path.join(PKG_ROOT, "src", "cli.mjs");
    const run = (args, input) => spawnSync(process.execPath, [cli, "audit-script", ...args], { encoding: "utf8", input, cwd: tmp, env: process.env });
    const script = path.join(tmp, "script.json");
    fs.writeFileSync(script, JSON.stringify([{ startSec: 1, endSec: 3, text: "真的不掉屑" }]), "utf8");
    const fromFile = run([script, "--forbidden-words", registryPath, "--json"]);
    assert.equal(fromFile.status, 0, fromFile.stderr);
    assert.equal(JSON.parse(fromFile.stdout).timeline[0].replacement, "不易掉屑");
    const fromStdin = run(["-", "--json"], "[1s - 2s] 强力杀菌");
    assert.equal(JSON.parse(fromStdin.stdout).timeline[0].startSec, 1);
    assert.equal(run([path.join(tmp, "missing.json"), "--json"]).status, 1);
  });
});

// ---------------------------------------------------------------- 7. Codex QA & DSH audit regressions

test("v0.4.0 P0-01: second mergeFindings assigns unique IDs and release_finding releases only 1 item", async () => {
  await withUserDir(({ bundle }) => {
    const textRes = evaluateTranscript({ audioSegments: [seg(6, 8, "强力杀菌")], bundle });
    const visRes = normalizeVisualFindings(
      { verdict: "violation", findings: [{ timeSec: 1.0, verdict: "violation", rules: ["R9"], evidence: "画面红线" }] },
      bundle,
      { startSec: 0, endSec: 4 }
    );
    const merged = mergeFindings(textRes.findings, visRes.findings);
    assert.deepEqual(merged.map((f) => f.id), ["f1", "f2"]);
    const rel = releaseFindings(merged, { findingId: "f1" });
    assert.equal(rel.released, 1);
    assert.equal(resolveTimelineVerdict(rel.timeline).verdict, "violation");
    // Duplicate IDs injected manually must be rejected rather than releasing 2 items
    assert.throws(() => releaseFindings([{ ...merged[0], id: "f1" }, { ...merged[1], id: "f1" }], { findingId: "f1" }), /重复的命中项 ID/);
  });
});

test("v0.4.0 P0-02: malformed vision and OCR payloads are rejected and never pass", async () => {
  await withUserDir(({ bundle }) => {
    assert.equal(normalizeVisualFindings({ findings: [] }, bundle).valid, false);
    assert.equal(normalizeVisualFindings({ verdict: "incomplete", findings: [] }, bundle).valid, false);
    assert.equal(normalizeVisualFindings({ verdict: "pass", findings: [null] }, bundle).valid, false);
    assert.throws(() => parseOcrBatch({ lines: [{ typo: "杀菌" }] }, { startSec: 0, endSec: 4 }), /格式无效/);
  });
});

test("v0.4.0 P0-03: native finalize blocks reviewedSheets overflow, missing sheets, legacy manifest, and empty pending ASR", async () => {
  await withUserDir(({ tmp, config, bundle }) => {
    const sheets = [{ index: 1, path: "/x/s1.jpg" }, { index: 2, path: "/x/s2.jpg" }];
    const items = [
      { id: "overflow", file: path.join(tmp, "a.mp4"), frameStatus: "ok", frames: ["a.jpg"], framesComplete: true, sheets, duration: 8, asrStatus: "confirmed_empty", asrText: "" },
      { id: "nosheets", file: path.join(tmp, "b.mp4"), frameStatus: "ok", frames: ["a.jpg"], framesComplete: true, sheets: [], duration: 4, asrStatus: "confirmed_empty", asrText: "" },
      { id: "pendingasr", file: path.join(tmp, "c.mp4"), frameStatus: "ok", frames: ["a.jpg"], framesComplete: true, sheets, duration: 8, asrStatus: "pending", asrText: "" },
    ];
    fs.writeFileSync(path.join(tmp, "native-prepare.json"), JSON.stringify({ engineVersion: ENGINE_VERSION, batchId: "b2", items }), "utf8");
    const res = finalizeNativeBatch(
      {
        batchId: "b2",
        items: [
          { id: "overflow", ocrStatus: "confirmed_empty", verdict: "pass", visionVerdict: "pass", reviewedSheets: 99 },
          { id: "nosheets", ocrStatus: "confirmed_empty", verdict: "pass", visionVerdict: "pass", reviewedSheets: [] },
          { id: "pendingasr", ocrStatus: "confirmed_empty", asrStatus: "completed", asrText: "", verdict: "pass", visionVerdict: "pass", reviewedSheets: [1, 2] },
        ],
      },
      config,
      bundle,
      { outputDir: tmp }
    );
    assert.deepEqual(res.results.map((r) => r.verdict), ["gray", "gray", "gray"]);
  });
});

test("v0.4.0 P0-05 & P1-08: one-off release never pollutes fingerprint cache and preserves SHA-256 in ledger", async () => {
  await withUserDir(async ({ tmp, bundle }) => {
    const sha = "a".repeat(64);
    const res = evaluateTranscript({ audioSegments: [seg(0, 2, "全网第一"), seg(3, 5, "强力杀菌")], bundle });
    const vidFile = path.join(tmp, "v1.mp4");
    fs.writeFileSync(vidFile, "dummy", "utf8");
    const item = {
      id: "v1",
      file: vidFile,
      fileName: "v1.mp4",
      sha256: sha,
      verdict: "violation",
      rules: ["R3", "R2"],
      evidence: "x",
      timeline: res.findings,
      channelIssues: [],
      visualReview: { status: "completed" },
    };
    fs.writeFileSync(path.join(tmp, "audit-ledger.tsv"), "时间\t判定\t规则ID\t证据\t原文件路径\t隔离路径\n", "utf8");
    fs.writeFileSync(path.join(tmp, "review-queue.json"), JSON.stringify({ items: [item] }), "utf8");
    fs.writeFileSync(
      path.join(tmp, "fingerprint-index.json"),
      JSON.stringify({
        version: 1,
        byHash: {
          [sha]: {
            sha256: sha,
            latestVerdict: "violation",
            latestRules: ["R3", "R2"],
            latestRulesVerifiedAt: bundle.verifiedAt,
            latestWithVision: true,
            latestAuditProfile: "p",
            latestTimeline: res.findings,
            occurrences: [],
          },
        },
      }),
      "utf8"
    );
    const cfg = path.join(tmp, "compliance.config.json");
    fs.writeFileSync(cfg, JSON.stringify(DEFAULT_CONFIG), "utf8");
    const { server, token } = startReviewServer({ outputDir: tmp, port: 0, configPath: cfg });
    try {
      await new Promise((r) => server.once("listening", r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await fetch(`${base}/api/decide`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-vcg-token": token },
        body: JSON.stringify({ id: "v1", action: "release_finding", findingId: "f1" }),
      });
      assert.equal(r.status, 200);
      // Fingerprint index must still show original violation, NOT overwritten with once-released state
      const fp = JSON.parse(fs.readFileSync(path.join(tmp, "fingerprint-index.json"), "utf8"));
      assert.equal(fp.byHash[sha].latestVerdict, "violation");
      // Ledger must retain SHA256 so batch isolation keeps expectedShaPrefix
      const iso = runBatchIsolation(path.join(tmp, "audit-ledger.tsv"), { apply: false });
      assert.equal(iso.todo[0].expectedShaPrefix, sha);
    } finally {
      server.close();
    }
    // canReuseFingerprint must reject any entry containing a once-scoped whitelist
    assert.equal(
      canReuseFingerprint(
        {
          latestVerdict: "pass",
          latestRulesVerifiedAt: "2026-12-21",
          latestWithVision: true,
          latestTimeline: [{ whitelisted: true, whitelistScope: "once" }],
        },
        { rulesVerifiedAt: "2026-12-21", withVision: true }
      ),
      false
    );
  });
});

test("v0.4.0 P0-06: permanent phrase release clears only the covered occurrence in the same sentence", async () => {
  await withUserDir(({ bundle }) => {
    const res = evaluateTranscript({ audioSegments: [seg(0, 4, "这款杀菌，另一款杀菌")], bundle });
    assert.equal(res.findings.length, 2);
    const rel = releaseFindings(res.findings, { phrase: "这款杀菌" });
    assert.equal(rel.released, 1);
    assert.equal(rel.timeline[0].whitelisted, true);
    assert.equal(rel.timeline[1].whitelisted, false);
    assert.equal(resolveTimelineVerdict(rel.timeline).verdict, "violation");
  });
});

test("v0.4.0 P1-01~P1-05, P1-10, P1-11 & DSH balanced JSON parser regressions", async () => {
  await withUserDir(async ({ tmp, config, bundle }) => {
    // P1-01: negation at 0s must NOT suppress unrelated OCR violation at 20s
    const negRes = evaluateTranscript({
      audioSegments: [seg(0, 2, "不杀菌")],
      ocrSegments: [seg(20, 22, "杀菌", "ocr")],
      bundle,
    });
    assert.ok(negRes.findings.some((f) => f.channel === "ocr" && f.verdict === "violation"));
    assert.equal(resolveTimelineVerdict(negRes.findings).verdict, "violation");

    // P1-02: reference ASR keeps unapproved second occurrence at 14s
    const refRes = evaluateTranscript({
      audioSegments: [seg(0, 2, "这款杀菌")],
      referenceAudioSegments: [seg(0, 2, "这款杀菌"), seg(14, 16, "强力杀菌")],
      bundle,
      safePhrases: [{ phrase: "这款杀菌" }],
    });
    assert.equal(refRes.findings.filter((f) => !f.whitelisted).length, 1);

    // P1-03: audio at 1-2s and OCR at 3-4s do not merge
    const sepRes = evaluateTranscript({
      audioSegments: [seg(1, 2, "杀菌")],
      ocrSegments: [seg(3, 4, "杀菌", "ocr")],
      bundle,
    });
    assert.equal(sepRes.findings.length, 2);

    // P1-04: 1.00% is not 100%, VX abc123 is caught, zero-width space is stripped
    assert.equal(evaluateTranscript({ audioSegments: [seg(0, 2, "含水量1.00%")], bundle }).findings.length, 0);
    assert.equal(evaluateTranscript({ audioSegments: [seg(0, 2, "加VX abc123领取")], bundle }).findings.length, 1);
    assert.equal(evaluateTranscript({ audioSegments: [seg(0, 2, "强力杀\u200b菌")], bundle }).findings.length, 1);

    // P1-05: unbracketed inline arrow text is preserved; nested non-string text rejected in strict mode
    const parsedInline = parseTimedText("普通介绍\n00:01 --> 00:02 强力杀菌");
    assert.equal(parsedInline.length, 2);
    assert.equal(parsedInline[1].text, "强力杀菌");
    assert.throws(() => normalizeSegments([{ text: { bad: 1 } }], { strict: true }), /必须为字符串/);

    // P1-10: static HTML report redacts absolute paths in timeline fields
    const htmlPath = generateStaticHtmlReport({
      outputDir: tmp,
      bundle,
      stats: { pass: 0, gray: 1, violation: 0, error: 0, silent: 0 },
      results: [
        {
          fileName: "demo.mp4",
          verdict: "gray",
          rules: ["R2"],
          evidence: "ok",
          timeline: [
            {
              timeSec: 1,
              timeSource: "exact",
              channel: "audio",
              verdict: "gray",
              ruleIds: ["R2"],
              quote: "来自 /Users/secret/private/demo.mp4 的口播",
              reason: "路径 /Users/secret/private/file.txt 触发",
              suggestion: "检查 C:\\Users\\secret\\clip.mp4",
              whitelisted: false,
            },
          ],
        },
      ],
    });
    const html = fs.readFileSync(htmlPath, "utf8");
    assert.equal(html.includes("/Users/secret"), false);
    assert.equal(html.includes("C:\\Users\\secret"), false);

    // P1-11: native mode + --with-llm refuses to silently call cloud API
    await assert.rejects(() => auditScript("这款纸很柔软", { ...config, mode: "native" }, bundle, { withLlm: true }), /native 原生免配模式/);

    // DSH ①: balanced-brace JSON extraction handles multiple {} objects and braces inside strings
    assert.deepEqual(
      parseJsonLoose('说明如下：{"verdict":"pass","note":"含}字符"} 附加示例 {"other":1}'),
      { verdict: "pass", note: "含}字符" }
    );

    // Round 2 edge regressions
    assert.equal(normalizeVisualFindings({ verdict: "pass", findings: "none" }, bundle).valid, false);
    assert.throws(() => parseOcrBatch({ lines: [], status: "incomplete" }, { startSec: 0, endSec: 4 }), /未完成/);
    assert.equal(evaluateTranscript({ audioSegments: [seg(0, 2, "含水量１．００％")], bundle }).findings.length, 0);
    // Cross-channel different surrounding text must not merge and must not co-release
    const cross = evaluateTranscript({
      audioSegments: [seg(0, 1, "这款杀菌")],
      ocrSegments: [seg(1.25, 2, "另一款杀菌", "ocr")],
      bundle,
    });
    assert.equal(cross.findings.length, 2);
    assert.equal(resolveTimelineVerdict(releaseFindings(cross.findings, { phrase: "这款杀菌" }).timeline).verdict, "violation");
    // Mixed findingId + phrase rejected
    assert.throws(() => releaseFindings(cross.findings, { findingId: "f1", phrase: "这款杀菌" }), /不能同时传入/);
    // Quoted absolute path (including apostrophes/spaces inside quotes) in HTML report is redacted
    const html2Path = generateStaticHtmlReport({
      outputDir: tmp,
      bundle,
      stats: { pass: 0, gray: 1, violation: 0, error: 0, silent: 0 },
      results: [{ fileName: "q.mp4", verdict: "gray", rules: ["R2"], evidence: `open '/Users/demo/private/clip.mp4' and '/Users/private/O'Neil Family/confidential.mp4' and "/Users/private/O'Neil/secret.mp4" done`, timeline: [] }],
    });
    const html2 = fs.readFileSync(html2Path, "utf8");
    assert.equal(html2.includes("/Users/demo"), false);
    assert.equal(html2.includes("O'Neil"), false);
    assert.equal(html2.includes("confidential.mp4"), false);
    // Explicit null findings rejected
    assert.equal(normalizeVisualFindings({ verdict: "pass", findings: null }, bundle).valid, false);
    // Untimed OCR and timed audio with same quote stay separate
    const untimedOcr = evaluateTranscript({
      audioSegments: [seg(0, 2, "强力杀菌")],
      ocrSegments: [{ startSec: null, endSec: null, text: "强力杀菌", channel: "ocr", timeSource: "none" }],
      bundle,
    });
    assert.equal(untimedOcr.findings.length, 2);
  });
});
