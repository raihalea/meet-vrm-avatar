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
  PoseLandmarker,
  type FaceLandmarkerResult,
  type PoseLandmarkerResult,
} from '@mediapipe/tasks-vision';
import {
  BLENDSHAPE_INDEX,
  BLENDSHAPE_NAMES,
  POSE_KEYS,
  POSE_SOURCE_INDEX,
} from '../shared/protocol.js';

type InboundMsg =
  | {
      type: 'INIT';
      wasmRoot: string;
      modelPath: string;
      poseModelPath: string;
    }
  | { type: 'FRAME'; bitmap: ImageBitmap; ts: number };

type OutboundMsg =
  | { type: 'READY' }
  | { type: 'ERROR'; message: string }
  | {
      type: 'TRACK';
      blendshapes: Float32Array;
      headMatrix: Float32Array;
      pose: Float32Array;
      ts: number;
    };

let faceLandmarker: FaceLandmarker | null = null;
let poseLandmarker: PoseLandmarker | null = null;
let lastTs = 0;

self.addEventListener('message', (ev: MessageEvent<InboundMsg>) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'INIT') {
    void handleInit(msg.wasmRoot, msg.modelPath, msg.poseModelPath);
  } else if (msg.type === 'FRAME') {
    handleFrame(msg.bitmap, msg.ts);
  }
});

async function handleInit(
  wasmRoot: string,
  modelPath: string,
  poseModelPath: string,
): Promise<void> {
  try {
    console.warn(
      '[MVA/worker] handleInit wasmRoot=',
      wasmRoot,
      'modelPath=',
      modelPath,
      'poseModelPath=',
      poseModelPath,
    );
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

    // Pose 推論器も初期化 (失敗してもアプリは止めない — 顔だけで継続)
    try {
      poseLandmarker = await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: poseModelPath,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numPoses: 1,
        outputSegmentationMasks: false,
      });
      console.warn('[MVA/worker] poseLandmarker created');
    } catch (e) {
      console.error('[MVA/worker] poseLandmarker init failed (continuing face-only)', e);
      poseLandmarker = null;
    }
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
  // MediaPipe は ts の単調増加を要求、 さらに face と pose を同じ ts で連続呼び出し
  // すると internal counter 衝突で INVALID_ARGUMENT になる。
  // → face 用 / pose 用に異なる整数 ts を確保する。
  let faceTs = Math.floor(ts);
  if (faceTs <= lastTs) faceTs = lastTs + 1;
  const poseTs = faceTs + 1;
  lastTs = poseTs;

  let faceResult: FaceLandmarkerResult | null = null;
  let poseResult: PoseLandmarkerResult | null = null;
  try {
    faceResult = faceLandmarker.detectForVideo(bitmap, faceTs);
    if (poseLandmarker) {
      try {
        poseResult = poseLandmarker.detectForVideo(bitmap, poseTs);
      } catch (e) {
        // pose だけが落ちても face は続ける
        console.warn('[MVA/worker] pose detectForVideo failed', e);
        poseResult = null;
      }
    }
  } catch (e) {
    post({ type: 'ERROR', message: `detectForVideo: ${stringifyError(e)}` });
    return;
  } finally {
    bitmap.close();
  }
  if (!faceResult) return;
  // 後続の TRACK 送信時の ts は元の値を踏襲
  const sendTs = faceTs;

  const blendshapes = new Float32Array(BLENDSHAPE_NAMES.length);
  const bsList = faceResult.faceBlendshapes;
  if (bsList && bsList.length > 0) {
    for (const c of bsList[0].categories) {
      const idx = BLENDSHAPE_INDEX[c.categoryName];
      if (idx !== undefined) blendshapes[idx] = c.score;
    }
  }
  const headMatrix = new Float32Array(16);
  const matList = faceResult.facialTransformationMatrixes;
  if (matList && matList.length > 0) {
    const src = matList[0].data;
    for (let i = 0; i < 16 && i < src.length; i++) headMatrix[i] = src[i];
  } else {
    headMatrix[0] = 1;
    headMatrix[5] = 1;
    headMatrix[10] = 1;
    headMatrix[15] = 1;
  }

  // pose: 検出できた場合のみ POSE_KEYS の関節を x,y,z 順に詰める。
  // 「正規化された画像座標 (0..1)」 + z は深さ (おおむね負が前、正が奥)。
  let pose = new Float32Array(0);
  if (poseResult && poseResult.landmarks && poseResult.landmarks.length > 0) {
    const lm = poseResult.landmarks[0];
    pose = new Float32Array(POSE_KEYS.length * 3);
    for (let i = 0; i < POSE_KEYS.length; i++) {
      const srcIdx = POSE_SOURCE_INDEX[POSE_KEYS[i]];
      const p = lm[srcIdx];
      if (p) {
        pose[i * 3 + 0] = p.x;
        pose[i * 3 + 1] = p.y;
        pose[i * 3 + 2] = p.z;
      }
    }
  }

  postTrack({ type: 'TRACK', blendshapes, headMatrix, pose, ts: sendTs });
}

function post(msg: OutboundMsg): void {
  (self as DedicatedWorkerGlobalScope).postMessage(msg);
}

function postTrack(msg: Extract<OutboundMsg, { type: 'TRACK' }>): void {
  const transfer: ArrayBuffer[] = [
    msg.blendshapes.buffer as ArrayBuffer,
    msg.headMatrix.buffer as ArrayBuffer,
  ];
  // pose は長さ 0 の場合 transfer しない (transfer は別バッファが必要)
  if (msg.pose.byteLength > 0) transfer.push(msg.pose.buffer as ArrayBuffer);
  (self as DedicatedWorkerGlobalScope).postMessage(msg, transfer);
}

function stringifyError(e: unknown): string {
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
