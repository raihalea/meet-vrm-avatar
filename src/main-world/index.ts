// MAIN world エントリ: document_start で gUM をシムへ差し替え、
// ISOLATED からのポート受け取り後に VRM レンダラを初期化する (spec §5.1.1)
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

// INIT(VRMバッファ受領)完了を待つ Promise
let resolveReady: () => void;
let rejectReady: (e: unknown) => void;
const ready = new Promise<void>((res, rej) => {
  resolveReady = res;
  rejectReady = rej;
});

// === gUM シム設置 (オーバーライドは即座に行う) ===
installGetUserMediaShim({
  ready,
  isEnabled: () => settings.enabled,
  getRenderer: () => renderer,
  origGUM,
  notifyStart: (size) => {
    if (!isoPort) return;
    const msg: MainToIso = { type: 'START', constraints: size };
    isoPort.postMessage(msg);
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
      renderer.pushTracking({
        blendshapes: msg.blendshapes,
        headMatrix: msg.headMatrix,
        ts: msg.ts,
      });
      break;
    case 'SETTINGS':
      settings = msg.settings;
      renderer.setSmoothing(settings.smoothing);
      console.debug('[MVA/main] settings updated', settings);
      break;
    case 'ERROR':
      console.error('[MVA/main] ISOLATED error:', msg.message);
      break;
    default:
      // 想定外
      console.debug('[MVA/main] unknown port message', msg);
  }
}

async function handleInit(vrmBuffer: ArrayBuffer, initialSettings: Settings): Promise<void> {
  settings = initialSettings;
  renderer.setSmoothing(settings.smoothing);
  await renderer.loadVrm(vrmBuffer);
  console.debug('[MVA/main] VRM loaded, ready resolved');
  resolveReady();
}
