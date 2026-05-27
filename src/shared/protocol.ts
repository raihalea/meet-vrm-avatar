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
  | {
      type: 'TRACK';
      blendshapes: Float32Array;
      headMatrix: Float32Array;
      /**
       * pose landmark (任意): MediaPipe PoseLandmarker の主要関節を
       * Float32Array(N*3) (x,y,z 連続) で詰めたもの。順序は POSE_INDEX 参照。
       * 検出できなかったフレームでは長さ 0 を送る。
       */
      pose: Float32Array;
      ts: number;
    }
  | { type: 'SETTINGS'; settings: Settings }
  | { type: 'ERROR'; message: string };

/**
 * pose Float32Array に詰める関節のインデックス順序。
 * MediaPipe PoseLandmarker の 33 ランドマークから上半身の主要点だけ抽出する。
 * (記録順 = この配列の順)
 */
export const POSE_KEYS = [
  'leftShoulder', // 11
  'rightShoulder', // 12
  'leftElbow', // 13
  'rightElbow', // 14
  'leftWrist', // 15
  'rightWrist', // 16
  'leftPinky', // 17 — 手のひら向き推定用
  'rightPinky', // 18
  'leftIndex', // 19
  'rightIndex', // 20
] as const;

/** MediaPipe PoseLandmarker の 33 ランドマークでの index */
export const POSE_SOURCE_INDEX: Record<(typeof POSE_KEYS)[number], number> = {
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
  leftPinky: 17,
  rightPinky: 18,
  leftIndex: 19,
  rightIndex: 20,
};

export type PoseKey = (typeof POSE_KEYS)[number];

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
