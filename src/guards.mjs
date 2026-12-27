/**
 * Pure mechanical compliance guards (enforced in code, never solely by prompt).
 * Designed to prevent LLM hallucination, OCR noise false positives, and negation truncation.
 */

const TRAD_TO_SIMP_MAP = {
  "張": "张", "買": "买", "賣": "卖", "頂": "顶", "來": "来", "無": "无", "藥": "药",
  "醫": "医", "殺": "杀", "滅": "灭", "國": "国", "級": "级", "極": "极", "獨": "独",
  "絕": "绝", "僅": "仅", "萬": "万", "錢": "钱", "價": "价", "塊": "块", "實": "实",
  "質": "质", "螢": "荧", "劑": "剂", "濕": "湿", "紙": "纸", "廠": "厂", "號": "号",
  "電": "电", "話": "话", "網": "网", "訊": "讯", "療": "疗", "預": "预", "過": "过",
  "檢": "检", "測": "测", "證": "证", "書": "书", "廣": "广", "違": "违", "規": "规",
};

export function foldTradSimp(text) {
  return String(text || "").replace(/./g, (ch) => TRAD_TO_SIMP_MAP[ch] || ch);
}

export function normalizeText(text) {
  // NFKC folds full-width digits/letters/percent signs so "１００％" and "100%" compare equal.
  // Strip invisible formatting/zero-width chars (e.g. U+200B) so "杀\u200b菌" cannot evade prescan.
  // Keep decimal points between digits ("1.00%") so they are never collapsed into "100%".
  return foldTradSimp(String(text || "").normalize("NFKC"))
    .replace(/\[模糊\]/g, "")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "")
    .replace(/(?<!\d)\.(?!\d)|(?<=\d)\.(?!\d)|(?<!\d)\.(?=\d)/g, "")
    .replace(/[\s\u3000,，。、；;：:!！?？"'“”‘’·…—\-_/\\()（）【】\[\]]/g, "")
    .toLowerCase();
}

export function isNoiseLine(line, strongKeywords = []) {
  const s = String(line || "")
    .replace(/\[模糊\]/g, "")
    .replace(/[\s\u3000]/g, "");
  if (!s) return true;
  if (strongKeywords.some((k) => k.length >= 2 && s.includes(k))) return false;
  if (!/[\u4e00-\u9fa5]/.test(s)) return true; // pure digits / latin / symbols
  if (s.length <= 2) return true; // 1-2 char fragments without strong violation keywords
  if (new Set(s).size === 1) return true; // repeated single character
  return false;
}

export function filterTranscriptLines(text, strongKeywords = []) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const kept = lines.filter((l) => !isNoiseLine(l, strongKeywords));
  return {
    kept,
    text: kept.join("\n"),
    noiseDropped: lines.length - kept.length,
  };
}

export function mergeChannelVerdicts(textVerdict, visionVerdict, visionEnabled = true) {
  const tv = String(textVerdict || "gray").toLowerCase();
  if (!visionEnabled) return { verdict: tv, visionTag: null };
  const vv = String(visionVerdict || "gray").toLowerCase();
  if (tv === "violation" || vv === "violation") {
    return { verdict: "violation", visionTag: vv === "violation" ? "VIS_VIOLATION" : null };
  }
  if (tv === "pass" && vv === "pass") {
    return { verdict: "pass", visionTag: null };
  }
  return { verdict: "gray", visionTag: vv !== "pass" ? `VIS_${vv.toUpperCase()}` : null };
}

export function checkSilentFinishedVideo(audioInfo, isFinishedVideo, thresholds = {}) {
  const meanLimit = thresholds.silenceMeanDb ?? -55;
  const maxLimit = thresholds.silenceMaxDb ?? -50;
  if (!isFinishedVideo || !audioInfo) return { flagged: false, note: "" };
  if (audioInfo.noAudio) {
    return { flagged: true, type: "no_audio", note: "成品无声音: 无音轨" };
  }
  if (typeof audioInfo.maxDb === "number" && audioInfo.maxDb < maxLimit) {
    return { flagged: true, type: "silent", note: `成品无声音: 静音(峰值 ${audioInfo.maxDb}dB)` };
  }
  if (typeof audioInfo.meanDb === "number" && audioInfo.meanDb < meanLimit) {
    return { flagged: true, type: "near_silent", note: `成品无声音: 近乎无声(平均 ${audioInfo.meanDb}dB)` };
  }
  return { flagged: false, note: "" };
}

/** All [start, end) spans of `needle` inside `hay` (both must already be normalized). */
export function findSpans(hay, needle) {
  const spans = [];
  if (!hay || !needle) return spans;
  let i = hay.indexOf(needle);
  while (i >= 0) {
    spans.push([i, i + needle.length]);
    i = hay.indexOf(needle, i + 1);
  }
  return spans;
}

function isCovered(span, covers) {
  return covers.some(([a, b]) => a <= span[0] && span[1] <= b);
}

/**
 * Finds the allowlisted phrase that releases ONE quote, or null.
 * A quote is released only when the phrase really accounts for it:
 *  - every violation keyword inside the quote sits inside an allowlisted phrase, and
 *  - the allowlisted phrases make up at least half of the quote;
 *  - a quote shorter than the phrase must actually occur inside that full phrase in the transcript.
 */
export function findSafePhraseMatch(quote, safePhrases = [], { keywords = [], contextText = "" } = {}) {
  const quoteNorm = normalizeText(quote);
  if (!quoteNorm) return null;
  const contextNorm = normalizeText(contextText);
  const coverSpans = [];
  let firstCover = null;
  for (const sp of safePhrases) {
    const spNorm = normalizeText(sp?.phrase);
    if (!spNorm) continue;
    if (spNorm === quoteNorm) return sp;
    if (spNorm.includes(quoteNorm)) {
      const outside = contextNorm.split(spNorm).join("\n");
      if (!contextNorm || (contextNorm.includes(spNorm) && !outside.includes(quoteNorm))) return sp;
      continue;
    }
    const spans = findSpans(quoteNorm, spNorm);
    if (spans.length > 0) {
      coverSpans.push(...spans);
      firstCover = firstCover || sp;
    }
  }
  if (!firstCover) return null;
  const leaked = keywords.some((k) => findSpans(quoteNorm, normalizeText(k)).some((s) => !isCovered(s, coverSpans)));
  if (leaked) return null;
  let covered = 0;
  for (let i = 0; i < quoteNorm.length; i++) {
    if (isCovered([i, i + 1], coverSpans)) covered++;
  }
  return covered * 2 >= quoteNorm.length ? firstCover : null;
}

/** True when OCR dropped a leading negation that the voiceover clearly contains (e.g. "零添加X" -> "添加X"). */
export function isNegationTruncated(quoteNorm, asrNorm) {
  if (!quoteNorm || quoteNorm.length < 2 || !asrNorm) return false;
  if (/^(零|不|无|非|没|未|杜绝|拒绝)/.test(quoteNorm)) return false;
  const esc = quoteNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:零|不|无|非|没|未|杜绝|拒绝)${esc}`).test(asrNorm);
}

/**
 * Hard guard: a video with a visual track can never be "pass" until its frames were fully reviewed.
 * `visualStatus` must be exactly "completed"; anything else (skipped / failed / partial / disabled) caps at gray.
 */
export function enforceVisualReview({ verdict, rules = [], hasVisualTrack = true, visualStatus = "" }) {
  if (!hasVisualTrack || visualStatus === "completed" || verdict !== "pass") {
    return { verdict, rules: [...rules], capped: false };
  }
  return { verdict: "gray", rules: [...new Set([...rules, "VISUAL_UNREVIEWED"])], capped: true };
}

export function applyMechanicalGuards({
  rawJudge,
  ocrText = "",
  asrText = "",
  keywordsByRule = {},
  safeLabelPatterns = [],
  safePhrases = [],
  // true = this judgment is one entry of a timeline; its siblings are judged separately by the caller
  singleItem = false,
}) {
  const allKeywords = Object.values(keywordsByRule).flat();
  const strongKeywords = allKeywords.filter((k) => String(k).length >= 2);

  const ocrClean = filterTranscriptLines(ocrText, strongKeywords);
  const asrTrim = String(asrText || "").trim();

  let verdict = String(rawJudge?.verdict || "gray").toLowerCase();
  if (!["pass", "violation", "gray"].includes(verdict)) verdict = "gray";

  let rules = Array.isArray(rawJudge?.rules)
    ? [...rawJudge.rules]
    : rawJudge?.rules
      ? [String(rawJudge.rules)]
      : [];
  const quote = String(rawJudge?.quote || "").trim();
  const evidence = String(rawJudge?.evidence || "").trim();
  const fixHint = String(rawJudge?.fix_hint || rawJudge?.fixHint || "").trim();
  const guardTags = [];

  const combinedRaw = [ocrText, asrTrim].filter(Boolean).join("\n");
  const combinedNorm = normalizeText(combinedRaw);
  const quoteNorm = normalizeText(quote);
  const asrNorm = normalizeText(asrTrim);

  // Guard 0: User-confirmed safe phrase allowlist (releases THIS quote only, never the whole video)
  if (verdict !== "pass" && quoteNorm && safePhrases.length > 0) {
    const matchedSafe = findSafePhraseMatch(quote, safePhrases, { keywords: strongKeywords, contextText: combinedRaw });
    if (matchedSafe) {
      rules = ["USER_SAFE_PHRASE"];
      guardTags.push(`白名单话术放行:${matchedSafe.phrase}`);
      const safeSpans = safePhrases.flatMap((sp) => findSpans(combinedNorm, normalizeText(sp.phrase)));
      const otherHit =
        !singleItem &&
        strongKeywords.find((k) => findSpans(combinedNorm, normalizeText(k)).some((s) => !isCovered(s, safeSpans)));
      if (otherHit) {
        verdict = "gray";
        rules.push("OTHER_HITS_PENDING");
        guardTags.push(`同片仍有未放行命中:${otherHit}`);
      } else {
        verdict = "pass";
      }
    }
  }

  // Guard 1: Negation prefix OCR truncation protection (e.g. OCR dropped "零" from "零添加")
  if (verdict === "violation" && isNegationTruncated(quoteNorm, asrNorm)) {
    verdict = "pass";
    rules = ["NEG_OCR_TRUNC"];
    guardTags.push("OCR否定词截断保护");
  }

  // Guard 2: Verbatim quote verification (supports Traditional/Simplified folding & whitespace tolerance)
  if (verdict === "violation") {
    if (!quoteNorm || (combinedNorm && !combinedNorm.includes(quoteNorm))) {
      verdict = "gray";
      rules.push("QUOTE_UNVERIFIED");
      guardTags.push("引文未在转写中逐字核验");
    }
  }

  // Guard 3: Rule keyword literal check (stops OCR garble from triggering quarantine)
  if (verdict === "violation") {
    const ruleListWithKw = rules.filter((r) => Array.isArray(keywordsByRule[r]) && keywordsByRule[r].length > 0);
    if (ruleListWithKw.length > 0) {
      const hitKw = ruleListWithKw.some((r) =>
        keywordsByRule[r].some((kw) => quoteNorm.includes(normalizeText(kw)))
      );
      if (!hitKw) {
        verdict = "gray";
        rules.push("QUOTE_NO_KEYWORD");
        guardTags.push("引文未命中规则关键词");
      }
    }
  }

  // Guard 4: Model hedging / guessing check
  if (verdict === "violation" && /疑似|乱码|误识|不确定|可能为|推测/.test(evidence)) {
    verdict = "gray";
    rules.push("MODEL_GUESSING");
    guardTags.push("模型表述存疑自动降灰");
  }

  // Guard 5: Empty / noise-only transcript with no voiceover -> NO_SUBTITLE pass
  let noSubtitle = false;
  if (!ocrClean.text && !asrTrim) {
    verdict = "pass";
    rules = ["NO_SUBTITLE"];
    noSubtitle = true;
    guardTags.push("无有效字幕与口播");
  }

  // Guard 6: Safe statutory packaging label text with zero violation keywords
  if (verdict !== "pass" && ocrClean.text && !asrTrim && safeLabelPatterns.length > 0) {
    const hasSafeLabel = safeLabelPatterns.some((re) => re.test(ocrClean.text));
    const hasViolKw = strongKeywords.some((kw) => normalizeText(ocrClean.text).includes(normalizeText(kw)));
    if (hasSafeLabel && !hasViolKw) {
      verdict = "pass";
      rules = ["SAFE_LABEL_TEXT"];
      guardTags.push("仅法定包装标签/常规祝福语");
    }
  }

  return {
    verdict,
    rules: [...new Set(rules)],
    quote,
    evidence: noSubtitle ? "无有效字幕与口播（纯商品展示或仅噪声），文本通道判通过" : evidence,
    fixHint,
    noiseDropped: ocrClean.noiseDropped,
    guardTags,
  };
}
