// MediaPipe ARKit ブレンドシェイプ → VRM 表情マッピング (spec §8)
import { BLENDSHAPE_INDEX } from '../shared/protocol.js';

export interface ExpressionTarget {
  setValue(name: string, value: number): boolean;
}

function get(bs: Float32Array, name: string): number {
  const idx = BLENDSHAPE_INDEX[name];
  if (idx === undefined) return 0;
  const v = bs[idx];
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * 与えられたブレンドシェイプ値を VRM の expressionManager に反映。
 * - 個別表情 (blinkLeft/Right) が無いモデルでは blink に集約
 * - 存在しない表情名は黙ってスキップ
 */
export function applyBlendshapesToVrm(bs: Float32Array, target: ExpressionTarget): void {
  const blinkL = get(bs, 'eyeBlinkLeft');
  const blinkR = get(bs, 'eyeBlinkRight');
  const blinkAvg = (blinkL + blinkR) * 0.5;

  // まず左右個別を試し、ダメなら集約版にフォールバック
  if (!target.setValue('blinkLeft', blinkL)) target.setValue('blink', blinkAvg);
  if (!target.setValue('blinkRight', blinkR)) {
    // すでに blink を上書きしているので何もしない
  }

  // 母音 (口)
  const jawOpen = get(bs, 'jawOpen');
  const pucker = get(bs, 'mouthPucker');
  const funnel = get(bs, 'mouthFunnel');
  const smileL = get(bs, 'mouthSmileLeft');
  const smileR = get(bs, 'mouthSmileRight');
  const smileAvg = (smileL + smileR) * 0.5;
  const stretchL = get(bs, 'mouthStretchLeft');
  const stretchR = get(bs, 'mouthStretchRight');

  target.setValue('aa', clamp01(jawOpen * 1.2));
  target.setValue('oh', clamp01(Math.max(pucker, funnel) * 1.2));
  target.setValue('ou', clamp01(pucker));
  target.setValue('ee', clamp01(smileAvg * 0.7 + (stretchL + stretchR) * 0.25));
  target.setValue('ih', clamp01((stretchL + stretchR) * 0.5));

  // 感情系
  target.setValue('happy', clamp01(smileAvg));
  const browDown = (get(bs, 'browDownLeft') + get(bs, 'browDownRight')) * 0.5;
  target.setValue('angry', clamp01(browDown));
  const frown = (get(bs, 'mouthFrownLeft') + get(bs, 'mouthFrownRight')) * 0.5;
  const browInnerUp = get(bs, 'browInnerUp');
  target.setValue('sad', clamp01(frown * 0.7 + browInnerUp * 0.3));
  target.setValue('surprised', clamp01(browInnerUp));

  // 視線 (頭部回転と二重適用にならないよう弱めに)
  const lookUp = (get(bs, 'eyeLookUpLeft') + get(bs, 'eyeLookUpRight')) * 0.5;
  const lookDown = (get(bs, 'eyeLookDownLeft') + get(bs, 'eyeLookDownRight')) * 0.5;
  const lookIn = (get(bs, 'eyeLookInLeft') + get(bs, 'eyeLookInRight')) * 0.5;
  const lookOut = (get(bs, 'eyeLookOutLeft') + get(bs, 'eyeLookOutRight')) * 0.5;
  target.setValue('lookUp', clamp01(lookUp));
  target.setValue('lookDown', clamp01(lookDown));
  // VRM の lookLeft/Right はアバター視点 (= ユーザーから見た反対)。
  // MediaPipe は in/out で表現するため簡易マッピング。
  target.setValue('lookLeft', clamp01(lookOut));
  target.setValue('lookRight', clamp01(lookIn));
}
