/**
 * Timeline engine: timed transcript segments -> deterministic forbidden-word prescan
 * -> guarded model findings -> one merged, whitelist-aware list of findings with seconds.
 * Pure functions only (no fs / network), shared by lite, strict, native and script audits.
 */
import {
  applyMechanicalGuards,
  enforceVisualReview,
  filterTranscriptLines,
  findSafePhraseMatch,
  findSpans,
  isNegationTruncated,
  normalizeText,
} from "./guards.mjs";

export const FORBIDDEN_REGISTRY_RULE_ID = "FW_REGISTRY";
const SPEECH_CHARS_PER_SEC = 5; // only used to estimate seconds for untimed scripts (flagged as "estimated")
const MAX_QUOTE_CHARS = 60;

// ---------------------------------------------------------------------------
// Time & segment parsing
// ---------------------------------------------------------------------------

function round2(n) {
  return typeof n === "number" && Number.isFinite(n) ? +n.toFixed(2) : null;
}

/** Accepts 12.5 / "12.5" / "12.5s" / "12.5秒" / "01:02.5" / "00:01:02,500"; returns seconds or null. */
export function parseTimeValue(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  const s = String(v).trim().replace(/\s*(s|秒)$/i, "").replace(",", ".");
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!m) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

const CLOCK = "(?:\\d+:)?\\d{1,2}:\\d{1,2}(?:[.,]\\d+)?";
const ANY_TIME = `(?:${CLOCK}|\\d+(?:\\.\\d+)?\\s*(?:s|秒)?)`;
const UNIT_TIME = `(?:${CLOCK}|\\d+(?:\\.\\d+)?\\s*(?:s|秒))`;
const ARROW_RE = new RegExp(`^(\\[?)\\s*(${ANY_TIME})\\s*-->\\s*(${ANY_TIME})\\s*\\]?\\s*(.*)$`, "i");
const RANGE_RE = new RegExp(`^\\[\\s*(${ANY_TIME})\\s*[-~–—至到]\\s*(${ANY_TIME})\\s*\\]\\s*(.*)$`, "i");
const POINT_RE = new RegExp(`^\\[\\s*(${UNIT_TIME})\\s*\\]\\s*(.*)$`, "i");

export function splitSentences(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    for (const part of line.split(/(?<=[。！？!?；;])/)) {
      const s = part.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

/**
 * Parses SRT / VTT / whisper-style "[a --> b] text" / "[12.5s] text" lines.
 * Plain text is split into sentences with null times. Text is never dropped.
 */
export function parseTimedText(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim());
  const hasTimes = lines.some((l) => ARROW_RE.test(l) || RANGE_RE.test(l) || POINT_RE.test(l));
  if (!hasTimes) return splitSentences(text).map((t) => ({ text: t, startSec: null, endSec: null }));

  const out = [];
  let cue = null; // open SRT/VTT cue collecting text lines until a blank line
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l) {
      cue = null;
      continue;
    }
    const arrow = l.match(ARROW_RE);
    if (arrow) {
      const seg = { text: "", startSec: parseTimeValue(arrow[2]), endSec: parseTimeValue(arrow[3]) };
      out.push(seg);
      const trailing = String(arrow[4] || "").trim();
      const isVttSettings = trailing && /^(?:(?:align|position|line|size|vertical|region):[^\s]+(?:\s+|$))+$/i.test(trailing);
      if (arrow[1] || (trailing && !isVttSettings)) {
        seg.text = trailing; // whisper style or unbracketed inline speech: preserve text
        cue = null;
      } else {
        cue = seg; // SRT/VTT style: trailing part is empty or cue settings, text follows
      }
      continue;
    }
    if (cue) {
      cue.text = cue.text ? `${cue.text} ${l}` : l;
      continue;
    }
    const range = l.match(RANGE_RE);
    if (range) {
      out.push({ text: range[3], startSec: parseTimeValue(range[1]), endSec: parseTimeValue(range[2]) });
      continue;
    }
    const point = l.match(POINT_RE);
    if (point) {
      out.push({ text: point[2], startSec: parseTimeValue(point[1]), endSec: null });
      continue;
    }
    // SRT cue counters and the VTT header are structure, not speech
    if (/^WEBVTT/i.test(l) || (/^\d+$/.test(l) && ARROW_RE.test(lines[i + 1] || ""))) continue;
    out.push({ text: l, startSec: null, endSec: null });
  }
  return out.filter((s) => s.text);
}

const TEXT_KEYS = ["text", "line", "quote", "content", "dialogue", "台词"];

function firstDefined(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  }
  return undefined;
}

export function normalizeChannel(v, fallback = "audio") {
  const c = String(v || "").toLowerCase();
  if (["audio", "asr", "voice", "speech", "voiceover"].includes(c)) return "audio";
  if (["ocr", "text", "subtitle", "caption", "screen"].includes(c)) return "ocr";
  if (["visual", "vision", "image", "frame"].includes(c)) return "visual";
  return fallback;
}

function coerceRawSegments(input, { strict = false } = {}) {
  if (input === null || input === undefined) return [];
  if (typeof input === "string") return parseTimedText(input);
  if (Array.isArray(input)) {
    const out = [];
    for (let i = 0; i < input.length; i++) {
      const it = input[i];
      if (typeof it === "string") {
        out.push(...parseTimedText(it));
      } else if (it && typeof it === "object" && !Array.isArray(it)) {
        out.push(it);
      } else if (strict) {
        throw new Error(`第 ${i + 1} 条台词格式无效（必须为字符串或对象），已拒绝审核以免漏审。`);
      }
    }
    return out;
  }
  if (typeof input === "object") {
    const list = firstDefined(input, ["segments", "lines", "items", "sentences", "script", "text"]);
    if (list === undefined) {
      if (strict) throw new Error("输入对象缺少可识别的台词字段（segments/lines/items/sentences/script/text）。");
      return [];
    }
    return coerceRawSegments(list, { strict });
  }
  if (strict) throw new Error("台词输入格式无效，已拒绝审核。");
  return [];
}

/**
 * Normalizes any supported transcript input into
 * [{ channel, text, startSec, endSec, timeSource: "exact" | "estimated" | "none" }].
 * With `estimate`, missing seconds are filled in and flagged "estimated" instead of pretending to be exact.
 */
export function normalizeSegments(input, { channel = "audio", durationSec = 0, estimate = false, strict = false } = {}) {
  const segs = [];
  coerceRawSegments(input, { strict }).forEach((raw, i) => {
    const rawText = firstDefined(raw, TEXT_KEYS);
    if (rawText !== undefined && typeof rawText !== "string") {
      if (strict) throw new Error(`第 ${i + 1} 条台词的 text 字段必须为字符串，已拒绝审核以免漏审。`);
      return;
    }
    const text = String(rawText ?? "").trim();
    if (!text) {
      if (strict && !TEXT_KEYS.some((k) => typeof raw[k] === "string")) {
        throw new Error(`第 ${i + 1} 条台词缺少 text 字段，已拒绝审核以免漏审。`);
      }
      return;
    }
    const startMs = parseTimeValue(raw.startMs);
    const endMs = parseTimeValue(raw.endMs);
    let start = parseTimeValue(firstDefined(raw, ["startSec", "start_sec", "start", "timeSec", "time_sec", "time", "begin"]));
    let end = parseTimeValue(firstDefined(raw, ["endSec", "end_sec", "end"]));
    if (start === null && startMs !== null) start = startMs / 1000;
    if (end === null && endMs !== null) end = endMs / 1000;
    if (start === null) end = null;
    if (start !== null && end !== null && end < start) end = start;
    segs.push({
      channel: normalizeChannel(raw.channel, channel),
      text,
      startSec: start,
      endSec: end,
      timeSource: start === null ? "none" : raw.timeSource === "estimated" ? "estimated" : "exact",
      ...(raw.layer ? { layer: String(raw.layer).toLowerCase() } : {}),
    });
  });

  if (estimate && segs.length > 0) {
    const lens = segs.map((s) => Math.max(1, normalizeText(s.text).length));
    const totalLen = lens.reduce((a, b) => a + b, 0);
    const untimed = segs.every((s) => s.startSec === null);
    const secPerChar = untimed && Number(durationSec) > 0 ? Number(durationSec) / totalLen : 1 / SPEECH_CHARS_PER_SEC;
    let cursor = 0;
    segs.forEach((s, i) => {
      if (s.startSec === null) {
        s.startSec = cursor;
        s.endSec = cursor + lens[i] * secPerChar;
        s.timeSource = "estimated";
      }
      cursor = s.endSec ?? s.startSec + lens[i] * secPerChar;
    });
  }
  // Fill a missing end from the next timed line, or from the speaking rate
  segs.forEach((s, i) => {
    if (s.startSec !== null && s.endSec === null) {
      const byRate = s.startSec + Math.max(0.25, normalizeText(s.text).length / SPEECH_CHARS_PER_SEC);
      const next = segs.slice(i + 1).find((n) => n.channel === s.channel && n.startSec !== null && n.startSec > s.startSec);
      s.endSec = next ? Math.min(next.startSec, byRate) : byRate;
    }
    s.startSec = round2(s.startSec);
    s.endSec = round2(s.endSec);
  });
  return segs;
}

/** Collapses the same line seen on consecutive frames (or an ASR repeat loop) into one time range. */
export function mergeRepeatedSegments(segments, maxGapSec = 1) {
  const out = [];
  const lastByText = new Map();
  const ordered = [...segments].sort((a, b) => (a.startSec ?? Infinity) - (b.startSec ?? Infinity) || 0);
  for (const seg of ordered) {
    const key = `${seg.channel}|${normalizeText(seg.text)}`;
    const prev = lastByText.get(key);
    if (prev && (seg.startSec === null || prev.endSec === null || seg.startSec - prev.endSec <= maxGapSec)) {
      if (seg.endSec !== null && prev.endSec !== null) prev.endSec = Math.max(prev.endSec, seg.endSec);
      // A subtitle reading wins over a packaging reading of the same words (stricter outcome)
      if (prev.layer === "package" && seg.layer !== "package") delete prev.layer;
      continue;
    }
    const copy = { ...seg };
    lastByText.set(key, copy);
    out.push(copy);
  }
  return out;
}

export function segmentsToText(segments) {
  return segments.map((s) => s.text).join("\n");
}

/** Renders timed lines for the model and reports when the text had to be cut (never silently). */
export function formatSegmentsForPrompt(segments, maxChars) {
  const lines = [];
  let used = 0;
  for (const s of segments) {
    const line = s.startSec === null ? s.text : `[${s.startSec}s-${s.endSec}s] ${s.text}`;
    if (used + line.length > maxChars) return { text: lines.join("\n"), truncated: true };
    lines.push(line);
    used += line.length + 1;
  }
  return { text: lines.join("\n"), truncated: false };
}

// ---------------------------------------------------------------------------
// Deterministic prescan
// ---------------------------------------------------------------------------

/** normalizeText() plus an index map back to the original string. */
function normalizeWithMap(text) {
  const src = String(text || "").replace(/\[模糊\]/g, "    ");
  let norm = "";
  const map = [];
  const chars = [...src];
  let idx = 0;
  for (let ci = 0; ci < chars.length; ci++) {
    const ch = chars[ci];
    const chNfkc = ch.normalize("NFKC");
    const prev = ci > 0 ? chars[ci - 1] : "";
    const next = ci + 1 < chars.length ? chars[ci + 1] : "";
    let n;
    if (chNfkc === "." && /\d/.test(prev.normalize("NFKC")) && /\d/.test(next.normalize("NFKC"))) {
      n = ".";
    } else {
      n = normalizeText(ch);
    }
    for (let k = 0; k < n.length; k++) map.push(idx);
    norm += n;
    idx += ch.length;
  }
  return { src, norm, map };
}

export function buildLexicon(bundle) {
  const entries = [];
  for (const r of bundle.rules || []) {
    const benign = (r.benignContexts || []).map((p) => new RegExp(p, "g"));
    for (const kw of r.keywords || []) {
      const norm = normalizeText(kw);
      if (norm.length < 2) continue;
      entries.push({
        term: kw,
        norm,
        ruleId: r.id,
        category: r.name || "",
        verdict: r.severity === "gray" ? "gray" : "violation",
        suggestion: r.fixHint || "",
        replacement: "",
        benign,
        external: false,
      });
    }
  }
  for (const w of bundle.forbiddenWords || []) {
    const norm = normalizeText(w.word);
    if (!norm) continue;
    entries.push({
      term: w.word,
      norm,
      ruleId: w.ruleId || FORBIDDEN_REGISTRY_RULE_ID,
      category: w.category || "外部违禁词",
      verdict: w.verdict === "gray" ? "gray" : "violation",
      suggestion: w.replacement ? `把「${w.word}」改成「${w.replacement}」` : `删除或改写「${w.word}」`,
      replacement: w.replacement || "",
      benign: [],
      external: true,
    });
  }
  return entries;
}

function findHits(norm, lexicon, { src = "", map = null } = {}) {
  const hits = [];
  for (const e of lexicon) {
    for (const [s, end] of findSpans(norm, e.norm)) {
      const before = norm[s - 1] || "";
      const after = norm[end] || "";
      // Latin terms need word boundaries ("vx"), but whitespace/punctuation in the original text counts as a boundary ("VX abc123").
      const gapBefore = map && s > 0 && map[s] > map[s - 1] + 1 && /[^A-Za-z0-9]/.test(src.slice(map[s - 1] + 1, map[s]));
      const gapAfter = map && end < map.length && map[end] > map[end - 1] + 1 && /[^A-Za-z0-9]/.test(src.slice(map[end - 1] + 1, map[end]));
      if (/^[a-z]/.test(e.norm) && /[a-z]/.test(before) && !gapBefore) continue;
      if (/[a-z]$/.test(e.norm) && /[a-z]/.test(after) && !gapAfter) continue;
      if (/^\d/.test(e.norm) && /[\d.]/.test(before) && !gapBefore) continue;
      const isBenign = e.benign.some((re) =>
        [...norm.matchAll(re)].some((m) => m.index <= s && end <= m.index + m[0].length)
      );
      if (!isBenign) hits.push({ s, end, e });
    }
  }
  return hits.sort((a, b) => a.s - b.s || b.end - a.end);
}

function isNegatedContext(src, startIdx) {
  const clause = src.slice(Math.max(0, startIdx - 8), startIdx).split(/[，。！？；、,!?;\n]/).pop() || "";
  // Words that merely contain a negation character are not negations ("特别杀菌", "不仅能消毒")
  const tail = clause
    .trim()
    .replace(/不仅|不但|不光|不只|不止|不愧|不得不|不错|没错|没想到|无敌|无比|无论|无限|非常|特别|区别|级别|零售|未来/g, "")
    .slice(-4);
  return /零|不|无|非|没|未|别|杜绝|拒绝/.test(tail);
}

function clusterHits(hits) {
  const clusters = [];
  for (const h of hits) {
    const last = clusters[clusters.length - 1];
    if (last && h.s < last.end) {
      last.end = Math.max(last.end, h.end);
      last.hits.push(h);
    } else {
      clusters.push({ s: h.s, end: h.end, hits: [h] });
    }
  }
  return clusters;
}

function quoteWindow(src, from, to) {
  const full = src.trim();
  if (full.length <= MAX_QUOTE_CHARS) return full;
  const pad = Math.max(0, Math.floor((MAX_QUOTE_CHARS - (to - from)) / 2));
  return src.slice(Math.max(0, from - pad), Math.min(src.length, to + pad)).trim();
}

function timeInside(seg, ratio) {
  if (seg.startSec === null) return null;
  // A subtitle is visible for its whole range, speech moves through it
  if (seg.channel !== "audio") return seg.startSec;
  return round2(seg.startSec + (seg.endSec - seg.startSec) * ratio);
}

function scanText({ src, norm, map }, seg, lexicon, safePhrases, { straddle = null } = {}) {
  let hits = findHits(norm, lexicon, { src, map });
  if (straddle !== null) hits = hits.filter((h) => h.s < straddle && h.end > straddle);
  if (hits.length === 0) return [];

  const safeSpans = safePhrases.flatMap((sp) => findSpans(norm, normalizeText(sp.phrase)).map((span) => ({ span, sp })));
  const releasedBy = (h) => safeSpans.find(({ span }) => span[0] <= h.s && h.end <= span[1])?.sp || null;
  const groups = [
    ...clusterHits(hits.filter((h) => !releasedBy(h))).map((c) => ({ ...c, sp: null })),
    ...clusterHits(hits.filter((h) => releasedBy(h))).map((c) => ({ ...c, sp: releasedBy(c.hits[0]) })),
  ];

  return groups.map((c) => {
    const from = map[c.s];
    const to = map[c.end - 1] + 1;
    const matched = src.slice(from, to);
    const negated = isNegatedContext(src, from);
    const primary = [...c.hits].sort((a, b) => b.end - b.s - (a.end - a.s) || Number(b.e.external) - Number(a.e.external))[0].e;
    const hintEntry = c.hits.find((h) => h.e.external)?.e || primary;
    // Owner-curated registry words are literal bans; rule-pack keywords in a negated clause need human eyes
    const isViolation = c.hits.some((h) => h.e.verdict === "violation" && (h.e.external || !negated));
    const reasons = [`命中「${matched}」（${[...new Set(c.hits.map((h) => h.e.category).filter(Boolean))].join(" / ")}）`];
    let verdict = isViolation ? "violation" : "gray";
    if (!isViolation && negated) reasons.push("否定语境，需人工确认");
    if (straddle !== null) {
      verdict = "gray";
      reasons.push("由相邻两句拼接命中，需人工确认");
    }
    if (seg.layer === "package") {
      verdict = "gray";
      reasons.push("疑似包装印刷字而非宣传字幕，需人工确认");
    }
    const ruleIds = [...new Set([primary.ruleId, ...c.hits.map((h) => h.e.ruleId)])];
    return {
      timeSec: timeInside(seg, norm.length > 0 ? c.s / norm.length : 0),
      startSec: seg.startSec,
      endSec: seg.endSec,
      quote: quoteWindow(src, from, to),
      segText: src.trim(),
      matchRange: [c.s, c.end],
      matched,
      channel: seg.channel,
      verdict,
      ruleId: primary.ruleId,
      ruleIds,
      category: hintEntry.category,
      reason: reasons.join("；"),
      suggestion: hintEntry.suggestion,
      replacement: hintEntry.replacement,
      whitelisted: Boolean(c.sp),
      whitelistScope: c.sp ? c.sp.scope || "permanent" : null,
      source: "prescan",
      timeSource: seg.timeSource,
    };
  });
}

/** Scans every line in code, before (and independent of) any model call. */
export function prescanSegments(segments, bundle, { asrText = "", safePhrases = bundle.safePhrases || [] } = {}) {
  const lexicon = buildLexicon(bundle);
  const audioSegs = segments.filter((s) => s.channel === "audio");
  const asrNormFallback = normalizeText(asrText);
  const findings = [];
  const guardTags = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const cur = normalizeWithMap(seg.text);
    // P1-01 Fix: OCR negation truncation protection only checks temporally overlapping ASR segments (within ±2s),
    // never suppressing an unrelated subtitle violation 20 seconds later.
    let localAsrNorm = asrNormFallback;
    if (seg.channel === "ocr" && audioSegs.length > 0) {
      if (seg.startSec !== null) {
        const overlappingAsr = audioSegs.filter((a) => a.startSec !== null && overlaps(seg, a, 2.0));
        localAsrNorm = normalizeText(overlappingAsr.map((a) => a.text).join("\n"));
      } else {
        const allAudioUntimed = audioSegs.every((a) => a.startSec === null);
        localAsrNorm = allAudioUntimed ? asrNormFallback : "";
      }
    }
    if (seg.channel === "ocr" && localAsrNorm && isNegationTruncated(cur.norm, localAsrNorm)) {
      if (findHits(cur.norm, lexicon, cur).length > 0) guardTags.push("OCR否定词截断保护");
    } else {
      findings.push(...scanText(cur, seg, lexicon, safePhrases));
    }

    // ASR may cut a banned word in half ("全网 | 最低"): also check the joint of adjacent spoken lines
    const next = segments[i + 1];
    if (seg.channel !== "audio" || next?.channel !== "audio" || /[，。！？；,.!?;…]\s*$/.test(seg.text)) continue;
    if (seg.endSec !== null && next.startSec !== null && next.startSec - seg.endSec > 1) continue;
    const joined = normalizeWithMap(seg.text + next.text);
    const joint = { ...seg, endSec: next.endSec ?? seg.endSec };
    findings.push(...scanText(joined, joint, lexicon, safePhrases, { straddle: cur.norm.length }));
  }
  return { findings, guardTags };
}

// ---------------------------------------------------------------------------
// Model findings
// ---------------------------------------------------------------------------

function locateQuote(quote, segments, { channel = "", timeSec = null } = {}) {
  const q = normalizeText(quote);
  if (!q) return null;
  const candidates = [];
  for (const ch of ["audio", "ocr"]) {
    const list = segments.filter((s) => s.channel === ch);
    let norm = "";
    const parts = list.map((seg) => {
      const from = norm.length;
      norm += normalizeText(seg.text);
      return { seg, from, to: norm.length };
    });
    for (const [s, e] of findSpans(norm, q)) {
      const first = parts.find((p) => p.from <= s && s < p.to);
      const last = parts.find((p) => p.from < e && e <= p.to);
      if (!first || !last) continue;
      candidates.push({
        channel: ch,
        timeSec: timeInside(first.seg, (s - first.from) / Math.max(1, first.to - first.from)),
        startSec: first.seg.startSec,
        endSec: last.seg.endSec,
        timeSource: first.seg.timeSource,
      });
    }
  }
  const distance = (c) => (timeSec !== null && c.timeSec !== null ? Math.abs(c.timeSec - timeSec) : 0);
  candidates.sort((a, b) => Number(b.channel === channel) - Number(a.channel === channel) || distance(a) - distance(b));
  return candidates[0] || null;
}

function toRuleList(v) {
  return Array.isArray(v) ? v.map(String).filter(Boolean) : v ? [String(v)] : [];
}

/** Rules configured as gray-only (e.g. P_DRAMA) can never escalate to violation on their own. */
function capByRuleSeverity(verdict, ruleIds, bundle) {
  if (verdict !== "violation") return verdict;
  const known = ruleIds.map((id) => bundle.rulesById?.[id]).filter(Boolean);
  return known.length > 0 && known.every((r) => r.severity === "gray") ? "gray" : verdict;
}

function rulesFixHint(ruleIds, bundle) {
  return ruleIds.map((id) => bundle.rulesById?.[id]?.fixHint).find(Boolean) || "";
}

/** Accepts both the new { findings: [...] } shape and the v0.3 single { verdict, quote } shape. */
export function extractModelFindings(raw, { requireVerdict = false } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { valid: false, findings: [] };
  // P0-02 Fix: Reject malformed non-array (including explicit null) findings/timeline/violations fields.
  for (const key of ["findings", "timeline", "violations"]) {
    if (raw[key] !== undefined && !Array.isArray(raw[key])) {
      return { valid: false, findings: [] };
    }
  }
  const list = [raw.findings, raw.timeline, raw.violations].find(Array.isArray);
  // P0-02 Fix: Reject arrays containing non-object entries (e.g. [null]) instead of silently dropping them.
  if (list && list.some((f) => !f || typeof f !== "object" || Array.isArray(f))) {
    return { valid: false, findings: [] };
  }
  const findings = list ? [...list] : [];
  const hasTopVerdict = raw.verdict !== undefined && raw.verdict !== null && String(raw.verdict).trim() !== "";
  const top = String(raw.verdict || "").toLowerCase().trim();
  const topValid = ["pass", "violation", "gray"].includes(top);
  // P0-02 Fix: An unrecognized verdict (e.g. "incomplete") is NEVER valid even if findings: [] is present.
  if (hasTopVerdict && !topValid) return { valid: false, findings: [] };
  if (requireVerdict && !topValid) return { valid: false, findings: [] };

  const topQuote = normalizeText(raw.quote);
  const covered = topQuote
    ? findings.some((f) => normalizeText(f.quote).includes(topQuote) || (f.quote && topQuote.includes(normalizeText(f.quote))))
    : findings.some((f) => String(f.verdict || "").toLowerCase() !== "pass");
  if (top !== "pass" && topValid && !covered) {
    findings.push({
      verdict: top,
      rules: raw.rules,
      quote: raw.quote,
      evidence: raw.evidence,
      fix_hint: raw.fix_hint || raw.fixHint,
      timeSec: raw.timeSec,
      channel: raw.channel,
    });
  }
  return { valid: topValid || Boolean(list && findings.length > 0), findings };
}

export function guardModelJudgment(raw, { segments, asrText, ocrText, bundle, safePhrases = bundle.safePhrases || [] }) {
  const { valid, findings } = extractModelFindings(raw);
  const guardTags = [];
  const out = [];
  if (!valid) findings.push({ verdict: "gray", rules: ["JUDGE_INVALID"], quote: "", evidence: "文本判罚未返回有效结论" });
  const keywords = Object.values(bundle.keywordsByRule || {}).flat();

  for (const f of findings) {
    const rawVerdict = String(f.verdict || "gray").toLowerCase();
    if (rawVerdict === "pass") continue;
    const ruleList = toRuleList(f.rules ?? f.ruleIds ?? f.ruleId);
    const quote = String(f.quote || "").trim();
    const hintTime = parseTimeValue(f.timeSec ?? f.startSec);
    const located = locateQuote(quote, segments, { channel: normalizeChannel(f.channel, ""), timeSec: hintTime });
    const place = located || {
      channel: normalizeChannel(f.channel, asrText ? "audio" : "ocr"),
      timeSec: round2(hintTime),
      startSec: round2(parseTimeValue(f.startSec) ?? hintTime),
      endSec: round2(parseTimeValue(f.endSec) ?? hintTime),
      timeSource: hintTime === null ? "none" : "model",
    };
    const safe = findSafePhraseMatch(quote, safePhrases, { keywords, contextText: `${ocrText}\n${asrText}` });
    // P1-01 Fix: For OCR findings, scope ASR negation protection to temporally overlapping ASR segments (±2s).
    let guardAsrText = asrText;
    if (place.channel === "ocr") {
      const audioSegs = segments.filter((s) => s.channel === "audio");
      if (audioSegs.length > 0) {
        if (place.startSec !== null) {
          guardAsrText = audioSegs
            .filter((a) => a.startSec !== null && overlaps(place, a, 2.0))
            .map((a) => a.text)
            .join("\n");
        } else {
          guardAsrText = audioSegs.every((a) => a.startSec === null) ? asrText : "";
        }
      }
    }
    const guarded = applyMechanicalGuards({
      rawJudge: { verdict: rawVerdict, rules: ruleList, quote, evidence: f.evidence || f.reason, fix_hint: f.fix_hint || f.fixHint || f.suggestion },
      ocrText,
      asrText: guardAsrText,
      keywordsByRule: bundle.keywordsByRule || {},
      safeLabelPatterns: bundle.safeLabelPatterns || [],
      safePhrases: [], // allowlisting is recorded on the finding below instead of erasing it
      singleItem: true,
    });
    guardTags.push(...guarded.guardTags);
    if (safe) guardTags.push(`白名单话术放行:${safe.phrase}`);
    if (guarded.verdict === "pass") continue; // negation truncation / statutory label / no real text
    const ruleIds = guarded.rules.length > 0 ? guarded.rules : ["MODEL_SEMANTIC"];
    out.push({
      timeSec: place.timeSec,
      startSec: place.startSec,
      endSec: place.endSec,
      quote,
      matched: "",
      channel: place.channel,
      verdict: capByRuleSeverity(guarded.verdict, ruleIds, bundle),
      ruleId: ruleIds[0],
      ruleIds,
      category: bundle.rulesById?.[ruleIds[0]]?.name || "",
      reason: [guarded.evidence || "模型判定存疑", ...guarded.guardTags].join("；"),
      suggestion: guarded.fixHint || rulesFixHint(ruleIds, bundle),
      replacement: "",
      whitelisted: Boolean(safe),
      whitelistScope: safe ? safe.scope || "permanent" : null,
      source: "model",
      timeSource: place.timeSource,
    });
  }
  return { findings: out, guardTags };
}

/**
 * Pure-visual findings. `range` is the time covered by the images of this call.
 * Returns valid:false when the model gave no usable conclusion (caller must treat it as NOT reviewed).
 */
export function normalizeVisualFindings(raw, bundle, range = {}) {
  const { valid, findings } = extractModelFindings(raw, { requireVerdict: true });
  const lo = parseTimeValue(range.startSec);
  const hi = parseTimeValue(range.endSec);
  const clamp = (t) => (t === null ? null : Math.min(hi ?? t, Math.max(lo ?? t, t)));
  const out = findings
    .filter((f) => String(f.verdict || "gray").toLowerCase() !== "pass")
    .map((f) => {
      const verdict = String(f.verdict || "").toLowerCase() === "violation" ? "violation" : "gray";
      const ruleIds = toRuleList(f.rules ?? f.ruleIds ?? f.ruleId);
      const evidence = String(f.evidence || f.reason || "画面存疑").slice(0, 120);
      const given = clamp(parseTimeValue(f.timeSec ?? f.startSec));
      const start = clamp(parseTimeValue(f.startSec)) ?? given ?? lo;
      return {
        timeSec: round2(given ?? lo),
        startSec: round2(start),
        endSec: round2(Math.max(start ?? 0, clamp(parseTimeValue(f.endSec)) ?? given ?? hi ?? 0)) || round2(start),
        quote: `[画面] ${evidence}`,
        matched: "",
        channel: "visual",
        verdict: capByRuleSeverity(verdict, ruleIds, bundle),
        ruleId: ruleIds[0] || "VISUAL",
        ruleIds: ruleIds.length > 0 ? ruleIds : ["VISUAL"],
        category: bundle.rulesById?.[ruleIds[0]]?.name || "画面红线",
        reason: evidence,
        suggestion: String(f.fix_hint || f.fixHint || "") || rulesFixHint(ruleIds, bundle) || "替换或裁掉该时间段画面。",
        replacement: "",
        whitelisted: false,
        whitelistScope: null,
        source: "model",
        timeSource: given !== null ? "model" : lo !== null ? "estimated" : "none",
      };
    });
  return { valid, findings: out };
}

// ---------------------------------------------------------------------------
// Merge & verdict
// ---------------------------------------------------------------------------

function overlaps(a, b, slack) {
  if (a.startSec === null || b.startSec === null) return true;
  return a.startSec <= (b.endSec ?? b.startSec) + slack && b.startSec <= (a.endSec ?? a.startSec) + slack;
}

function isSameFinding(a, b) {
  if (a.channel === "visual" || b.channel === "visual") return false;
  if (a.whitelisted !== b.whitelisted) return false;
  const qa = normalizeText(a.quote);
  const qb = normalizeText(b.quote);
  if (!qa || !qb) return false;
  const channelsB = b.channels || [b.channel];
  const sameChannel = (a.channels || [a.channel]).some((c) => channelsB.includes(c));
  if (a.source !== b.source && sameChannel) {
    const [scan, model] = a.source.startsWith("prescan") ? [a, qb] : [b, qa];
    const term = normalizeText(scan.matched);
    return overlaps(a, b, 0.5) && (model.includes(term) || (term && term.includes(model)));
  }
  if (!sameChannel) {
    // P0-06 & P1-03 Fix: Only merge cross-channel findings (audio + ocr) when full normalized quotes match
    // AND both findings have known timestamps that genuinely overlap (slack 0).
    return qa === qb && a.startSec !== null && b.startSec !== null && overlaps(a, b, 0);
  }
  return a.source === "model" && b.source === "model" && qa === qb && a.timeSec === b.timeSec;
}

function mergePair(a, b) {
  const violation = a.verdict === "violation" || b.verdict === "violation";
  // Drop "unverified quote"-style doubts once the program confirmed the literal hit
  const allIds = [...new Set([...a.ruleIds, ...b.ruleIds])];
  const firmIds = allIds.filter((id) => !/^(QUOTE_|MODEL_|JUDGE_)/.test(id));
  const ruleIds = violation && firmIds.length > 0 ? firmIds : allIds;
  const starts = [a.startSec, b.startSec].filter((x) => typeof x === "number");
  const ends = [a.endSec, b.endSec].filter((x) => typeof x === "number");
  return {
    ...a,
    startSec: starts.length ? Math.min(...starts) : a.startSec,
    endSec: ends.length ? Math.max(...ends) : a.endSec,
    verdict: violation ? "violation" : "gray",
    ruleIds,
    channels: [...new Set([...(a.channels || [a.channel]), ...(b.channels || [b.channel])])],
    reason: a.reason === b.reason ? a.reason : `${a.reason}；${b.reason}`,
    suggestion: a.replacement ? a.suggestion : b.suggestion || a.suggestion,
    source: a.source === b.source ? a.source : "prescan+model",
  };
}

/** De-duplicates, sorts by time and assigns stable unique ids f1..fn. */
export function mergeFindings(...lists) {
  const merged = [];
  for (const f of lists.flat()) {
    const i = merged.findIndex((m) => isSameFinding(m, f));
    if (i >= 0) merged[i] = mergePair(merged[i], f);
    else merged.push({ ...f, channels: f.channels || [f.channel] });
  }
  merged.sort((a, b) => (a.timeSec ?? Number.MAX_VALUE) - (b.timeSec ?? Number.MAX_VALUE));
  // P0-01 Fix: Place `id` AFTER `...f` so a second merge never preserves colliding IDs from an earlier merge.
  return merged.map((f, i) => ({ ...f, id: `f${i + 1}` }));
}

/** The whole-item verdict is derived ONLY from findings that were not released, plus unfinished channels. */
export function resolveTimelineVerdict(timeline, { channelIssues = [], hasVisualTrack = false, visualStatus = "", noText = false } = {}) {
  const active = timeline.filter((f) => !f.whitelisted);
  let verdict = active.some((f) => f.verdict === "violation") ? "violation" : active.length > 0 ? "gray" : "pass";
  let rules = [...new Set(active.flatMap((f) => f.ruleIds))];
  if (active.some((f) => f.channel === "visual")) {
    rules.push(active.some((f) => f.channel === "visual" && f.verdict === "violation") ? "VIS_VIOLATION" : "VIS_GRAY");
  }
  if (timeline.some((f) => f.whitelisted)) rules.push("USER_SAFE_PHRASE");
  if (noText && active.length === 0) rules.push("NO_SUBTITLE");
  if (verdict === "pass" && channelIssues.length > 0) {
    verdict = "gray";
    rules.push("CHANNEL_INCOMPLETE");
  }
  const guarded = enforceVisualReview({ verdict, rules, hasVisualTrack, visualStatus });
  verdict = guarded.verdict;
  rules = guarded.rules;
  if (hasVisualTrack && visualStatus !== "completed" && !rules.includes("VISUAL_UNREVIEWED")) rules.push("VISUAL_UNREVIEWED");
  return { verdict, rules };
}

/** Prescan + optional model judgment over already timed segments. `modelRaw === undefined` means "no model used". */
export function evaluateTranscript({ audioSegments = [], ocrSegments = [], referenceAudioSegments = [], modelRaw, bundle, safePhrases = bundle.safePhrases || [] }) {
  const segments = [...audioSegments, ...ocrSegments];
  const asrText = segmentsToText(audioSegments);
  const ocrText = segmentsToText(ocrSegments);
  const scan = prescanSegments(segments, bundle, { asrText, safePhrases });

  // Machine transcript kept as a second reading: a host-edited transcript cannot make a banned word disappear.
  // P1-02 Fix: Always scan referenceAudioSegments when provided and deduplicate by occurrence (word + tight overlap <=0.25s + quote + whitelist state).
  if (referenceAudioSegments.length > 0) {
    const audioFindings = scan.findings.filter((f) => f.channel === "audio");
    const ref = prescanSegments(referenceAudioSegments, bundle, { asrText, safePhrases });
    const refExtra = ref.findings.filter((rf) => {
      const rfWord = normalizeText(rf.matched);
      const rfQuote = normalizeText(rf.quote);
      return !audioFindings.some(
        (af) =>
          normalizeText(af.matched) === rfWord &&
          af.whitelisted === rf.whitelisted &&
          overlaps(af, rf, 0.25) &&
          (normalizeText(af.quote) === rfQuote || (af.startSec !== null && rf.startSec !== null && af.startSec === rf.startSec))
      );
    });
    scan.findings.push(...refExtra);
  }

  const model =
    modelRaw === undefined
      ? { findings: [], guardTags: [] }
      : guardModelJudgment(modelRaw, { segments, asrText, ocrText, bundle, safePhrases });
  const strong = Object.values(bundle.keywordsByRule || {}).flat().filter((k) => String(k).length >= 2);
  const clean = filterTranscriptLines(ocrText, strong);
  return {
    findings: mergeFindings(scan.findings, model.findings),
    prescanHits: scan.findings.length,
    guardTags: [...new Set([...scan.guardTags, ...model.guardTags])],
    noiseDropped: clean.noiseDropped,
    noText: !clean.text && !asrText.trim(),
    asrText,
    ocrText,
  };
}

export function formatSec(t) {
  return t === null || t === undefined ? "未定位" : `${Number(t).toFixed(2)}s`;
}

/** Backwards-compatible single quote/evidence/fixHint fields derived from the timeline. */
export function summarizeTimeline(timeline) {
  const active = timeline.filter((f) => !f.whitelisted);
  const primary = active.find((f) => f.verdict === "violation") || active[0] || null;
  const shown = active.slice(0, 3).map((f) => `${formatSec(f.timeSec)} ${f.reason}`);
  return {
    quote: primary && primary.channel !== "visual" ? primary.quote : "",
    fixHint: primary?.suggestion || "",
    evidence: active.length > 0 ? `共 ${active.length} 处待处理: ${shown.join(" / ")}${active.length > 3 ? " / …" : ""}` : "",
  };
}

/**
 * Releases findings on ONE item.
 *  - { findingId }: this occurrence only, this item only ("once")
 *  - { phrase }: every finding covered by a permanently allowlisted phrase ("permanent")
 * Everything else keeps its verdict.
 */
export function releaseFindings(timeline, { findingId = "", phrase = "", keywords = [] }) {
  // P0-01 Fix: Never mix findingId and phrase in one call; reject duplicate IDs and cap findingId release to 1.
  if (findingId && phrase) {
    throw new Error("单条放行 (findingId) 与话术加白 (phrase) 不能同时传入。");
  }
  if (findingId) {
    const matching = timeline.filter((f) => !f.whitelisted && f.id === findingId);
    if (matching.length > 1) {
      throw new Error(`发现重复的命中项 ID (${findingId})，已拒绝单条放行以防误放无关违规。`);
    }
  }
  let released = 0;
  const phraseNorm = normalizeText(phrase);
  const next = timeline.map((f) => {
    if (f.whitelisted) return f;
    let byPhrase = false;
    if (phraseNorm && f.channel !== "visual") {
      // P0-06 Fix: Use exact span containment on matchRange when available so approving "这款杀菌"
      // never releases a second unapproved "另一款杀菌" in the same sentence.
      if (Array.isArray(f.matchRange) && f.matchRange.length === 2) {
        const hayNorm = normalizeText(f.segText || f.quote);
        const spans = findSpans(hayNorm, phraseNorm);
        byPhrase = spans.some(([a, b]) => a <= f.matchRange[0] && f.matchRange[1] <= b);
      } else {
        byPhrase = Boolean(findSafePhraseMatch(f.quote, [{ phrase }], { keywords }));
      }
    }
    const byId = Boolean(findingId && f.id === findingId && released === 0);
    if (!byId && !byPhrase) return f;
    released++;
    return { ...f, whitelisted: true, whitelistScope: byPhrase ? "permanent" : "once" };
  });
  return { timeline: next, released };
}
