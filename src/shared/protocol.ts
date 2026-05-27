// ワールド間メッセージ型定義 (spec §6)
import type { Settings } from './settings.js';

export const MVA = '__MVA_v1__';

/** window.postMessage によるポート受け渡し (1回のみ) */
export interface PortHandshake {
  kind: typeof MVA;
  type: 'PORT';
}

/** ISOLATED → MAIN (private MessagePort 経由) */
export type IsoToMain =
  | { type: 'INIT'; vrmBuffer: ArrayBuffer; settings: Settings }
  | { type: 'TRACK'; blendshapes: Float32Array; headMatrix: Float32Array; ts: number }
  | { type: 'SETTINGS'; settings: Settings }
  | { type: 'ERROR'; message: string };

/** MAIN → ISOLATED (private MessagePort 経由) */
export type MainToIso =
  | { type: 'START'; constraints: { width: number; height: number; fps: number } }
  | { type: 'STOP' };

/** VRM Expression 名のキー (blendshape-map で参照される固定順) */
export const BLENDSHAPE_NAMES = [
  '_neutral',
  'browDownLeft',
  'browDownRight',
  'browInnerUp',
  'browOuterUpLeft',
  'browOuterUpRight',
  'cheekPuff',
  'cheekSquintLeft',
  'cheekSquintRight',
  'eyeBlinkLeft',
  'eyeBlinkRight',
  'eyeLookDownLeft',
  'eyeLookDownRight',
  'eyeLookInLeft',
  'eyeLookInRight',
  'eyeLookOutLeft',
  'eyeLookOutRight',
  'eyeLookUpLeft',
  'eyeLookUpRight',
  'eyeSquintLeft',
  'eyeSquintRight',
  'eyeWideLeft',
  'eyeWideRight',
  'jawForward',
  'jawLeft',
  'jawOpen',
  'jawRight',
  'mouthClose',
  'mouthDimpleLeft',
  'mouthDimpleRight',
  'mouthFrownLeft',
  'mouthFrownRight',
  'mouthFunnel',
  'mouthLeft',
  'mouthLowerDownLeft',
  'mouthLowerDownRight',
  'mouthPressLeft',
  'mouthPressRight',
  'mouthPucker',
  'mouthRight',
  'mouthRollLower',
  'mouthRollUpper',
  'mouthShrugLower',
  'mouthShrugUpper',
  'mouthSmileLeft',
  'mouthSmileRight',
  'mouthStretchLeft',
  'mouthStretchRight',
  'mouthUpperUpLeft',
  'mouthUpperUpRight',
  'noseSneerLeft',
  'noseSneerRight',
  'tongueOut',
] as const;

export type BlendshapeName = (typeof BLENDSHAPE_NAMES)[number];

/** 名前 → index lookup */
export const BLENDSHAPE_INDEX: Readonly<Record<string, number>> = (() => {
  const m: Record<string, number> = {};
  BLENDSHAPE_NAMES.forEach((name, i) => {
    m[name] = i;
  });
  return m;
})();
