import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveFfmpegBins } from "./ffmpeg-bootstrap.mjs";

export const VIDEO_EXTENSIONS = /\.(mp4|mov|m4v|avi|mkv|flv|wmv|webm)$/i;
const FFMPEG_SAFE_INPUT_ARGS = ["-protocol_whitelist", "file,pipe"];

function getBins() {
  return resolveFfmpegBins({ useCache: true });
}

export function checkFfmpeg() {
  return getBins().ready;
}

function inspectViaFfmpegStderr(filePath) {
  const { ffmpeg } = getBins();
  const res = spawnSync(ffmpeg || "ffmpeg", ["-hide_banner", ...FFMPEG_SAFE_INPUT_ARGS, "-i", filePath], {
    encoding: "utf8",
    timeout: 15000,
  });
  const stderr = String(res.stderr || "");
  if (!stderr || /No such file|Invalid data found|Error opening/i.test(stderr)) {
    return { status: "probe_failed", duration: null, hasAudio: false, error: stderr.slice(0, 120) || "ffmpeg probe failed" };
  }
  let duration = null;
  const dm = stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  if (dm) {
    duration = parseInt(dm[1], 10) * 3600 + parseInt(dm[2], 10) * 60 + parseFloat(dm[3]);
  }
  const hasAudio = /Stream #\d+:\d+[^:]*:\s*Audio:/i.test(stderr);
  return { status: "ok", duration, hasAudio, error: "" };
}

export function getVideoDuration(filePath) {
  const { ffprobe } = getBins();
  if (ffprobe) {
    try {
      const out = execFileSync(
        ffprobe,
        ["-v", "error", ...FFMPEG_SAFE_INPUT_ARGS, "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath],
        { encoding: "utf8", timeout: 15000 }
      ).trim();
      const d = parseFloat(out);
      if (Number.isFinite(d) && d > 0) return d;
    } catch {}
  }
  const fb = inspectViaFfmpegStderr(filePath);
  return fb.status === "ok" && Number.isFinite(fb.duration) && fb.duration > 0 ? fb.duration : null;
}

export function probeAudioStream(filePath) {
  const { ffprobe } = getBins();
  if (ffprobe) {
    const res = spawnSync(
      ffprobe,
      ["-v", "error", ...FFMPEG_SAFE_INPUT_ARGS, "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", filePath],
      { encoding: "utf8", timeout: 15000 }
    );
    if (!res.error && res.status === 0) {
      return { status: "ok", hasAudio: String(res.stdout || "").includes("audio"), error: "" };
    }
  }
  const fb = inspectViaFfmpegStderr(filePath);
  return { status: fb.status, hasAudio: fb.hasAudio, error: fb.error };
}

export function detectAudioVolume(filePath) {
  const probe = probeAudioStream(filePath);
  if (probe.status !== "ok") {
    return { status: "probe_failed", noAudio: false, meanDb: null, maxDb: null, error: probe.error };
  }
  if (!probe.hasAudio) {
    return { status: "ok", noAudio: true, meanDb: -99, maxDb: -99, error: "" };
  }
  const { ffmpeg } = getBins();
  const res = spawnSync(
    ffmpeg || "ffmpeg",
    ["-hide_banner", "-nostats", ...FFMPEG_SAFE_INPUT_ARGS, "-i", filePath, "-vn", "-af", "volumedetect", "-f", "null", "-"],
    { encoding: "utf8", timeout: 60000 }
  );
  if (res.error || res.status !== 0) {
    return { status: "probe_failed", noAudio: false, meanDb: null, maxDb: null, error: (res.stderr || "volumedetect failed").slice(0, 120) };
  }
  const stderr = res.stderr || "";
  const meanMatch = stderr.match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
  const maxMatch = stderr.match(/max_volume:\s*(-?[\d.]+)\s*dB/);
  return {
    status: "ok",
    noAudio: false,
    meanDb: meanMatch ? parseFloat(meanMatch[1]) : -99,
    maxDb: maxMatch ? parseFloat(maxMatch[1]) : -99,
    error: "",
  };
}

export function createTempWorkDir(prefix = "vc-guard-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupDir(dirPath) {
  try {
    if (dirPath && fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {}
}

export function extractKeyframes(filePath, tempDir, { count = 6, width = 1280, sharpen = true, prefix = "f" } = {}) {
  fs.mkdirSync(tempDir, { recursive: true });
  const { ffmpeg } = getBins();
  const bin = ffmpeg || "ffmpeg";
  const rawDur = getVideoDuration(filePath);
  const durationKnown = Number.isFinite(rawDur) && rawDur > 0;
  const duration = durationKnown ? rawDur : 5;
  const frames = [];
  let failedCount = 0;
  let usedFallback = false;
  const vf = sharpen ? `scale='min(${width},iw)':-2,unsharp=5:5:1.1` : `scale='min(${width},iw)':-2`;

  for (let i = 0; i < count; i++) {
    const rawT = (duration * (i + 0.5)) / count;
    const t = duration < 0.2 ? Math.max(0, rawT) : Math.min(Math.max(0.05, rawT), Math.max(0.05, duration - 0.05));
    const outFile = path.join(tempDir, `${prefix}${i}.jpg`);
    try {
      execFileSync(
        bin,
        ["-loglevel", "error", "-y", "-ss", String(t.toFixed(3)), ...FFMPEG_SAFE_INPUT_ARGS, "-i", filePath, "-frames:v", "1", "-vf", vf, "-q:v", "3", outFile],
        { timeout: 30000 }
      );
      if (fs.existsSync(outFile)) frames.push({ path: outFile, timeSec: Number(t.toFixed(2)) });
      else failedCount++;
    } catch {
      failedCount++;
    }
  }

  if (frames.length === 0) {
    const fallback = path.join(tempDir, `${prefix}0_fallback.jpg`);
    try {
      execFileSync(
        bin,
        ["-loglevel", "error", "-y", ...FFMPEG_SAFE_INPUT_ARGS, "-i", filePath, "-frames:v", "1", "-vf", vf, "-q:v", "3", fallback],
        { timeout: 30000 }
      );
      if (fs.existsSync(fallback)) {
        frames.push({ path: fallback, timeSec: 0 });
        usedFallback = true;
      }
    } catch {}
  }

  return { duration, durationKnown, frames, failedCount, usedFallback };
}

export const DEFAULT_FPS = 4;
export const SHEET_COLS = 4;
export const SHEET_ROWS = 4;

/**
 * Resolves how frames are sampled. Default is dense 4fps (one frame every 0.25s).
 * The legacy "N frames for the whole video" behaviour needs an explicit `sampling: "count"`:
 * v0.3 configs all carry `frames: 6`, which must not silently re-enable the old gap.
 */
export function resolveSampling(media = {}) {
  if (media?.sampling === "count") {
    const count = Math.max(1, Math.round(Number(media.frames) || 6));
    return { mode: "count", count, label: `count${count}` };
  }
  const n = Number(media?.fps);
  const fps = Number.isFinite(n) && n > 0 ? Math.min(30, n) : DEFAULT_FPS;
  return { mode: "fps", fps, label: `fps${fps}` };
}

export function planFrameCount(durationSec, sampling) {
  if (sampling.mode === "count") return sampling.count;
  return Math.max(1, Math.round(Number(durationSec || 0) * sampling.fps));
}

// Seven-segment digits drawn with plain drawbox: many ffmpeg builds ship without drawtext/fonts
const SEGMENT_DIGITS = {
  top: [0, 2, 3, 5, 6, 7, 8, 9],
  topRight: [0, 1, 2, 3, 4, 7, 8, 9],
  bottomRight: [0, 1, 3, 4, 5, 6, 7, 8, 9],
  bottom: [0, 2, 3, 5, 6, 8, 9],
  bottomLeft: [0, 2, 6, 8],
  topLeft: [0, 4, 5, 6, 8, 9],
  middle: [2, 3, 4, 5, 6, 8, 9],
};
const STAMP_HEIGHT = 44;

/** Filter chain that adds a black strip above the picture showing "SSS.CC" seconds (never covers the picture). */
export function buildTimestampFilter(fps) {
  const w = 16;
  const h = 32;
  const t = 4;
  const half = h / 2;
  const top = 6;
  const boxes = {
    top: [0, 0, w, t],
    topRight: [w - t, 0, t, half],
    bottomRight: [w - t, half, t, half],
    bottom: [0, h - t, w, t],
    bottomLeft: [0, half, t, half],
    topLeft: [0, 0, t, half],
    middle: [0, half - t / 2, w, t],
  };
  // x offset and divisor (in centiseconds) for hundreds, tens, ones, tenths, hundredths
  const digits = [[8, 10000], [32, 1000], [56, 100], [92, 10], [116, 1]];
  const parts = [`pad=iw:ih+${STAMP_HEIGHT}:0:${STAMP_HEIGHT}:color=black`];
  for (const [x0, div] of digits) {
    for (const [name, [dx, dy, bw, bh]] of Object.entries(boxes)) {
      const mask = SEGMENT_DIGITS[name].reduce((m, d) => m + 2 ** d, 0);
      const digit = `mod(floor(floor(n*100/${fps}+0.5)/${div}),10)`;
      parts.push(
        `drawbox=x=${x0 + dx}:y=${top + dy}:w=${bw}:h=${bh}:color=yellow:t=fill:enable='mod(floor(${mask}/pow(2,${digit})),2)'`
      );
    }
  }
  parts.push(`drawbox=x=80:y=${top + h - t}:w=4:h=4:color=yellow:t=fill`);
  return parts.join(",");
}

function listGenerated(dir, prefix) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && /^\d+\.jpg$/.test(name.slice(prefix.length)))
    .sort((a, b) => parseInt(a.slice(prefix.length), 10) - parseInt(b.slice(prefix.length), 10))
    .map((name) => path.join(dir, name));
}

/** Clears pictures left by a previous run in the same folder so they are never counted as this video's frames. */
function removeGenerated(dir, prefix) {
  for (const p of listGenerated(dir, prefix)) fs.rmSync(p, { force: true });
}

/** Groups frames into 4x4 sheets: 16 frames = 4 seconds at 4fps. */
export function planContactSheets(frames, perSheet = SHEET_COLS * SHEET_ROWS) {
  const sheets = [];
  for (let i = 0; i < frames.length; i += perSheet) {
    const times = frames.slice(i, i + perSheet).map((f) => f.timeSec);
    sheets.push({
      index: sheets.length + 1,
      startSec: times[0],
      endSec: times[times.length - 1],
      cols: SHEET_COLS,
      rows: SHEET_ROWS,
      times,
    });
  }
  return sheets;
}

function buildContactSheets(dir, frames, { fps, prefix, sheetPrefix, cellWidth, timeout }) {
  const { ffmpeg } = getBins();
  const plan = planContactSheets(frames);
  const cell = Math.max(160, Math.round(cellWidth / 2) * 2);
  // Second attempt drops the burned-in clock; cell times are still in the manifest and the prompt
  for (const stamped of [true, false]) {
    removeGenerated(dir, sheetPrefix);
    const vf = [
      `scale=${cell}:-2`,
      ...(stamped ? [buildTimestampFilter(fps)] : []),
      `tile=${SHEET_COLS}x${SHEET_ROWS}:padding=6:color=black`,
    ].join(",");
    try {
      execFileSync(
        ffmpeg || "ffmpeg",
        [
          "-loglevel", "error", "-y", ...FFMPEG_SAFE_INPUT_ARGS,
          "-framerate", String(fps), "-start_number", "1", "-i", `${prefix}%05d.jpg`,
          "-vf", vf, "-q:v", "3", `${sheetPrefix}%04d.jpg`,
        ],
        { timeout, cwd: dir }
      );
    } catch {
      continue;
    }
    const files = listGenerated(dir, sheetPrefix);
    if (files.length === plan.length) {
      return plan.map((s, i) => ({ ...s, path: files[i], timestampBurned: stamped }));
    }
  }
  removeGenerated(dir, sheetPrefix);
  return [];
}

/**
 * Single entry point for sampling a video according to config.media.
 * Returns { duration, frames:[{path,timeSec}], sheets:[...], sampling, expectedFrames, complete }.
 * `complete:false` means part of the video was NOT sampled and must never be judged "pass".
 */
export function extractSampledFrames(filePath, tempDir, media = {}, { prefix = "f_" } = {}) {
  const sampling = resolveSampling(media);
  if (sampling.mode === "count") {
    const { duration, durationKnown, frames, failedCount, usedFallback } = extractKeyframes(filePath, tempDir, {
      count: sampling.count,
      width: media.frameWidth || 1280,
      sharpen: true,
      prefix,
    });
    return {
      duration,
      frames,
      sheets: [],
      sampling,
      expectedFrames: sampling.count,
      complete: durationKnown && !usedFallback && failedCount === 0 && frames.length >= sampling.count,
    };
  }

  const dir = path.resolve(tempDir);
  fs.mkdirSync(dir, { recursive: true });
  removeGenerated(dir, prefix);
  const { ffmpeg } = getBins();
  const { fps } = sampling;
  const rawDur = getVideoDuration(filePath);
  const timeout = Math.max(120_000, Math.round((rawDur || 60) * 5000));
  const width = media.denseFrameWidth || 720;
  let extractFailed = false;
  let extractError = "";
  try {
    // Relative output pattern + cwd: a "%" in the user's folder name must not be read as a frame pattern
    execFileSync(
      ffmpeg || "ffmpeg",
      [
        "-loglevel", "error", "-y", ...FFMPEG_SAFE_INPUT_ARGS, "-i", path.resolve(filePath), "-an", "-sn",
        "-vf", `fps=${fps}:start_time=0,scale='min(${width},iw)':-2`, "-q:v", "3", `${prefix}%05d.jpg`,
      ],
      { timeout, cwd: dir }
    );
  } catch (e) {
    // P0-04 Fix: Keep partially decoded frames for debugging, but NEVER treat a failed FFmpeg run as complete.
    extractFailed = true;
    extractError = String(e.message || e).slice(0, 120);
  }
  const frames = listGenerated(dir, prefix).map((p, i) => ({ path: p, timeSec: +(i / fps).toFixed(2) }));
  const durationKnown = Number.isFinite(rawDur) && rawDur > 0;
  const duration = durationKnown ? rawDur : frames.length / fps;
  const expectedFrames = planFrameCount(duration, sampling);
  // P0-04 Fix: Require successful FFmpeg exit + known duration + coverage within tolerance (tighter for <=1s clips).
  const allowedGap = expectedFrames <= Math.ceil(fps) ? Math.min(1, Math.max(0, expectedFrames - 1)) : Math.max(2, Math.ceil(fps), Math.floor(expectedFrames * 0.02));
  const complete = !extractFailed && durationKnown && frames.length > 0 && expectedFrames - frames.length <= allowedGap;
  const sheets =
    frames.length > 0 && media.contactSheet !== false
      ? buildContactSheets(dir, frames, {
          fps,
          prefix,
          sheetPrefix: `sheet_${prefix}`,
          cellWidth: Number(media.sheetCellWidth) || 480,
          timeout,
        })
      : [];
  return { duration, frames, sheets, sampling, expectedFrames, complete, extractFailed, extractError };
}

export function extractAudioWav(filePath, tempDir) {
  const { ffmpeg } = getBins();
  const outWav = path.join(tempDir, "audio_16k.wav");
  execFileSync(
    ffmpeg || "ffmpeg",
    ["-loglevel", "error", "-y", ...FFMPEG_SAFE_INPUT_ARGS, "-i", filePath, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", outWav],
    { timeout: 60000 }
  );
  return fs.existsSync(outWav) ? outWav : null;
}

export function collectVideoFiles(targets) {
  const results = [];
  const seenFiles = new Set();
  const seenDirs = new Set();

  function walk(p, isRoot = false) {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) return;
    let lst;
    try {
      lst = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (lst.isSymbolicLink() && !isRoot) return;
    const st = isRoot ? fs.statSync(abs) : lst;

    if (st.isFile()) {
      const real = fs.realpathSync(abs);
      if (VIDEO_EXTENSIONS.test(real) && !seenFiles.has(real)) {
        seenFiles.add(real);
        results.push(real);
      }
      return;
    }
    if (st.isDirectory()) {
      const realDir = fs.realpathSync(abs);
      if (seenDirs.has(realDir)) return;
      seenDirs.add(realDir);
      for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "违规不可用" || entry.name === "node_modules") continue;
        if (entry.isSymbolicLink()) continue;
        walk(path.join(realDir, entry.name), false);
      }
    }
  }

  for (const t of targets) walk(t, true);
  return results.sort();
}
