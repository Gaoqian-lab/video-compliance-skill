import fs from "node:fs";
import path from "node:path";
import { checkDuplicateFile, loadFingerprintIndex, saveFingerprintIndex } from "./fingerprint.mjs";
import { collectVideoFiles, VIDEO_EXTENSIONS } from "./media.mjs";

export const WATCH_LOG_FILE = "folder-watch.jsonl";
export const SNAPSHOT_FILE = "folder-snapshot.json";

export function getWatchLogPath(outputDir) {
  return path.join(path.resolve(outputDir), WATCH_LOG_FILE);
}

export function appendWatchEvent(outputDir, event) {
  const dir = path.resolve(outputDir);
  fs.mkdirSync(dir, { recursive: true });
  const logPath = getWatchLogPath(dir);
  const record = {
    at: new Date().toISOString().replace("T", " ").slice(0, 19),
    ...event,
  };
  fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  return record;
}

export function readWatchLog(outputDir, { limit = 200, query = "" } = {}) {
  const logPath = getWatchLogPath(outputDir);
  if (!fs.existsSync(logPath)) return { logPath, total: 0, events: [] };
  const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
  const all = [];
  for (const line of lines) {
    try {
      all.push(JSON.parse(line));
    } catch {}
  }
  const q = String(query || "").trim().toLowerCase();
  const filtered = q
    ? all.filter((e) =>
        [e.at, e.event, e.fileName, e.file, e.sha256, e.note, e.proofText].some((v) =>
          String(v || "").toLowerCase().includes(q)
        )
      )
    : all;
  const newestFirst = filtered.reverse();
  return {
    logPath,
    total: newestFirst.length,
    events: newestFirst.slice(0, Math.max(1, Math.min(1000, Number(limit) || 200))),
  };
}

function loadSnapshot(outputDir) {
  const snapPath = path.join(path.resolve(outputDir), SNAPSHOT_FILE);
  if (!fs.existsSync(snapPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(snapPath, "utf8"));
  } catch {
    return null;
  }
}

function saveSnapshot(outputDir, watchDir, fileMap) {
  const dir = path.resolve(outputDir);
  fs.mkdirSync(dir, { recursive: true });
  const snapPath = path.join(dir, SNAPSHOT_FILE);
  const payload = {
    watchDir: path.resolve(watchDir),
    updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    files: fileMap,
  };
  const tmp = `${snapPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmp, snapPath);
}

/**
 * Compares the current video directory against the previous snapshot to record
 * any offline additions, modifications, removals, or duplicate uploads.
 */
export function scanDirectoryDiff(watchDir, outputDir) {
  const absWatch = path.resolve(watchDir);
  const absOut = path.resolve(outputDir);
  if (!fs.existsSync(absWatch) || !fs.statSync(absWatch).isDirectory()) {
    throw new Error(`监控目录不可访问或已脱机，保留历史快照以避免误报删除: ${absWatch}`);
  }
  const prev = loadSnapshot(absOut);
  const prevFiles = prev && prev.watchDir === absWatch && prev.files ? prev.files : {};
  const isFirstSnapshot = !prev || prev.watchDir !== absWatch;

  const currentList = collectVideoFiles([absWatch]);
  const currentMap = {};
  const fpIndex = loadFingerprintIndex(absOut);
  const events = [];

  for (const f of currentList) {
    const abs = path.resolve(f);
    let stat;
    try {
      stat = fs.lstatSync(abs);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const prevEntry = prevFiles[abs];
    currentMap[abs] = { sizeBytes: stat.size, mtimeMs: Math.round(stat.mtimeMs) };

    if (!isFirstSnapshot && !prevEntry) {
      const dup = checkDuplicateFile(abs, fpIndex, { reusedHistory: true });
      const ev = appendWatchEvent(absOut, {
        event: dup.isDuplicate ? "duplicate_upload" : "added",
        file: abs,
        fileName: path.basename(abs),
        sizeBytes: stat.size,
        sha256: dup.sha256,
        shortHash: dup.shortHash,
        duplicateOf: dup.isDuplicate ? dup.original.firstFile : "",
        note: dup.isDuplicate
          ? `离线期间新增重复素材（与 ${dup.original.firstFileName} 指纹一致，第 ${dup.duplicateCount} 次提交）`
          : "离线期间新增待审视频",
        proofText: dup.proofText || "",
      });
      events.push(ev);
    } else if (!isFirstSnapshot && prevEntry && (prevEntry.sizeBytes !== stat.size || prevEntry.mtimeMs !== Math.round(stat.mtimeMs))) {
      const dup = checkDuplicateFile(abs, fpIndex, { reusedHistory: true });
      const ev = appendWatchEvent(absOut, {
        event: dup.isDuplicate ? "duplicate_upload" : "modified",
        file: abs,
        fileName: path.basename(abs),
        sizeBytes: stat.size,
        sha256: dup.sha256,
        shortHash: dup.shortHash,
        duplicateOf: dup.isDuplicate ? dup.original.firstFile : "",
        note: dup.isDuplicate
          ? `文件被覆盖为历史重复素材（与 ${dup.original.firstFileName} 指纹一致，第 ${dup.duplicateCount} 次提交）`
          : `文件被覆盖或修改（大小 ${prevEntry.sizeBytes} → ${stat.size} 字节）`,
        proofText: dup.proofText || "",
      });
      events.push(ev);
    }
  }

  if (!isFirstSnapshot) {
    for (const [oldPath, oldMeta] of Object.entries(prevFiles)) {
      if (!currentMap[oldPath]) {
        const ev = appendWatchEvent(absOut, {
          event: "removed",
          file: oldPath,
          fileName: path.basename(oldPath),
          sizeBytes: oldMeta.sizeBytes || 0,
          note: "文件已从监控目录移出、改名或删除",
        });
        events.push(ev);
      }
    }
  } else {
    appendWatchEvent(absOut, {
      event: "watch_init",
      file: absWatch,
      fileName: path.basename(absWatch),
      sizeBytes: 0,
      note: `初始化目录监控基线，当前包含 ${currentList.length} 条视频`,
    });
  }

  saveSnapshot(absOut, absWatch, currentMap);
  return { watchDir: absWatch, outputDir: absOut, fileCount: currentList.length, events };
}

function isIgnoredWatchPath(relPath) {
  const parts = String(relPath || "").split(/[\\/]+/);
  return parts.some((p) => p.startsWith(".") || p === "违规不可用");
}

export function startFolderWatch(watchDir, outputDir, options = {}) {
  const absWatch = path.resolve(watchDir);
  const absOut = path.resolve(outputDir);
  if (!fs.existsSync(absWatch) || !fs.statSync(absWatch).isDirectory()) {
    throw new Error(`监控目录不存在或不是文件夹: ${absWatch}`);
  }

  // First run an offline diff against last snapshot so nothing is missed
  const initial = scanDirectoryDiff(absWatch, absOut);
  const snap = loadSnapshot(absOut);
  const tracked = new Map(Object.entries(snap?.files || {}));
  const pendingTimers = new Map();

  function handleFileEvent(absFile) {
    if (!fs.existsSync(absWatch)) return;
    if (!VIDEO_EXTENSIONS.test(absFile)) return;
    if (!fs.existsSync(absFile)) {
      if (tracked.has(absFile)) {
        const old = tracked.get(absFile);
        tracked.delete(absFile);
        const ev = appendWatchEvent(absOut, {
          event: "removed",
          file: absFile,
          fileName: path.basename(absFile),
          sizeBytes: old?.sizeBytes || 0,
          note: "实时监控：文件被移出、改名或删除",
        });
        saveSnapshot(absOut, absWatch, Object.fromEntries(tracked));
        if (options.onEvent) options.onEvent(ev);
      }
      return;
    }

    let stat;
    try {
      stat = fs.lstatSync(absFile);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
    } catch {
      return;
    }

    const prev = tracked.get(absFile);
    const meta = { sizeBytes: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
    if (prev && prev.sizeBytes === meta.sizeBytes && prev.mtimeMs === meta.mtimeMs) return;

    const fpIndex = loadFingerprintIndex(absOut);
    let dup = null;
    try {
      dup = checkDuplicateFile(absFile, fpIndex, { reusedHistory: true });
    } catch {
      dup = null;
    }

    const isNew = !prev;
    tracked.set(absFile, meta);
    saveSnapshot(absOut, absWatch, Object.fromEntries(tracked));

    let ev;
    if (dup?.isDuplicate) {
      ev = appendWatchEvent(absOut, {
        event: "duplicate_upload",
        file: absFile,
        fileName: path.basename(absFile),
        sizeBytes: stat.size,
        sha256: dup.sha256,
        shortHash: dup.shortHash,
        duplicateOf: dup.original.firstFile,
        note: `实时监控拦截：发现重复上传（与 ${dup.original.firstFileName} 指纹完全一致，第 ${dup.duplicateCount} 次提交）`,
        proofText: dup.proofText,
      });
    } else {
      ev = appendWatchEvent(absOut, {
        event: isNew ? "added" : "modified",
        file: absFile,
        fileName: path.basename(absFile),
        sizeBytes: stat.size,
        sha256: dup?.sha256 || "",
        shortHash: dup?.shortHash || "",
        note: isNew ? "实时监控：新增待审视频" : "实时监控：视频文件被修改/覆盖",
      });
    }
    if (options.onEvent) options.onEvent(ev);
  }

  const watcher = fs.watch(absWatch, { recursive: true }, (_eventType, filename) => {
    if (!filename || isIgnoredWatchPath(filename)) return;
    const absFile = path.resolve(absWatch, String(filename));
    if (!VIDEO_EXTENSIONS.test(absFile)) return;
    if (pendingTimers.has(absFile)) clearTimeout(pendingTimers.get(absFile));
    // Debounce 600ms so file copy completes before hashing
    const t = setTimeout(() => {
      pendingTimers.delete(absFile);
      handleFileEvent(absFile);
    }, 600);
    pendingTimers.set(absFile, t);
  });

  return {
    watchDir: absWatch,
    outputDir: absOut,
    logPath: getWatchLogPath(absOut),
    initial,
    close() {
      for (const t of pendingTimers.values()) clearTimeout(t);
      pendingTimers.clear();
      watcher.close();
    },
  };
}
