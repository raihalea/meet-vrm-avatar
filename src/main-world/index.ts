// MAIN world エントリ: document_start で gUM をシムへ差し替え、
// ISOLATED からのポート受け取り後に VRM レンダラを初期化する (spec §5.1.1)
// M5: 通話中の即時 ON/OFF 切替に対応 (アバター / 実カメラ パススルー)
import { MVA, type IsoToMain, type MainToIso, type PortHandshake } from '../shared/protocol.js';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings.js';
import { VrmRenderer } from './vrm-renderer.js';
import { installGetUserMediaShim } from './gum-shim.js';

console.debug('[MVA/main] content script loaded at', performance.now().toFixed(0));

// === オーバーライド前に origGUM 参照を退避 ===
const origGUM = MediaDevices.prototype.getUserMedia as (
  this: MediaDevices,
  constraints?: MediaStreamConstraints,
) => Promise<MediaStream>;

// === 状態 ===
let settings: Settings = { ...DEFAULT_SETTINGS };
let isoPort: MessagePort | null = null;
const renderer = new VrmRenderer();

// パススルー時に実カメラ映像を保持
let passthroughStream: MediaStream | null = null;
let passthroughVideoEl: HTMLVideoElement | null = null;

// デバッグ: TRACK 受信数 (最初の数回だけログを出す)
let trackCount = 0;

// INIT(VRMバッファ受領)完了を待つ Promise
let resolveReady: () => void;
let rejectReady: (e: unknown) => void;
const ready = new Promise<void>((res, rej) => {
  resolveReady = res;
  rejectReady = rej;
});

// === gUM シム設置 ===
installGetUserMediaShim({
  ready,
  isEnabled: () => settings.enabled,
  getRenderer: () => renderer,
  origGUM,
  notifyStart: (size) => {
    // gUM シムが呼ばれたとき = アバターストリームを返すとき
    renderer.setMode('avatar');
    if (isoPort) {
      const msg: MainToIso = { type: 'START', constraints: size };
      isoPort.postMessage(msg);
    }
  },
  notifyStop: () => {
    if (!isoPort) return;
    const msg: MainToIso = { type: 'STOP' };
    isoPort.postMessage(msg);
  },
});

// === ISOLATED からのポート受け渡しを待つ ===
window.addEventListener('message', (ev: MessageEvent) => {
  const data = ev.data as PortHandshake | undefined;
  if (!data || typeof data !== 'object') return;
  if (data.kind !== MVA || data.type !== 'PORT') return;
  if (ev.origin !== location.origin) return;

  const port = ev.ports?.[0];
  if (!port) {
    console.warn('[MVA/main] PORT message had no MessagePort');
    return;
  }
  if (isoPort) {
    console.debug('[MVA/main] new port received, replacing previous');
    try {
      isoPort.close();
    } catch {
      // 無視
    }
  }
  isoPort = port;
  port.onmessage = onPortMessage;
  port.start?.();
  console.debug('[MVA/main] port established with ISOLATED');
});

function onPortMessage(ev: MessageEvent<IsoToMain>): void {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'INIT':
      handleInit(msg.vrmBuffer, msg.settings).catch((e) => {
        console.error('[MVA/main] INIT failed', e);
        rejectReady(e);
      });
      break;
    case 'TRACK':
      trackCount++;
      if (trackCount <= 3 || trackCount % 300 === 0) {
        const bs = msg.blendshapes;
        const top = [...bs]
          .map((v, i) => ({ v, i }))
          .sort((a, b) => b.v - a.v)
          .slice(0, 3)
          .map(({ v, i }) => `${i}:${v.toFixed(2)}`)
          .join(' ');
        console.debug(
          `[MVA/main] TRACK #${trackCount} (top: ${top}) poseLen=${msg.pose.length}`,
        );
      }
      renderer.pushTracking({
        blendshapes: msg.blendshapes,
        headMatrix: msg.headMatrix,
        pose: msg.pose,
        ts: msg.ts,
      });
      break;
    case 'SETTINGS':
      handleSettingsChange(msg.settings);
      break;
    case 'ERROR':
      console.error('[MVA/main] ISOLATED error:', msg.message);
      break;
    default:
      console.debug('[MVA/main] unknown port message', msg);
  }
}

async function handleInit(vrmBuffer: ArrayBuffer, initialSettings: Settings): Promise<void> {
  settings = initialSettings;
  renderer.setSmoothing(settings.smoothing);
  renderer.setBackground(settings.backgroundColor, settings.backgroundImage);
  await renderer.loadVrm(vrmBuffer);
  console.debug('[MVA/main] VRM loaded, ready resolved');
  resolveReady();
}

function handleSettingsChange(next: Settings): void {
  const prevEnabled = settings.enabled;
  const prevBgColor = settings.backgroundColor;
  const prevBgImage = settings.backgroundImage;
  settings = next;
  renderer.setSmoothing(settings.smoothing);
  if (
    settings.backgroundColor !== prevBgColor ||
    settings.backgroundImage !== prevBgImage
  ) {
    renderer.setBackground(settings.backgroundColor, settings.backgroundImage);
  }
  console.debug('[MVA/main] settings updated', settings);

  // M5: 通話中の即時切替
  // (gUM がまだ呼ばれていない段階では size が無いので何もしない)
  const size = renderer.getSize();
  if (!size) return;

  if (prevEnabled === next.enabled) return;

  if (next.enabled) {
    // アバター ON へ復帰: パススルー解除して ISOLATED に START を投げる
    stopPassthrough();
    renderer.setMode('avatar');
    if (isoPort) {
      const msg: MainToIso = { type: 'START', constraints: size };
      isoPort.postMessage(msg);
    }
  } else {
    // OFF: ISOLATED の推論を止めて、レンダラをパススルーへ
    if (isoPort) {
      const stop: MainToIso = { type: 'STOP' };
      isoPort.postMessage(stop);
    }
    void switchToPassthrough(size.width, size.height, size.fps);
  }
}

async function switchToPassthrough(width: number, height: number, fps: number): Promise<void> {
  try {
    if (!passthroughStream) {
      passthroughStream = await origGUM.call(navigator.mediaDevices, {
        video: {
          width: { ideal: width },
          height: { ideal: height },
          frameRate: { ideal: fps },
        },
        audio: false,
      });
    }
    if (!passthroughVideoEl) {
      const v = document.createElement('video');
      v.autoplay = true;
      v.playsInline = true;
      v.muted = true;
      passthroughVideoEl = v;
    }
    passthroughVideoEl.srcObject = passthroughStream;
    await passthroughVideoEl.play().catch(() => {});
    renderer.setMode('passthrough', passthroughVideoEl);
  } catch (e) {
    console.error('[MVA/main] switchToPassthrough failed', e);
    renderer.setMode('idle');
  }
}

function stopPassthrough(): void {
  if (passthroughStream) {
    for (const t of passthroughStream.getTracks()) t.stop();
    passthroughStream = null;
  }
  if (passthroughVideoEl) {
    passthroughVideoEl.srcObject = null;
    passthroughVideoEl = null;
  }
}
