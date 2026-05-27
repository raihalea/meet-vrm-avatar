# 実装上の判断記録 (DECISIONS)

仕様書 ([docs/spec.md](spec.md)) に明記されていない、または
若干の差異がある実装判断をここに記録する。

---

## D1. アセットの配置

- **spec の想定**: `public/assets/avatars/default.vrm` を同梱。
- **実配置**: `assets/avatar.vrm`（リポジトリ直下）を同梱。
- **判断**: 既にリポジトリに置かれている `assets/avatar.vrm` を正とし、
  `build.mjs` で `dist/assets/avatars/default.vrm` に **コピー（リネーム）**
  する方式に統一した。`isolated-world/resources.ts` 側は
  `dist/assets/avatars/default.vrm` を参照するため、ランタイムからは
  spec と同じ相対パス (`assets/avatars/default.vrm`) で見える。
- **理由**: spec の意図（同梱 VRM をデフォルト名で参照）を保ちながら、
  既存のリポジトリ構成を壊さない。

## D2. MediaPipe アセットの取得元

- `face_landmarker.task` (float16) は
  `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task`
  から取得し `assets/face_landmarker.task` に置く。
- wasm 一式は `node_modules/@mediapipe/tasks-vision/wasm/` を `build.mjs`
  で `dist/assets/mediapipe/wasm/` へコピー。
- **理由**: spec §9 で明記された手順に従う。再現性を確保するためモデルは
  リポジトリにもコミット（約 3.7MB）。

## D3. ビルドツール選定

- spec §9 通り **esbuild + 単一バンドル + 動的 import 禁止** を採用。
- `build.mjs` で 4 つのエントリ（main-world / isolated-world / background /
  popup）をそれぞれ独立にバンドルし、`splitting: false` を強制。
- service worker のみ `format: 'esm'`（manifest V3 で
  `"type": "module"` 指定があるため）、他は `format: 'iife'`。
- **理由**: CSP 上で動的 import チャンクの web_accessible_resources 読み込みは
  予測困難（spec §9 参照）。

## D4. background service worker の役割

- spec §5.3 で「設定の保存・通知」を担うとされているが、`chrome.storage` は
  content script からも直接読み書きできるため、保存は content script に直接
  行わせている。
- service worker は **設定変更を Meet タブへ broadcast**（M5 即時切替の
  足がかり）と、`popup` からの `GET_SETTINGS` 応答のみを担当。
- **理由**: 経路を一本化（chrome.storage.onChanged）した方が ISOLATED world
  側の購読ロジックが単純。

## D5. ブレンドシェイプ配列の並び

- `shared/protocol.ts` で `BLENDSHAPE_NAMES` 配列を定義（spec §6 で指示）。
- 順序は ARKit / MediaPipe FaceLandmarker の慣習的順序（`_neutral` を index 0）。
- ISOLATED 側 `tracker.ts` の `packResult` でカテゴリ名 → index で正しい
  位置に詰める（MediaPipe 出力順への依存を排除）。

## D6. 頭部回転の符号

- MediaPipe の `facialTransformationMatrixes` から `THREE.Euler` を抽出すると
  座標系が VRM とずれるため、`vrm-renderer.ts` で X/Y を符号反転し、
  ±35° にクランプしてからスムージングをかけて適用。
- **理由**: spec §8 の指針（過回転防止クランプ + smoothing）に従う。
  正確な座標変換は VRM の向きやカメラ向きで変わるため、まずは
  「右を向いたら右を向く」直感的なマッピングを最小限の符号調整で実現。

## D7. 即時 ON/OFF 切替の実装 (M5)

- `VrmRenderer` に `setMode('avatar' | 'passthrough' | 'idle')` を追加。
- パススルー時は MAIN world で `origGUM` を別途呼んで実カメラを取得し、
  `<video>` から canvas へ 2D drawImage で描画。WebGL コンテキストと
  2D コンテキストは同一 canvas に併存できないため、モード切替時に
  WebGLRenderer は dispose する。
- captureStream のトラックは canvas を使い回しているため切替後も継続有効。
- **既知の制限**:
  - 通話中のカメラリソース競合: ISOLATED の実カメラ取得を `STOP` 後に
    MAIN がパススルー用のカメラを取り直すため、OS によっては一瞬の
    競合が起き得る。実機検証で問題があれば軽い遅延または共有方式に
    改善する余地あり。
  - 初回 `getUserMedia` 呼び出し前の切替は反映されない（次回 gUM から
    反映）。

## D8. OffscreenCanvas + Worker への移譲（M5 の残課題）

- spec の M5 で示唆される `OffscreenCanvas` + Worker への描画オフロードは
  本リリースでは **未実装**。`VrmRenderer` のインタフェースをモード切替
  対応に拡張した時点でメインスレッド前提のままにしている。
- **理由**: WebGL コンテキストの worker 移管に伴い VRMLoader / GLTFLoader の
  動作確認が広範囲に必要で、リスクが大きいため。導入する場合は
  `vrm-renderer.ts` をワーカー化し、MAIN は `canvas.transferControlToOffscreen()`
  を渡す形になる（既存の captureStream は元の canvas で継続可）。

## D9. スムージング既定値

- `DEFAULT_SETTINGS.smoothing = 0.4`（指数移動平均の保持率）。
- popup スライダは 0〜0.9 で 0.05 ステップ。1.0 にすると更新が止まるため
  上限を 0.9 にクランプ。

## D10. ポート再受信時の挙動

- MAIN world の `index.ts` は `window.postMessage` で複数回 PORT を受け取った
  場合、古いポートを `close()` してから新ポートを採用する。
- **理由**: Meet 側の `<iframe>` 再生成や ISOLATED 側の再注入で複数回
  ハンドシェイクが発生した際に最新のチャネルを正とする。

## D11. アバター候補のリスト化

- popup の `<select>` には `default` のみ。複数アバターを同梱した場合の
  リスト供給は service worker から `GET_AVATARS` 取得に拡張可能だが、
  v1 では未実装。
