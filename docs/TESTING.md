# 手動検証手順 (TESTING)

Claude Code は実機ブラウザでの動作確認ができないため、各マイルストーンの
受け入れ基準を **人が** 確認するための手順をここにまとめる。

## 共通: 拡張機能の読み込み

1. `npm install && npm run build` で `dist/` を生成する。
2. Chrome で `chrome://extensions/` を開く。
3. 右上の「デベロッパーモード」を ON。
4. 「パッケージ化されていない拡張機能を読み込む」で `dist/` ディレクトリを選択。
5. Meet VRM Avatar が一覧に表示されることを確認。バージョン 0.1.0。

> 拡張機能のソースを変更したら `npm run build` を再実行し、
> `chrome://extensions/` で拡張のリロードボタン (🔄) を押す。

---

## M1 — 骨組みと gUM インターセプト

### 受け入れ基準
- Meet 上で両ワールドの content script がロードされ、ポート確立まで進む。
- gUM シムが設置されるが、当面は完全パススルー（実カメラがそのまま使われる）。
  ※M1 段階を超え、本実装ではトラッキング/アバター描画まで進むので、
  M1 単体動作の確認は「ログ出力の存在」を中心に行う。

### 手順
1. Chrome で <https://meet.google.com/> を開き、テスト用の新しい会議を作成する。
2. DevTools (`Cmd+Option+I`) を開いて Console タブへ移動。
3. **Top frame の Console** で以下のログが両方出ていることを確認:
   - `[MVA/main] content script loaded at <ms>`
   - `[MVA/main] getUserMedia shim installed`
   - `[MVA/main] port established with ISOLATED`
4. `meet.google.com` の **ISOLATED side** を見るには、Console 右上の
   「Top」プルダウンから `Extension` 配下のコンテキストに切り替え:
   - `[MVA/iso] content script loaded at <ms>`
   - `[MVA/iso] port posted to MAIN`
   - `[MVA/iso] INIT sent to MAIN`
5. Meet のプレビュー画面が表示されたら、Console に
   `[MVA] gUM shim returning avatar stream { size: {...}, tracks: ... }`
   が出ることを確認。

### 異常時のチェック
- ログが何も出ない → manifest の matches や Chrome バージョン (>=111) を確認。
- INIT が出ない → `dist/assets/avatars/default.vrm` の存在を確認
  （ビルド警告ログも参照）。

---

## M2 — トラッキングパイプライン

### 受け入れ基準
- ISOLATED が実カメラを開き、FaceLandmarker 推論が ~30fps で回る。
- MAIN 側でブレンドシェイプ + 頭部行列が `TRACK` で受信できる。

### 手順
1. Meet の通話に参加（[共通] の手順 + 「今すぐ参加」）。
2. Console で `[MVA/iso] FaceLandmarker initialized` と
   `[MVA/iso] tracker started` を確認。
3. **MAIN frame の Console** で次のスニペットを貼って、TRACK の受信頻度を測定:
   ```js
   // 30秒間で何回 TRACK が来るかを概算 (デバッグログをみるだけでも十分)
   ```
   Console の `[MVA/main]` に頻繁にログが出ていれば概ね OK。
   正確に測りたければ、`vrm-renderer.ts` の `pushTracking` に
   一時的に `console.count('track')` を仕込む。
4. 顔をカメラに映し、口を開けたり首を傾けたりして、Console に
   `[MVA/iso] detectForVideo failed` が **出ないこと** を確認。

### 異常時のチェック
- `WebGL2RenderingContext` 関係のエラー → GPU delegate に問題。
  `tracker.ts` の `delegate: 'GPU'` を一時的に `'CPU'` に変更してビルド/再現性確認。
- カメラ許可ダイアログが出続ける → Meet のカメラ許可を確認
  (URL バー左の鍵アイコン)。

---

## M3 — VRM 描画と Meet への差し替え（v1 の主目的）

### 受け入れ基準
- 自分の Meet タイル（プレビューおよび参加後）にアバターが表示される。
- 表情・頭の向きが顔の動きに追従。
- 別端末や別アカウントから参加し、他参加者にもアバターが見える。
- 実マイク音声が相手に届く。Meet のミュートボタンも正常動作。
- Meet のカメラ ON/OFF も正常動作。

### 手順
1. Meet で通話を開始（プレビュー画面）。プレビューにアバターが表示されることを確認。
   - 出ない場合、Console に `[MVA/main] VRM loaded` が出ているか確認。
2. 「今すぐ参加」を押して入室。自分のタイルにアバターが表示されることを確認。
3. 顔を左右・上下に動かし、頭部の追従を確認。口を開けて `aa` が反映されるか。
4. **別端末またはシークレットウィンドウで別アカウントで同じ会議に参加** し、
   その端末から自分のアバターが見えることを確認。
5. 自分の声を出し、相手端末で聞こえることを確認。
6. Meet 上のマイクミュートボタンで自分の音声が止まる/再開することを確認。
7. Meet 上のカメラ OFF/ON ボタンで自分のタイルが消える/再表示されることを確認。

### 異常時のチェック
- 自分のタイルが真っ黒 → Console で `INIT failed` を確認。VRM の読み込みエラー。
- 表情が動かない → ISOLATED の `[MVA/iso] tracker started` 後に
  `TRACK` が MAIN に届いているか（D6 の符号は環境依存）。
- 音声が出ない → `constraints.audio` が `true` で渡されているか確認。
  ブラウザのマイク許可も確認。

---

## M4 — ポップアップ操作

### 受け入れ基準
- 拡張アイコンをクリックして popup が開く。
- ON/OFF トグルを切り替えると `chrome.storage.local` に保存される。
- 同梱アバター選択（v1 は default のみ）と スムージングが保存される。

### 手順
1. ツールバーの拡張アイコンをクリックし、popup を表示。
2. 「アバターを使う」トグルを OFF にし、Meet 通話を **新たに** 開始すると
   実カメラ映像が送信されることを確認（パススルー）。
3. 「アバターを使う」を ON に戻し、Meet を再度開始するとアバターに戻ることを確認。
4. スムージングを 0 にして揺れが大きく、0.9 にして滑らかになることを確認。
5. `chrome://extensions/` から拡張の "Service Worker" の Inspect を開き、
   `chrome.storage.local.get('mva_settings_v1')` を実行して保存値を確認。

### 通話中の即時切替（M5 機能）
- 通話中に popup の ON/OFF を切り替え、Meet の自分のタイルが
  **アバター ↔ 実カメラ** で即時切替することを確認（数秒のラグは許容）。
- Console に `[MVA/main] renderer mode -> passthrough` / `... -> avatar` が出る。

---

## M5 — 性能・仕上げ

### 受け入れ基準
- 通話中の即時 ON/OFF 切替が動作する（M4 手順に含めて確認）。
- スムージング調整が popup から効く。
- 「中位スペック機」で実用的な CPU 使用率（明確な数値基準は spec に無し）。

### 手順
1. Activity Monitor / タスクマネージャで Chrome の CPU 使用率を観察。
2. アバター ON で 1 人会議に入った状態で、おおむね 30〜60% CPU 程度に
   収まることを期待。これを超えるなら GPU delegate やフレームレートの
   見直し、または将来的に `OffscreenCanvas` + Worker への移譲を検討（D8）。
3. 拡張機能を OFF にしたとき（popup から）と ON にしたときの CPU 差分を確認。
4. `chrome://gpu` で WebGL が有効になっているか確認（無効だとフォールバックで重い）。

### 既知の未実装（明確な制約）

- `OffscreenCanvas` + Worker への描画オフロードは未実装 (DECISIONS.md D8)。
- カスタム VRM アップロードは未実装。
- カメラリソース競合の最適化は未実装（spec §12 参照）。

---

## 追加機能の手動検証

### A. 腕トラッキング (PoseLandmarker)

#### 受け入れ (腕)

- 右手を挙げると、 アバターの「画面の右側」 (= アバター解剖学的左腕) が上がる。
- 手を挙げるとアバターの腕が体の少し前に出る (自然な姿勢)。
- 揺れすぎず、 反応もそれなりに早い。

#### 手順 (腕)

1. Meet 通話を開始 (シングルでも可)。
2. 腕を挙げ下ろしし、 アバターも追従するか確認。
3. ガタつきが気になる場合は popup のスムージングを 0.7 程度に上げる。

#### 異常時 (腕)

- 腕が動かない: Worker コンソール (DevTools 左上で blob: の Worker を選択)
  に `poseLandmarker init failed` があれば pose のみ無効化、 顔は動作継続。
- 左右が逆: `getPoseVec` の x 符号と `applyArmIK` の `poseSide` 反転の
  整合性が崩れた可能性 (両方一緒に反転 or どちらも反転しない、 のどちらかが必要)。
- 上下が逆: `extractHeadEulerFromMatrix` の符号 (顔) or `getPoseVec` の y
  符号 (腕) の確認。
- 手のひらが甲側を向く: `applyArmIK` の wristTwist を `Math.PI` ↔ `-Math.PI`。

### B. 背景カスタマイズ

#### 受け入れ (背景)

- popup のカラーピッカーで色を変えると、 アバターの背景色が即時変わる。
- popup から画像をアップロードすると、 アバターの背景にその画像が出る。
- 「画像をクリア」ボタンで単色に戻る。

#### 手順 (背景)

1. Meet 通話画面を開いたまま、 拡張アイコンから popup を表示。
2. 「背景色」で色を変える → アバタータイルの背景が変わるか確認。
3. 「背景画像」で適当な画像を選択 → 背景が画像に変わるか確認。
4. 「画像をクリア」で単色に戻るか確認。

#### 異常時 (背景)

- 画像が反映されない: popup コンソールで `background image read failed`
  のエラーがないか確認。画像サイズが大きすぎる (数十MB) と読み込みが遅延する。
- 色が変わらない: `chrome://extensions/` の Service Worker から
  `chrome.storage.local.get('mva_settings_v1')` で保存値を確認。

---

## デバッグ用 Tips

- **MAIN / ISOLATED のコンテキスト切替**: DevTools Console 左上のドロップダウンで
  対象を選ぶ。MAIN は通常 `top`、ISOLATED は `meet-vrm-avatar (xxxxx)` のような
  名前で出る。
- **再ロード**: `chrome://extensions/` で 🔄 を押した後、Meet タブも再読込
  (`Cmd+Shift+R`) すること。サービスワーカーだけが古いキャッシュで動くケースあり。
- **トラッキング値の中身を観察**: `tracker.ts` の loop 末尾に
  `console.debug('[track]', result.faceBlendshapes?.[0]?.categories?.slice(0,5))`
  を追加してビルド。
