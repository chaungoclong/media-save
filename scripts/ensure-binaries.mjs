import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT_DIR, 'bin');

function getYtDlpAssetName() {
  const { platform, arch } = process;
  if (platform === 'win32') return 'yt-dlp.exe';
  if (platform === 'darwin') return 'yt-dlp_macos';
  if (platform === 'linux') {
    if (arch === 'arm64' || arch === 'aarch64') return 'yt-dlp_linux_aarch64';
    return 'yt-dlp_linux';
  }
  return 'yt-dlp';
}

function getLocalYtDlpPath() {
  const filename = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  return path.join(BIN_DIR, filename);
}

function findInPath(cmd) {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(checker, [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return first && fs.existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

export function getBinaryPaths() {
  const localYtDlp = getLocalYtDlpPath();
  const ytDlpPath = fs.existsSync(localYtDlp) ? localYtDlp : findInPath('yt-dlp');

  let ffmpegPath = null;
  if (ffmpegStatic && typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) {
    ffmpegPath = ffmpegStatic;
  } else {
    ffmpegPath = findInPath('ffmpeg');
  }

  return {
    ytDlpPath: ytDlpPath || null,
    ffmpegPath: ffmpegPath || null,
    hasYtDlp: Boolean(ytDlpPath),
    hasFfmpeg: Boolean(ffmpegPath),
  };
}

function getBinaryVersion(binPath, flag = '--version') {
  if (!binPath) return null;
  try {
    const out = execFileSync(binPath, [flag], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return (
      out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || null
    );
  } catch {
    return null;
  }
}

export async function ensureYtDlp({ force = false } = {}) {
  const current = getBinaryPaths();
  if (current.hasYtDlp && !force) {
    return current.ytDlpPath;
  }

  const asset = getYtDlpAssetName();
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  const targetPath = getLocalYtDlpPath();
  const tmpPath = `${targetPath}.tmp`;

  fs.mkdirSync(BIN_DIR, { recursive: true });
  console.log(`Downloading ${asset} from ${url} ...`);

  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`Failed to download yt-dlp (${response.status} ${response.statusText})`);
  }

  const arrayBuffer = await response.arrayBuffer();
  fs.writeFileSync(tmpPath, Buffer.from(arrayBuffer));
  if (process.platform !== 'win32') {
    fs.chmodSync(tmpPath, 0o755);
  }
  fs.renameSync(tmpPath, targetPath);

  console.log(`Saved yt-dlp to ${targetPath}`);
  return targetPath;
}

async function main() {
  const force = process.argv.includes('--force');
  await ensureYtDlp({ force });

  const paths = getBinaryPaths();
  const ytDlpVersion = getBinaryVersion(paths.ytDlpPath, '--version');
  const ffmpegVersion = getBinaryVersion(paths.ffmpegPath, '-version');

  console.log('--- Binary Check ---');
  console.log(`yt-dlp: ${paths.ytDlpPath || 'NOT FOUND'} (${ytDlpVersion || 'unknown'})`);
  console.log(`ffmpeg: ${paths.ffmpegPath || 'NOT FOUND'} (${ffmpegVersion || 'unknown'})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error('Setup failed:', err.message);
    process.exit(1);
  });
}
