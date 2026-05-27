# 仕様書: Google Meet VRM アバター拡張機能（ルートB）

> Chrome 拡張機能（Manifest V3）で `getUserMedia` を差し替え、Google Meet 上で
> 自分の顔を VRM アバターに反映させる。OBS・仮想カメラデバイスは使わない。

この仕様書は Claude Code が実装作業を行うための設計ドキュメントである。
**「なぜこの構成か」のセクションを必ず読んでから実装すること。** ここを誤解すると
CSP で詰まり、全体をやり直すことになる。

---

## 1. 目的とスコープ

### 1.1 目的

Google Meet（Web版、`https://meet.google.com/*`）のビデオ通話で、ユーザーの実カメラ映像の
代わりに、ユーザーの表情・頭の動きをリアルタイムに反映した VRM 3D アバターの映像を
相手に送信する。マイク音声は実マイクをそのまま通す。

### 1.2 ゴール（v1 で達成すること）

- Meet の通話で、他参加者の画面にアバターが表示される
- 口・まばたき・頭の向きがリアルタイム追従する
- 音声は実マイクのパススルー（Meet のミュートボタンも正常動作）
- ポップアップで ON / OFF を切り替えられる
- 同梱の VRM から選択できる

### 1.3 非ゴール（v1 では実装しない / 後続）

- Zoom など Meet 以外への対応（本拡張は Meet 専用）
- 全身・指トラッキング（顔と頭のみ）
- カスタム VRM のアップロード（M4 で追加、v1 受け入れには含めない）
- 背景・ライティングのカスタマイズ

### 1.4 想定環境

- Chrome 111 以降（`world: "MAIN"` の宣言的 content script に必須）
- 開発・検証は macOS を主とする
- ユーザーは MediaPipe FaceLandmarker と `@pixiv/three-vrm` の利用経験あり

---

## 2. なぜこの構成か（最重要・実装前に必読）

### 2.1 解決すべき制約

1. **`getUserMedia` のオーバーライドは MAIN world でしか効かない。**
   Meet の JS が呼ぶ `navigator.mediaDevices.getUserMedia` は、ページ（MAIN world）の
   `navigator` 上に存在する。content script のデフォルト（ISOLATED world）で上書きしても
   別オブジェクトなので Meet には影響しない。

2. **MediaPipe の wasm/モデルや VRM ファイルの取得は ISOLATED world で行うべき。**
   Google Meet の CSP は厳しい。MAIN world からの `fetch()` はページ origin 扱いで
   ページの CSP（`connect-src` 等）の制約を受け、`chrome-extension://` リソースの取得が
   ブロックされうる。一方、**content script（ISOLATED world）からの自拡張リソースの
   取得・実行はページ CSP の対象外**。よって重い読み込みは ISOLATED 側で行う。

3. **`<script src="chrome-extension://...">` のページ注入は使えない。**
   注入された `<script>` はページスクリプト扱いで、Meet の `script-src` にブロックされる。
   MAIN world への注入は **manifest の宣言的 `world: "MAIN"` content script でのみ**
   行う（これは content script なのでページ CSP の対象外）。

### 2.2 採用アーキテクチャ

役割を 2 つの content script ワールドに分割する。

```
┌─────────────────────── meet.google.com タブ ───────────────────────┐
│                                                                    │
│  ISOLATED world content script  ──┐                                │
│   ・chrome.* 利用可                │  MessageChannel (private port)  │
│   ・実カメラを取得（自分のgUMは     │  ※ window.postMessage で       │
│     未オーバーライド）             │     port を 1 回だけ受け渡し    │
│   ・MediaPipe FaceLandmarker 推論   │                                │
│   ・VRM/wasm/モデルを fetch         ▼                                │
│   ・トラッキング結果を送信      MAIN world content script           │
│                                  ・document_start で gUM を上書き    │
│                                  ・three-vrm で VRM を canvas 描画   │
│                                  ・canvas.captureStream() を         │
│                                    Meet に返す                       │
│                                  ・実マイク音声を origGUM で取得し合成 │
└────────────────────────────────────────────────────────────────────┘
```

データの流れ:

1. ISOLATED が実カメラを開く → MediaPipe で推論 → ブレンドシェイプ＋頭部行列を
   MAIN へ 30fps で送信。VRM のバイト列は起動時に 1 回だけ MAIN へ転送。
2. MAIN は受け取ったトラッキング値で three-vrm シーンを描画し続ける。
3. Meet が `getUserMedia` を呼ぶと、MAIN のシムが canvas の `captureStream()` の
   ビデオトラック＋実マイクのオーディオトラックを合成して返す。

この分割により、**captureStream のトラックが Meet と同じ MAIN world で生成される**ため、
ワールド間のトラック転送という不安定な処理を一切避けられる。

### 2.3 重要な前提（実装時の落とし穴）

- ISOLATED world の `navigator.mediaDevices.getUserMedia` は **オーバーライドされていない**
  ので、実カメラ取得に普通に使える。MAIN 側のシムと混同しないこと。
- カメラ権限は origin（`meet.google.com`）に紐づく。Meet が既に権限取得済みなので、
  ISOLATED からの実カメラ取得で追加プロンプトは出ない。
- MAIN 側はオーバーライド前に `const origGUM = MediaDevices.prototype.getUserMedia`
  への参照を必ず保持する（マイク取得・パススルーに使う）。
- content script の **コード自体**はバンドルして各ワールドの content script ファイルに
  同梱するので CSP 非対象。動的 `import()` は CSP 問題を招くため使わない（§9 参照）。

---

## 3. ディレクトリ構成

```
meet-vrm-avatar/
├─ manifest.json
├─ package.json
├─ build.mjs                      # esbuild ビルドスクリプト
├─ tsconfig.json
├─ src/
│  ├─ main-world/
│  │  ├─ index.ts                 # エントリ: シム設置 + ポート受信
│  │  ├─ gum-shim.ts              # getUserMedia オーバーライド
│  │  ├─ vrm-renderer.ts          # three-vrm シーン・描画ループ・canvas
│  │  └─ blendshape-map.ts        # MediaPipe → VRM 表情マッピング
│  ├─ isolated-world/
│  │  ├─ index.ts                 # エントリ: ポート生成 + リソース供給
│  │  ├─ tracker.ts               # 実カメラ + FaceLandmarker 推論ループ
│  │  └─ resources.ts             # wasm/モデル/VRM の取得
│  ├─ background/
│  │  └─ service-worker.ts        # 設定の保存、カスタムVRM(M4)
│  ├─ popup/
│  │  ├─ popup.html
│  │  └─ popup.ts                 # ON/OFF、アバター選択
│  └─ shared/
│     ├─ protocol.ts              # ワールド間メッセージ型定義
│     └─ settings.ts              # 設定の型・デフォルト・storage ラッパ
└─ public/
   └─ assets/
      ├─ avatars/
      │  └─ default.vrm           # 同梱アバター
      └─ mediapipe/
         ├─ wasm/                 # @mediapipe/tasks-vision の wasm 一式をコピー
         └─ face_landmarker.task  # FaceLandmarker モデル（約 3.7MB）
```

---

## 4. manifest.json

```json
{
  "manifest_version": 3,
  "name": "Meet VRM Avatar",
  "version": "0.1.0",
  "minimum_chrome_version": "111",
  "permissions": ["storage", "unlimitedStorage"],
  "host_permissions": ["https://meet.google.com/*"],
  "background": {
    "service_worker": "background/service-worker.js",
    "type": "module"
  },
  "action": { "default_popup": "popup/popup.html" },
  "content_scripts": [
    {
      "matches": ["https://meet.google.com/*"],
      "js": ["main-world/index.js"],
      "run_at": "document_start",
      "world": "MAIN",
      "all_frames": true
    },
    {
      "matches": ["https://meet.google.com/*"],
      "js": ["isolated-world/index.js"],
      "run_at": "document_start",
      "world": "ISOLATED",
      "all_frames": true
    }
  ],
  "web_accessible_resources": [
    {
      "resources": ["assets/*"],
      "matches": ["https://meet.google.com/*"]
    }
  ],
  "content_security_policy": {
    "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"
  }
}
```

注意点:
- `world: "MAIN"` は **必須**（§2.1 の理由）。CRXJS 等を使わず esbuild でビルドする
  場合、`manifest.json` を手書きしてビルド出力に対応するパスを書く。
- `all_frames: true`: Meet がメディア処理を iframe で行う場合に備える。
- `assets/*` を `web_accessible_resources` に入れ、ISOLATED から
  `chrome.runtime.getURL('assets/...')` で参照する。
- `'wasm-unsafe-eval'` は MediaPipe の wasm 実行のため。

---

## 5. コンポーネント詳細

### 5.1 MAIN world content script

**責務:** `getUserMedia` のオーバーライド、VRM の描画、Meet への映像供給。

#### 5.1.1 `index.ts`

- `document_start` で即座に実行される。最初にやること:
  1. `origGUM = MediaDevices.prototype.getUserMedia` を保持。
  2. `MediaDevices.prototype.getUserMedia` をシム（§5.1.2）に差し替え。
  3. ISOLATED からの `window.postMessage`（ポート受け渡し、§7.1）を待ち受け、
     受信した `MessagePort` を保持。以降の通信はこのポート経由。
- `INIT` メッセージ受信で VRM バッファと設定を受け取り、`VrmRenderer` を準備。
- `TRACK` メッセージ受信で最新トラッキング値を保持（描画ループが参照）。

#### 5.1.2 `gum-shim.ts` — getUserMedia オーバーライド

擬似コード:

```ts
async function shimmedGetUserMedia(this: MediaDevices, constraints?: MediaStreamConstraints) {
  // 映像要求がない / 無効化中 → 完全パススルー
  if (!constraints?.video || !settings.enabled) {
    return origGUM.call(this, constraints);
  }

  await ready;  // ポート確立 + INIT 完了を待つ Promise

  const size = pickSize(constraints.video); // 既定 1280x720 / 30fps
  renderer.ensureStarted(size);             // canvas 確保・描画ループ開始
  isoPort.postMessage({ type: 'START', constraints: size }); // ISOLATEDへ通知

  const tracks: MediaStreamTrack[] = [
    renderer.canvas.captureStream(size.fps).getVideoTracks()[0],
  ];

  // 音声要求があれば実マイクを origGUM で取得して合成
  if (constraints.audio) {
    const audio = await origGUM.call(this, { audio: constraints.audio });
    tracks.push(...audio.getAudioTracks());
  }
  return new MediaStream(tracks);
}
```

要件:
- `pickSize()`: `constraints.video` の `width/height/frameRate`（`ideal`/`exact`/数値）を
  読み、解像度を決める。指定がなければ 1280x720 / 30fps。
- Meet は通話中に複数回 `getUserMedia` を呼ぶ（プレビュー画面、参加時、デバイス変更時）。
  そのたびに新しい `MediaStream` を返してよい。canvas は使い回す（1 canvas から複数の
  `captureStream` トラックを取得可）。
- `deviceId` 指定は無視してよい（常にアバターに置き換える）。
- 返すビデオトラックの `getSettings()` が妥当な `width/height/frameRate` を返すこと
  （captureStream のトラックは自動でこれを満たす）。
- `settings.enabled === false` の切り替えは v1 では **次回 `getUserMedia` 呼び出しから**
  反映でよい（通話中の即時切替は M5）。この制限は README に明記する。

#### 5.1.3 `vrm-renderer.ts`

- `three` + `@pixiv/three-vrm` で、画面外 `<canvas>`（DOM 非追加でも `captureStream` 可）に
  VRM をレンダリングする。
- シーン構成: 単純な正面カメラ、上半身が収まる画角、無地またはアルファ背景。
  Meet は透過を扱わないので背景は単色（設定可能にしてよいが v1 は固定色）。
- `ensureStarted(size)`: canvas サイズ設定、`WebGLRenderer` 初期化、`requestAnimationFrame`
  ループ開始。`size.fps` に合わせてフレーム制御。
- 描画ループ毎フレーム:
  - 最新 `TRACK` 値（ブレンドシェイプ + 頭部行列）を取得。
  - `blendshape-map.ts` で VRM の `expressionManager` に表情値を反映。
  - 頭部行列から head/neck ボーンの回転を反映（§6）。
  - `vrm.update(delta)` → `renderer.render(scene, camera)`。
  - スムージング（`settings.smoothing`、線形補間）を適用してジッタを抑える。
- `INIT` で受け取った `ArrayBuffer` から VRM をロードする際は `GLTFLoader.parse()` を
  使い **fetch を発生させない**（CSP 回避。バイト列は ISOLATED 経由で受領済み）。

### 5.2 ISOLATED world content script

**責務:** リソース供給、実カメラ取得、MediaPipe 推論、トラッキング結果の送信。

#### 5.2.1 `index.ts`

- `document_start` で実行。最初に `MessageChannel` を生成し、`port2` を
  `window.postMessage({ kind: MVA, type: 'PORT' }, location.origin, [port2])` で
  MAIN world へ渡す。`port1` を自分が保持。
- `chrome.storage` から設定を読み、`Tracker` を構築。
- ポート経由で `START` を受けたら実カメラ＋推論を開始、`STOP` で停止。
- 起動時に `INIT`（VRM バッファ + 設定）を MAIN へ送る。VRM バッファは
  `postMessage(msg, [vrmBuffer])` で **transfer** する。

#### 5.2.2 `resources.ts`

- `chrome.runtime.getURL('assets/...')` でリソース URL を解決し、ISOLATED world から
  `fetch()` する（ページ CSP 非対象）。
- 取得対象: MediaPipe wasm fileset のパス、`face_landmarker.task`、選択中の `.vrm`。

#### 5.2.3 `tracker.ts`

- 実カメラ取得: `navigator.mediaDevices.getUserMedia({ video: { width, height } })`
  （ISOLATED world なのでオーバーライドされていない）。`<video>` 要素に流す。
- MediaPipe `FaceLandmarker` を以下の設定で構築:
  - `runningMode: 'VIDEO'`
  - `numFaces: 1`
  - `outputFaceBlendshapes: true`
  - `outputFacialTransformationMatrixes: true`
  - `delegate: 'GPU'`（CPU 負荷を抑える）
- 推論ループ: `video.requestVideoFrameCallback`（なければ `requestAnimationFrame`）で
  `faceLandmarker.detectForVideo(video, timestampMs)` を呼ぶ。
- 結果を固定順の `Float32Array(52)`（ブレンドシェイプ）と `Float32Array(16)`（頭部の
  4x4 変換行列、`facialTransformationMatrixes[0].data`）に詰め、ポート経由で MAIN へ
  `postMessage(msg, [blendshapes.buffer, headMatrix.buffer])` で transfer 送信する。
  - **注意:** ブレンドシェイプは MediaPipe のカテゴリ配列順に依存せず、
    `shared/protocol.ts` に定義した固定名リスト順に並べ替えてから送ること。

### 5.3 background service worker

- `chrome.storage.local` を介した設定の読み書きの仲介。
- 設定変更時に Meet タブの ISOLATED content script へ `chrome.tabs.sendMessage` で通知。
- M4: カスタム VRM の保存（拡張 origin の IndexedDB に格納し、要求時に ArrayBuffer を
  ISOLATED へ送る）。v1 では未実装でよい。

### 5.4 popup

- `popup.html` + `popup.ts`。最小限の UI:
  - アバター ON / OFF トグル。
  - 同梱アバターの選択（v1 は `default.vrm` のみでも可）。
  - 任意: スムージング強度スライダ。
- 変更は `chrome.storage.local` に保存 → service worker 経由で content script に伝播。
- UI は簡素でよい。凝ったデザインは不要。

---

## 6. ワールド間メッセージプロトコル（`shared/protocol.ts`）

```ts
export const MVA = '__MVA_v1__';

/** window.postMessage によるポート受け渡し（1回のみ） */
export interface PortHandshake { kind: typeof MVA; type: 'PORT'; }

/** ISOLATED → MAIN（private MessagePort 経由） */
export type IsoToMain =
  | { type: 'INIT'; vrmBuffer: ArrayBuffer; settings: Settings }      // vrmBuffer は transfer
  | { type: 'TRACK'; blendshapes: Float32Array; headMatrix: Float32Array; ts: number }
  | { type: 'SETTINGS'; settings: Settings }
  | { type: 'ERROR'; message: string };

/** MAIN → ISOLATED（private MessagePort 経由） */
export type MainToIso =
  | { type: 'START'; constraints: { width: number; height: number; fps: number } }
  | { type: 'STOP' };

export interface Settings {
  enabled: boolean;
  avatarId: string;     // 'default' など
  smoothing: number;    // 0.0–1.0
}
```

設計上の注意:
- ポート受け渡しの `window.postMessage` は Meet からも観測可能なので、`kind: MVA` で
  自分のメッセージのみ処理し、それ以外は無視する。
- ポート確立後の通信はすべて private な `MessagePort` 上で行う（Meet から観測されず、
  かつ Meet の postMessage と混線しない）。
- `TRACK` は 30fps と高頻度なので、`Float32Array` の `buffer` を transfer してコピーを
  避ける（受信側で使い終わったバッファは GC 任せ）。

---

## 7. 起動シーケンス

```
document_start
  ├─ MAIN world index.ts
  │    ・origGUM 退避
  │    ・getUserMedia をシムに差し替え（この時点で完了させる）
  │    ・window で PortHandshake を待ち受け
  │
  └─ ISOLATED world index.ts
       ・MessageChannel 生成、port2 を window.postMessage で MAIN へ
       ・chrome.storage から設定読み込み
       ・wasm/モデル/VRM を fetch
       ・FaceLandmarker 構築
       ・port 経由で INIT(vrmBuffer, settings) を MAIN へ送信

（ユーザーが Meet で通話を開始 → Meet が getUserMedia を呼ぶ）
  MAIN シム
   ・await ready（port + INIT 完了）
   ・VrmRenderer 起動、canvas.captureStream() のトラックを生成
   ・port 経由で START を ISOLATED へ
  ISOLATED
   ・実カメラ取得・推論ループ開始
   ・TRACK を 30fps で MAIN へ送信
  MAIN
   ・TRACK を反映して描画 → Meet に映像が流れる
```

---

## 8. ブレンドシェイプ → VRM 表情マッピング（`blendshape-map.ts`）

MediaPipe FaceLandmarker は ARKit 準拠の 52 ブレンドシェイプを出力する。VRM の
`expressionManager` の表情プリセットへ以下の方針でマップする（VRM 1.0 / 0.x 両対応を
意識し、存在しない表情はスキップ）。

| VRM 表情 | 主な入力ブレンドシェイプ | 備考 |
|---|---|---|
| `blink` / `blinkLeft` / `blinkRight` | `eyeBlinkLeft`, `eyeBlinkRight` | 左右個別が無いモデルは `blink` に統合 |
| `aa` | `jawOpen` | 口の開き |
| `ou` / `oh` | `mouthPucker`, `mouthFunnel` | すぼめ／丸め |
| `ih` / `ee` | `mouthStretchLeft/Right`, `mouthSmile*` | 横引き |
| `happy` | `mouthSmileLeft`, `mouthSmileRight` | 平均値 |
| `angry` | `browDownLeft`, `browDownRight` | |
| `sad` | `mouthFrownLeft/Right`, `browInnerUp` | |
| `lookUp`/`lookDown`/`lookLeft`/`lookRight` | `eyeLook*` 系 | 視線。頭部回転と二重適用に注意 |

頭部の向き:
- `facialTransformationMatrixes[0]`（4x4）から回転成分を抽出し、オイラー角へ分解。
- VRM の `head`（必要なら `neck` にも分配）ボーンのローカル回転に適用。
- 過回転を防ぐためクランプ（例: ±35°）し、`settings.smoothing` で補間する。

実装の出発点として MediaPipe ブレンドシェイプを直接使う方式を採用する。
landmark から解く `kalidokit` を使う方式もあるが、FaceLandmarker が
ブレンドシェイプを直接出力するため依存を増やさない本方式を優先する。

---

## 9. ビルド構成

- **ビルドツール: esbuild**（`build.mjs`）。content script は **1 ファイルに完全バンドル**
  し、コード分割・動的 `import()` を行わない（チャンクが web_accessible_resource からの
  動的読み込みになり CSP 問題を招くため）。
- 各エントリを個別の IIFE / ESM バンドルとして出力:
  `main-world/index.js`, `isolated-world/index.js`, `background/service-worker.js`,
  `popup/popup.js`。
- `public/assets/` をビルド出力へコピー。MediaPipe wasm は
  `node_modules/@mediapipe/tasks-vision/wasm/` から `public/assets/mediapipe/wasm/` へ
  コピーするステップを `build.mjs` に含める。
- `manifest.json` は手書きし、ビルド出力ディレクトリへコピーする。
- 補足: CRXJS + Vite を使う選択肢もあるが、`world: "MAIN"` content script と
  単一バンドル化の制御は esbuild の方が予測しやすい。本仕様では esbuild を基本とする。

### 依存ライブラリ

```
three
@pixiv/three-vrm
@mediapipe/tasks-vision
typescript, esbuild   （devDependencies）
```

VRM 関連は `three` r160+ / `@pixiv/three-vrm` v3 系を前提とする（VRM 0.x・1.0 両対応）。

---

## 10. マイルストーンと受け入れ基準

### M1 — 骨組みと gUM インターセプト
- 拡張が Meet 上でロードされ、両ワールドの content script が動作。
- ポート受け渡しが成立し、コンソールにログが出る。
- gUM シムは設置されるが、当面は `origGUM` へ完全パススルー。
- **受け入れ:** Meet が通常どおり動作し、シムがインターセプトしているログが出る。

### M2 — トラッキングパイプライン
- ISOLATED が実カメラを開き、FaceLandmarker 推論が回る。
- ブレンドシェイプ + 頭部行列が `TRACK` で MAIN へ届く。
- **受け入れ:** MAIN 側でトラッキング値が ~30fps で受信できているとログで確認。

### M3 — VRM 描画と差し替え（v1 の主目的）
- MAIN が VRM を canvas に描画、トラッキングで口・目・頭が動く。
- `getUserMedia` が canvas の captureStream を返し、Meet に反映。
- 実マイク音声が合成される。
- **受け入れ:** 実際の Meet 通話で、他参加者にアバターが見え、表情・頭が追従し、
  音声が正常に届く。Meet のカメラ ON/OFF・マイクミュートも正常動作。

### M4 — ポップアップ操作
- ON/OFF トグル、同梱アバター選択、（任意で）カスタム VRM アップロード。
- **受け入れ:** トグルが効き（次回参加から反映で可）、選択が永続化される。

### M5 — 性能・仕上げ
- three-vrm 描画を `OffscreenCanvas` + Worker へ移譲（MAIN が
  `canvas.transferControlToOffscreen()`、`captureStream` は元の canvas で継続）。
- 通話中の即時 ON/OFF 切替（canvas が描く内容をアバター / 実映像で切替）。
- スムージング調整、未使用時の描画ループ停止。
- **受け入れ:** 中位スペック機で Meet と同時に動かして実用的な CPU 使用率・フレームレート。

実装は M1 → M5 の順に進め、各マイルストーンで受け入れ基準を満たしてから次へ進む。

---

## 11. テスト方法

- 検証は実際の `https://meet.google.com/` の通話（自分で会議を作成し、別端末または
  別ブラウザでもう 1 人参加）で行う。
- 各ワールドの動作確認は DevTools のコンソールで（MAIN/ISOLATED は実行コンテキストを
  切り替えて確認できる）。
- M2 まではアバター描画なしでトラッキング値のログのみで検証可能。
- gUM シムの単体確認: 適当なテストページで `getUserMedia` を呼び、返るトラックの
  `getSettings()` が期待解像度になることを確認。
- 異常系: カメラ権限拒否、カメラ未接続、VRM ロード失敗時に Meet をクラッシュさせず、
  `ERROR` を出してパススルーにフォールバックすること。

---

## 12. 既知のリスク・注意点

- **`world: "MAIN"` 依存:** Chrome 111+ 必須。これが使えない環境はサポート外。
- **Meet の仕様変更:** Meet が `getUserMedia` の呼び方やメディア処理のフレーム構成を
  変えると影響を受ける。ロジックは DOM 構造に依存させず、API フックのみに留める。
- **性能:** MediaPipe 推論・three-vrm 描画・Meet 本体が同一レンダラのメインスレッドを
  共有する。`delegate: 'GPU'` を使い、M5 で描画を Worker に逃がすことを前提とする。
- **権限タイミング:** ISOLATED が実カメラを開くのは Meet が origin の権限を取得した後
  （= 通話開始後、シムが初めて呼ばれた後）。`START` 受信を起点にすること。
- **ON/OFF の即時性:** v1 では切替が次回 gUM 呼び出しから反映。即時切替は M5。
- **VRM のバージョン差:** 0.x と 1.0 で表情名・ボーン構造が異なる。`@pixiv/three-vrm` v3
  の正規化 API を使い、存在しない表情・ボーンは安全にスキップする。
- **transfer 後のバッファ:** transfer した `ArrayBuffer` は送信側で使用不可になる。
  `TRACK` は毎フレーム新規確保すること。

---

## 13. 完成イメージ（受け入れの最終形）

ユーザーが拡張をインストール → ポップアップでアバター ON →
Google Meet で通話に参加すると、他の参加者には実カメラ映像の代わりに、
ユーザーの表情・頭の動きに追従する VRM アバターが表示され、音声は通常どおり聞こえる。
OBS も仮想カメラデバイスも不要。