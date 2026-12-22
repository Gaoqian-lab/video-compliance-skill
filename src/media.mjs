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
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath],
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
      ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", filePath],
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
  const duration = rawDur ?? 5;
  const frames = [];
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
    } catch {}
  }

  if (frames.length === 0) {
    const fallback = path.join(tempDir, `${prefix}0_fallback.jpg`);
    try {
      execFileSync(
        bin,
        ["-loglevel", "error", "-y", ...FFMPEG_SAFE_INPUT_ARGS, "-i", filePath, "-frames:v", "1", "-vf", vf, "-q:v", "3", fallback],
        { timeout: 30000 }
      );
      if (fs.existsSync(fallback)) frames.push({ path: fallback, timeSec: 0 });
    } catch {}
  }

  return { duration, frames };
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
