import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, "..");
export const ENGINE_VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;

export const STANDARD_DISCLAIMER =
  "免责声明：本技能内置规则库基于公开的中国大陆相关法律法规（《广告法》《反不正当竞争法》《互联网广告管理办法》《明码标价和禁止价格欺诈规定》《直播电商监督管理办法》等）及主流平台公开规则整理，仅作投前合规参考建议，不构成法律意见或过审保证；实际判定请一律以执法机构认定、平台治理规则及社会公众舆论为准。" +
  "本技能默认按法规与明文规则严格审核，平台在实际治理过程中往往存在一定弹性，使用初期可能频繁出现“平台不管但技能判不合规/灰色”的情况，请结合实际投放人工更新规则库并基于特殊情况加白，后续同类问题即可自动放行。";

export const VALID_MODES = ["native", "lite", "strict"];

export const DEFAULT_CONFIG = {
  mode: "native", // "native" (zero API key, uses host Agent/WorkBuddy) | "lite" (cloud API batch) | "strict" (offline local Ollama + whisper-cli)
  region: "cn-general",
  platform: "cn-douyin-ecommerce",
  outputDir: "./output",
  // Optional external forbidden-word registry (string or array of paths, forbidden_words_registry.json format)
  forbiddenWordsPath: "",
  media: {
    sampling: "fps", // "fps" (dense, default) | "count" (legacy: `frames` pictures for the whole video)
    fps: 4, // one frame every 0.25s
    contactSheet: true, // 16 frames (4s) per 4x4 sheet with a burned-in clock
    denseFrameWidth: 720,
    sheetCellWidth: 480,
    sheetsPerCall: 2,
    frames: 6, // only used when sampling = "count"
    frameWidth: 1280, // only used when sampling = "count"
    silenceMeanDb: -55,
    silenceMaxDb: -50,
    finishedDirHint: "成品",
    maxAudioUploadMb: 25,
  },
  providers: {
    llm: {
      type: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      model: "deepseek-chat",
    },
    vision: {
      enabled: true,
      type: "openai-compatible",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKeyEnv: "DASHSCOPE_API_KEY",
      model: "qwen-vl-max-latest",
    },
    asr: {
      type: "auto", // "auto" | "whisper-cli" | "openai-compatible" | "off"
      whisperBin: "whisper-cli",
      whisperModelPath: "",
      apiBaseUrl: "https://api.siliconflow.cn/v1",
      apiKeyEnv: "SILICONFLOW_API_KEY",
      apiModel: "FunAudioLLM/SenseVoiceSmall",
      responseFormat: "", // set to "verbose_json" if your ASR endpoint supports sentence timestamps
      language: "zh",
    },
    ollama: {
      baseUrl: "http://127.0.0.1:11434",
      textModel: "qwen2.5:14b",
      visionModel: "qwen2.5vl:7b",
    },
  },
  reviewServer: {
    host: "127.0.0.1",
    port: 8911,
  },
  pricing: {
    currency: "CNY",
    llm: { inputPerMillion: 2.0, outputPerMillion: 8.0 },
    vision: { inputPerMillion: 3.0, outputPerMillion: 9.0 },
    asrPerMinute: 0.0,
    nativePointsPer10kTokens: null,
    tokensPerImage: 765,
    tokensPerSheet: 1600,
  },
};

const SAFE_PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function assertSafePackId(id, label) {
  if (!SAFE_PACK_ID_RE.test(String(id || ""))) {
    throw new Error(`Invalid ${label} pack ID: "${id}"`);
  }
}

export function isLoopbackUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

function deepMerge(base, override) {
  if (!override || typeof override !== "object") return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object") {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function parseEnvValue(rawVal) {
  const s = String(rawVal || "").trim();
  if (!s) return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  // Strip unquoted inline comments like `KEY=abc   # comment`
  const commentIdx = s.search(/\s+#/);
  return (commentIdx >= 0 ? s.slice(0, commentIdx) : s).trim();
}

export function loadDotEnv(cwd = process.cwd()) {
  const candidates = [path.join(cwd, ".env"), path.join(PKG_ROOT, ".env")];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = parseEnvValue(line.slice(idx + 1));
      if (key && !process.env[key]) process.env[key] = val;
    }
  }
}

export function loadConfig(configPath) {
  loadDotEnv();
  const candidates = [
    configPath,
    path.resolve(process.cwd(), "compliance.config.json"),
    path.join(PKG_ROOT, "compliance.config.json"),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const userCfg = JSON.parse(fs.readFileSync(p, "utf8"));
      const merged = deepMerge(DEFAULT_CONFIG, userCfg);
      if (!VALID_MODES.includes(merged.mode)) {
        throw new Error(`配置文件 ${p} 中的 mode "${merged.mode}" 无效，可选值: ${VALID_MODES.join(" | ")}`);
      }
      return { config: merged, configPath: p };
    }
  }
  return { config: structuredClone(DEFAULT_CONFIG), configPath: null };
}

function readJsonRequired(p, label) {
  if (!p || !fs.existsSync(p)) {
    throw new Error(`Required ${label} rule pack not found: ${p}`);
  }
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function readJsonIfExists(p) {
  if (!p || !fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

/**
 * Parses a forbidden-word registry. Accepts { rules: [{ word, category, severity, safe_replacement, status }] },
 * a plain array of such objects, or a plain array of strings. Inactive entries are skipped.
 */
export function parseForbiddenRegistry(data, label = "forbidden words") {
  const list = Array.isArray(data) ? data : data?.rules || data?.words || data?.items;
  if (!Array.isArray(list)) throw new Error(`违禁词表格式无效（应包含 rules 数组）: ${label}`);
  const out = [];
  for (const it of list) {
    const word = String((typeof it === "string" ? it : it?.word) || "").trim();
    if (!word) continue;
    if (it.status && !/^(active|enabled)$/i.test(String(it.status))) continue;
    out.push({
      word,
      category: String(it.category || ""),
      verdict: /^(warn|warning|gray|grey|review|notice|info|suggest)$/i.test(String(it.severity || "")) ? "gray" : "violation",
      replacement: String(it.safe_replacement || it.replacement || ""),
      source: String(it.source || ""),
    });
  }
  return out;
}

export function loadForbiddenWords(config) {
  const explicit = [process.env.VCG_FORBIDDEN_WORDS, ...[].concat(config?.forbiddenWordsPath || [])].filter(Boolean);
  const userFile = path.join(getUserRulesDir(), "forbidden_words_registry.json");
  const files = explicit.map((p) => path.resolve(p));
  for (const p of files) {
    // An explicitly configured list that cannot be read must stop the audit, not weaken it silently
    if (!fs.existsSync(p)) throw new Error(`未找到指定的外部违禁词表: ${p}`);
  }
  if (fs.existsSync(userFile)) files.push(userFile);
  const uniqueFiles = [...new Set(files)];
  const words = new Map();
  for (const p of uniqueFiles) {
    for (const w of parseForbiddenRegistry(JSON.parse(fs.readFileSync(p, "utf8")), p)) {
      if (!words.has(w.word)) words.set(w.word, w);
    }
  }
  return { words: [...words.values()], files: uniqueFiles };
}

export function loadRulesBundle(config) {
  const rulesDir = path.join(PKG_ROOT, "rules");
  assertSafePackId(config.region, "region");
  const regionPack = readJsonRequired(path.join(rulesDir, "regions", `${config.region}.json`), "region");

  let platformPack = null;
  if (config.platform) {
    assertSafePackId(config.platform, "platform");
    platformPack = readJsonRequired(path.join(rulesDir, "platforms", `${config.platform}.json`), "platform");
  }

  const userDir = getUserRulesDir();
  const userCustom = readJsonIfExists(path.join(userDir, "custom-rules.json"));

  const ruleMap = new Map();
  const sources = [];
  const safeLabelPatterns = [];
  const packFreshness = [];
  const packNames = [];

  for (const pack of [regionPack, platformPack].filter(Boolean)) {
    packNames.push(`${pack.name} (${pack.version || pack.verifiedAt || "unknown"})`);
    const staleAfterDays = Number(pack.staleAfterDays) > 0 ? Number(pack.staleAfterDays) : 90;
    let ageDays = null;
    let stale = false;
    if (pack.verifiedAt) {
      const ms = Date.now() - Date.parse(pack.verifiedAt);
      if (Number.isFinite(ms)) {
        ageDays = Math.floor(ms / 86400000);
        stale = ageDays > staleAfterDays;
      }
    }
    packFreshness.push({ id: pack.id, name: pack.name, verifiedAt: pack.verifiedAt || "unknown", ageDays, staleAfterDays, stale });
    for (const s of pack.sources || []) sources.push(s);
    for (const pat of pack.safeLabelPatterns || []) safeLabelPatterns.push(pat);
    for (const r of pack.rules || []) ruleMap.set(r.id, r);
  }

  if (userCustom) {
    for (const disabledId of userCustom.disabledRuleIds || []) {
      ruleMap.delete(disabledId);
    }
    for (const r of userCustom.extraRules || []) {
      if (r.enabled === false) continue;
      ruleMap.set(r.id, r);
    }
  }

  const safePhrases = loadSafePhrases();
  const safelist = loadSafelist();

  // Use the OLDEST verifiedAt across loaded packs so stale packs are never masked
  const validDates = packFreshness.map((p) => p.verifiedAt).filter((d) => d !== "unknown").sort();
  const oldestVerifiedAt = validDates[0] || "unknown";
  const isStale = packFreshness.some((p) => p.stale);

  const rules = [...ruleMap.values()];
  const keywordsByRule = {};
  const rulesById = {};
  for (const r of rules) {
    keywordsByRule[r.id] = Array.isArray(r.keywords) ? r.keywords : [];
    rulesById[r.id] = r;
  }

  const forbidden = loadForbiddenWords(config);
  if (forbidden.words.length > 0) {
    keywordsByRule.FW_REGISTRY = forbidden.words.map((w) => w.word);
    rulesById.FW_REGISTRY = { id: "FW_REGISTRY", name: "外部违禁词表", severity: "violation", fixHint: "" };
  }
  // P1-06 Fix: Include safePhrases in lexiconHash so adding/removing allowlist phrases invalidates stale cache entries.
  const lexiconHash = crypto
    .createHash("sha256")
    .update(JSON.stringify([rules, forbidden.words, safePhrases.map((p) => p.phrase).sort()]))
    .digest("hex")
    .slice(0, 12);

  return {
    rules,
    rulesById,
    keywordsByRule,
    safeLabelPatterns: safeLabelPatterns.map((p) => new RegExp(p)),
    safePhrases,
    safelist,
    forbiddenWords: forbidden.words,
    forbiddenWordFiles: forbidden.files,
    lexiconHash,
    sources,
    packNames,
    packFreshness,
    verifiedAt: oldestVerifiedAt,
    isStale,
    disclaimer: STANDARD_DISCLAIMER,
  };
}

export function saveModeToConfig(newMode, targetConfigPath) {
  if (!VALID_MODES.includes(newMode)) {
    throw new Error(`Unsupported mode "${newMode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }
  const cfgPath = targetConfigPath || path.resolve(process.cwd(), "compliance.config.json");
  let cfg = structuredClone(DEFAULT_CONFIG);
  if (fs.existsSync(cfgPath)) {
    cfg = deepMerge(DEFAULT_CONFIG, JSON.parse(fs.readFileSync(cfgPath, "utf8")));
  }
  cfg.mode = newMode;
  if (newMode === "strict") {
    cfg.providers.asr.type = "whisper-cli";
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { config: cfg, configPath: cfgPath };
}

export function getUserRulesDir() {
  if (process.env.VCG_USER_DIR) return path.resolve(process.env.VCG_USER_DIR);
  return path.join(os.homedir(), ".video-compliance-guard");
}

function sanitizeTsvCell(v) {
  return String(v || "").replace(/[\t\r\n]+/g, " ").trim();
}

export function loadSafePhrases() {
  const p = path.join(getUserRulesDir(), "safe-phrases.tsv");
  const phrases = [];
  if (!fs.existsSync(p)) return phrases;
  const lines = fs.readFileSync(p, "utf8").split(/\r?\n/).slice(1);
  for (const l of lines) {
    const cols = l.split("\t");
    const phrase = (cols[1] || "").trim();
    if (phrase) phrases.push({ addedAt: cols[0] || "", phrase, source: cols[2] || "", note: cols[3] || "" });
  }
  return phrases;
}

export function loadSafelist() {
  const p = path.join(getUserRulesDir(), "safelist.txt");
  const set = new Set();
  if (!fs.existsSync(p)) return set;
  const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
  for (const l of lines) {
    const s = l.trim();
    if (s && !s.startsWith("#")) set.add(path.resolve(s));
  }
  return set;
}

export function appendSafelist(filePath) {
  const dir = getUserRulesDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "safelist.txt");
  const abs = path.resolve(filePath);
  const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8").split(/\r?\n/).map((s) => s.trim()) : [];
  if (!existing.includes(abs)) {
    fs.appendFileSync(target, abs + "\n", "utf8");
  }
  return target;
}

export function appendSafePhrase(phrase, source = "人工复核放行", note = "审片台加白") {
  const dir = getUserRulesDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "safe-phrases.tsv");
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, "加入时间\t话术\t来源证据\t备注\n", "utf8");
  }
  const today = new Date().toISOString().slice(0, 10);
  const clean = sanitizeTsvCell(phrase);
  if (clean) {
    fs.appendFileSync(target, [today, clean, sanitizeTsvCell(source), sanitizeTsvCell(note)].join("\t") + "\n", "utf8");
  }
  return target;
}
