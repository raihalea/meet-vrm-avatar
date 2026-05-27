// ISOLATED world エントリ: ポート生成、リソース供給、推論ループ (spec §5.2)
import { MVA, type IsoToMain, type MainToIso, type PortHandshake } from '../shared/protocol.js';
import { loadSettings, onSettingsChanged, type Settings } from '../shared/settings.js';
import { fetchVrm } from './resources.js';
import { FaceTracker } from './tracker.js';

console.debug('[MVA/iso] content script loaded at', performance.now().toFixed(0));

const tracker = new FaceTracker();
let mainPort: MessagePort | null = null;
let settings: Settings = {
  enabled: true,
  avatarId: 'default',
  smoothing: 0.4,
};

// === MessageChannel を生成し、port2 を MAIN world に渡す ===
const channel = new MessageChannel();
mainPort = channel.port1;
channel.port1.onmessage = onMainMessage;
channel.port1.start?.();
const handshake: PortHandshake = { kind: MVA, type: 'PORT' };
window.postMessage(handshake, location.origin, [channel.port2]);
console.debug('[MVA/iso] port posted to MAIN');

// === トラッキング結果を MAIN へ送る ===
tracker.setHandler((frame) => {
  if (!mainPort) return;
  const msg: IsoToMain = {
    type: 'TRACK',
    blendshapes: frame.blendshapes,
    headMatrix: frame.headMatrix,
    pose: frame.pose,
    ts: frame.ts,
  };
  const transfer: ArrayBuffer[] = [
    frame.blendshapes.buffer as ArrayBuffer,
    frame.headMatrix.buffer as ArrayBuffer,
  ];
  if (frame.pose.byteLength > 0) transfer.push(frame.pose.buffer as ArrayBuffer);
  try {
    mainPort.postMessage(msg, transfer);
  } catch (e) {
    console.warn('[MVA/iso] TRACK post failed', e);
  }
});

// === 起動: 設定読込 → VRM 取得 → INIT 送信 ===
void (async () => {
  try {
    settings = await loadSettings();
    const vrmBuffer = await fetchVrm(settings.avatarId);
    sendInit(vrmBuffer, settings);
  } catch (e) {
    console.error('[MVA/iso] init failed', e);
    sendError(`init failed: ${stringifyError(e)}`);
  }
})();

// === 設定変更を MAIN に伝搬 ===
onSettingsChanged((next) => {
  settings = next;
  if (mainPort) {
    const msg: IsoToMain = { type: 'SETTINGS', settings: next };
    try {
      mainPort.postMessage(msg);
    } catch (e) {
      console.warn('[MVA/iso] SETTINGS post failed', e);
    }
  }
});

function sendInit(vrmBuffer: ArrayBuffer, currentSettings: Settings): void {
  if (!mainPort) return;
  const msg: IsoToMain = { type: 'INIT', vrmBuffer, settings: currentSettings };
  mainPort.postMessage(msg, [vrmBuffer]);
  console.debug('[MVA/iso] INIT sent to MAIN');
}

function sendError(message: string): void {
  if (!mainPort) return;
  const msg: IsoToMain = { type: 'ERROR', message };
  try {
    mainPort.postMessage(msg);
  } catch {
    // ポートが閉じていれば諦める
  }
}

function onMainMessage(ev: MessageEvent<MainToIso>): void {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'START':
      console.debug('[MVA/iso] START received', msg.constraints);
      void tracker.start(msg.constraints).catch((e) => {
        console.error('[MVA/iso] tracker.start failed', e);
        sendError(`tracker start failed: ${stringifyError(e)}`);
      });
      break;
    case 'STOP':
      tracker.stop();
      break;
    default:
      console.debug('[MVA/iso] unknown port message', msg);
  }
}

function stringifyError(e: unknown): string {
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
