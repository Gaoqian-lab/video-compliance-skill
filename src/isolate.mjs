import fs from "node:fs";
import path from "node:path";
import { computeFileSha256 } from "./fingerprint.mjs";
import { VIDEO_EXTENSIONS } from "./media.mjs";

export function readLatestLedgerRows(ledgerPath) {
  const latest = new Map();
  if (!fs.existsSync(ledgerPath)) return { latest, lines: [] };
  const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/).filter(Boolean);
  for (const line of lines.slice(1)) {
    const cols = line.split("\t");
    if (cols.length >= 5 && cols[4]) {
      latest.set(path.resolve(cols[4]), cols);
    }
  }
  return { latest, lines };
}

function assertSafeQuarantineDir(quarantineDir) {
  if (fs.existsSync(quarantineDir)) {
    const lst = fs.lstatSync(quarantineDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`拒绝写入非正常目录或软链隔离目录: ${quarantineDir}`);
    }
  } else {
    fs.mkdirSync(quarantineDir, { recursive: true });
  }
}

export function validateSourceVideo(srcPath) {
  const absSrc = path.resolve(srcPath);
  if (!fs.existsSync(absSrc)) {
    throw new Error(`源文件不存在: ${absSrc}`);
  }
  const lst = fs.lstatSync(absSrc);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`拒绝隔离非普通文件或软链: ${absSrc}`);
  }
  if (!VIDEO_EXTENSIONS.test(absSrc)) {
    throw new Error(`拒绝隔离非视频文件: ${absSrc}`);
  }
  const parentName = path.basename(path.dirname(absSrc));
  if (parentName === "违规不可用") {
    throw new Error(`文件已在隔离目录中，禁止重复嵌套隔离: ${absSrc}`);
  }
  return { absSrc, size: lst.size };
}

/**
 * No-clobber exclusive move: reserves target via exclusive link/file creation before moving
 * so concurrent runs can never overwrite an existing file.
 */
export function moveFileSafely(srcPath, dstPath) {
  const { absSrc, size: beforeSize } = validateSourceVideo(srcPath);
  const dstDir = path.dirname(dstPath);
  assertSafeQuarantineDir(dstDir);

  const ext = path.extname(dstPath);
  const stem = path.basename(dstPath, ext);
  let finalDst = "";

  for (let n = 1; n <= 999; n++) {
    const candidate = n === 1 ? path.join(dstDir, `${stem}${ext}`) : path.join(dstDir, `${stem}-v${n}${ext}`);
    try {
      // Atomic no-clobber reservation on same filesystem via hardlink
      fs.linkSync(absSrc, candidate);
      finalDst = candidate;
      const afterSize = fs.statSync(finalDst).size;
      if (afterSize !== beforeSize) {
        fs.unlinkSync(finalDst);
        throw new Error(`目标字节校验失败: ${beforeSize} -> ${afterSize}`);
      }
      fs.unlinkSync(absSrc);
      return { src: absSrc, dst: finalDst, bytes: afterSize };
    } catch (e) {
      if (e.code === "EEXIST") continue;
      if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOTSUP") {
        // Cross-device fallback with COPYFILE_EXCL (no-clobber)
        try {
          fs.copyFileSync(absSrc, candidate, fs.constants.COPYFILE_EXCL);
          finalDst = candidate;
          const copiedSize = fs.statSync(finalDst).size;
          if (copiedSize !== beforeSize) {
            fs.unlinkSync(finalDst);
            throw new Error(`跨盘复制字节不一致: ${beforeSize} -> ${copiedSize}`);
          }
          fs.unlinkSync(absSrc);
          return { src: absSrc, dst: finalDst, bytes: copiedSize };
        } catch (ce) {
          if (ce.code === "EEXIST") continue;
          throw ce;
        }
      }
      throw e;
    }
  }
  throw new Error(`无法为 ${absSrc} 找到可用目标文件名`);
}

function sanitizeCell(v) {
  return String(v || "").replace(/[\t\r\n]+/g, " ").trim();
}

export function isolateSingleFile(srcPath, ledgerPath, ruleId = "VIOLATION") {
  const { absSrc } = validateSourceVideo(srcPath);
  const quarantineDir = path.join(path.dirname(absSrc), "违规不可用");
  const baseName = path.basename(absSrc);
  const prefixed = baseName.startsWith("违规-") ? baseName : `违规-${baseName}`;
  const moved = moveFileSafely(absSrc, path.join(quarantineDir, prefixed));

  if (ledgerPath) {
    const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
    fs.appendFileSync(
      ledgerPath,
      [ts, "违规", sanitizeCell(ruleId), sanitizeCell(`已安全隔离: ${moved.dst}`), sanitizeCell(moved.src), sanitizeCell(moved.dst)].join("\t") + "\n",
      "utf8"
    );
  }
  return moved;
}

export function runBatchIsolation(ledgerPath, { apply = false } = {}) {
  const { latest } = readLatestLedgerRows(ledgerPath);
  const todo = [];
  const alreadyIsolated = [];

  for (const [src, cols] of latest.entries()) {
    if (cols[1] !== "违规") continue;
    const shaMatch = String(cols[5] || "").match(/SHA256:([a-f0-9]{12,64})/i);
    const expectedShaPrefix = shaMatch ? shaMatch[1].toLowerCase() : "";
    if (fs.existsSync(src)) {
      todo.push({ src, ruleId: cols[2] || "VIOLATION", evidence: cols[3] || "", expectedShaPrefix });
    } else if (cols[5] && fs.existsSync(cols[5])) {
      alreadyIsolated.push(cols[5]);
    }
  }

  if (!apply) {
    return { apply: false, todo, alreadyIsolated, moved: [], failed: [] };
  }

  const moved = [];
  const failed = [];
  for (const item of todo) {
    try {
      if (item.expectedShaPrefix) {
        const cur = computeFileSha256(item.src);
        if (!cur.sha256.startsWith(item.expectedShaPrefix)) {
          throw new Error("文件在审核后已被修改或替换（SHA-256 不一致），已跳过隔离以防误删新素材");
        }
      }
      const m = isolateSingleFile(item.src, ledgerPath, item.ruleId);
      moved.push(m);
    } catch (e) {
      failed.push({ src: item.src, error: String(e.message || e) });
    }
  }
  return { apply: true, todo, alreadyIsolated, moved, failed };
}
