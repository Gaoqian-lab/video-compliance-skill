#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendSafePhrase,
  appendSafelist,
  ENGINE_VERSION,
  isLoopbackUrl,
  loadConfig,
  loadDotEnv,
  loadRulesBundle,
  PKG_ROOT,
  saveModeToConfig,
  STANDARD_DISCLAIMER,
  VALID_MODES,
} from "./config.mjs";
import { auditScript, estimateAuditPlan, runBatchAudit } from "./engine.mjs";
import { ensureFfmpeg, resolveFfmpegBins } from "./ffmpeg-bootstrap.mjs";
import { runBatchIsolation } from "./isolate.mjs";
import { collectVideoFiles, resolveSampling } from "./media.mjs";
import { formatPostAuditSummary, formatPreAuditSummary } from "./metering.mjs";
import { finalizeNativeBatch, prepareNativeBatch } from "./native.mjs";
import { checkOllamaReachable, hasLocalWhisper, resolveApiKey } from "./providers/index.mjs";
import { generateStaticHtmlReport } from "./report-html.mjs";
import { startReviewServer } from "./review-server.mjs";
import { formatSec } from "./timeline.mjs";
import { scanDirectoryDiff, startFolderWatch } from "./watch.mjs";

const BOOLEAN_FLAGS = new Set(["apply", "force", "with-vision", "no-vision", "mark-silent", "ignore-safelist", "no-auto-ffmpeg", "with-llm", "json"]);
const VERDICT_ICON = { violation: "🔴", gray: "🟡", pass: "🟢" };

/** Loads config and applies the per-run overrides shared by all audit commands. */
function loadRunConfig(flags) {
  const { config, configPath } = loadConfig(flags.config);
  if (flags.mode) {
    if (!VALID_MODES.includes(flags.mode)) throw new Error(`不支持的模式 "${flags.mode}"，可选: ${VALID_MODES.join(" | ")}`);
    config.mode = flags.mode;
  }
  if (flags.fps !== undefined) {
    const fps = Number(flags.fps);
    if (!(fps > 0 && fps <= 30)) throw new Error(`--fps 需为 0~30 之间的数字，收到: ${flags.fps}`);
    config.media.sampling = "fps";
    config.media.fps = fps;
  }
  if (flags["forbidden-words"]) {
    config.forbiddenWordsPath = [flags["forbidden-words"], ...[].concat(config.forbiddenWordsPath || [])];
  }
  return { config, configPath };
}

function wantVision(flags) {
  return !flags["no-vision"] && flags["with-vision"] !== false;
}

function parseArgs(argv) {
  const cmd = argv[0] || "help";
  const flags = {};
  const positional = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      const inlineVal = eq >= 0 ? a.slice(eq + 1) : undefined;
      if (BOOLEAN_FLAGS.has(key)) {
        if (inlineVal === undefined || inlineVal === "true") flags[key] = true;
        else if (inlineVal === "false") flags[key] = false;
        else throw new Error(`Invalid boolean value for --${key}: "${inlineVal}"`);
      } else if (inlineVal !== undefined) {
        flags[key] = inlineVal;
      } else {
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) throw new Error(`Missing value for flag --${key}`);
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, flags, positional };
}

function modeLabel(m) {
  if (m === "native") return "native（WorkBuddy/Agent 原生免配模式 · 零 API Key）";
  if (m === "lite") return "lite（自配云端 API 批量模式 · 8GB 内存友好）";
  return "strict（本地 Ollama + whisper-cli 100% 离线严苛模式）";
}

function printHelp() {
  console.log(`
Video Compliance Guard v${ENGINE_VERSION} (MIT 开源版) — 电商短视频多模态合规预审工具

用法:
  node src/cli.mjs init [--mode native|lite|strict] [--platform cn-douyin-ecommerce] [--force]
  node src/cli.mjs setup-ffmpeg
  node src/cli.mjs mode [native|lite|strict]
  node src/cli.mjs doctor
  node src/cli.mjs estimate <视频文件或目录...> [--mode native|lite|strict] [--no-vision] [--force] [--limit N] [--output <目录>]
  node src/cli.mjs prepare <视频文件或目录...> [--output <目录>] [--fps 4] [--mark-silent]
  node src/cli.mjs finalize <判罚JSON路径> [--output <目录>]
  node src/cli.mjs audit <视频文件或目录...> [--mode lite|strict] [--fps 4] [--no-vision] [--force] [--limit N] [--output <目录>]
  node src/cli.mjs audit-script <台词.json|.srt|.txt|-> [--text "<台词>"] [--with-llm] [--duration 秒] [--release-once "<话术1>|<话术2>"] [--output <目录>] [--json]
  node src/cli.mjs watch <待审目录> [--output <目录>]
  node src/cli.mjs watch-diff <待审目录> [--output <目录>]
  node src/cli.mjs review [--output <目录>] [--port 8911]
  node src/cli.mjs isolate [--output <目录>] [--apply]
  node src/cli.mjs allow-phrase "<安全话术>" [--note "<备注>"]
  node src/cli.mjs allow-file "<视频绝对路径>"

说明:
  - 默认每秒抽 4 帧并拼成 4×4 拼图；画面红线审核默认开启，加 --no-vision 跳过时整片最高只能判灰色。
  - 以上审核命令都可加 --forbidden-words <违禁词表.json>（兼容 forbidden_words_registry.json），也可写进配置 forbiddenWordsPath。
  - audit-script 不需要视频文件，默认零费用纯程序扫描；allow-phrase 是永久加白，--release-once 只对本次生效。
  - 首次运行若未检测到本机 ffmpeg/ffprobe，将自动下载当前系统单文件静态版到 ~/.video-compliance-guard/bin/（彻底零依赖）。
`);
}

async function cmdInit(flags) {
  const targetCfg = path.resolve(process.cwd(), "compliance.config.json");
  if (fs.existsSync(targetCfg) && !flags.force) {
    console.error(`❌ 配置文件已存在: ${targetCfg}（如需覆盖请加 --force，或用 mode 命令直接切换模式）`);
    process.exit(1);
  }
  const exampleCfg = path.join(PKG_ROOT, "compliance.config.example.json");
  const cfg = JSON.parse(fs.readFileSync(exampleCfg, "utf8"));
  if (flags.mode) {
    if (!VALID_MODES.includes(flags.mode)) {
      console.error(`❌ 不支持的模式 "${flags.mode}"，可选: ${VALID_MODES.join(" | ")}`);
      process.exit(1);
    }
    cfg.mode = flags.mode;
    if (flags.mode === "strict") cfg.providers.asr.type = "whisper-cli";
  }
  if (flags.platform) cfg.platform = flags.platform;
  if (flags.region) cfg.region = flags.region;

  fs.writeFileSync(targetCfg, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  console.log(`✅ 已生成配置文件: ${targetCfg}`);
  console.log(`   当前模式: ${modeLabel(cfg.mode)}`);
}

async function cmdMode(positional, flags) {
  const target = positional[0];
  if (!target) {
    const { config, configPath } = loadConfig(flags.config);
    console.log(`\n当前默认模式: ${modeLabel(config.mode)}`);
    console.log(`配置文件: ${configPath || "(使用默认配置，默认 native 免配模式)"}`);
    console.log(`切换方法: node src/cli.mjs mode native | lite | strict\n`);
    return;
  }
  const { configPath } = saveModeToConfig(target, flags.config);
  console.log(`✅ 已切换默认审核模式为: ${modeLabel(target)}`);
  console.log(`   已保存至: ${configPath}`);
}

async function cmdDoctor(flags) {
  const { config, configPath } = loadConfig(flags.config);
  const bundle = loadRulesBundle(config);
  const totalMemGb = (os.totalmem() / 1024 ** 3).toFixed(1);
  const ff = resolveFfmpegBins();
  const hasFfmpeg = ff.ready;
  const llmKeyOk = Boolean(resolveApiKey(config.providers.llm));
  const visKeyOk = Boolean(resolveApiKey(config.providers.vision));
  const asrKeyOk = Boolean(resolveApiKey({ apiKeyEnv: config.providers.asr.apiKeyEnv, apiKey: config.providers.asr.apiKey }));
  const localWhisperOk = hasLocalWhisper(config.providers.asr);
  const ollamaUrl = config.providers.ollama.baseUrl;
  const ollama = isLoopbackUrl(ollamaUrl) ? await checkOllamaReachable(ollamaUrl) : { ok: false, models: [] };
  const hasTextOllama = ollama.models.some((m) => m.startsWith(config.providers.ollama.textModel));
  const hasVisOllama = ollama.models.some((m) => m.startsWith(config.providers.ollama.visionModel));

  console.log("\n=== Video Compliance Guard v" + ENGINE_VERSION + " 环境体检 ===");
  console.log(`操作系统: ${os.platform()} (${os.arch()}) ｜ 本机内存: ${totalMemGb} GB`);
  console.log(`配置文件: ${configPath || "(默认配置)"} ｜ 当前模式: ${modeLabel(config.mode)}`);
  console.log(`ffmpeg / ffprobe: ${hasFfmpeg ? `✅ 可用 (来源: ${ff.ffmpegSource}/${ff.ffprobeSource})` : "⚠️ 尚未安装（首次运行 audit/prepare 或执行 setup-ffmpeg 将自动下载静态单文件版）"}`);
  console.log("\n--- 三档模式就绪状态 ---");
  console.log(`1. native (原生免配模式 · 推荐): ${hasFfmpeg ? "✅ 随时可用（无需任何 API Key，消耗当前客户端积分）" : "❌ 需先安装 ffmpeg"}`);
  console.log(`2. lite   (自配云端 API 批量):   文本=${llmKeyOk ? "✅" : "⚠️缺Key"} ｜ 视觉OCR=${visKeyOk ? "✅" : "⚠️缺Key"} ｜ 口播ASR=${localWhisperOk || asrKeyOk ? "✅" : "⚠️缺Key"}`);
  console.log(`3. strict (本地离线严苛模式):   Ollama文本=${ollama.ok && hasTextOllama ? "✅" : "⚠️未就绪"} ｜ Ollama视觉=${ollama.ok && hasVisOllama ? "✅" : "⚠️未就绪"} ｜ whisper-cli=${localWhisperOk ? "✅" : "⚠️未就绪"}`);
  const sampling = resolveSampling(config.media);
  console.log(`\n抽帧方式: ${sampling.mode === "fps" ? `每秒 ${sampling.fps} 帧` : `⚠️ 整片只抽 ${sampling.count} 帧（旧方式，可能漏帧；删掉配置里的 media.sampling 即恢复每秒 4 帧）`}`);
  console.log(`外部违禁词表: ${bundle.forbiddenWords.length > 0 ? `✅ ${bundle.forbiddenWords.length} 个词（${bundle.forbiddenWordFiles.join("、")}）` : "未配置（可选）"}`);
  console.log(`规则库: ${bundle.packNames.join(" + ")}`);
  console.log(`规则库最早核验日期: ${bundle.verifiedAt}${bundle.isStale ? " ⚠️ 存在超期规则包，建议更新" : " ✅"}`);
  if (Number(totalMemGb) <= 10 && config.mode === "strict") {
    console.log("⚠️ 检测到本机内存 <= 10GB，建议使用 native 或 lite 模式，避免本地大模型卡顿。");
  }
  console.log("");
}

async function cmdEstimate(positional, flags) {
  if (!positional.length) {
    console.error("请指定视频文件或目录，例如: node src/cli.mjs estimate ./待审视频");
    process.exit(1);
  }
  const { config } = loadRunConfig(flags);
  await ensureFfmpeg({ autoInstall: config.mode !== "strict" && !flags["no-auto-ffmpeg"] });
  const bundle = loadRulesBundle(config);
  const discovered = collectVideoFiles(positional);
  if (discovered.length === 0) {
    console.log("未在指定路径下发现可审核的视频文件。");
    return;
  }
  const limit = flags.limit ? parseInt(flags.limit, 10) : 0;
  const selected = limit > 0 ? discovered.slice(0, limit) : discovered;

  const plan = estimateAuditPlan(selected, config, { withVision: wantVision(flags) });
  console.log(`\n📋 审前费用与耗时预估（只读探测，未调用任何模型、0 费用 / 0 积分）`);
  console.log(`   待审素材: ${plan.count} 条（共发现 ${discovered.length} 条）｜ 模式: ${plan.mode} ｜ 规则更新: ${bundle.verifiedAt}`);
  console.log(formatPreAuditSummary(plan) + "\n");
}

async function cmdPrepare(positional, flags) {
  if (!positional.length) {
    console.error("请指定视频文件或目录，例如: node src/cli.mjs prepare ./待审视频");
    process.exit(1);
  }
  const { config } = loadRunConfig(flags);
  const ff = await ensureFfmpeg({ autoInstall: config.mode !== "strict" && !flags["no-auto-ffmpeg"] });
  if (!ff.ready) {
    console.error("❌ 未检测到 ffmpeg / ffprobe，请运行 setup-ffmpeg 或手动安装 ffmpeg 后重试。");
    process.exit(1);
  }
  const bundle = loadRulesBundle(config);
  const files = collectVideoFiles(positional);
  if (files.length === 0) {
    console.log("未在指定路径下发现可审核的视频文件。");
    return;
  }
  const plan = estimateAuditPlan(files, { ...config, mode: "native" });
  console.log("\n" + STANDARD_DISCLAIMER + "\n");
  console.log(formatPreAuditSummary(plan));
  console.log(`🟢 [native 免配模式 · 第 1 步] 正在本地抽帧并检测静音坏片（共 ${files.length} 条，零外部 API 调用）...`);
  const res = await prepareNativeBatch(files, config, bundle, {
    outputDir: flags.output,
    markSilent: Boolean(flags["mark-silent"]),
    ignoreSafelist: Boolean(flags["ignore-safelist"]),
    force: Boolean(flags.force),
    plan,
  });
  const dupItems = res.items.filter((it) => it.duplicateInfo?.isDuplicate);
  console.log(`✅ 预处理完成！待审清单已写入: ${res.manifestPath}`);
  console.log(`   实际抽帧: ${res.metering.totalFrames} 张 / 4×4 拼图 ${res.metering.totalSheets} 张（总时长 ${res.metering.totalDurationSec}s）｜ 预计多模态用量: 约 ${res.metering.estTotalTokens} Token${res.metering.estNativePoints !== null ? `（约 ${res.metering.estNativePoints} 积分）` : ""}`);
  if (dupItems.length > 0) {
    console.log(`🔁 发现 ${dupItems.length} 条重复上传素材（SHA-256 与历史完全一致，已零积分跳过抽帧）：`);
    for (const d of dupItems) console.log(d.duplicateInfo.proofText + "\n");
  }
  console.log(`   下一步: 由当前 AI 客户端看完清单中的每一张 4×4 拼图，按句输出带秒数的判罚 JSON（含 reviewedSheets）后执行 finalize。\n`);
}

async function cmdFinalize(positional, flags) {
  const inputJson = positional[0];
  if (!inputJson || !fs.existsSync(inputJson)) {
    console.error("请指定有效的判罚 JSON 文件路径，例如: node src/cli.mjs finalize ./output/native-judgments.json");
    process.exit(1);
  }
  const { config } = loadRunConfig(flags);
  const bundle = loadRulesBundle(config);
  const judgments = JSON.parse(fs.readFileSync(inputJson, "utf8"));
  const res = finalizeNativeBatch(judgments, config, bundle, { outputDir: flags.output });
  console.log("\n=== 🟢 [native 免配模式 · 第 2 步] 违禁词逐句扫描、机械护栏校验与报告生成完成 ===");
  console.log(`本次处理：🟢 通过 ${res.stats.pass} ｜ 🟡 灰色 ${res.stats.gray} ｜ 🔴 违规 ${res.stats.violation}${res.stats.silent ? ` ｜ 🔇 无声成品 ${res.stats.silent}` : ""}`);
  if (res.metering) console.log(formatPostAuditSummary(res.metering));
  console.log(`📄 单文件静态 HTML 报告: ${res.htmlPath}`);
  console.log(`📊 台账文件: ${res.ledgerPath}`);
  console.log(`🎬 启动本地交互审片台: node src/cli.mjs review --output "${res.outputDir}"\n`);
}

async function cmdAudit(positional, flags) {
  if (!positional.length) {
    console.error("请指定要审核的视频文件或目录，例如: node src/cli.mjs audit ./待审视频");
    process.exit(1);
  }

  const { config } = loadRunConfig(flags);

  // P0-4 Fix: Strict offline mode NEVER initiates network ffmpeg downloads
  const allowAutoFfmpeg = config.mode !== "strict" && !flags["no-auto-ffmpeg"];
  const ff = await ensureFfmpeg({ autoInstall: allowAutoFfmpeg });
  if (!ff.ready) {
    const hint =
      config.mode === "strict"
        ? "strict 离线模式禁止联网自动下载 ffmpeg，请先在联网环境执行 `node src/cli.mjs setup-ffmpeg` 或手动安装系统 ffmpeg。"
        : "未检测到 ffmpeg / ffprobe，请运行 setup-ffmpeg 或手动安装 ffmpeg 后重试。";
    console.error(`❌ ${hint}`);
    process.exit(1);
  }

  // If current mode is native, run prepare directly and guide host Agent
  if (config.mode === "native") {
    return cmdPrepare(positional, flags);
  }

  const bundle = loadRulesBundle(config);
  const discovered = collectVideoFiles(positional);
  if (discovered.length === 0) {
    console.log("未在指定路径下发现可审核的视频文件。");
    return;
  }

  const outDir = path.resolve(flags.output || config.outputDir || "./output");
  const limit = flags.limit ? parseInt(flags.limit, 10) : 0;
  const selected = limit > 0 ? discovered.slice(0, limit) : discovered;

  const plan = estimateAuditPlan(selected, config, { withVision: wantVision(flags) });
  console.log("\n" + STANDARD_DISCLAIMER + "\n");
  console.log(`📋 审前确认：本次扫描 ${plan.count} 条（共发现 ${discovered.length} 条；重复素材将按 SHA-256 指纹零费用复用）｜ 模式: ${plan.mode} ｜ 规则更新时间: ${bundle.verifiedAt}`);
  console.log(formatPreAuditSummary(plan));
  console.log("🔒 当前为【只读预审模式】，绝不会移动或删除原视频。\n");

  const run = await runBatchAudit(selected, config, bundle, {
    outputDir: outDir,
    withVision: wantVision(flags),
    markSilent: Boolean(flags["mark-silent"]),
    ignoreSafelist: Boolean(flags["ignore-safelist"]),
    force: Boolean(flags.force),
    plan,
    onProgress({ index, total, file, stage, result }) {
      const name = path.basename(file);
      if (stage === "start") process.stdout.write(`[${index}/${total}] 正在检测 ${name} ... `);
      else if (stage === "done") {
        const icon = VERDICT_ICON[result.verdict] || "🟢";
        const dupTag = result.duplicateInfo?.isDuplicate ? ` 🔁重复#${result.duplicateInfo.duplicateCount}` : "";
        console.log(`${icon} ${result.verdict.toUpperCase()} [${result.rules.join(",")}]${result.silentNote ? " 🔇" : ""}${dupTag}`);
        printTimeline(result.timeline);
      } else if (stage === "error") console.log(`❌ ERROR: ${result.evidence}`);
    },
  });

  const htmlPath = generateStaticHtmlReport({
    outputDir: run.outputDir,
    bundle,
    stats: run.allStats,
    results: run.allItems,
    metering: run.metering,
  });

  console.log("\n=== 预审完成 ===");
  console.log(`本次处理：🟢 通过 ${run.stats.pass} ｜ 🟡 灰色 ${run.stats.gray} ｜ 🔴 违规 ${run.stats.violation} ｜ ❌ 出错 ${run.stats.error}`);
  if (run.metering) console.log(formatPostAuditSummary(run.metering));
  if (run.stats.silent > 0) console.log(`🔇 发现 ${run.stats.silent} 条成品无声音/静音素材，已在报告中单独提醒。`);
  if (run.stats.duplicate > 0) console.log(`🔁 拦截 ${run.stats.duplicate} 条重复上传素材（SHA-256 指纹铁证已写入报告与审片台）。`);
  console.log(`📄 单文件静态 HTML 报告（双击即可打开）: ${htmlPath}`);
  console.log(`📊 台账文件: ${run.ledgerPath}`);
  console.log(`🎬 启动本地交互审片台: node src/cli.mjs review --output "${run.outputDir}"\n`);

  if (run.stats.error > 0) process.exit(1);
}

function printTimeline(timeline) {
  for (const f of timeline || []) {
    const icon = f.whitelisted ? "🟢已放行" : VERDICT_ICON[f.verdict];
    const approx = f.timeSource === "exact" || f.timeSec === null ? "" : "约";
    console.log(`    ${icon} ${approx}${formatSec(f.timeSec)} [${f.ruleIds.join(",")}] ${f.quote} — ${f.suggestion || f.reason}`);
  }
}

async function cmdAuditScript(positional, flags) {
  const source = positional[0];
  let raw;
  if (flags.text !== undefined) raw = flags.text;
  else if (source === "-") raw = fs.readFileSync(0, "utf8");
  else if (source && fs.existsSync(source)) raw = fs.readFileSync(source, "utf8");
  else throw new Error('请指定台词文件（.json / .srt / .txt）、用 - 从标准输入读取，或用 --text "台词内容"');

  // JSON is detected by content so piped input works too; broken JSON must not be audited as if it were speech
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  const isJson = flags.text === undefined && (/\.json$/i.test(source || "") || /^(\{|\[\s*[{"\]])/.test(trimmed));
  const input = isJson ? JSON.parse(trimmed) : trimmed;

  const { config } = loadRunConfig(flags);
  const bundle = loadRulesBundle(config);
  const report = await auditScript(input, config, bundle, {
    file: source && source !== "-" ? path.resolve(source) : "",
    withLlm: Boolean(flags["with-llm"]),
    durationSec: flags.duration ? Number(flags.duration) : 0,
    releaseOnce: flags["release-once"] ? flags["release-once"].split("|").map((p) => p.trim()) : [],
  });
  let savedPath = "";
  if (flags.output) {
    const outDir = path.resolve(flags.output);
    fs.mkdirSync(outDir, { recursive: true });
    savedPath = path.join(outDir, "script-audit.json");
    fs.writeFileSync(savedPath, JSON.stringify(report, null, 2), "utf8");
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }
  console.log(`\n=== 台词预审完成: ${VERDICT_ICON[report.verdict]} ${verdictLabel(report.verdict)} ===`);
  console.log(`共 ${report.stats.lines} 句 ｜ 违规 ${report.stats.violation} ｜ 存疑 ${report.stats.gray} ｜ 已放行 ${report.stats.whitelisted}${report.timeEstimated ? " ｜ 秒数按语速估算" : ""}`);
  printTimeline(report.timeline);
  if (report.timeline.length === 0 || report.channelIssues.length > 0) console.log(`   ${report.evidence}`);
  if (savedPath) console.log(`📄 JSON 报告: ${savedPath}`);
  console.log("");
}

function verdictLabel(v) {
  return v === "violation" ? "违规" : v === "gray" ? "灰色待复核" : "通过";
}

async function cmdIsolate(flags) {
  const { config } = loadConfig(flags.config);
  const outDir = path.resolve(flags.output || config.outputDir || "./output");
  const ledgerPath = path.join(outDir, "audit-ledger.tsv");
  const res = runBatchIsolation(ledgerPath, { apply: Boolean(flags.apply) });

  console.log(`\n待安全隔离: ${res.todo.length} 条 ｜ 已在隔离目录: ${res.alreadyIsolated.length} 条`);
  for (const t of res.todo) console.log(`  - [${t.ruleId}] ${t.src}`);
  if (!res.apply) {
    console.log("\n🔒 当前为干跑预览（未移动任何文件）。确认无误后加 --apply 执行安全移动。\n");
    return;
  }
  for (const f of res.failed) console.error(`  ❌ 失败: ${f.src} (${f.error})`);
  console.log(`\n✅ 隔离完成：成功 ${res.moved.length} 条，失败 ${res.failed.length} 条。\n`);
  if (res.failed.length > 0) process.exit(1);
}

async function main() {
  const { cmd, flags, positional } = parseArgs(process.argv.slice(2));
  if (cmd === "init") return cmdInit(flags);
  if (cmd === "setup-ffmpeg") {
    loadDotEnv();
    const ff = await ensureFfmpeg({ autoInstall: true });
    console.log(`ffmpeg: ${ff.ffmpeg} (${ff.ffmpegSource})\nffprobe: ${ff.ffprobe || "(未单独安装，自动复用单文件 ffmpeg 探测)"} (${ff.ffprobeSource})`);
    return;
  }
  if (cmd === "mode") return cmdMode(positional, flags);
  if (cmd === "doctor") return cmdDoctor(flags);
  if (cmd === "estimate") return cmdEstimate(positional, flags);
  if (cmd === "prepare") return cmdPrepare(positional, flags);
  if (cmd === "finalize") return cmdFinalize(positional, flags);
  if (cmd === "audit") return cmdAudit(positional, flags);
  if (cmd === "audit-script") return cmdAuditScript(positional, flags);
  if (cmd === "watch-diff") {
    const dir = positional[0];
    if (!dir) {
      console.error("请指定要对比快照的待审目录，例如: node src/cli.mjs watch-diff ./待审视频");
      process.exit(1);
    }
    const { config } = loadConfig(flags.config);
    const outDir = path.resolve(flags.output || config.outputDir || "./output");
    const diff = scanDirectoryDiff(dir, outDir);
    console.log(`\n📂 目录快照对比完成：${diff.watchDir}（当前共 ${diff.fileCount} 条视频，本次新增记录 ${diff.events.length} 条变动事件）`);
    for (const ev of diff.events) {
      console.log(`  [${ev.at}] (${ev.event}) ${ev.fileName} — ${ev.note}`);
    }
    console.log("");
    return;
  }
  if (cmd === "watch") {
    const dir = positional[0];
    if (!dir) {
      console.error("请指定要实时监控的待审目录，例如: node src/cli.mjs watch ./待审视频");
      process.exit(1);
    }
    const { config } = loadConfig(flags.config);
    const outDir = path.resolve(flags.output || config.outputDir || "./output");
    const handle = startFolderWatch(dir, outDir, {
      onEvent(ev) {
        console.log(`[${ev.at}] (${ev.event}) ${ev.fileName} — ${ev.note}`);
        if (ev.proofText) console.log(ev.proofText + "\n");
      },
    });
    console.log(`\n📂 已启动文件夹实时监控: ${handle.watchDir}`);
    console.log(`   变动日志: ${handle.logPath}`);
    console.log(`   启动前离线快照差异: ${handle.initial.events.length} 条事件（按 Ctrl+C 停止监控）\n`);
    process.on("SIGINT", () => {
      handle.close();
      process.exit(0);
    });
    return;
  }
  if (cmd === "isolate") return cmdIsolate(flags);
  if (cmd === "review") {
    const { config, configPath } = loadConfig(flags.config);
    const outDir = flags.output || config.outputDir || "./output";
    const port = flags.port ? parseInt(flags.port, 10) : config.reviewServer?.port || 8911;
    return startReviewServer({ outputDir: outDir, port, configPath: flags.config || configPath });
  }
  if (cmd === "allow-phrase") {
    const phrase = positional[0];
    if (!phrase) {
      console.error('请提供话术，例如: node src/cli.mjs allow-phrase "柔软亲肤"');
      process.exit(1);
    }
    const p = appendSafePhrase(phrase, "CLI人工确认", flags.note || "人工加白");
    console.log(`✅ 已将「${phrase}」永久加入安全话术白名单（只放行这句话，同片其他问题照常判）: ${p}`);
    return;
  }
  if (cmd === "allow-file") {
    const f = positional[0];
    if (!f) {
      console.error("请提供视频文件路径");
      process.exit(1);
    }
    const p = appendSafelist(f);
    console.log(`✅ 已将文件加入合规白名单: ${p}`);
    return;
  }
  printHelp();
}

main().catch((e) => {
  console.error("执行失败:", e.message || e);
  process.exit(1);
});
