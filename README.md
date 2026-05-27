# Meet VRM Avatar

Google Meet（Web 版）のビデオ通話で、自分のカメラ映像の代わりに
VRM 3D アバターをリアルタイムに表示する Chrome 拡張です。OBS や
仮想カメラデバイスは不要。`navigator.mediaDevices.getUserMedia` を
拡張機能のコンテンツスクリプトで差し替える方式（spec 「ルートB」）。

## 主な機能

- **顔・頭部トラッキング**: MediaPipe FaceLandmarker (52 ARKit blendshape) で
  口・まばたき・頭の向きをリアルタイム反映。
- **腕トラッキング**: MediaPipe PoseLandmarker で肩・肘・手首の 3D 位置から
  簡易 IK で VRM の腕ボーンを駆動 (鏡像合わせ・前方リフト補助付き)。
- **getUserMedia 差し替え**: MAIN world の content script で `getUserMedia` を
  シムに差し替え、`canvas.captureStream()` のビデオトラックを返す。
- **マイク音声パススルー**: 音声は実マイクを `origGUM` で取得して合成。
- **背景カスタマイズ**: ポップアップから単色 / 任意の画像（壁紙）を設定可能。
  Meet のバーチャル背景が使えない場面でアバター側で背景を作れる。
- **同梱アバター**: `assets/avatar.vrm`（`dist/assets/avatars/default.vrm`）を使用。
- **ポップアップ操作**: ON/OFF、アバター選択、スムージング、背景色、背景画像。
  通話中の即時 ON/OFF にも対応。

## 必要環境

- Chrome 111 以降（`world: "MAIN"` の宣言的 content script に必須）
- Node.js 18 以降（ビルド用）

## セットアップとビルド

```bash
npm install
npm run build       # dist/ にビルド出力
```

ビルド成果物は `dist/` に出力されます。Chrome の `chrome://extensions/` で
「デベロッパーモード」をオンにし、「パッケージ化されていない拡張機能を読み込む」で
`dist/` ディレクトリを選択してください。

### 開発時のウォッチビルド

```bash
npm run watch
```

### 型チェック

```bash
npx tsc --noEmit
```

## ディレクトリ構成

```text
narrow-v-avater/
├─ manifest.json              # Chrome 拡張 manifest (V3)
├─ build.mjs                  # esbuild ビルドスクリプト
├─ src/
│  ├─ main-world/             # MAIN world content script
│  │  ├─ index.ts             #   gUM シム設置 + ポート受信
│  │  ├─ gum-shim.ts          #   getUserMedia オーバーライド
│  │  ├─ vrm-renderer.ts      #   three-vrm レンダラ (avatar/passthrough/idle)
│  │  └─ blendshape-map.ts    #   ARKit → VRM 表情マッピング
│  ├─ isolated-world/         # ISOLATED world content script
│  │  ├─ index.ts             #   ポート生成 + 起動シーケンス
│  │  ├─ tracker.ts           #   実カメラ + Worker (MediaPipe) との橋渡し
│  │  └─ resources.ts         #   wasm/モデル/VRM の取得
│  ├─ worker/
│  │  └─ face-worker.ts       # MediaPipe Face/Pose Landmarker を動かす Worker
│  ├─ background/
│  │  └─ service-worker.ts    # 設定変更を Meet タブに broadcast
│  ├─ popup/
│  │  ├─ popup.html
│  │  └─ popup.ts             # ON/OFF, アバター, スムージング, 背景設定
│  └─ shared/
│     ├─ protocol.ts          # ワールド間メッセージ型
│     └─ settings.ts          # 設定型と storage ラッパ
└─ assets/
   ├─ avatar.vrm                  # 同梱 VRM (build 時 default.vrm へコピー)
   ├─ face_landmarker.task        # MediaPipe FaceLandmarker float16 モデル
   └─ pose_landmarker_lite.task   # MediaPipe PoseLandmarker lite モデル
```

ビルド時に以下がコピーされます:

- `assets/avatar.vrm` → `dist/assets/avatars/default.vrm`
- `assets/face_landmarker.task` → `dist/assets/mediapipe/face_landmarker.task`
- `assets/pose_landmarker_lite.task` → `dist/assets/mediapipe/pose_landmarker_lite.task`
- `node_modules/@mediapipe/tasks-vision/wasm/` → `dist/assets/mediapipe/wasm/`

`src/worker/face-worker.ts` は MediaPipe 推論用の Worker で、`dist/worker/face-worker.js`
に出力されます (CSP / Trusted Types 制約を回避するため Blob URL 経由で起動)。

## 既知の制約 (v1)

- 通話中の即時 ON/OFF 切替は実装済みですが、初回 `getUserMedia` 後の切替のみ反映。
- カスタム VRM のアップロードは未実装（spec の M4 で言及、v1 受け入れには含めない）。
- レンダリングはメインスレッド。`OffscreenCanvas` + Worker への移譲は将来課題。
- 指の動き / 手首ねじりは未追跡 (簡易 IK は肩-肘-手首の方向のみ、手のひらは固定オフセット)。
- 腕 IK は MediaPipe Pose Lite モデルベースで揺れがあるためスムージングを強めに設定。
- **髪の透過**: Meet のバーチャル背景機能が ON だとアバターの細部が誤って切り抜かれます。
  Meet 側で「視覚効果」を「効果なし」にして使う前提です。
- Meet 以外（Zoom 等）は非対応。

## 動作確認

手動検証手順は [docs/TESTING.md](docs/TESTING.md) を参照してください。
実装方針の判断記録は [docs/DECISIONS.md](docs/DECISIONS.md) にあります。
仕様の正本は [docs/spec.md](docs/spec.md) です。
