# CHANGELOG — bmMediasoupServer の変更履歴

**いつ読むか**: いつ・なぜ今の状態になったか調べる / 過去の動作確認の記録を探す /
変更を加えたので追記する

日付が付く記録はここに。現在形の事実は各 topic README へ。

## 2026-12-30 — 間接の依存を更新し、使っていない依存を外す {#2026-12-30-dependencies}

`yarn.lock`の間接の依存(axios・express・googleapisの先など)を、今の指定の範囲で新しい版に
そろえた。直接の依存の大きな版は変えていない。使っていない`shelljs`を外し、実行に要らない
`ts-node`・`wscat`を`devDependencies`へ移した(ビルドに使う`typescript`はそのまま。型定義が
`devDependencies`にあるので、ビルドする機械では今までどおり全部入れる)。
**更新のときは`yarn install --frozen-lockfile`が要る**。

## 2026-12-29 — mediasoupを3.40.0へ {#2026-12-29-mediasoup-3-40}

3.19.7から。`listenIps`・`listenIp`・`rtcpMux`が無くなり`listenInfos`/`listenInfo`に
なったので、`MediaServer/listenInfo.ts`が`config.js`の今までの書き方から変換する
(各サーバーの`config.js`は変えなくてよい)。ffmpegへ渡すPlainTransportは帯域推定を
切る(`enableBwe: false`)。新しいmediasoupはSIGINT/SIGTERMを自分で受けるため、
`media.ts`が受けて終了する(無いと`pm2 restart`が強制終了まで待つ)。Node 22.12以上が必要。
実際のクライアント2人(Chrome)で、音声・映像・文字起こし・ffmpegへの配信・部屋の移動・
mainの再起動後の復帰を確認。

## 2026-12-29 — mediaの登録・部屋の確認・TURNの設定を整理 {#2026-12-29-config-and-rooms}

- `config.js`に`workerToken`(main・media共通)と`turn`(media)を追加。**どちらも
  先に各サーバーの`config.js`へ入れ、mediaをmainより先に更新する**。
- ログインの確認を部屋ごとの接続に結びつけた(`architecture#arch`)。
- JSONのオブジェクトでないメッセージは無視し、1つのメッセージの処理の失敗は記録して
  次へ進む。
- `e2e/`: main・mediaを実際に起動する試験(`yarn test:e2e`)。`E2E_OLD_SRC`に前の版の
  チェックアウトを渡すと、版が混ざった組み合わせも試す。

## 2026-11-22 — VP8の画面共有をH264へ変換してRTSPに流す {#2026-11-22-vp8-transcode}

H264 Mainを出せないブラウザ(Firefoxなど)からの`vrcss`の画面共有はVP8になり、
`streaming.ts`が`H264 only`で断ってVRChatに何も出なかった。VRChatがRTSPで再生できる
H264プロファイルは公式資料に無いため、クライアントでBaselineに落とすのはやめ、
サーバー側でVP8を受けてffmpeg(libx264)でChrome風のH264(Main・4:2:0・Bフレーム無し)に
変換する(`rtsp-streaming#limits`)。vrc.jpのwebで先に手で当て、H264 Mainを隠したChromeで
`rtsp://`がh264 Main・1280x720・yuv420p・Bフレーム無しになること、ffmpegのCPUが1コアの
2割ほどであることを確認。VRChatでの再生は未確認。

## 2026-08-05 — `GET /room/:roomId`の利用者情報漏洩を修正 {#2026-08-05-rest-leak-fix}

このREST監視エンドポイント(認証無し)が`peers`/`participants`として
peer id・participant id(利用者の表示名由来の識別子)をそのまま返していた。
部屋名を知っている/推測できれば誰でも中の利用者を識別できてしまうため、
`/room`(一覧)と同じ形に揃え、件数(`nPeers`/`nParticipants`)のみを返すように
変更(`src/rest.ts`)。`contents`(共有コンテンツid)は変更なし。既存の
クライアント(binaural-meet/vrcss)はこのエンドポイントを呼んでおらず、
影響なし。

## 2026-08-05 — docsを新設 {#2026-08-05-docs-added}

このリポジトリには`docs/`が無く、`README.md`もサーバー構成の実体(main/media
2プロセス構成、RTSP配信パイプライン)を反映していなかった。`docs/bin`
(doc-tool)を導入し、コードを読んで`architecture`/`rtsp-streaming`の2トピックを
新設。`README.md`にあった`ROOM_PROP`メッセージ処理の説明は`architecture`に移し、
sandbox固有のLinux/ポートフォワーディング事情(親workspace `bm/`の
`dev-environment`トピックに既に書かれている内容)は重複を避けて`README.md`から
削った。
