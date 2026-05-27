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

## D11. MediaPipe を Web Worker で動かす (重要、実機検証で発覚)

- **症状**: ISOLATED world で `FaceLandmarker.createFromOptions` を呼ぶと
  `Error: ModuleFactory not set.` で失敗する (Meet 上のみ)。
- **原因**: MediaPipe Tasks Vision の wasm loader 関数 `ta()` は、メインスレッド
  (= Worker 以外) では `document.createElement('script')` + `appendChild` で
  loader JS を DOM に注入する実装になっている (vision_bundle.mjs:630)。
  この方式は spec §2.1.3 で名指しで「使えない」と警告されている通り、
  挿入された `<script>` はページスクリプト扱いで Meet の `script-src` CSP に
  ブロックされる。結果として `self.ModuleFactory` がセットされず、後続の
  `await ta(e); if (!self.ModuleFactory) throw Error("ModuleFactory not set.")`
  で失敗する。
- **解決**: MediaPipe を `dist/worker/face-worker.js` という Web Worker で実行する。
  Worker は ISOLATED world から `new Worker(chrome.runtime.getURL(...))` で
  拡張 origin で起動し、`importScripts(...)` が使える環境のため
  `ta()` の Worker ブランチが走り、loader JS の DOM 注入を回避できる。
- **データフロー** (spec §2.2 から変更):
  - ISOLATED world: 実カメラを取得 → `<video>` に流し、各フレームを
    `OffscreenCanvas` で `ImageBitmap` 化 → Worker に transfer
  - Worker: 受け取った `ImageBitmap` を `faceLandmarker.detectForVideo(bitmap, ts)`
    に渡し、結果を transfer で返す
  - ISOLATED world: 結果を MAIN world のレンダラに transfer 中継
- **backpressure**: Worker への in-flight 上限を 2 にして
  `requestAnimationFrame` ループでフレームスキップする。
- **manifest**: `web_accessible_resources` に `worker/*` を追加して、
  Worker URL を ISOLATED world 側からアクセス可能にする。

## D12. アバター候補のリスト化

- popup の `<select>` には `default` のみ。複数アバターを同梱した場合の
  リスト供給は service worker から `GET_AVATARS` 取得に拡張可能だが、
  v1 では未実装。

## D11.5. Worker は Blob URL 経由で起動 (cross-origin SecurityError 回避)

- **症状**: `new Worker(chrome.runtime.getURL('worker/face-worker.js'))` で
  `SecurityError: Failed to construct 'Worker': Script at 'chrome-extension://...'
  cannot be accessed from origin 'https://meet.google.com'.` が発生。
- **原因**: ISOLATED world は拡張のセキュリティコンテキストで動くが、
  そこから `new Worker(url)` するときの「起動 origin」はページの origin
  (`meet.google.com`) として判定される。`chrome-extension://` の Worker は
  cross-origin 扱いでブロックされる。
- **解決**: Worker スクリプトを ISOLATED から `fetch` (拡張 origin で許可される)
  → `Blob` → `URL.createObjectURL` で blob URL を作り、それを `new Worker(blobUrl)`
  に渡す。Blob URL は同一 origin として扱われるため SecurityError を回避できる。
- **Worker 内側**: blob origin から `importScripts('chrome-extension://...')` は
  web_accessible_resources に `worker/*` を含めているため許可される。これにより
  MediaPipe Tasks Vision の wasm loader (`importScripts` 経路) が正常に動作する。
- **トレードオフ**: Worker 起動が初回 fetch 分だけ遅くなる (200KB 程度)。
  Blob URL は 60 秒後に `revokeObjectURL` してリーク防止。

## D11.6. Worker 内で `importScripts` を Blob URL 経由にする shim

- **症状**: D11.5 で blob URL から Worker を起動した後、Worker 内で MediaPipe の
  `createFromOptions` を呼ぶと `ModuleFactory not set.` が発生。
- **原因**: Worker の origin は blob:。そこから `importScripts('chrome-extension://...')`
  は cross-origin で弾かれる。MediaPipe 内部の wasm loader 取得関数 (`ta()`) が
  そのまま例外を投げ、`self.ModuleFactory` がセットされないまま MediaPipe が続行
  し、後段のチェックで失敗する。
- **解決**: Worker のエントリポイントの先頭で `self.importScripts` を上書きする
  shim を仕込む。chrome-extension URL が渡されたら **同期 XHR で取得→Blob URL 化**
  し、その blob URL で元の importScripts を呼ぶ。Blob URL は同一 origin として
  扱われるため成功する。
  - 同期 XHR は Worker (DedicatedWorkerGlobalScope) では引き続き許可されている。
  - shim 取り付けは esbuild IIFE バンドルでも依存モジュール初期化 → エントリポイント
    のトップレベル実行の順で行われるため、`createFromOptions` 呼び出し前に
    確実に上書きされる。

## D11.7. Trusted Types ポリシーで importScripts を通す

- **症状**: D11.6 の shim を実装した後、`origImportScripts(blobUrl)` を呼ぶと
  `TypeError: Failed to execute 'importScripts' on 'WorkerGlobalScope':
  This document requires 'TrustedScriptURL' assignment.` が発生。
- **原因**: Google Meet (`meet.google.com`) は CSP で **Trusted Types** を強制
  適用している。生の文字列 URL を `importScripts` / `Worker()` / `eval` 等の
  「injection sink」に渡すことが禁止され、`TrustedScriptURL` オブジェクトを
  渡す必要がある。Worker は blob origin で起動するが、blob は親 origin
  (`meet.google.com`) を継承するため同じ Trusted Types ポリシーが適用される。
- **解決**: Worker 起動直後に `self.trustedTypes.createPolicy('mva-script-loader', ...)`
  でカスタムポリシーを作成。shim 内で `importScripts` に渡す前に
  `policy.createScriptURL(blobUrl)` で TrustedScriptURL に変換する。
- **ポリシー名**: 多くの場合 CSP の `trusted-types` ディレクティブで明示
  ホワイトリスト指定されていなければ任意の名前で作成可能。`mva-script-loader`
  という拡張固有の名前を使う。もし Meet 側 CSP で許可されない名前なら
  `createPolicy` 自体が例外を投げるので、その時はログで判明する。
- **D11.6 (shim) との関係**: shim は (1) cross-origin URL を blob URL に
  変換し、(2) Trusted Types ポリシーで TrustedScriptURL に昇格する、という
  **2 段階の前処理**を担う。両方揃って初めて Meet 上で MediaPipe が動く。

## D11.1. (補足) どうして OffscreenCanvas を Worker に送らないのか

- HTMLVideoElement → ImageBitmap は ISOLATED world で生成し、`transfer` で
  Worker に渡す。OffscreenCanvas そのものを Worker に渡す方式 (`transferControlToOffscreen`)
  もあるが、video 要素は Worker からは触れないため、frame の供給を
  どこかで「video → bitmap」変換する必要がある。
- 現状はその変換を ISOLATED 側で済ませている。これにより Worker は
  純粋に推論だけを行う。

## D13. 腕トラッキング (PoseLandmarker + 簡易 IK)

- **モデル**: `pose_landmarker_lite.task` (約 5.5MB) を `assets/` に同梱、
  Worker 内で `FaceLandmarker` と並行起動。
- **タイムスタンプ**: 同じ ts で face → pose と続けて `detectForVideo` を呼ぶと
  MediaPipe 内部の単調増加チェックで `INVALID_ARGUMENT: Packet timestamp
  mismatch` になるため、`faceTs = N`, `poseTs = N + 1` と独立採番している。
- **左右マッピング**: getUserMedia は非鏡像 (生映像) を返す一方、ユーザーは
  自分のタイルを鏡像で見るのが自然。整合性のため:
  - `getPoseVec` で x 座標を反転 (`-(x - 0.5) * 2`)
  - `applyArmIK` で `poseSide = side === 'left' ? 'right' : 'left'` と
    左右マッピングも反転
  - **両方反転** することで「ユーザーが右手を上げたとき、画面上の右側に
    映るアバターの腕 (= アバター解剖学的左腕) が上がる」自然な動作になる。
- **VRM bone default 方向**: `(1, 0, 0)` 決め打ちは VRM 実装によりズレるため、
  `lowerArm.position.normalize()` で **子 bone の rest pose 位置から
  動的取得**。これで normalize 仕様の差にロバスト。
- **手のひら向き**: lowerArm の最終回転に「前腕の長さ方向 (= lowerDefaultDir)
  まわり 180°ひねり」を `multiply`。hand bone 自身を回転させるとメッシュの
  面が裏返って消えるので、親側でひねって肘から先全体を回す。
- **前方リフト**: 腕を上げると自然に体の前に出るよう、`worldY > 0` のとき
  `worldZ -= worldY * 0.5` で前方オフセット。shoulder→elbow の差分計算に
  乗るため、肘の方が高い (=腕を上げている) ほど前に出る。
- **スムージング**: Pose Lite は揺れが大きいため腕用は表情用より強い保持率
  (`armA = 1 - (1 - smoothing) * 0.15`)。slider 0 でも実質 85% 保持。

## D14. 頭部ピッチの符号調整

- 初期実装で `extractHeadEulerFromMatrix` の `euler.x` を `-euler.x` に
  反転していたが、実機テストで上下逆になることが判明し、ピッチは反転を
  解除 (`euler.x` をそのまま)。ヨー (左右) は鏡像合わせのため反転継続。

## D15. 背景カスタマイズ (色 / 画像)

- **狙い**: Meet のバーチャル背景機能はアバター映像にうまく作用しない
  (髪などの細部が誤って切り抜かれる、D15 別注記)。代替として拡張側で
  アバターの背景を制御できるようにする。
- **実装**: `settings.backgroundColor` (16進カラー) と `settings.backgroundImage`
  (画像 dataURL) を追加。
  - `vrm-renderer` で巨大な背景プレート (`MeshBasicMaterial`) の `color`
    または `map` テクスチャを切り替え。
  - 画像が設定されていればテクスチャ優先、なければ単色。
- **保存**: `chrome.storage.local` に Base64 (dataURL) で保存。
  `unlimitedStorage` permission により数MB級も問題なし。
- **popup**: カラーピッカー + ファイル入力 + クリアボタン。
- **既知の制約**: プレート (50:30) に強制フィットで引き伸ばし。

## D16. Meet のバーチャル背景による髪の透過は拡張側では制御不可

- Meet が受信した映像に対してセグメンテーション ML を適用し、 アバターの
  髪のような細部を「背景」と誤判定して切り抜くことがある。
- 拡張側で `WebGLRenderer({alpha:false})`、 全マテリアル `NoBlending`、
  巨大背景プレート、 などあらゆる方法でアルファチャネルを潰しても、
  Meet 側の AI セグメンテーションは画素値ベースで判定するため防げない。
- → Meet 側で「視覚効果なし」を選んで使う前提とする。
