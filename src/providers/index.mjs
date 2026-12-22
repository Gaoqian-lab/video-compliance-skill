import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isLoopbackUrl } from "../config.mjs";

const REQUEST_TIMEOUT_MS = 90_000;

function parseJsonLoose(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

export function resolveApiKey(providerCfg) {
  if (!providerCfg) return "";
  if (providerCfg.apiKey) return providerCfg.apiKey;
  if (providerCfg.apiKeyEnv && process.env[providerCfg.apiKeyEnv]) {
    return process.env[providerCfg.apiKeyEnv];
  }
  return "";
}

function assertStrictOfflineOllama(config) {
  const base = config.providers?.ollama?.baseUrl || "";
  if (config.mode === "strict" && !isLoopbackUrl(base)) {
    throw new Error(`Strict offline mode requires a loopback Ollama URL (127.0.0.1 / localhost), got: ${base}`);
  }
}

function isFiniteNonNeg(v) {
  return v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0;
}

function emitUsage(onUsage, channel, model, rawPrompt, rawCompletion) {
  if (typeof onUsage !== "function") return;
  const hasPrompt = isFiniteNonNeg(rawPrompt);
  const hasComp = isFiniteNonNeg(rawCompletion);
  const reported = hasPrompt && hasComp;
  onUsage({
    channel,
    model: String(model || ""),
    promptTokens: hasPrompt ? Number(rawPrompt) : 0,
    completionTokens: hasComp ? Number(rawCompletion) : 0,
    reported,
  });
}

export async function callTextLLM(config, systemPrompt, userPrompt, options = {}) {
  const onUsage = options?.onUsage;
  if (config.mode === "strict" || config.providers.llm.type === "ollama") {
    assertStrictOfflineOllama(config);
    const base = config.providers.ollama.baseUrl.replace(/\/$/, "");
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: config.providers.ollama.textModel,
        stream: false,
        think: false,
        options: { temperature: 0, num_ctx: 8192, num_predict: 600 },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Ollama text error ${res.status}`);
    const data = await res.json();
    emitUsage(onUsage, "llm", config.providers.ollama.textModel, data?.prompt_eval_count, data?.eval_count);
    const parsed = parseJsonLoose(data?.message?.content || "");
    if (!parsed) throw new Error("Ollama text returned non-JSON output");
    return parsed;
  }

  const llm = config.providers.llm;
  const apiKey = resolveApiKey(llm);
  if (!apiKey) {
    throw new Error(`Missing API key: please set environment variable ${llm.apiKeyEnv || "DEEPSEEK_API_KEY"}`);
  }
  const url = `${llm.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const res = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: llm.model,
      temperature: 0,
      max_tokens: 800,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`LLM API 请求失败 (HTTP ${res.status})`);
  }
  const data = await res.json();
  emitUsage(onUsage, "llm", llm.model, data?.usage?.prompt_tokens, data?.usage?.completion_tokens);
  const parsed = parseJsonLoose(data?.choices?.[0]?.message?.content || "");
  if (!parsed) throw new Error("LLM API returned non-JSON output");
  return parsed;
}

export async function callVisionModel(config, prompt, framePaths, options = {}) {
  const onUsage = options?.onUsage;
  if (!framePaths || framePaths.length === 0) return null;
  const b64List = framePaths.map((p) => fs.readFileSync(p).toString("base64"));

  if (config.mode === "strict" || config.providers.vision.type === "ollama") {
    assertStrictOfflineOllama(config);
    const base = config.providers.ollama.baseUrl.replace(/\/$/, "");
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS * 2),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: config.providers.ollama.visionModel,
        stream: false,
        options: { temperature: 0, num_ctx: 16384, num_predict: 2048 },
        messages: [{ role: "user", content: prompt, images: b64List }],
      }),
    });
    if (!res.ok) throw new Error(`Ollama vision error ${res.status}`);
    const data = await res.json();
    emitUsage(onUsage, "vision", config.providers.ollama.visionModel, data?.prompt_eval_count, data?.eval_count);
    const parsed = parseJsonLoose(data?.message?.content || "");
    if (!parsed) throw new Error("Ollama vision returned non-JSON output");
    return parsed;
  }

  const vis = config.providers.vision;
  const apiKey = resolveApiKey(vis);
  if (!apiKey) {
    throw new Error(`Missing Vision API key: please set ${vis.apiKeyEnv || "DASHSCOPE_API_KEY"}`);
  }
  const url = `${vis.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const contentParts = [{ type: "text", text: prompt }];
  for (const b64 of b64List) {
    contentParts.push({
      type: "image_url",
      image_url: { url: `data:image/jpeg;base64,${b64}` },
    });
  }

  const res = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS * 2),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: vis.model,
      temperature: 0,
      max_tokens: 1200,
      messages: [{ role: "user", content: contentParts }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Vision API 请求失败 (HTTP ${res.status})`);
  }
  const data = await res.json();
  emitUsage(onUsage, "vision", vis.model, data?.usage?.prompt_tokens, data?.usage?.completion_tokens);
  const parsed = parseJsonLoose(data?.choices?.[0]?.message?.content || "");
  if (!parsed) throw new Error("Vision API returned non-JSON output");
  return parsed;
}

export function hasLocalWhisper(asrCfg) {
  if (!asrCfg?.whisperModelPath || !fs.existsSync(asrCfg.whisperModelPath)) return false;
  try {
    const res = spawnSync(asrCfg.whisperBin || "whisper-cli", ["--help"], { stdio: "ignore", timeout: 4000 });
    return res.status === 0 || res.status === 1;
  } catch {
    return false;
  }
}

export async function transcribeAudio(config, wavPath) {
  const asr = config.providers.asr;
  if (!wavPath || !fs.existsSync(wavPath)) {
    return { status: "failed", text: "", engine: "missing-wav", error: "音频文件未生成" };
  }
  if (asr.type === "off") {
    return { status: "disabled", text: "", engine: "off", error: "" };
  }

  // P0-5 Fix: Strict offline mode NEVER uploads audio to cloud ASR
  const forceLocal = config.mode === "strict" || asr.type === "whisper-cli";
  const localReady = hasLocalWhisper(asr);

  if (forceLocal || (asr.type === "auto" && localReady)) {
    if (!localReady) {
      return {
        status: "failed",
        text: "",
        engine: "whisper-cli-missing",
        error: "Strict 离线模式要求配置本地 whisper-cli 与模型路径（严禁上传音频到云端）",
      };
    }
    try {
      const raw = execFileSync(
        asr.whisperBin || "whisper-cli",
        ["-m", asr.whisperModelPath, "-f", wavPath, "-l", asr.language || "zh", "-nt", "-np"],
        { encoding: "utf8", timeout: 120000 }
      );
      // P1 Fix: Only drop known engine artifacts (NEVER drop real speech like "点赞"!)
      const lines = raw
        .split(/\r?\n/)
        .map((s) => s.replace(/^\[[\d:.,\s\->]+\]\s*/, "").replace(/\s+/g, " ").trim())
        .filter((s) => s && !/^\[BLANK_AUDIO\]$/i.test(s) && !/^\[Music\]$/i.test(s) && !/^字幕由.*提供$/.test(s));
      const fullText = [...new Set(lines)].join("\n");
      const truncated = fullText.length > 3000;
      return { status: "ok", text: fullText.slice(0, 3000), truncated, engine: "whisper-cli", error: "" };
    } catch (e) {
      return { status: "failed", text: "", engine: "whisper-cli-error", error: String(e.message || e).slice(0, 120) };
    }
  }

  // Cloud OpenAI-compatible audio transcription API (Lite mode only)
  const apiKey = resolveApiKey({ apiKeyEnv: asr.apiKeyEnv, apiKey: asr.apiKey });
  if (!apiKey) {
    return {
      status: "unconfigured",
      text: "",
      engine: "unconfigured",
      error: `未配置口播转写密钥 ${asr.apiKeyEnv || "SILICONFLOW_API_KEY"}`,
    };
  }

  // 8GB RAM bound: prevent reading huge multi-hour WAV files into memory
  const maxMb = Number(config.media?.maxAudioUploadMb) || 25;
  const wavSize = fs.statSync(wavPath).size;
  if (wavSize > maxMb * 1024 * 1024) {
    return {
      status: "failed",
      text: "",
      engine: "audio-too-large",
      error: `音频体积 ${(wavSize / 1024 / 1024).toFixed(1)}MB 超过上限 ${maxMb}MB`,
    };
  }

  try {
    const form = new FormData();
    const audioBuf = fs.readFileSync(wavPath);
    form.append("file", new Blob([audioBuf], { type: "audio/wav" }), path.basename(wavPath));
    form.append("model", asr.apiModel || "FunAudioLLM/SenseVoiceSmall");
    if (asr.language) form.append("language", asr.language);

    const url = `${asr.apiBaseUrl.replace(/\/$/, "")}/audio/transcriptions`;
    const res = await fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) {
      return { status: "failed", text: "", engine: "api-error", error: `ASR 请求失败 (HTTP ${res.status})` };
    }
    const data = await res.json();
    const fullText = String(data?.text || "").trim();
    const truncated = fullText.length > 3000;
    return { status: "ok", text: fullText.slice(0, 3000), truncated, engine: "cloud-asr", error: "" };
  } catch (e) {
    return { status: "failed", text: "", engine: "api-error", error: String(e.message || e).slice(0, 120) };
  }
}

export async function checkOllamaReachable(baseUrl) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/tags`, {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { ok: false, models: [] };
    const j = await res.json();
    return { ok: true, models: (j.models || []).map((m) => m.name) };
  } catch {
    return { ok: false, models: [] };
  }
}
