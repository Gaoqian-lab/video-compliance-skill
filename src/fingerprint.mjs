import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const FINGERPRINT_FILE = "fingerprint-index.json";

export function computeFileSha256(filePath) {
  const abs = path.resolve(filePath);
  const stat = fs.statSync(abs);
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(abs, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  const sha256 = hash.digest("hex");
  return {
    sha256,
    shortHash: sha256.slice(0, 12),
    sizeBytes: stat.size,
  };
}

export function getFingerprintIndexPath(outputDir) {
  return path.join(path.resolve(outputDir), FINGERPRINT_FILE);
}

export function loadFingerprintIndex(outputDir) {
  const indexPath = getFingerprintIndexPath(outputDir);
  if (!fs.existsSync(indexPath)) {
    return { version: 1, updatedAt: "", byHash: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.byHash && typeof parsed.byHash === "object") {
      return parsed;
    }
  } catch {}
  return { version: 1, updatedAt: "", byHash: {} };
}

export function saveFingerprintIndex(outputDir, index) {
  const dir = path.resolve(outputDir);
  fs.mkdirSync(dir, { recursive: true });
  const indexPath = getFingerprintIndexPath(dir);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    byHash: index.byHash || {},
  };
  const tmp = `${indexPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmp, indexPath);
  return indexPath;
}

export function buildDuplicateProofText({
  currentFile,
  currentTime,
  original,
  sha256,
  sizeBytes,
  duplicateCount,
  reusedHistory = true,
  redactPaths = false,
}) {
  const curName = path.basename(currentFile);
  const samePath = path.resolve(currentFile) === path.resolve(original.firstFile || "");
  const renameNote = samePath ? "原路径重复提交" : "疑似改名或换目录重复提交";
  const effectiveVerdict = original.latestVerdict || original.firstVerdict;
  const effectiveRules = Array.isArray(original.latestRules) ? original.latestRules : original.firstRules;
  const verdictZh =
    effectiveVerdict === "violation"
      ? "高风险违规"
      : effectiveVerdict === "pass"
        ? "通过"
        : effectiveVerdict === "gray"
          ? "灰色待复核"
          : String(effectiveVerdict || "已审");
  const rulesText = Array.isArray(effectiveRules) && effectiveRules.length ? ` [${effectiveRules.join(", ")}]` : "";
  const curDisplay = redactPaths ? curName : `${curName}（${path.resolve(currentFile)}）`;
  const origDisplay = redactPaths ? original.firstFileName : `${original.firstFileName}（${original.firstFile}）`;
  return [
    `【重复素材上传铁证 · 第 ${duplicateCount} 次提交（${renameNote}）】`,
    `• 本次上传：${curDisplay}`,
    `• 发现时间：${currentTime}`,
    `• 历史首审：${origDisplay}`,
    `• 首审时间：${original.firstSeenAt} ｜ 最新有效结论：${verdictZh}${rulesText}`,
    `• 铁证核验：SHA-256 完全一致（${sha256.slice(0, 12)}…，完整 ${sha256}）｜ 文件大小完全一致（${Number(sizeBytes).toLocaleString("en-US")} 字节）`,
    reusedHistory
      ? "• 处理方式：比特级内容完全相同且审核规则/通道覆盖有效，已自动复用最新结论（0 模型调用 / ¥0 / 0 积分）。"
      : "• 处理方式：比特级内容完全相同，本次因规则升级、通道升级或 --force 执行重审并保留重复记录。",
  ].join("\n");
}

const HUMAN_DECISION_RULES = ["HUMAN_REVIEW_PASS", "SAFELIST_CONFIRMED"];

/**
 * `auditProfile` (engine version + sampling + lexicon) is only enforced when the caller passes one.
 * It keeps conclusions made with 6 frames / an older word list from being reused by the 4fps engine.
 */
export function canReuseFingerprint(entry, { rulesVerifiedAt = "", withVision = false, auditProfile = "", ignoreSafelist = false } = {}) {
  if (!entry) return false;
  const verdict = entry.latestVerdict || entry.firstVerdict;
  if (!["pass", "gray", "violation"].includes(verdict)) return false;
  if (!entry.latestRulesVerifiedAt) return false;
  if (rulesVerifiedAt && entry.latestRulesVerifiedAt !== rulesVerifiedAt) {
    return false;
  }
  // P0-05 Fix: Never reuse a fingerprint whose timeline contains one-off ("once") releases.
  if (
    entry.latestHasOnceRelease === true ||
    (Array.isArray(entry.latestTimeline) && entry.latestTimeline.some((f) => f?.whitelisted && f?.whitelistScope === "once"))
  ) {
    return false;
  }
  // P1-06 Fix: Honor --ignore-safelist before reusing a cached safelist approval.
  if (ignoreSafelist && (entry.latestRules || []).includes("SAFELIST_CONFIRMED")) {
    return false;
  }
  // P1-06 Fix: Trust explicit `latestHumanDecided` provenance instead of trusting model-forged rule ID strings.
  const hasHumanOverrideOccurrence =
    Array.isArray(entry.occurrences) && entry.occurrences.some((o) => o?.type === "human_override");
  const humanDecided =
    entry.latestHumanDecided === true ||
    (entry.latestHumanDecided === undefined &&
      hasHumanOverrideOccurrence &&
      (entry.latestRules || []).some((r) => HUMAN_DECISION_RULES.includes(r)));
  if (humanDecided) return true;
  if (auditProfile && entry.latestAuditProfile !== auditProfile) return false;
  if (withVision && !entry.latestWithVision) {
    return false;
  }
  return true;
}

export function checkDuplicateFile(filePath, index, options = {}) {
  const abs = path.resolve(filePath);
  const fp = computeFileSha256(abs);
  const existing = index?.byHash?.[fp.sha256] || null;
  if (!existing) {
    return { isDuplicate: false, canReuse: false, ...fp, original: null, duplicateCount: 1, proofText: "", shareProofText: "" };
  }
  const now = options.timestamp || new Date().toISOString().replace("T", " ").slice(0, 19);
  const duplicateCount = Math.max(Number(existing.auditCount) || 1, Array.isArray(existing.occurrences) ? existing.occurrences.length : 1) + 1;
  const canReuse =
    options.reusedHistory !== false &&
    canReuseFingerprint(existing, {
      rulesVerifiedAt: options.rulesVerifiedAt || "",
      withVision: Boolean(options.withVision),
      auditProfile: options.auditProfile || "",
      ignoreSafelist: Boolean(options.ignoreSafelist),
    });
  const proofText = buildDuplicateProofText({
    currentFile: abs,
    currentTime: now,
    original: existing,
    sha256: fp.sha256,
    sizeBytes: fp.sizeBytes,
    duplicateCount,
    reusedHistory: canReuse,
    redactPaths: false,
  });
  const shareProofText = buildDuplicateProofText({
    currentFile: abs,
    currentTime: now,
    original: existing,
    sha256: fp.sha256,
    sizeBytes: fp.sizeBytes,
    duplicateCount,
    reusedHistory: canReuse,
    redactPaths: true,
  });
  return {
    isDuplicate: true,
    canReuse,
    ...fp,
    samePath: abs === path.resolve(existing.firstFile || ""),
    original: existing,
    duplicateCount,
    proofText,
    shareProofText,
  };
}

export function recordAuditFingerprint(index, entry) {
  if (!index || !entry?.sha256) return;
  if (!index.byHash) index.byHash = {};
  const ts = entry.timestamp || new Date().toISOString().replace("T", " ").slice(0, 19);
  const abs = path.resolve(entry.file);
  const existing = index.byHash[entry.sha256];
  if (!existing) {
    index.byHash[entry.sha256] = {
      sha256: entry.sha256,
      shortHash: entry.sha256.slice(0, 12),
      sizeBytes: entry.sizeBytes || 0,
      firstSeenAt: ts,
      firstFile: abs,
      firstFileName: path.basename(abs),
      firstVerdict: entry.verdict || "gray",
      firstRules: Array.isArray(entry.rules) ? entry.rules : [],
      firstEvidence: String(entry.evidence || "").slice(0, 300),
      latestVerdict: entry.verdict || "gray",
      latestRules: Array.isArray(entry.rules) ? entry.rules : [],
      latestEvidence: String(entry.evidence || "").slice(0, 300),
      latestRulesVerifiedAt: entry.rulesVerifiedAt || "",
      latestWithVision: Boolean(entry.withVision),
      latestAuditProfile: entry.auditProfile || "",
      latestTimeline: Array.isArray(entry.timeline) ? entry.timeline : [],
      latestUpdatedAt: ts,
      auditCount: 1,
      occurrences: [
        {
          at: ts,
          file: abs,
          fileName: path.basename(abs),
          verdict: entry.verdict || "gray",
          type: "initial",
        },
      ],
    };
  } else {
    existing.auditCount = (Number(existing.auditCount) || 1) + 1;
    if (entry.updateLatest !== false) {
      existing.latestVerdict = entry.verdict || existing.latestVerdict || existing.firstVerdict;
      if (Array.isArray(entry.rules)) existing.latestRules = entry.rules;
      if (entry.evidence) existing.latestEvidence = String(entry.evidence).slice(0, 300);
      if (entry.rulesVerifiedAt) existing.latestRulesVerifiedAt = entry.rulesVerifiedAt;
      if (entry.withVision !== undefined) existing.latestWithVision = Boolean(entry.withVision);
      if (entry.auditProfile !== undefined) existing.latestAuditProfile = entry.auditProfile;
      if (Array.isArray(entry.timeline)) existing.latestTimeline = entry.timeline;
      // P1-06 Fix: Automatic re-audits clear stale human provenance and once-release flags.
      existing.latestHumanDecided = Boolean(entry.humanDecided);
      existing.latestHasOnceRelease = false;
      existing.latestUpdatedAt = ts;
    }
    if (!Array.isArray(existing.occurrences)) existing.occurrences = [];
    existing.occurrences.push({
      at: ts,
      file: abs,
      fileName: path.basename(abs),
      verdict: entry.verdict || existing.latestVerdict || existing.firstVerdict,
      type: entry.type || "duplicate",
    });
    if (existing.occurrences.length > 50) {
      existing.occurrences = existing.occurrences.slice(-50);
    }
  }
}

export function updateFingerprintDecision(outputDir, sha256, { verdict, rules, evidence, file, timeline, humanDecided = false, hasOnceRelease = false }) {
  if (!sha256) return;
  const idx = loadFingerprintIndex(outputDir);
  const existing = idx.byHash?.[sha256];
  if (!existing) return;
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  existing.latestVerdict = verdict || existing.latestVerdict;
  if (Array.isArray(rules)) existing.latestRules = rules;
  if (evidence) existing.latestEvidence = String(evidence).slice(0, 300);
  if (Array.isArray(timeline)) existing.latestTimeline = timeline;
  if (humanDecided) existing.latestHumanDecided = true;
  existing.latestHasOnceRelease =
    Boolean(hasOnceRelease) ||
    (Array.isArray(timeline) && timeline.some((f) => f?.whitelisted && f?.whitelistScope === "once"));
  existing.latestUpdatedAt = ts;
  if (!Array.isArray(existing.occurrences)) existing.occurrences = [];
  existing.occurrences.push({
    at: ts,
    file: file ? path.resolve(file) : existing.firstFile,
    fileName: file ? path.basename(file) : existing.firstFileName,
    verdict: existing.latestVerdict,
    type: "human_override",
  });
  if (existing.occurrences.length > 50) existing.occurrences = existing.occurrences.slice(-50);
  saveFingerprintIndex(outputDir, idx);
}
