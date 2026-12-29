import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function findProjectRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  let fallbackPkgDir: string | null = null;
  while (true) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      return dir;
    }
    if (!fallbackPkgDir && fs.existsSync(path.join(dir, 'package.json'))) {
      fallbackPkgDir = dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return fallbackPkgDir || path.resolve(startDir);
    dir = parent;
  }
}

const ROOT_DIR = findProjectRoot(__dirname);
const BIN_DIR = path.join(ROOT_DIR, 'bin');

export interface BinaryPaths {
  ytDlpPath: string | null;
  ffmpegPath: string | null;
  hasYtDlp: boolean;
  hasFfmpeg: boolean;
}

function getYtDlpAssetName(): string {
  const { platform, arch } = process;
  if (platform === 'win32') return 'yt-dlp.exe';
  if (platform === 'darwin') return 'yt-dlp_macos';
  if (platform === 'linux') {
    if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
    return 'yt-dlp_linux';
  }
  return 'yt-dlp';
}

function getLocalYtDlpPath(): string {
  const filename = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  return path.join(BIN_DIR, filename);
}

function findInPath(cmd: string): string | null {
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

export function getBinaryPaths(): BinaryPaths {
  const localYtDlp = getLocalYtDlpPath();
  const ytDlpPath = fs.existsSync(localYtDlp) ? localYtDlp : findInPath('yt-dlp');

  let ffmpegPath: string | null = null;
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

function getBinaryVersion(binPath: string | null, flag = '--version'): string | null {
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

export async function ensureYtDlp({ force = false }: { force?: boolean } = {}): Promise<string> {
  const current = getBinaryPaths();
  if (current.hasYtDlp && current.ytDlpPath && !force) {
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

async function main(): Promise<void> {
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
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Setup failed:', message);
    process.exit(1);
  });
}
