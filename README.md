# Meet VRM Avatar

Google Meet（Web 版）のビデオ通話で、自分のカメラ映像の代わりに
VRM 3D アバターをリアルタイムに表示する Chrome 拡張です。OBS や
仮想カメラデバイスは不要。`navigator.mediaDevices.getUserMedia` を
拡張機能のコンテンツスクリプトで差し替える方式（spec 「ルートB」）。

## 主な機能

- **顔・頭部トラッキング**: MediaPipe FaceLandmarker (52 ARKit blendshape) で
  口・まばたき・頭の向きをリアルタイム反映。
- **getUserMedia 差し替え**: MAIN world の content script で `getUserMedia` を
  シムに差し替え、`canvas.captureStream()` のビデオトラックを返す。
- **マイク音声パススルー**: 音声は実マイクを `origGUM` で取得して合成。
- **同梱アバター**: `assets/avatar.vrm`（`dist/assets/avatars/default.vrm`）を使用。
- **ポップアップ操作**: ON/OFF、アバター選択（v1 は default のみ）、
  スムージング調整。通話中の即時 ON/OFF にも対応（M5）。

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

```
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
│  │  ├─ tracker.ts           #   実カメラ + FaceLandmarker 推論ループ
│  │  └─ resources.ts         #   wasm/モデル/VRM の取得
│  ├─ background/
│  │  └─ service-worker.ts    # 設定変更を Meet タブに broadcast
│  ├─ popup/
│  │  ├─ popup.html
│  │  └─ popup.ts             # ON/OFF, アバター, スムージング
│  └─ shared/
│     ├─ protocol.ts          # ワールド間メッセージ型
│     └─ settings.ts          # 設定型と storage ラッパ
└─ assets/
   ├─ avatar.vrm              # 同梱 VRM (build 時 default.vrm へコピー)
   └─ face_landmarker.task    # MediaPipe FaceLandmarker float16 モデル
```

ビルド時に以下がコピーされます:
- `assets/avatar.vrm` → `dist/assets/avatars/default.vrm`
- `assets/face_landmarker.task` → `dist/assets/mediapipe/face_landmarker.task`
- `node_modules/@mediapipe/tasks-vision/wasm/` → `dist/assets/mediapipe/wasm/`

## 既知の制約 (v1)

- 通話中の即時 ON/OFF 切替は実装済みですが、初回 `getUserMedia` 後の切替のみ反映。
- カスタム VRM のアップロードは未実装（spec の M4 で言及、v1 受け入れには含めない）。
- レンダリングはメインスレッド。`OffscreenCanvas` + Worker への移譲は将来課題。
- Meet 以外（Zoom 等）は非対応。

## 動作確認

手動検証手順は [docs/TESTING.md](docs/TESTING.md) を参照してください。
実装方針の判断記録は [docs/DECISIONS.md](docs/DECISIONS.md) にあります。
仕様の正本は [docs/spec.md](docs/spec.md) です。
