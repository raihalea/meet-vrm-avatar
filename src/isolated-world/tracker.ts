// 実カメラ取得 + MediaPipe FaceLandmarker 推論ループ (spec §5.2.3)
import {
  FaceLandmarker,
  FilesetResolver,
  type FaceLandmarkerResult,
} from '@mediapipe/tasks-vision';
import { BLENDSHAPE_INDEX, BLENDSHAPE_NAMES } from '../shared/protocol.js';
import { assetUrl, RESOURCE_PATHS } from './resources.js';

export interface TrackingFrameEvent {
  blendshapes: Float32Array;
  headMatrix: Float32Array;
  ts: number;
}

export type TrackingHandler = (frame: TrackingFrameEvent) => void;

interface StartOptions {
  width: number;
  height: number;
  fps: number;
}

export class FaceTracker {
  private faceLandmarker: FaceLandmarker | null = null;
  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private rafId: number | null = null;
  private running = false;
  private handler: TrackingHandler | null = null;
  private lastTsMs = 0;
  private initPromise: Promise<void> | null = null;

  setHandler(h: TrackingHandler): void {
    this.handler = h;
  }

  async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const filesetUrl = assetUrl(RESOURCE_PATHS.wasmRoot);
      const fileset = await FilesetResolver.forVisionTasks(filesetUrl);
      this.faceLandmarker = await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: assetUrl(RESOURCE_PATHS.faceLandmarker),
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      });
      console.debug('[MVA/iso] FaceLandmarker initialized');
    })();
    return this.initPromise;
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
    console.debug('[MVA/iso] tracker stopped');
  }

  dispose(): void {
    this.stop();
    if (this.faceLandmarker) {
      this.faceLandmarker.close?.();
      this.faceLandmarker = null;
    }
  }

  private loop = (): void => {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.loop);

    const video = this.video;
    const lm = this.faceLandmarker;
    if (!video || !lm) return;
    if (video.readyState < 2) return; // HAVE_CURRENT_DATA 未満は skip

    const tsMs = performance.now();
    if (tsMs <= this.lastTsMs) return;
    this.lastTsMs = tsMs;

    let result: FaceLandmarkerResult;
    try {
      result = lm.detectForVideo(video, tsMs);
    } catch (e) {
      console.warn('[MVA/iso] detectForVideo failed', e);
      return;
    }

    if (!this.handler) return;
    const frame = packResult(result, tsMs);
    if (frame) this.handler(frame);
  };
}

function packResult(result: FaceLandmarkerResult, ts: number): TrackingFrameEvent | null {
  const blendshapesOut = new Float32Array(BLENDSHAPE_NAMES.length);
  const bsList = result.faceBlendshapes;
  if (bsList && bsList.length > 0) {
    for (const c of bsList[0].categories) {
      const idx = BLENDSHAPE_INDEX[c.categoryName];
      if (idx !== undefined) {
        blendshapesOut[idx] = c.score;
      }
    }
  }
  const headMatrixOut = new Float32Array(16);
  const matList = result.facialTransformationMatrixes;
  if (matList && matList.length > 0) {
    const src = matList[0].data;
    for (let i = 0; i < 16 && i < src.length; i++) headMatrixOut[i] = src[i];
  } else {
    // 単位行列
    headMatrixOut[0] = 1;
    headMatrixOut[5] = 1;
    headMatrixOut[10] = 1;
    headMatrixOut[15] = 1;
  }
  return { blendshapes: blendshapesOut, headMatrix: headMatrixOut, ts };
}
