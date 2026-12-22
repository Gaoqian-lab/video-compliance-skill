#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendSafePhrase,
  appendSafelist,
  loadConfig,
  loadDotEnv,
  loadRulesBundle,
  PKG_ROOT,
  saveModeToConfig,
  STANDARD_DISCLAIMER,
  VALID_MODES,
} from "./config.mjs";
import { estimateAuditPlan, loadAlreadyJudged, runBatchAudit } from "./engine.mjs";
import { ensureFfmpeg, resolveFfmpegBins } from "./ffmpeg-bootstrap.mjs";
import { runBatchIsolation } from "./isolate.mjs";
import { collectVideoFiles } from "./media.mjs";
import { finalizeNativeBatch, prepareNativeBatch } from "./native.mjs";
import { checkOllamaReachable, hasLocalWhisper, resolveApiKey } from "./providers/index.mjs";
import { generateStaticHtmlReport } from "./report-html.mjs";
import { startReviewServer } from "./review-server.mjs";

const BOOLEAN_FLAGS = new Set(["apply", "force", "with-vision", "mark-silent", "ignore-safelist", "no-auto-ffmpeg"]);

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
Video Compliance Guard v0.2.1 (MIT 开源版) — 电商短视频多模态合规预审工具

用法:
  node src/cli.mjs init [--mode native|lite|strict] [--platform cn-douyin-ecommerce] [--force]
  node src/cli.mjs setup-ffmpeg
  node src/cli.mjs mode [native|lite|strict]
  node src/cli.mjs doctor
  node src/cli.mjs prepare <视频文件或目录...> [--output <目录>] [--mark-silent]
  node src/cli.mjs finalize <判罚JSON路径> [--output <目录>]
  node src/cli.mjs audit <视频文件或目录...> [--mode lite|strict] [--with-vision] [--force] [--limit N] [--output <目录>]
  node src/cli.mjs review [--output <目录>] [--port 8911]
  node src/cli.mjs isolate [--output <目录>] [--apply]
  node src/cli.mjs allow-phrase "<安全话术>" [--note "<备注>"]
  node src/cli.mjs allow-file "<视频绝对路径>"

说明:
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
  const ollama = await checkOllamaReachable(config.providers.ollama.baseUrl);
  const hasTextOllama = ollama.models.some((m) => m.startsWith(config.providers.ollama.textModel));
  const hasVisOllama = ollama.models.some((m) => m.startsWith(config.providers.ollama.visionModel));

  console.log("\n=== Video Compliance Guard v0.2.1 环境体检 ===");
  console.log(`操作系统: ${os.platform()} (${os.arch()}) ｜ 本机内存: ${totalMemGb} GB`);
  console.log(`配置文件: ${configPath || "(默认配置)"} ｜ 当前模式: ${modeLabel(config.mode)}`);
  console.log(`ffmpeg / ffprobe: ${hasFfmpeg ? `✅ 可用 (来源: ${ff.ffmpegSource}/${ff.ffprobeSource})` : "⚠️ 尚未安装（首次运行 audit/prepare 或执行 setup-ffmpeg 将自动下载静态单文件版）"}`);
  console.log("\n--- 三档模式就绪状态 ---");
  console.log(`1. native (原生免配模式 · 推荐): ${hasFfmpeg ? "✅ 随时可用（无需任何 API Key，消耗当前客户端积分）" : "❌ 需先安装 ffmpeg"}`);
  console.log(`2. lite   (自配云端 API 批量):   文本=${llmKeyOk ? "✅" : "⚠️缺Key"} ｜ 视觉OCR=${visKeyOk ? "✅" : "⚠️缺Key"} ｜ 口播ASR=${localWhisperOk || asrKeyOk ? "✅" : "⚠️缺Key"}`);
  console.log(`3. strict (本地离线严苛模式):   Ollama文本=${ollama.ok && hasTextOllama ? "✅" : "⚠️未就绪"} ｜ Ollama视觉=${ollama.ok && hasVisOllama ? "✅" : "⚠️未就绪"} ｜ whisper-cli=${localWhisperOk ? "✅" : "⚠️未就绪"}`);
  console.log(`\n规则库: ${bundle.packNames.join(" + ")}`);
  console.log(`规则库最早核验日期: ${bundle.verifiedAt}${bundle.isStale ? " ⚠️ 存在超期规则包，建议更新" : " ✅"}`);
  if (Number(totalMemGb) <= 10 && config.mode === "strict") {
    console.log("⚠️ 检测到本机内存 <= 10GB，建议使用 native 或 lite 模式，避免本地大模型卡顿。");
  }
  console.log("");
}

async function cmdPrepare(positional, flags) {
  if (!positional.length) {
    console.error("请指定视频文件或目录，例如: node src/cli.mjs prepare ./待审视频");
    process.exit(1);
  }
  const ff = await ensureFfmpeg({ autoInstall: !flags["no-auto-ffmpeg"] });
  if (!ff.ready) {
    console.error("❌ 未检测到 ffmpeg / ffprobe，请运行 setup-ffmpeg 或手动安装 ffmpeg 后重试。");
    process.exit(1);
  }
  const { config } = loadConfig(flags.config);
  const bundle = loadRulesBundle(config);
  const files = collectVideoFiles(positional);
  if (files.length === 0) {
    console.log("未在指定路径下发现可审核的视频文件。");
    return;
  }
  console.log("\n" + STANDARD_DISCLAIMER + "\n");
  console.log(`🟢 [native 免配模式 · 第 1 步] 正在本地抽帧并检测静音坏片（共 ${files.length} 条，零外部 API 调用）...`);
  const res = await prepareNativeBatch(files, config, bundle, {
    outputDir: flags.output,
    markSilent: Boolean(flags["mark-silent"]),
    ignoreSafelist: Boolean(flags["ignore-safelist"]),
  });
  console.log(`✅ 预处理完成！待审清单已写入: ${res.manifestPath}`);
  console.log(`   下一步: 由当前 AI 客户端阅读清单中的关键帧与规则，输出判罚 JSON 后执行 finalize。\n`);
}

async function cmdFinalize(positional, flags) {
  const inputJson = positional[0];
  if (!inputJson || !fs.existsSync(inputJson)) {
    console.error("请指定有效的判罚 JSON 文件路径，例如: node src/cli.mjs finalize ./output/native-judgments.json");
    process.exit(1);
  }
  const { config } = loadConfig(flags.config);
  const bundle = loadRulesBundle(config);
  const judgments = JSON.parse(fs.readFileSync(inputJson, "utf8"));
  const res = finalizeNativeBatch(judgments, config, bundle, { outputDir: flags.output });
  console.log("\n=== 🟢 [native 免配模式 · 第 2 步] 6 道机械护栏校验与报告生成完成 ===");
  console.log(`本次处理：🟢 通过 ${res.stats.pass} ｜ 🟡 灰色 ${res.stats.gray} ｜ 🔴 违规 ${res.stats.violation}${res.stats.silent ? ` ｜ 🔇 无声成品 ${res.stats.silent}` : ""}`);
  console.log(`📄 单文件静态 HTML 报告: ${res.htmlPath}`);
  console.log(`📊 台账文件: ${res.ledgerPath}`);
  console.log(`🎬 启动本地交互审片台: node src/cli.mjs review --output "${res.outputDir}"\n`);
}

async function cmdAudit(positional, flags) {
  if (!positional.length) {
    console.error("请指定要审核的视频文件或目录，例如: node src/cli.mjs audit ./待审视频");
    process.exit(1);
  }
  const ff = await ensureFfmpeg({ autoInstall: !flags["no-auto-ffmpeg"] });
  if (!ff.ready) {
    console.error("❌ 未检测到 ffmpeg / ffprobe，请运行 setup-ffmpeg 或手动安装 ffmpeg 后重试。");
    process.exit(1);
  }

  const { config } = loadConfig(flags.config);
  if (flags.mode) {
    if (!VALID_MODES.includes(flags.mode)) {
      console.error(`❌ 不支持的模式 "${flags.mode}"，可选: ${VALID_MODES.join(" | ")}`);
      process.exit(1);
    }
    config.mode = flags.mode;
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
  const ledgerPath = path.join(outDir, "audit-ledger.tsv");
  const already = flags.force ? new Set() : loadAlreadyJudged(ledgerPath);
  const pending = discovered.filter((f) => !already.has(path.resolve(f)));
  const limit = flags.limit ? parseInt(flags.limit, 10) : 0;
  const selected = limit > 0 ? pending.slice(0, limit) : pending;
  const skippedCount = discovered.length - pending.length;

  const plan = estimateAuditPlan(selected, config);
  console.log("\n" + STANDARD_DISCLAIMER + "\n");
  console.log(`📋 审前确认：本次待审 ${plan.count} 条（共发现 ${discovered.length} 条，跳过历史已审 ${skippedCount} 条）｜ 模式: ${plan.mode} ｜ 规则更新时间: ${bundle.verifiedAt}`);
  console.log(`⏱️  预估耗时: ~${plan.estMinutes} 分钟 ｜ 预估 API 成本: ${plan.estCostRmb === 0 ? "¥0 (本地离线)" : `约 ¥${plan.estCostRmb}`}`);
  console.log("🔒 当前为【只读预审模式】，绝不会移动或删除原视频。\n");

  const run = await runBatchAudit(selected, config, bundle, {
    outputDir: outDir,
    withVision: Boolean(flags["with-vision"]),
    markSilent: Boolean(flags["mark-silent"]),
    ignoreSafelist: Boolean(flags["ignore-safelist"]),
    onProgress({ index, total, file, stage, result }) {
      const name = path.basename(file);
      if (stage === "start") process.stdout.write(`[${index}/${total}] 正在检测 ${name} ... `);
      else if (stage === "done") {
        const icon = result.verdict === "violation" ? "🔴" : result.verdict === "gray" ? "🟡" : "🟢";
        console.log(`${icon} ${result.verdict.toUpperCase()} [${result.rules.join(",")}]${result.silentNote ? " 🔇" : ""}`);
      } else if (stage === "error") console.log(`❌ ERROR: ${result.evidence}`);
    },
  });

  const htmlPath = generateStaticHtmlReport({
    outputDir: run.outputDir,
    bundle,
    stats: run.allStats,
    results: run.allItems,
  });

  console.log("\n=== 预审完成 ===");
  console.log(`本次处理：🟢 通过 ${run.stats.pass} ｜ 🟡 灰色 ${run.stats.gray} ｜ 🔴 违规 ${run.stats.violation} ｜ ❌ 出错 ${run.stats.error}`);
  if (run.stats.silent > 0) console.log(`🔇 发现 ${run.stats.silent} 条成品无声音/静音素材，已在报告中单独提醒。`);
  console.log(`📄 单文件静态 HTML 报告（双击即可打开）: ${htmlPath}`);
  console.log(`📊 台账文件: ${run.ledgerPath}`);
  console.log(`🎬 启动本地交互审片台: node src/cli.mjs review --output "${run.outputDir}"\n`);

  if (run.stats.error > 0) process.exit(1);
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
  if (cmd === "prepare") return cmdPrepare(positional, flags);
  if (cmd === "finalize") return cmdFinalize(positional, flags);
  if (cmd === "audit") return cmdAudit(positional, flags);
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
    console.log(`✅ 已将「${phrase}」加入安全话术白名单: ${p}`);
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
