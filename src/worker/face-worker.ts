// MediaPipe Tasks Vision を Web Worker 内で実行する。
// 理由: MediaPipe の wasm loader は document.createElement('script') で
// loader JS を DOM に挿入するため、Meet の厳しい CSP (script-src) に
// ブロックされる (spec §2.1.3 で指摘された罠そのもの)。
// Worker 内では importScripts が使えるため、loader はそちら経路で動く。
//
// ただし、この Worker 自体は Blob URL で起動されている (cross-origin 回避のため)。
// Blob origin から chrome-extension:// URL への importScripts は cross-origin で
// 弾かれるため、importScripts() を「chrome-extension URL を同期 XHR で取得して
// Blob URL に変換してから渡す」shim でラップする。
// これにより MediaPipe 内部の wasm loader 取得 (ta()) が透過的に通る。
(() => {
  // Meet は Trusted Types を強制適用しているため、importScripts に
  // 生の文字列 URL を渡すと TypeError になる (TrustedScriptURL が必要)。
  // Worker は blob:https://meet.google.com/... origin で起動するため
  // 同じ CSP/Trusted Types ポリシーが適用される。
  // → 自分で TrustedTypePolicy を作って URL を変換する。
  type ScriptURLPolicy = { createScriptURL: (input: string) => unknown };
  type TT = {
    createPolicy: (
      name: string,
      rules: { createScriptURL: (input: string) => string },
    ) => ScriptURLPolicy;
  };
  const tt = (self as unknown as { trustedTypes?: TT }).trustedTypes;
  let policy: ScriptURLPolicy | null = null;
  if (tt) {
    try {
      policy = tt.createPolicy('mva-script-loader', {
        createScriptURL: (input: string) => input,
      });
      console.warn('[MVA/worker] trustedTypes policy created');
    } catch (e) {
      console.error('[MVA/worker] trustedTypes.createPolicy failed:', e);
    }
  } else {
    console.warn('[MVA/worker] trustedTypes API not present (no Trusted Types enforced)');
  }
  const toTrusted = (url: string): unknown => (policy ? policy.createScriptURL(url) : url);

  // bind せず call で渡す方が importScripts の内部実装で context 問題を起こしにくい
  const origImportScripts = (self as DedicatedWorkerGlobalScope).importScripts;
  (self as { importScripts: (...urls: string[]) => void }).importScripts = (...urls) => {
    const fixed = urls.map((url) => {
      if (typeof url === 'string' && url.startsWith('chrome-extension://')) {
        console.warn('[MVA/worker] shim: fetching', url);
        const xhr = new XMLHttpRequest();
        try {
          xhr.open('GET', url, false);
          xhr.send(null);
        } catch (e) {
          console.error('[MVA/worker] shim XHR threw for', url, e);
          throw e;
        }
        console.warn(
          '[MVA/worker] shim: status',
          xhr.status,
          'len',
          (xhr.responseText || '').length,
        );
        if (xhr.status !== 200 && xhr.status !== 0) {
          throw new Error(`importScripts shim: ${url} -> ${xhr.status}`);
        }
        // 'text/javascript' の方が importScripts の MIME 判定で確実に通る
        const blob = new Blob([xhr.responseText], { type: 'text/javascript' });
        const blobUrl = URL.createObjectURL(blob);
        return blobUrl;
      }
      return url;
    });
    // Trusted Types が要求される環境では、生 string ではなく TrustedScriptURL を渡す
    const trustedArgs = fixed.map((u) => toTrusted(u));
    const g = self as unknown as Record<string, unknown>;
    console.warn(
      '[MVA/worker] shim: before importScripts, ModuleFactory =',
      typeof g.ModuleFactory,
      'Module =',
      typeof g.Module,
    );
    let ret: unknown;
    try {
      // TrustedScriptURL を string として受け入れる関数シグネチャに合わせて cast
      ret = (origImportScripts as (...a: unknown[]) => unknown).call(self, ...trustedArgs);
    } catch (e) {
      console.error(
        '[MVA/worker] origImportScripts threw:',
        e,
        'name=',
        (e as Error)?.name,
        'msg=',
        (e as Error)?.message,
        'isTypeError=',
        e instanceof TypeError,
      );
      throw e;
    }
    console.warn(
      '[MVA/worker] shim: after importScripts, ModuleFactory =',
      typeof g.ModuleFactory,
      'Module =',
      typeof g.Module,
    );
    return ret as void;
  };
  console.warn('[MVA/worker] importScripts shim installed');
})();

import {
  FaceLandmarker,
  FilesetResolver,
  type FaceLandmarkerResult,
} from '@mediapipe/tasks-vision';
import { BLENDSHAPE_INDEX, BLENDSHAPE_NAMES } from '../shared/protocol.js';

type InboundMsg =
  | { type: 'INIT'; wasmRoot: string; modelPath: string }
  | { type: 'FRAME'; bitmap: ImageBitmap; ts: number };

type OutboundMsg =
  | { type: 'READY' }
  | { type: 'ERROR'; message: string }
  | { type: 'TRACK'; blendshapes: Float32Array; headMatrix: Float32Array; ts: number };

let faceLandmarker: FaceLandmarker | null = null;
let lastTs = 0;

self.addEventListener('message', (ev: MessageEvent<InboundMsg>) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'INIT') {
    void handleInit(msg.wasmRoot, msg.modelPath);
  } else if (msg.type === 'FRAME') {
    handleFrame(msg.bitmap, msg.ts);
  }
});

async function handleInit(wasmRoot: string, modelPath: string): Promise<void> {
  try {
    console.warn('[MVA/worker] handleInit wasmRoot=', wasmRoot);
    const fileset = await FilesetResolver.forVisionTasks(wasmRoot);
    console.warn('[MVA/worker] fileset ready', fileset);
    faceLandmarker = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: modelPath,
        delegate: 'GPU',
      },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    });
    console.warn('[MVA/worker] faceLandmarker created');
    post({ type: 'READY' });
  } catch (e) {
    console.error('[MVA/worker] handleInit failed', e);
    post({ type: 'ERROR', message: stringifyError(e) });
  }
}

function handleFrame(bitmap: ImageBitmap, ts: number): void {
  if (!faceLandmarker) {
    bitmap.close();
    return;
  }
  // MediaPipe は ts の単調増加を要求
  if (ts <= lastTs) ts = lastTs + 1;
  lastTs = ts;

  let result: FaceLandmarkerResult | null = null;
  try {
    result = faceLandmarker.detectForVideo(bitmap, ts);
  } catch (e) {
    post({ type: 'ERROR', message: `detectForVideo: ${stringifyError(e)}` });
    return;
  } finally {
    bitmap.close();
  }
  if (!result) return;

  const blendshapes = new Float32Array(BLENDSHAPE_NAMES.length);
  const bsList = result.faceBlendshapes;
  if (bsList && bsList.length > 0) {
    for (const c of bsList[0].categories) {
      const idx = BLENDSHAPE_INDEX[c.categoryName];
      if (idx !== undefined) blendshapes[idx] = c.score;
    }
  }
  const headMatrix = new Float32Array(16);
  const matList = result.facialTransformationMatrixes;
  if (matList && matList.length > 0) {
    const src = matList[0].data;
    for (let i = 0; i < 16 && i < src.length; i++) headMatrix[i] = src[i];
  } else {
    headMatrix[0] = 1;
    headMatrix[5] = 1;
    headMatrix[10] = 1;
    headMatrix[15] = 1;
  }

  postTrack({ type: 'TRACK', blendshapes, headMatrix, ts });
}

function post(msg: OutboundMsg): void {
  (self as DedicatedWorkerGlobalScope).postMessage(msg);
}

function postTrack(msg: Extract<OutboundMsg, { type: 'TRACK' }>): void {
  (self as DedicatedWorkerGlobalScope).postMessage(msg, [
    msg.blendshapes.buffer,
    msg.headMatrix.buffer,
  ]);
}

function stringifyError(e: unknown): string {
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
