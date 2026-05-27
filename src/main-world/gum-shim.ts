// getUserMedia オーバーライド (spec §5.1.2)
import type { VrmRenderer } from './vrm-renderer.js';

interface Size {
  width: number;
  height: number;
  fps: number;
}

interface ShimDeps {
  /** ポート確立 + INIT 完了を待つ Promise */
  ready: Promise<void>;
  /** ISOLATED への START/STOP 送信 */
  notifyStart: (size: Size) => void;
  notifyStop: () => void;
  /** 設定が有効か */
  isEnabled: () => boolean;
  /** VRM レンダラ取得 */
  getRenderer: () => VrmRenderer;
  /** オリジナルの getUserMedia (this バインド済み) */
  origGUM: (
    this: MediaDevices,
    constraints?: MediaStreamConstraints,
  ) => Promise<MediaStream>;
}

type ConstraintNum = number | { ideal?: number; exact?: number; min?: number; max?: number };

function pickNum(c: ConstraintNum | undefined, fallback: number): number {
  if (c == null) return fallback;
  if (typeof c === 'number') return c;
  if (typeof c === 'object') {
    return c.exact ?? c.ideal ?? c.min ?? c.max ?? fallback;
  }
  return fallback;
}

export function pickSize(video: boolean | MediaTrackConstraints | undefined): Size {
  if (!video || video === true) return { width: 1280, height: 720, fps: 30 };
  const w = pickNum(video.width as ConstraintNum | undefined, 1280);
  const h = pickNum(video.height as ConstraintNum | undefined, 720);
  const f = pickNum(video.frameRate as ConstraintNum | undefined, 30);
  return { width: Math.round(w), height: Math.round(h), fps: Math.round(f) };
}

export function installGetUserMediaShim(deps: ShimDeps): void {
  const proto = MediaDevices.prototype;
  const original = deps.origGUM;

  async function shimmedGetUserMedia(
    this: MediaDevices,
    constraints?: MediaStreamConstraints,
  ): Promise<MediaStream> {
    try {
      // 映像要求が無い、または無効化中 → 完全パススルー
      if (!constraints?.video || !deps.isEnabled()) {
        return await original.call(this, constraints);
      }

      // ready 完了まで待つ (INIT 受領まで)
      try {
        await deps.ready;
      } catch (e) {
        console.warn('[MVA] ready failed, falling back to passthrough', e);
        return await original.call(this, constraints);
      }

      const size = pickSize(constraints.video);
      const renderer = deps.getRenderer();
      renderer.ensureStarted(size);
      deps.notifyStart(size);

      const videoTrack = renderer.canvas.captureStream(size.fps).getVideoTracks()[0];
      if (!videoTrack) throw new Error('canvas.captureStream returned no video track');

      const tracks: MediaStreamTrack[] = [videoTrack];

      // 音声要求があれば実マイクを origGUM 経由で取得 (パススルー)
      if (constraints.audio) {
        try {
          const audio = await original.call(this, { audio: constraints.audio });
          for (const t of audio.getAudioTracks()) tracks.push(t);
        } catch (e) {
          console.warn('[MVA] mic acquisition failed, sending video only', e);
        }
      }

      console.debug('[MVA] gUM shim returning avatar stream', { size, tracks: tracks.length });
      return new MediaStream(tracks);
    } catch (e) {
      console.error('[MVA] gUM shim error — passthrough', e);
      return original.call(this, constraints);
    }
  }

  Object.defineProperty(proto, 'getUserMedia', {
    value: shimmedGetUserMedia,
    writable: true,
    configurable: true,
  });
  console.debug('[MVA] getUserMedia shim installed');
}
