// esbuild ビルド: content script を 1 ファイルに完全バンドル、動的 import 禁止
// (spec §9 参照)
import * as esbuild from 'esbuild';
import { cp, mkdir, rm, copyFile, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const SRC = path.join(ROOT, 'src');

const watch = process.argv.includes('--watch');

const ENTRIES = [
  {
    in: path.join(SRC, 'main-world', 'index.ts'),
    out: path.join(DIST, 'main-world', 'index.js'),
    format: 'iife',
  },
  {
    in: path.join(SRC, 'isolated-world', 'index.ts'),
    out: path.join(DIST, 'isolated-world', 'index.js'),
    format: 'iife',
  },
  {
    in: path.join(SRC, 'background', 'service-worker.ts'),
    out: path.join(DIST, 'background', 'service-worker.js'),
    format: 'esm',
  },
  {
    in: path.join(SRC, 'popup', 'popup.ts'),
    out: path.join(DIST, 'popup', 'popup.js'),
    format: 'iife',
  },
  {
    // MediaPipe を動かす Web Worker (CSP 回避のため必須、spec §2.1.3)
    in: path.join(SRC, 'worker', 'face-worker.ts'),
    out: path.join(DIST, 'worker', 'face-worker.js'),
    format: 'iife',
  },
];

async function copyStaticAssets() {
  // manifest.json
  await copyFile(path.join(ROOT, 'manifest.json'), path.join(DIST, 'manifest.json'));

  // popup.html
  await mkdir(path.join(DIST, 'popup'), { recursive: true });
  await copyFile(
    path.join(SRC, 'popup', 'popup.html'),
    path.join(DIST, 'popup', 'popup.html'),
  );

  // assets (VRM など) を dist/assets/avatars にコピー
  await mkdir(path.join(DIST, 'assets', 'avatars'), { recursive: true });
  const vrmSrc = path.join(ROOT, 'assets', 'avatar.vrm');
  if (existsSync(vrmSrc)) {
    await copyFile(vrmSrc, path.join(DIST, 'assets', 'avatars', 'default.vrm'));
  } else {
    console.warn('[build] WARN: assets/avatar.vrm not found — default avatar will be missing');
  }

  // MediaPipe wasm
  const wasmSrc = path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
  const wasmDst = path.join(DIST, 'assets', 'mediapipe', 'wasm');
  if (existsSync(wasmSrc)) {
    await cp(wasmSrc, wasmDst, { recursive: true });
  } else {
    console.warn('[build] WARN: @mediapipe/tasks-vision/wasm not found — run npm install');
  }

  // FaceLandmarker モデル
  const modelSrc = path.join(ROOT, 'assets', 'face_landmarker.task');
  const modelDst = path.join(DIST, 'assets', 'mediapipe', 'face_landmarker.task');
  await mkdir(path.dirname(modelDst), { recursive: true });
  if (existsSync(modelSrc)) {
    await copyFile(modelSrc, modelDst);
  } else {
    console.warn('[build] WARN: assets/face_landmarker.task not found — tracking will fail');
  }

  // PoseLandmarker モデル
  const poseSrc = path.join(ROOT, 'assets', 'pose_landmarker_lite.task');
  const poseDst = path.join(DIST, 'assets', 'mediapipe', 'pose_landmarker_lite.task');
  if (existsSync(poseSrc)) {
    await copyFile(poseSrc, poseDst);
  } else {
    console.warn('[build] WARN: assets/pose_landmarker_lite.task not found — arm tracking off');
  }
}

function makeBuildOptions(entry) {
  return {
    entryPoints: [entry.in],
    outfile: entry.out,
    bundle: true,
    format: entry.format,
    platform: 'browser',
    target: ['chrome111'],
    sourcemap: true,
    // 動的 import を完全禁止: 1ファイルにバンドル (spec §9)
    splitting: false,
    minify: false,
    logLevel: 'info',
    // chrome.* は globalThis にあるので external 化不要
  };
}

async function buildOnce() {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });

  for (const entry of ENTRIES) {
    if (!existsSync(entry.in)) {
      console.warn(`[build] skip missing entry: ${entry.in}`);
      continue;
    }
    await esbuild.build(makeBuildOptions(entry));
  }
  await copyStaticAssets();
  console.log('[build] done -> dist/');
}

async function buildWatch() {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });
  for (const entry of ENTRIES) {
    if (!existsSync(entry.in)) continue;
    const ctx = await esbuild.context(makeBuildOptions(entry));
    await ctx.watch();
  }
  await copyStaticAssets();
  console.log('[build] watching...');
}

if (watch) {
  await buildWatch();
} else {
  await buildOnce();
}
