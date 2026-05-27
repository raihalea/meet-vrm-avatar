// 拡張同梱の wasm / モデル / VRM を取得 (ISOLATED world から fetch)
// ページ CSP の対象外 (spec §2.1)

export function assetUrl(relativePath: string): string {
  return chrome.runtime.getURL(`assets/${relativePath}`);
}

export const RESOURCE_PATHS = {
  wasmRoot: 'mediapipe/wasm',
  faceLandmarker: 'mediapipe/face_landmarker.task',
  poseLandmarker: 'mediapipe/pose_landmarker_lite.task',
  defaultVrm: 'avatars/default.vrm',
} as const;

export async function fetchArrayBuffer(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url} -> ${res.status}`);
  return await res.arrayBuffer();
}

export async function fetchVrm(avatarId: string): Promise<ArrayBuffer> {
  const rel = avatarId === 'default' ? RESOURCE_PATHS.defaultVrm : `avatars/${avatarId}.vrm`;
  return fetchArrayBuffer(assetUrl(rel));
}
