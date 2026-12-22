import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getUserRulesDir } from "./config.mjs";

const IS_WIN = process.platform === "win32";
const EXT = IS_WIN ? ".exe" : "";

// Pinned upstream release (eugeneware/ffmpeg-static b6.0) with exact per-platform single-file binaries
const FFMPEG_RELEASE_TAG = "b6.0";
const PLATFORM_ASSET_MAP = {
  "darwin-arm64": "ffmpeg-darwin-arm64",
  "darwin-x64": "ffmpeg-darwin-x64",
  "win32-x64": "ffmpeg-win32-x64",
  "linux-x64": "ffmpeg-linux-x64",
  "linux-arm64": "ffmpeg-linux-arm64",
};

let cachedBins = null;

export function getManagedBinDir() {
  return path.join(getUserRulesDir(), "bin");
}

export function clearFfmpegCache() {
  cachedBins = null;
}

function isExecutableBinary(binPath) {
  if (!binPath || !fs.existsSync(binPath)) return false;
  try {
    const lst = fs.lstatSync(binPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const res = spawnSync(binPath, ["-version"], { stdio: "ignore", timeout: 5000 });
    return res.status === 0 || res.status === 1;
  } catch {
    return false;
  }
}

function commandOnPath(cmd) {
  try {
    const res = spawnSync(cmd, ["-version"], { stdio: "ignore", timeout: 5000 });
    return res.status === 0 || res.status === 1;
  } catch {
    return false;
  }
}

/**
 * Resolves ffmpeg (required) and ffprobe (optional; media.mjs falls back to ffmpeg alone).
 * Priority matches documentation:
 * 1) Explicit env override (FFMPEG_PATH / FFPROBE_PATH)
 * 2) System PATH (reuses existing system install)
 * 3) Managed local static binary (~/.video-compliance-guard/bin/)
 */
export function resolveFfmpegBins({ useCache = true } = {}) {
  if (useCache && cachedBins) return cachedBins;

  const binDir = getManagedBinDir();
  const managedFfmpeg = path.join(binDir, `ffmpeg${EXT}`);
  const managedFfprobe = path.join(binDir, `ffprobe${EXT}`);

  let ffmpeg = null;
  let ffmpegSource = "missing";
  if (process.env.FFMPEG_PATH && isExecutableBinary(process.env.FFMPEG_PATH)) {
    ffmpeg = process.env.FFMPEG_PATH;
    ffmpegSource = "env";
  } else if (commandOnPath("ffmpeg")) {
    ffmpeg = "ffmpeg";
    ffmpegSource = "system";
  } else if (isExecutableBinary(managedFfmpeg)) {
    ffmpeg = managedFfmpeg;
    ffmpegSource = "managed-static";
  }

  let ffprobe = null;
  let ffprobeSource = "missing";
  if (process.env.FFPROBE_PATH && isExecutableBinary(process.env.FFPROBE_PATH)) {
    ffprobe = process.env.FFPROBE_PATH;
    ffprobeSource = "env";
  } else if (commandOnPath("ffprobe")) {
    ffprobe = "ffprobe";
    ffprobeSource = "system";
  } else if (isExecutableBinary(managedFfprobe)) {
    ffprobe = managedFfprobe;
    ffprobeSource = "managed-static";
  }

  const info = {
    ready: Boolean(ffmpeg),
    ffmpeg,
    ffprobe,
    ffmpegSource,
    ffprobeSource,
    managedBinDir: binDir,
  };
  cachedBins = info;
  return info;
}

export function getPinnedAssetInfo(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const asset = PLATFORM_ASSET_MAP[key];
  if (!asset) return null;
  const base = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE_TAG}`;
  return {
    key,
    asset,
    binaryUrl: `${base}/${asset}`,
    sha256Url: `${base}/${asset}.sha256`,
  };
}

/**
 * Pure-Node zero-dependency static ffmpeg provisioner (no npm install scripts, no shell).
 * Downloads the pinned single-file static ffmpeg binary for the exact OS/arch and verifies
 * its SHA-256 digest against the release checksum before making it executable.
 */
export async function ensureFfmpeg({ autoInstall = true, quiet = false } = {}) {
  const current = resolveFfmpegBins({ useCache: false });
  if (current.ready) return current;
  if (!autoInstall) return current;

  const assetInfo = getPinnedAssetInfo();
  if (!assetInfo) {
    throw new Error(
      `当前平台 (${process.platform}/${process.arch}) 暂无预置静态 ffmpeg，请手动安装 ffmpeg（macOS: brew install ffmpeg / Windows: winget install Gyan.FFmpeg / Linux: apt install ffmpeg）。`
    );
  }

  const binDir = getManagedBinDir();
  fs.mkdirSync(binDir, { recursive: true });
  const dstFfmpeg = path.join(binDir, `ffmpeg${EXT}`);
  const tmpFile = path.join(binDir, `.ffmpeg-${process.pid}-${Date.now()}.tmp`);

  if (!quiet) {
    console.log(`⬇️  未检测到系统 ffmpeg，正在下载 ${assetInfo.key} 锁定版 (${FFMPEG_RELEASE_TAG}) 单文件静态 ffmpeg 到 ${binDir} ...`);
  }

  try {
    // 1. Fetch official release SHA-256 checksum
    const shaRes = await fetch(assetInfo.sha256Url, { signal: AbortSignal.timeout(30_000) });
    if (!shaRes.ok) throw new Error(`拉取校验和失败 (HTTP ${shaRes.status})`);
    const expectedSha = String(await shaRes.text()).trim().split(/\s+/)[0].toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      throw new Error("官方 SHA-256 校验和格式无效，已中止下载");
    }

    // 2. Download single-file static binary
    const binRes = await fetch(assetInfo.binaryUrl, { signal: AbortSignal.timeout(180_000) });
    if (!binRes.ok) throw new Error(`下载静态 ffmpeg 失败 (HTTP ${binRes.status})`);
    const buf = Buffer.from(await binRes.arrayBuffer());

    // 3. Verify SHA-256 integrity BEFORE writing executable
    const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 校验失败: 期望 ${expectedSha.slice(0, 12)}... 实际 ${actualSha.slice(0, 12)}...`);
    }

    fs.writeFileSync(tmpFile, buf);
    if (!IS_WIN) fs.chmodSync(tmpFile, 0o755);
    fs.renameSync(tmpFile, dstFfmpeg);
  } catch (e) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {}
    throw new Error(
      `自动下载静态 ffmpeg 失败：${String(e.message || e).slice(0, 140)}。你也可以手动安装 ffmpeg（macOS: brew install ffmpeg / Windows: winget install Gyan.FFmpeg）。`
    );
  }

  clearFfmpegCache();
  const verified = resolveFfmpegBins({ useCache: false });
  if (!verified.ready) {
    throw new Error("静态 ffmpeg 下载后自检未通过，请手动安装系统 ffmpeg。");
  }
  if (!quiet) {
    console.log(`✅ 静态单文件 ffmpeg 已通过 SHA-256 校验并就绪: ${dstFfmpeg}`);
  }
  return verified;
}
