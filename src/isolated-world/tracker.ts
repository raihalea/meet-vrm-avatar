// 実カメラ取得 + Web Worker (MediaPipe) で推論 (spec §5.2.3)
// CSP 制約のため MediaPipe はメインスレッドでは動かせない → Worker に逃がす。
// 各 frame を ImageBitmap として Worker に transfer 送信し、結果を受け取る。
import { assetUrl, RESOURCE_PATHS } from './resources.js';

export interface TrackingFrameEvent {
  blendshapes: Float32Array;
  headMatrix: Float32Array;
  pose: Float32Array;
  ts: number;
}

export type TrackingHandler = (frame: TrackingFrameEvent) => void;

interface StartOptions {
  width: number;
  height: number;
  fps: number;
}

type WorkerOut =
  | { type: 'READY' }
  | { type: 'ERROR'; message: string }
  | {
      type: 'TRACK';
      blendshapes: Float32Array;
      headMatrix: Float32Array;
      pose: Float32Array;
      ts: number;
    };

const WORKER_SRC_URL = chrome.runtime.getURL('worker/face-worker.js');

/**
 * Worker を chrome-extension:// URL で直接起動すると、ISOLATED world でも
 * 「ページ origin (meet.google.com) から cross-origin リソースを Worker として
 * 起動しようとした」と扱われ SecurityError になる。
 * → スクリプトを fetch して Blob URL を経由すれば同一 origin として起動でき、
 *   Worker 内からは web_accessible_resources の chrome-extension:// に
 *   importScripts できる (MediaPipe の wasm loader が必要とする)。
 */
async function createWorkerFromExtensionScript(srcUrl: string): Promise<Worker> {
  const res = await fetch(srcUrl);
  if (!res.ok) throw new Error(`worker fetch ${srcUrl} -> ${res.status}`);
  const code = await res.text();
  const blob = new Blob([code], { type: 'application/javascript' });
  const blobUrl = URL.createObjectURL(blob);
  // 念のため少し後で revoke (Worker が読み始めた後)
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  return new Worker(blobUrl);
}

export class FaceTracker {
  private worker: Worker | null = null;
  private workerReady: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((e: Error) => void) | null = null;

  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private offscreen: OffscreenCanvas | null = null;
  private offCtx: OffscreenCanvasRenderingContext2D | null = null;

  private rafId: number | null = null;
  private running = false;
  private handler: TrackingHandler | null = null;
  private framesInFlight = 0;
  private readonly MAX_IN_FLIGHT = 2;

  setHandler(h: TrackingHandler): void {
    this.handler = h;
  }

  async init(): Promise<void> {
    if (this.workerReady) return this.workerReady;
    this.workerReady = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    try {
      // Blob URL 経由で Worker 起動 (cross-origin SecurityError 回避)
      this.worker = await createWorkerFromExtensionScript(WORKER_SRC_URL);
    } catch (e) {
      this.rejectReady?.(e instanceof Error ? e : new Error(String(e)));
      throw e;
    }
    this.worker.addEventListener('message', this.onWorkerMessage);
    this.worker.addEventListener('error', (e) => {
      console.error('[MVA/iso] worker error', e);
      this.rejectReady?.(new Error(`worker error: ${e.message || 'unknown'}`));
    });

    const initMsg = {
      type: 'INIT' as const,
      wasmRoot: assetUrl(RESOURCE_PATHS.wasmRoot),
      modelPath: assetUrl(RESOURCE_PATHS.faceLandmarker),
      poseModelPath: assetUrl(RESOURCE_PATHS.poseLandmarker),
    };
    console.warn('[MVA/iso] sending INIT to worker:', initMsg);
    this.worker.postMessage(initMsg);
    console.debug('[MVA/iso] worker INIT posted');
    return this.workerReady;
  }

  async start(opts: StartOptions): Promise<void> {
    if (this.running) {
      console.debug('[MVA/iso] tracker already running');
      return;
    }
    await this.init();

    const constraints: MediaStreamConstraints = {
      video: {
        width: { ideal: opts.width },
        height: { ideal: opts.height },
        frameRate: { ideal: opts.fps },
      },
      audio: false,
    };
    this.stream = await navigator.mediaDevices.getUserMedia(constraints);

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    video.srcObject = this.stream;
    await video.play().catch((e) => {
      console.warn('[MVA/iso] video.play failed', e);
    });
    this.video = video;

    // 入力サイズに合わせて OffscreenCanvas を準備
    // (video のメタデータ確定を待つ)
    await waitForVideoMetadata(video);
    const w = video.videoWidth || opts.width;
    const h = video.videoHeight || opts.height;
    this.offscreen = new OffscreenCanvas(w, h);
    this.offCtx = this.offscreen.getContext('2d');

    this.running = true;
    this.loop();
    console.debug('[MVA/iso] tracker started');
  }

  stop(): void {
    this.running = false;
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    this.offscreen = null;
    this.offCtx = null;
    this.framesInFlight = 0;
    console.debug('[MVA/iso] tracker stopped');
  }

  dispose(): void {
    this.stop();
    if (this.worker) {
      this.worker.removeEventListener('message', this.onWorkerMessage);
      this.worker.terminate();
      this.worker = null;
    }
    this.workerReady = null;
  }

  private loop = (): void => {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.loop);

    const video = this.video;
    const ctx = this.offCtx;
    const off = this.offscreen;
    if (!video || !ctx || !off || !this.worker) return;
    if (video.readyState < 2) return;
    if (this.framesInFlight >= this.MAX_IN_FLIGHT) return; // backpressure

    // video を OffscreenCanvas に描画して ImageBitmap として取り出す
    try {
      ctx.drawImage(video, 0, 0, off.width, off.height);
    } catch (e) {
      // タブが背景の時など稀に失敗する
      console.warn('[MVA/iso] drawImage failed', e);
      return;
    }
    const bitmap = off.transferToImageBitmap();
    const ts = performance.now();
    this.framesInFlight++;
    try {
      this.worker.postMessage({ type: 'FRAME', bitmap, ts }, [bitmap]);
    } catch (e) {
      this.framesInFlight--;
      console.warn('[MVA/iso] worker postMessage failed', e);
      bitmap.close();
    }
  };

  private onWorkerMessage = (ev: MessageEvent<WorkerOut>): void => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'READY':
        console.debug('[MVA/iso] worker READY');
        this.resolveReady?.();
        break;
      case 'TRACK':
        this.framesInFlight = Math.max(0, this.framesInFlight - 1);
        this.handler?.({
          blendshapes: msg.blendshapes,
          headMatrix: msg.headMatrix,
          pose: msg.pose,
          ts: msg.ts,
        });
        break;
      case 'ERROR':
        console.error('[MVA/iso] worker reported error:', msg.message);
        // INIT 失敗なら ready を reject
        if (this.rejectReady) {
          this.rejectReady(new Error(msg.message));
          this.rejectReady = null;
          this.resolveReady = null;
        }
        // FRAME のエラーは framesInFlight をリセットしておく
        this.framesInFlight = Math.max(0, this.framesInFlight - 1);
        break;
      default:
        console.debug('[MVA/iso] unknown worker msg', msg);
    }
  };
}

function waitForVideoMetadata(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 1 && video.videoWidth > 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onMeta = (): void => {
      video.removeEventListener('loadedmetadata', onMeta);
      resolve();
    };
    video.addEventListener('loadedmetadata', onMeta);
  });
}
