import { getVideoDuration, planFrameCount, resolveSampling, SHEET_COLS, SHEET_ROWS } from "./media.mjs";

export const DEFAULT_PRICING = {
  currency: "CNY",
  // 参考单价：人民币 元 / 百万 Token（可在 compliance.config.json 中按实际模型套餐自定义）
  llm: { inputPerMillion: 2.0, outputPerMillion: 8.0 },
  vision: { inputPerMillion: 3.0, outputPerMillion: 9.0 },
  asrPerMinute: 0.0,
  // WorkBuddy / 客户端原生模式积分换算（每 1 万 Token 消耗积分数；null 表示仅展示精确帧数与预估 Token）
  nativePointsPer10kTokens: null,
  // 单张关键帧视觉输入 Token 估算基准
  tokensPerImage: 765,
  // 单张 4×4 拼图（16 帧）视觉输入 Token 估算基准
  tokensPerSheet: 1600,
};

function nonNegNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function resolvePricing(config) {
  const p = config?.pricing || {};
  const nativePts =
    p.nativePointsPer10kTokens === null || p.nativePointsPer10kTokens === undefined || p.nativePointsPer10kTokens === ""
      ? null
      : nonNegNum(p.nativePointsPer10kTokens, null);
  return {
    currency: String(p.currency || DEFAULT_PRICING.currency),
    llm: {
      inputPerMillion: nonNegNum(p.llm?.inputPerMillion, DEFAULT_PRICING.llm.inputPerMillion),
      outputPerMillion: nonNegNum(p.llm?.outputPerMillion, DEFAULT_PRICING.llm.outputPerMillion),
    },
    vision: {
      inputPerMillion: nonNegNum(p.vision?.inputPerMillion, DEFAULT_PRICING.vision.inputPerMillion),
      outputPerMillion: nonNegNum(p.vision?.outputPerMillion, DEFAULT_PRICING.vision.outputPerMillion),
    },
    asrPerMinute: nonNegNum(p.asrPerMinute, DEFAULT_PRICING.asrPerMinute),
    nativePointsPer10kTokens: nativePts,
    tokensPerImage: Math.max(100, Math.round(nonNegNum(p.tokensPerImage, DEFAULT_PRICING.tokensPerImage))),
    tokensPerSheet: Math.max(100, Math.round(nonNegNum(p.tokensPerSheet, DEFAULT_PRICING.tokensPerSheet))),
  };
}

export function calculateCostRmb({
  mode = "lite",
  llmPromptTokens = 0,
  llmCompletionTokens = 0,
  visionPromptTokens = 0,
  visionCompletionTokens = 0,
  asrDurationSec = 0,
  pricing,
}) {
  if (mode === "strict" || mode === "native") return 0;
  const p = pricing || DEFAULT_PRICING;
  const llmCost =
    (nonNegNum(llmPromptTokens) / 1_000_000) * nonNegNum(p.llm?.inputPerMillion) +
    (nonNegNum(llmCompletionTokens) / 1_000_000) * nonNegNum(p.llm?.outputPerMillion);
  const visCost =
    (nonNegNum(visionPromptTokens) / 1_000_000) * nonNegNum(p.vision?.inputPerMillion) +
    (nonNegNum(visionCompletionTokens) / 1_000_000) * nonNegNum(p.vision?.outputPerMillion);
  const asrCost = (nonNegNum(asrDurationSec) / 60) * nonNegNum(p.asrPerMinute);
  return +(llmCost + visCost + asrCost).toFixed(4);
}

export function estimateNativeTokens({ videoCount = 0, totalFrames = 0, totalSheets = 0, pricing }) {
  const p = pricing || DEFAULT_PRICING;
  const frames = nonNegNum(totalFrames);
  const videos = nonNegNum(videoCount);
  // With 4x4 sheets the model reads sheets, not every single frame
  const sheets = nonNegNum(totalSheets);
  const imageTokens =
    sheets > 0 ? sheets * nonNegNum(p.tokensPerSheet, DEFAULT_PRICING.tokensPerSheet) : frames * p.tokensPerImage;
  const estInputTokens = Math.round(imageTokens + videos * 1200);
  const estOutputTokens = Math.round(videos * 350);
  const estTotalTokens = estInputTokens + estOutputTokens;
  const estNativePoints =
    typeof p.nativePointsPer10kTokens === "number" && p.nativePointsPer10kTokens >= 0
      ? +((estTotalTokens / 10_000) * p.nativePointsPer10kTokens).toFixed(1)
      : null;
  return { estInputTokens, estOutputTokens, estTotalTokens, estNativePoints };
}

// Single frames (no sheet) sent per vision request
export const FRAMES_PER_CALL = 8;

export function estimateBatchPlan(files, config, options = {}) {
  const mode = config?.mode || "native";
  const pricing = resolvePricing(config);
  const count = files.length;
  const sampling = resolveSampling(config?.media);
  const useSheets = sampling.mode === "fps" && config?.media?.contactSheet !== false;
  const sheetsPerCall = Math.max(1, Math.round(nonNegNum(config?.media?.sheetsPerCall, 2)));
  const withVision = Boolean(options.withVision);
  const visionEnabled = config?.providers?.vision?.enabled !== false && !options.noVisionOcr;
  const probeDuration = options.probeDuration !== false;

  let totalDurationSec = 0;
  let probedCount = 0;
  let unprobedCount = 0;
  let sampledFrames = 0;
  let sampledSheets = 0;
  let callsPerPass = 0;
  const defaultSec = 30;

  for (const f of files) {
    let d = null;
    if (probeDuration && typeof f === "string") {
      try {
        d = getVideoDuration(f);
      } catch {
        d = null;
      }
    } else if (f && typeof f === "object" && Number.isFinite(f.duration)) {
      d = f.duration;
    }
    if (Number.isFinite(d) && d > 0) {
      totalDurationSec += d;
      probedCount++;
    } else {
      d = defaultSec;
      totalDurationSec += d;
      unprobedCount++;
    }
    const n = planFrameCount(d, sampling);
    const sheets = useSheets ? Math.ceil(n / (SHEET_COLS * SHEET_ROWS)) : 0;
    sampledFrames += n;
    sampledSheets += sheets;
    callsPerPass += useSheets ? Math.ceil(sheets / sheetsPerCall) : Math.ceil(n / FRAMES_PER_CALL);
  }
  totalDurationSec = +totalDurationSec.toFixed(1);

  // OCR and the red-line pass look at the same sampled frames, so frames are counted once and images per pass
  const seesFrames = mode === "native" || visionEnabled;
  const totalFrames = seesFrames ? sampledFrames : 0;
  const totalSheets = seesFrames ? sampledSheets : 0;
  const passes = withVision ? 2 : 1;

  const baseSecPerFile = mode === "strict" ? 35 : mode === "native" ? 8 : 12;
  const visionExtraSec = mode !== "native" && withVision ? 4 : 0;
  // The first vision request of each pass is part of the per-file baseline; longer clips need more requests
  const extraCalls = mode === "native" || !visionEnabled ? 0 : Math.max(0, callsPerPass - count) * passes;
  const extraCallSec = extraCalls * (mode === "strict" ? 12 : 5);
  const avgDurationSec = count > 0 ? totalDurationSec / count : 0;
  const durationFactor = avgDurationSec > 60 ? 1.25 : avgDurationSec > 0 && avgDurationSec < 15 ? 0.85 : 1.0;
  const estSeconds = count === 0 ? 0 : +Math.max(1, count * (baseSecPerFile + visionExtraSec) * durationFactor + extraCallSec).toFixed(1);
  const estMinutes = count === 0 ? 0 : +Math.max(0.1, estSeconds / 60).toFixed(1);

  if (mode === "strict") {
    return {
      count,
      mode,
      totalDurationSec,
      probedCount,
      unprobedCount,
      totalFrames,
      totalSheets,
      estSeconds,
      estMinutes,
      estInputTokens: 0,
      estOutputTokens: 0,
      estTotalTokens: 0,
      estCostRmb: 0,
      estNativePoints: 0,
      isEstimate: true,
      pricing,
    };
  }

  if (mode === "native") {
    const nat = estimateNativeTokens({ videoCount: count, totalFrames, totalSheets, pricing });
    return {
      count,
      mode,
      totalDurationSec,
      probedCount,
      unprobedCount,
      totalFrames,
      totalSheets,
      estSeconds,
      estMinutes,
      ...nat,
      estCostRmb: 0,
      isEstimate: true,
      pricing,
    };
  }

  // Lite cloud API mode
  const imageTokensPerPass = totalSheets > 0 ? totalSheets * pricing.tokensPerSheet : totalFrames * pricing.tokensPerImage;
  const estVisionPromptTokens = visionEnabled
    ? Math.round(imageTokensPerPass * passes + callsPerPass * (220 + (withVision ? 300 : 0)))
    : 0;
  const estVisionCompletionTokens = visionEnabled ? Math.round(callsPerPass * (240 + (withVision ? 180 : 0))) : 0;
  const estLlmPromptTokens = Math.round(count * 2600);
  const estLlmCompletionTokens = Math.round(count * 320);
  const estInputTokens = estVisionPromptTokens + estLlmPromptTokens;
  const estOutputTokens = estVisionCompletionTokens + estLlmCompletionTokens;
  const estTotalTokens = estInputTokens + estOutputTokens;

  const useCloudAsr = config?.providers?.asr?.type !== "off" && config?.providers?.asr?.type !== "whisper-cli";
  const estCostRmb = calculateCostRmb({
    mode: "lite",
    llmPromptTokens: estLlmPromptTokens,
    llmCompletionTokens: estLlmCompletionTokens,
    visionPromptTokens: estVisionPromptTokens,
    visionCompletionTokens: estVisionCompletionTokens,
    asrDurationSec: useCloudAsr ? totalDurationSec : 0,
    pricing,
  });

  return {
    count,
    mode,
    totalDurationSec,
    probedCount,
    unprobedCount,
    totalFrames,
    totalSheets,
    estSeconds,
    estMinutes,
    estInputTokens,
    estOutputTokens,
    estTotalTokens,
    estCostRmb,
    estNativePoints: null,
    isEstimate: true,
    pricing,
  };
}

export function createEmptyUsage() {
  return {
    llmCalls: 0,
    visionCalls: 0,
    llmPromptTokens: 0,
    llmCompletionTokens: 0,
    visionPromptTokens: 0,
    visionCompletionTokens: 0,
    totalTokens: 0,
    asrDurationSec: 0,
    reportedCalls: 0,
    unreportedCalls: 0,
  };
}

export function recordUsage(acc, entry) {
  if (!acc || !entry) return;
  const p = nonNegNum(entry.promptTokens, 0);
  const c = nonNegNum(entry.completionTokens, 0);
  const reported = Boolean(entry.reported);
  if (entry.channel === "vision") {
    acc.visionCalls++;
    acc.visionPromptTokens += p;
    acc.visionCompletionTokens += c;
  } else {
    acc.llmCalls++;
    acc.llmPromptTokens += p;
    acc.llmCompletionTokens += c;
  }
  acc.totalTokens = acc.llmPromptTokens + acc.llmCompletionTokens + acc.visionPromptTokens + acc.visionCompletionTokens;
  if (reported) acc.reportedCalls++;
  else acc.unreportedCalls++;
}

export function formatRmb(amount) {
  const n = nonNegNum(amount, 0);
  if (n === 0) return "¥0.00";
  if (n < 0.01) return `¥${n.toFixed(4)}`;
  return `¥${n.toFixed(2)}`;
}

export function formatTokens(n) {
  const v = Math.round(nonNegNum(n, 0));
  if (v >= 10_000) return `${(v / 10_000).toFixed(2)} 万`;
  return v.toLocaleString("en-US");
}

export function formatDurationSec(sec) {
  const s = nonNegNum(sec, 0);
  if (s < 60) return `${s.toFixed(1)} 秒`;
  const m = Math.floor(s / 60);
  const rem = +(s - m * 60).toFixed(1);
  return `${m} 分 ${rem} 秒（${s.toFixed(1)}s）`;
}

export function compareElapsedTime({ estSeconds = 0, actualSeconds = 0, context = {} }) {
  const est = nonNegNum(estSeconds, 0);
  const actual = nonNegNum(actualSeconds, 0);
  const deltaSeconds = +(actual - est).toFixed(1);
  const rawDeltaPct = est > 0 ? ((actual - est) / est) * 100 : 0;
  const deltaPct = +rawDeltaPct.toFixed(1);
  const exceedsThreshold = est > 0 && Math.abs(rawDeltaPct) > 5;

  const reasons = [];
  if (exceedsThreshold) {
    const slower = deltaPct > 0;
    const {
      mode = "lite",
      count = 0,
      safelistHits = 0,
      skippedAsrOrLlm = 0,
      errorCount = 0,
      withVision = false,
      avgDurationSec = 0,
      unprobedCount = 0,
      includesUserWait = false,
    } = context;

    if (slower) {
      if (includesUserWait || mode === "native") {
        reasons.push("包含客户端多模态模型排队/推理或人工确认等待时间");
      }
      if (errorCount > 0) {
        reasons.push(`其中 ${errorCount} 条素材触发报错或请求超时`);
      }
      if (withVision) {
        reasons.push("开启了画面红线检查（--with-vision，v0.4.0 起默认开启），增加了一轮视觉推理耗时");
      }
      if (avgDurationSec > 60) {
        reasons.push(`视频平均时长较长（${avgDurationSec.toFixed(1)}s），抽帧与音频转写耗时增加`);
      }
      if (unprobedCount > 0) {
        reasons.push(`审前有 ${unprobedCount} 条未能探测时长，按默认 30s 估算导致基线偏低`);
      }
      if (mode === "lite") {
        reasons.push("云端 API 网络延迟或模型推理响应慢于基准均值");
      } else if (mode === "strict") {
        reasons.push("本机 Ollama 推理速度受当前 CPU/GPU/内存负载影响，慢于基准均值");
      }
    } else {
      if (safelistHits > 0) {
        reasons.push(`命中文件白名单秒过 ${safelistHits} 条，省去抽帧与模型调用`);
      }
      if (skippedAsrOrLlm > 0) {
        reasons.push(`有 ${skippedAsrOrLlm} 条静音或无字幕素材跳过了口播转写/文本判罚`);
      }
      if (avgDurationSec > 0 && avgDurationSec < 15) {
        reasons.push(`视频平均时长较短（${avgDurationSec.toFixed(1)}s），抽帧与转写快于常规素材`);
      }
      if (mode === "lite") {
        reasons.push("当前云端 API 响应速度快于基准均值");
      } else if (mode === "strict") {
        reasons.push("本机硬件算力充裕，Ollama 推理速度快于基准均值");
      } else if (mode === "native") {
        reasons.push("本地预处理与客户端多模态模型响应快于基准均值");
      }
    }
    if (count > 0 && count <= 3) {
      reasons.push(`本批样本数较少（${count} 条），单次冷启动或网络波动对百分比影响会被放大`);
    }
  }

  return {
    estSeconds: +est.toFixed(1),
    actualSeconds: +actual.toFixed(1),
    deltaSeconds,
    deltaPct,
    exceedsThreshold,
    explanation: reasons.join("；"),
  };
}

export function formatTimingComparison(timing) {
  if (!timing) return "";
  const sign = timing.deltaPct > 0 ? "+" : "";
  const status = timing.exceedsThreshold
    ? `偏差 ${sign}${timing.deltaPct}%，超过 ±5% 阈值`
    : `偏差 ${sign}${timing.deltaPct}%，在 ±5% 正常范围内`;
  const line = `⏱️  质检耗时对照: 计划预估 ${formatDurationSec(timing.estSeconds)} ｜ 实际消耗 ${formatDurationSec(timing.actualSeconds)}（${status}）`;
  if (timing.exceedsThreshold && timing.explanation) {
    return `${line}\n   ↳ 超 5% 原因说明: ${timing.explanation}`;
  }
  return line;
}

export function formatPreAuditSummary(plan) {
  const durNote = plan.unprobedCount > 0 ? `（含 ${plan.unprobedCount} 条按 30s 兜底估算）` : "";
  const base = `⏱️  审前预估质检耗时: 约 ${formatDurationSec(plan.estSeconds)}（素材总时长 ${plan.totalDurationSec}s${durNote} ｜ 计划抽帧 ${plan.totalFrames} 张${plan.totalSheets ? ` / 拼图 ${plan.totalSheets} 张` : ""}）`;
  if (plan.mode === "strict") {
    return `${base}\n💰 预估费用: ¥0.00 / 0 积分（100% 本地离线）`;
  }
  if (plan.mode === "native") {
    const ptsText =
      plan.estNativePoints !== null
        ? `约 ${plan.estNativePoints} 积分（按配置 ${plan.pricing.nativePointsPer10kTokens} 积分/万Token 换算）`
        : `未配置单价（具体扣分以 WorkBuddy 所选模型实时倍率为准；可在 compliance.config.json 配置 pricing.nativePointsPer10kTokens 自动换算）`;
    return `${base}\n💰 预估客户端用量: 约 ${formatTokens(plan.estTotalTokens)} Token（输入 ${formatTokens(plan.estInputTokens)} / 输出 ${formatTokens(plan.estOutputTokens)}）｜ 参考积分: ${ptsText}`;
  }
  return `${base}\n💰 预估云端 API 用量: 约 ${formatTokens(plan.estTotalTokens)} Token ｜ 参考费用: 约 ${formatRmb(plan.estCostRmb)}（按当前模型参考单价估算，审后以 API 实报 Token 为准）`;
}

export function formatPostAuditSummary(metering) {
  if (!metering) return "";
  const timingLine = metering.timing ? `\n${formatTimingComparison(metering.timing)}` : "";
  if (metering.mode === "strict") {
    return `💰 本次费用账单: ¥0.00 / 0 积分（本地离线，共审 ${metering.totalDurationSec || 0}s / ${metering.totalFrames || 0} 帧）${timingLine}`;
  }
  if (metering.mode === "native") {
    const pts =
      typeof metering.estNativePoints === "number"
        ? ` ｜ 参考积分: 约 ${metering.estNativePoints} 积分`
        : "";
    return `💰 本次原生模式用量估算: 总时长 ${metering.totalDurationSec || 0}s ｜ 关键帧 ${metering.totalFrames || 0} 张 ｜ 估算约 ${formatTokens(metering.estTotalTokens || 0)} Token${pts}（实际扣分以 WorkBuddy 后台为准）${timingLine}`;
  }
  const sourceNote =
    metering.unreportedCalls > 0
      ? `（部分接口未返回 usage，含 ${metering.unreportedCalls} 次未计量调用）`
      : "（基于 API 实报 Token 计算）";
  return `💰 本次 API 实耗账单: 总时长 ${metering.totalDurationSec || 0}s ｜ 实际消耗 ${formatTokens(metering.totalTokens || 0)} Token（文本 ${formatTokens((metering.llmPromptTokens || 0) + (metering.llmCompletionTokens || 0))} / 视觉 ${formatTokens((metering.visionPromptTokens || 0) + (metering.visionCompletionTokens || 0))}）｜ 参考金额 ${formatRmb(metering.costRmb || 0)} ${sourceNote}${timingLine}`;
}
