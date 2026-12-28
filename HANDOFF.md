# Handoff

## 2026-12-28 本番反映の結果(PR #7 は 12-23、PR #8 は 12-28 06:49 UTC にマージ済み)

**本番は `28563bc`(Durable Object + WebSocket、429 と障害時の修正入り)で動いている。** https://tk.monokuma3910.workers.dev

| 確認(すべて本番・実データ) | 結果 |
|---|---|
| 12-23 `verify-live` | 26/26 |
| 12-23 `soak` 10分 | 失敗 0/250、約定の欠け 0/368、確定足の不一致 0/1160、板の古さ最大 1.0秒、429 の再試行 3回 |
| 12-23 ブラウザ(トップ・Docs・Console、スマホ幅) | JS エラー・API エラー 0件 |
| 12-24 07:43 `soak` 10分(反映の翌日) | 失敗 0/250、約定の欠け 0/366、確定足の不一致 0/1152、板の古さ最大 1.0秒、429 なし |
| 12-24 07:58 `verify-live` | 26/26 |
| 12-24 14:56〜12-28 01:22 定期監視 | 15回すべて成功(うち1回は約定が多く、約定一覧の比較だけ省略) |
| 12-28 06:50 `verify-live`(PR #8 の反映直後) | 26/26 |
| 12-28 06:50 `soak` 10分(同上) | 失敗 0/250、約定の欠け 0/365、確定足の不一致 0/1073、板の古さ最大 0.9秒 |
| 12-28 ブラウザ(トップ・Docs・Console、スマホ幅のトップ) | JS エラー・API エラー 0件 |

12-24 までの行は `38da465`、12-28 の行は `28563bc` での結果。ログ: `docs/verification/2026-12-24-production.txt`、`docs/verification/2026-12-28-production.txt`

### 本番で分かったこと
1. **Hyperliquid の 429 が、自分の使用量と関係なく起きる。** 12-24 06:25 UTC の監視で、起動直後の1件目(2 weight)から待たされ、資金調達履歴が `503 upstream_rate_limited` になった。Cloudflare の送信元 IP はほかの利用者と共有なので、その通信で上限(1200/分/IP)に達したとみられる。多くは再試行で吸収できるが、ゼロにはできない。このとき待ち時間が 2→4→8秒と伸び、12秒の期限を半分残して諦めていたので、PR #8 で上限を期限の1/4(3秒)にした(同時に来た 429 は1回と数える)。期限内の試行は3回から4回に増え、429 が続いてもサイト全体が最大30秒止まることはない。確実に避けるには専用 IP の VM(`deploy/vm/`)で動かす
2. **監視の誤判定(PR #8 で修正)。** `/v1/dexs` は設計どおり5分キャッシュするのに、`verify-live` は60秒より古いと失敗にしていた。手元では毎回起動直後に試していたため気づかなかった
3. **`monitor.yml` は毎時の設定だが、GitHub の定期実行は間引かれる。** 12-23 04:23〜12-24 07:43 UTC の27時間で、動いたのは4回。12-24〜12-28 も4〜8.5時間おき。公開リポジトリでは60日間更新が無いと自動で停止する(`sync-research.yml` は停止済み)
4. **PR の「Workers Builds: tk」の失敗は Durable Object とは無関係**(12-22 の記述は誤り)。Durable Object が無い `7de0cdf`(11-26)でも、デプロイ後の PR #8 でも失敗している。11-23 以降、main だけが成功し、ほかのブランチはすべて失敗。Cloudflare の管理画面の「本番以外のブランチ」用の設定が原因の可能性が高い(ログは未確認)。本番には影響しない

5. **Hyperliquid 自体が約3分止まった(12-24 07:54:23〜07:57:09 UTC、502 とタイムアウト)。** 公式への直接の問い合わせも同じ時間帯に 502。サーバーは偽の値を出さずに 502/504 を返し、WebSocket も自動で復帰した。ただし Hyperliquid 側の失敗まで利用者の使用量に数え、途中から「使いすぎ(429)」と誤って返していた。PR #8 で、502/503/504 と接続不能は利用者に数えず、5秒以上続く障害中は再試行しないようにした。この間は監視も失敗するが、それは正しい警報

### 未検証
- PR #8 のサーバー修正の、429 と障害そのものへの効果。ユニットテストでは確認済みだが、実際の 429・障害ではまだ確かめていない(反映後の `/v1/status` は再試行 3回・失敗 0回。再試行の理由は記録していないので 429 かどうかは不明)
- `GATEWAY_ENABLED="false"` への切り替えは手元の Workers ランタイムで確認済みだが、本番では試していない

---

## 2026-12-22 総点検(ブランチ `handoff/cloud-vm`、PR #7)

### 見つけて直した不具合
前回(12-15)の版は、テストと `verify-live` が全部通っていたのに次の問題があった。**1〜4 は PR #7 の中だけの問題で、本番(`a72c923`)には出ていない。5〜9 は今の本番にもある**(6 はキャッシュの部分だけ)。10 は運用テスト中に見つかった PR #7 だけの問題。

1. **板が最大18秒、mids が12秒古いまま「最新」と表示されていた。** Hyperliquid の WebSocket は `l2Book` を約18秒おき、`allMids` を約12秒おきにしか送らない(実測。公式の説明は0.5秒おき。`fast: true` は0.5秒おきだが5段のみ、`allMids` は公式で非推奨)。板と mids は REST に戻した。見逃した原因は、検証がこちらの取得時刻しか見ていなかったこと → `verify-live` をデータ自体の時刻と公式との突き合わせに変更
2. **切断後のデータ**: 再接続後に古い値が「ライブ」扱いになる、切断中に確定したローソク足が途中の値のまま固定される、約定一覧に穴が空く → 切断時に受信済みデータをすべて捨てる
3. **隔離が解けない**: 受理が一度5秒遅れただけの銘柄が、読まれ続ける限りずっと REST になっていた → 期限付きの隔離(30秒 / 5分から倍々、最大1時間)にして、期限後に再試行
4. 接続直後に切られると約1秒おきに再接続し続けた(公式の上限は30接続/分)→ 1分もった接続だけを「安定」とみなし、それ以外は間隔を倍々に。接続が応答しない場合のタイムアウトも追加
5. **1人の利用者が全体の予算を使い切れた**(約定履歴は1回120 weight、制限は回数だけだった)→ 利用者ごとの重み上限 `CLIENT_WEIGHT_PER_MIN=600`。キャッシュとストリームは対象外
6. **メモリ**: 期限切れのキャッシュが残り続け、ローソク足は 200購読×5000本まで溜まりえた(Durable Object は128MB)→ キャッシュに容量上限、ローソク足は購読あたり600本まで(それより長い期間は REST)
7. Hyperliquid が HTTP 200 で `null` を返すことがある(実際に発生)→ 500 ではなく再試行し、だめなら `502 upstream_invalid`
8. 429 を受けたら全体で一時停止(2〜30秒)。待てば12秒以内に答えられるときは待って答え、無理なときだけ `503 upstream_rate_limited`。429 の再試行は回数ではなく12秒の持ち時間で区切る(同時閲覧12画面の試験で、持ち時間を7秒残して諦め、同じデータを待つ13件が一度に失敗したため)。再試行込みの合計を12秒に制限(画面は15秒で諦めるため、以前は本当のエラーが出なかった)
9. **画面**: HIP-3 の銘柄を選ぶと BTC の価格が出た / 障害後の「Retry」で定期更新が二重になった / 相場の帯が15秒ごとに最初へ戻った / スマホ幅でメニューボタンが画面外に出ていた / ウォレット画面1つで約370 weight/分使っていた(約定履歴の更新を2分ごとに)/ タブに戻ったときすぐ更新する
10. **確定したローソク足が途中の値のまま残ることがある。** Hyperliquid は足が閉じる直前の約定を WebSocket で送らないことがある(08:48 の BTC 1分足: 配信は終値 45488・出来高 15.1276、公式の確定値は 45498・15.12941)→ 足が閉じるたびに REST で1回確定値を取り直す。次の足の配信が来ない静かな銘柄では時計で判定する

### 運用テスト
`npm run soak -- <URL> [分]` を追加。5秒ごとに使い続け、板の鮮度・約定の欠け・確定したローソク足・価格を公式と突き合わせる。結果は `docs/verification/2026-12-22-*`。

実データでの結果(2026-12-22 UTC):

| 試験 | 時間 | 失敗 | 約定の欠け | 確定足の不一致 | 板の古さ(最大) |
|---|---|---|---|---|---|
| 1回目 Workers ランタイム(`0831963`) | 10分 | 0/250 | 0/374 | **4/1160** → 不具合10 | 1.1秒 |
| 1回目 約40秒ごとに WebSocket を切断(`0831963`) | 10分 | **2/250**(429) | 0/200 | **1/1160** | 1.0秒 |
| 修正後 Workers ランタイム(`b3ede42`) | 10分 | 0/250 | 0/371 | 0/1094 | 1.1秒 |
| 修正後 約40秒ごとに切断(`b3ede42`) | 10分 | 0/250 | 0/228 | 0/1130 | 0.9秒 |
| 最終コード Workers ランタイム | 3分 | 0/75 | 0/106 | 0/346 | 0.9秒 |

- 不一致の件数は同じ足を何度も数えたもの。実際に間違っていた足は1本
- `verify-live`: Workers ランタイム 26/26、Node 26/26、`GATEWAY_ENABLED=false` 24/24(WebSocket の確認は対象外)
- 同時閲覧12画面・7銘柄・60秒: エラー0件、238 weight/分。429 の修正前は 5xx が13件。修正後の試験では Hyperliquid が429を返さなかったので、修正の効果はユニットテストでのみ確認
- 60秒もたずに切れ続けると再接続の間隔を最大30秒まで延ばす。その間は REST で答える
- 1つの IP から同時に開ける画面には限りがある(毎秒5件・一度に20件、重み600/分)。5画面を同時に開くと一部が一時的に `429 rate_limited` になり、次の定期更新で回復する。同じ回線の利用者が多いなら `CLIENT_BURST` を上げる

### ロールバックの方法(重要・前回の記述は誤り)
**コミットの revert では戻せない。** Durable Object のクラスを一度デプロイすると、それより前の版には戻れない(Cloudflare の仕様)。問題が出たら `wrangler.jsonc` の `GATEWAY_ENABLED` を `"false"` にして push する。Durable Object を使わず、REST だけで動く。クラスと `migrations` は消さないこと。

### 未検証
- ~~本番での動作~~ → 12-23 に検証済み(上を参照)
- ~~PR のプレビュービルドの失敗は Durable Object の仕様~~ → 誤り(上の 2026-12-24 の4を参照)
- ~~Cloudflare の送信元 IP で、他の利用者の通信が影響するか~~ → 影響するとみられる(上の 2026-12-24 の1を参照)

### 知っておくこと: Cloudflare の無料プラン
Durable Object は 10万リクエスト/日・13,000 GB-s/日まで(公式)。超えると API がエラーになる。ランディングを1つ開いたままにすると約21リクエスト/分 = 約3万/日(タブが裏にあるときは止まる)。常時接続の WebSocket は約 11,000 GB-s/日。**常時3〜4画面を超えて使うなら有料プラン(Workers Paid)か VM が必要。**

---

## 2026-12-15 実運用向けの強化(ブランチ `handoff/cloud-vm`、PR #7)

### 何が問題だったか(本番で実測)
- Cloudflare Workers ではリクエストが毎回ほぼ別のアイソレートに届いていた。1クライアントの連続20リクエストが少なくとも6つの別アイソレートに分散し、同じ `/v1/markets` のキャッシュヒットは10回中3回だけだった。そのため、キャッシュ・Hyperliquid の重み予算(900/分)・クライアントごとのレート制限がアイソレートごとにバラバラで、**全体では効いていなかった**。アクセスが増えると Hyperliquid の IP 制限(1200/分)を超える危険があった
- 画面のポーリングが REST だけだったため、閲覧者の数に比例して上流の重みが増えていた(ランディング1人で約390/分)

### この回の変更
1. **単一ゲートウェイ(Durable Object)**: Worker は `/v1` を1つの Durable Object `ApiGateway` に転送し、そこで `createApi()` を動かす。キャッシュ・重み予算・クライアント制限・WebSocket が全トラフィックで共有される。`wrangler.jsonc` に `durable_objects` と `migrations`(`new_sqlite_classes`)を追加。設置場所の指定は `GATEWAY_LOCATION_HINT=apac`(Hyperliquid は東京)。VM 版はもともと1プロセスなので同じ形
2. **Hyperliquid WebSocket フィード**(`src/server/feed.js`): 板・直近の約定・最新のローソク足・mids を `wss://api.hyperliquid.xyz/ws` で常時購読し、メモリから返す。REST の重みはかからない
   - 返すのは次の条件をすべて満たすときだけ: ソケットが健全(ping/pong)、購読が現在の接続で受理済み、約定とローソク足は**受理後に送った** REST スナップショットで埋めてある。それ以外は REST に戻る(古いストリームのデータは出さない)
   - **Hyperliquid は無効な購読を受けると接続ごと切る**(実測)。購読は最大4件ずつ送り、切断時に未受理だったものは1件ずつ再送して原因を特定し、隔離する。コイン名は購読前に公式メタデータで検証済み
   - 10分間読まれない購読は解除し、購読がなくなったら接続を閉じる。上限は200購読(公式は1000)
   - 応答の `meta.delivery`(`rest` / `websocket` / `local`)・`source`・`x-cache: LIVE` で出所を明示
3. **予算と起動時の負荷**: 送信時刻で seed を判定する。受理を最大1.5秒待って REST 1回で seed できるようにした。資金調達の予約重みは期間から計算する(24時間なら500件ではなく25件分)。予約が精算されるのを少し待ってから断るようにした。5xx は警告ログにエラーコード付きで出る
4. **`/v1/health`**(上流を呼ばない生存確認)。`/v1/status` は最大5秒キャッシュになり、フィードの状態と実行環境を返す
5. **セキュリティヘッダー**: データ画面に CSP(外部読み込みなし・インラインスクリプト禁止)、全ページに nosniff・Referrer-Policy・X-Frame-Options・Permissions-Policy・HSTS。Workers は `dist/_headers`(ビルドで生成)、VM は `tools/serve.mjs` で付与。共通定義は `src/server/security-headers.js`。`404.html` を追加
6. **CI**: `.github/workflows/ci.yml`(push / PR ごとにテスト・ビルド・Worker バンドル確認)と、`.github/workflows/monitor.yml`(毎時 `verify-live` で本番を実データ確認。失敗すると GitHub から通知)
7. `verify-live` に health と WebSocket 配信の確認を追加(26項目)。WebSocket を返さない旧デプロイでは自動的に SKIP

### 検証(2026-12-15、この環境から実データ)
- `npm test` 91/91(フィード: パイプライン送信、無効購読の隔離、seed の条件、停止の検知、アイドル解除、REST↔WebSocket の切り替え、ローソク足の重ね合わせ。ゲートウェイ: 同一オブジェクトへの転送、バインディング欠落時の 500、停止時の 503)
- **Node サーバー**: `verify-live` 26/26。記録: `docs/verification/2026-12-15-node-server.txt`
- **Workers ランタイム(`wrangler dev` / workerd、Durable Object 経由)**: `verify-live` 26/26。WebSocket も Workers の Upgrade 方式で実接続した。記録: `docs/verification/2026-12-15-workers-runtime-local.txt`
- 約定: WebSocket の一覧を公式 REST と6回突合し、**欠けは0件**
- ローソク足: 1m / 15m / 1h で確定足87本を公式と突合し、**全一致**
- 負荷(Node、実データ、ブラウザ12画面・7銘柄・90秒): 定常で**105 weight/分**(以前の見積もりは約2,900/分で予算を超過)。起動直後の12秒間は580/分。エラー0
- 無効なコインの購読: 実際に接続が切られ、そのコインだけが隔離され、残りは復帰した
- 障害時: WebSocket だけが落ちた場合はデータ23項目すべてを REST で返し、WebSocket の3項目だけが FAIL になる(監視が検知する)。Hyperliquid 全体に届かない場合は 502 `upstream_unreachable` を返し、`/v1/health` は 200
- ブラウザ: 4画面で CSP 違反・JS エラーともに0。Workers ランタイムでもヘッダーと 404 を確認

### 未検証
- **本番(Cloudflare 上の Durable Object)での動作。** ステージングへのデプロイ用トークンは見送られたため、main へのマージ後に `npm run verify:live -- https://tk.monokuma3910.workers.dev` で確認すること(26/26 になるはず)
  - 初回は Durable Object の作成(migration `v1`)が走る。Workers Free プランでも SQLite 型の Durable Object は使える想定
  - ~~問題があれば revert で戻る~~ → 誤り。戻し方は 2026-12-22 の「ロールバックの方法」を参照
- PR ブランチの Workers Builds は、Cloudflare 側の「本番以外のブランチ」の設定で失敗している(ログ未確認)。CI は GitHub Actions 側で走る
- `monitor.yml` は既定ブランチでしか定期実行されないため、マージ後から動く
- 404 ページは存在しないパスで配信されるが、Cloudflare のヘッダー規則はパス一致なので、そこには CSP が付かない(共通のセキュリティヘッダーは付く)

### 次にやること
1. マージ → 本番で `verify-live` を実行 → Actions から `Production monitor` を手動実行して通知が来ることを確認
2. 規模がさらに大きくなったら: ウォレット系(約定履歴は1回120 weight)の WebSocket 化(`userFills` など。ただし公式の上限はユーザー別購読10人分まで)、クライアント向けストリーム(SSE)
3. Cloudflare の別プロジェクト `tkp` の Git 連携を外す。ResearchPhantom の同期ワークフローが毎日失敗している件(別件)

---


## 2026-11-26 Cloud VM への引き継ぎ準備と調整(ブランチ `handoff/cloud-vm`)

### 現在の状態
- **本番**: https://tk.monokuma3910.workers.dev(Cloudflare Workers `tk`)。main への push で Workers Builds が自動デプロイ。ビルド設定は Build command `npm run build` / Deploy command `npx wrangler deploy`(以前は `YOLO` が入っていて全ビルドが失敗していた)
- **本番の実データ検証(2026-11-24 06:14 UTC)**: `npm run verify:live -- https://tk.monokuma3910.workers.dev` 22/22。BTC を公式 `allMids` と突合し差 0.001%。ブラウザで landing / console / ウォレット / Playground を本番URLで確認。記録: `docs/verification/2026-11-24-production.txt`
- Cloud VM で動かす手順は `deploy/vm/README.md`。次の Claude セッション向けの前提とルールは `CLAUDE.md`

### この回の修正
1. **上流の重み予算(Codex レビュー指摘 2件)**
   - 待機明けに空きを再確認していなかった。同時に待った複数リクエストが同じ空きを使って予算を超えられた。待機後に毎回再確認するよう修正
   - 件数に応じた追加の重み(例: ローソク足5000本で +83、約定2000件で +100)を送信後に足していた。送信前に最大見込み分を確保し、応答後に実際の値へ精算するよう修正
2. **ResearchPhantom の Light リンク(Codex 指摘)**: `researchphantom.html` の Light とロゴが、データAPIになった `index.html` を指していた。`researchphantom.html` に修正し、テストを追加
3. **キャッシュが効いていなかった**: ローソク足・資金調達履歴・ユーザー資金調達・入出金は、既定の期間を「今」のミリ秒から作っていたため、毎回キャッシュキーが変わっていた。既定期間を区切り(ローソク足は足の長さ、他は1時間)に揃え、同じ「最新」要求が1回の上流呼び出しを共有するようにした
4. **ポーリングと TTL の見直し**: 修正前はコンソールの市場画面1つで約 800 weight/分(予算 900)。TTL(約定 3秒、相場 5秒、ローソク足・約定履歴 10秒、資金調達系 60秒、dex 一覧 5分)と画面の更新間隔(コンソール市場 10秒・資金調達 5分ごと、ウォレット 30秒、ランディング約定 5秒)を調整。実測で**ランディング約 390/分、コンソール市場画面約 320/分**
5. **エラーの正しさ**: 存在しない dex は 404(以前は上流の `500 null` を再試行して 502)。不正な URL エンコードは 400(以前は 500)。API 応答に `x-content-type-options: nosniff`
6. **VM 向け**: `tools/serve.mjs` に `TRUST_PROXY`(直接公開時は `X-Forwarded-For` を無視してレート制限の偽装回避を防ぐ)と SIGTERM での正常終了。`npm start` / `npm run setup:vm`、`deploy/vm/`(setup.sh・systemd unit・env 例・Caddyfile 例・手順書)
7. **依存の脆弱性**: `npm audit fix` で 4件(開発用 wrangler 経由の sharp / undici)を解消し 0件。wrangler は 4.168.0
8. README の古い記述(ResearchPhantom の入口が `index.html` のまま)を修正

### 検証(2026-11-26、この環境から実 API)
- `npm test` 80/80 pass(追加: 予算の待機競合、追加重みの事前確保、既定期間の整列とキャッシュ共有、未知 dex と不正エンコード、Light リンク)
- `bash deploy/vm/setup.sh`(サービス化なし): Node 確認 → Hyperliquid 到達 → `npm ci` → テスト 80/80 まで通過
- systemd unit: setup.sh と同じ置換をしたものが `systemd-analyze verify` を通過
- env ファイル(`ticksmith.env.example`)で起動したサーバーに `verify:live` 22/22(差 0.009%)。記録: `docs/verification/2026-11-26-vm-mode-local.txt`
- `TRUST_PROXY=0` で偽の `X-Forwarded-For` を3種送ると3回目が 429(偽装が効かない)。`=1` では IP ごとに別枠。SIGTERM で `serve.shutdown` を記録して終了
- ブラウザで console(市場・ウォレット・Playground)と docs を確認。JS エラー 0
- `npx wrangler deploy --dry-run` でバンドル確認(wrangler 4.168.0)

### 未検証
- `setup.sh --install-service`(この環境に systemd が動いていないため)、Caddy を前段に置いた構成、実際の Cloud VM 上での動作。VM で上の手順を流して確認すること
- この回の修正(`handoff/cloud-vm`)は、main にマージされて Workers に自動デプロイされるまで本番に入っていない。マージ後に `npm run verify:live -- https://tk.monokuma3910.workers.dev` を再実行すること

### 次にやること(優先順)
1. **Hyperliquid WebSocket の常時購読**(`wss://api.hyperliquid.xyz/ws`)。約定・板・mids・ローソク足をサーバー側で購読してメモリから返す。WebSocket には REST の重みがかからないので、同時閲覧の上限(今は 1 インスタンス 2〜3 人)が大きく上がる。VM は常駐プロセスなので実装しやすい(Workers なら Durable Objects が必要)。公式の WS 上限: 接続10・購読1000・ユーザー別購読は10ユーザーまで
2. **本番をどちらにするか**(Workers のままか VM か)。VM にするなら Cloudflare の Git 連携の扱いを決める。Cloudflare の別プロジェクト `tkp` はこのリポジトリに繋がっていて毎回失敗している(`wrangler.jsonc` の名前は `tk`)。不要ならダッシュボードで Git 連携を外す
3. **ResearchPhantom の日次同期ワークフロー**(`.github/workflows/sync-research.yml`)が少なくとも 2026-10-23 から毎日失敗(`TypeError: feed.papers must be a non-empty array`)。データAPIとは別件
4. Workers のまま運用するなら、全体で効くレート制限(Cloudflare Rate Limiting ルール)を追加。今の制限はアイソレート単位
5. `wrangler.jsonc` は `not_found_handling: 404-page` だが `404.html` が無い
6. サービス名 Ticksmith(仮名)の確定

---


## 2026-11-23 Hyperliquid データAPIを本番データへ移行(ブランチ `arena/263f378a-tk`)

`b15ece8` のシミュレーション(`market-engine.js`・`data-api.js`)を削除し、公式 info API に直接つなぐバックエンドへ置き換えました。

- 名称を「Hyperdash Data API」から **Ticksmith** に変更。実在サービス(Hyperdash)の名前・料金表・ドメイン(data.hyperdash.com)を本番サイトで名乗らないため。デザイン(Dash / Terminal の2スキン)は維持。名称は `index.html`・`docs.html`・`console.html` のブランド表記を差し替えれば変更可能
- 料金プラン・APIキー・クレジット・MCP・WebSocket配信は実体がないため削除し、docs と `/v1/endpoints` に「利用不可」として理由付きで掲載
- Console は「ステータス / 市場インスペクタ / ウォレットインスペクタ / Playground / リクエストログ」に作り直し
- `tools/build-meta.mjs` はシミュレーションの解析をやめ、実APIのカタログから生成

### 検証済み(2026-11-23 07:4x–07:5x UTC、このクラウド環境から実API)
- `npm test` 76件 pass
- `npm run verify:live`(ローカル `tools/serve.mjs` 経由で実API): 22/22 pass。BTCマークをHyperliquidへの直接 `allMids` と突合し差 0.014%
- Playwright で landing / docs / console を実データ表示、ウォレットインスペクタ(最新BTC約定の買い手アドレス)と Playground 送信を確認
- 上流到達不能(`HL_INFO_URL=https://127.0.0.1:9/info`)で 502 `upstream_unreachable` と各パネルのエラー表示を確認(偽値なし)
- `wrangler deploy --dry-run` でWorkerのバンドル・バインディングを確認。`wrangler dev`(workerd)では静的配信と `/v1` ルーティングは動作、上流呼び出しはサンドボックスのプロキシ制約で到達できず 502 を正しく返すことを確認

### 未検証(当時のもの。デプロイ後の動作は 2026-11-24 に本番で検証済み → 上の 2026-11-26 を参照)
- **Cloudflareへの実デプロイと、デプロイ済みWorkerから api.hyperliquid.xyz への接続**(この環境にCloudflare認証なし)。手元PCで `npx wrangler login` → `npx wrangler deploy` → `npm run verify:live -- https://<worker>.workers.dev`
- Workers上ではキャッシュ・クライアント制限・上流重み予算がアイソレート単位。グローバルな厳密制限が必要ならCloudflareのRate Limitingルールを追加
- Cloudflare の送信元IPを他テナントと共有するため、Hyperliquid の IP単位制限(1200/分)に他者の利用が影響する可能性(未計測)

---


更新日: 2026-09-17 (Asia/Tokyo)

## 2026-09-17 CAST LAB復旧

最優先課題だったCAST LABを独立入口`cast-lab.html`として復旧しました。

- `src/cast/personification-engine.js` — 21基礎職業、未知対象フォールバック、機能・形状・長所・弱点・天敵の正規化、職業・性格・3装備・敵・必殺技・視覚モチーフ・7シーンを決定的に生成
- `src/cast/cast-lab.js` — `Generate and Play`のsubmitから生成、200名図鑑の配役、小物決定、7シーン描画、再生開始までを接続
- `src/cast/cast-timeline.js` — 各3.6秒の7シーン進行、一時停止、前後移動、0.75〜2倍速
- `src/cast/cast-lab.css` — 呼吸、発話パルス、装備、敵、検証スキャン、必殺技、結果、カメラ感、粒子をブラウザ内アニメーションで表現
- LLM、Wi-Fiルーター、ミトコンドリア、クレジットカード、折り畳み傘、ResearchPhantomの研究論文を登録済み検証例として実装
- `tests/cast-lab.test.mjs` — 21職、未知対象、200名crop、7シーン25.2秒、submit→生成→描画→再生の配線を検証

2026-09-17の検証結果はNodeテスト57件pass、1件skip（runnerにffprobeがないため）。Happy DOMによる実DOM操作では、Wi-Fiルーターを入力してsubmit後に職業が「通信指揮者」へ変わり、`data-playing=true`、3.6秒後に任務→入力へ進み、一時停止できることを確認しました。

## 現在の状態

新UIは `/Users/monokuma/Documents/ResearchPhantom-Studio` に独立したGitリポジトリとして実装し、`RyoSAKu610/ResearchPhantom-Studio`として公開済みです。元のResearchPhantomを上流feedとして読み、相対URLだけでGitHub Pagesのサブパスから起動できます。

## 3つの版

| 版 | 入口 | 目的 |
| --- | --- | --- |
| Light | `index.html` | 表紙、目次、75論文、本棚、ページ音を低負荷で使う |
| Full | `data-motion.html` | キャラクターを極力使わず、課題→入力→手法→観測→結果→意味を文字と図形で動かす |
| Extra | `character-story.html` | 7場面の紙芝居、音声同期字幕、キャラクター・小物・口パク・視線・感情モーションで実演する |

全ページのLight / Full / Extra切替は、選択中の`paper` queryだけを安全に引き継ぎます。お気に入り、既読回数、最終振り返り日時は同じlocalStorage本棚を共有します。

## 完了した主な機能

- `src/shared/bookbinding.css` — 紙・墨・箔・クロス、花布、栞紐、小口、帯、蔵書印、柱、ノンブル、目次、奥付の装丁デザインシステム。ライト/ダーク/印刷を含む
- `src/shared/studio-core.js` — 厳格なfeed/manifest検証、循環navigator、ページ音、永続本棚
- `src/shared/edition-runtime.js` — 3版切替、paper引き継ぎ、75論文×7場面から001〜200を決定的に割り当てる支援キャスト
- `public/audio/page-turns/` — StarNinjasのCC0実録ページ音5テイク、元OGG、ライセンス、SHA-256
- `public/audio/narration/` — 先頭論文`rp-uk37f0`の7場面にVOICEVOX:ずんだもんの事前生成音声。字幕と同じ原稿へ同期
- `public/assets/characters/` — ユーザー提供の20シート、001〜200の全範囲、7名の主案内役crop
- `public/assets/video/` — Remotionで別々に作ったCharacter Story版とData Motion版の縦型PV
- `public/assets/motion/manifest.json` — `paper id → scene id → asset` の疎な索引。素材がない場面はWebP＋CSSへ安全に戻る
- `tools/import-grok-video.mjs` — 外部I2V生成物を権利、動画stream、尺、解像度、容量、codec、元SHA、prompt SHA、AI来歴保持まで検疫し、540×960 H.264・無音へ変換
- `tools/motion-provider.mjs` — manual-web / local-comfyui / api-costedを同じ525ジョブ契約へ載せるprovider非依存キュー
- `.github/workflows/sync-research.yml` — 毎日10:15 JSTに上流feedだけを同期し、fail-closed検証後の差分だけcommit/deploy

## 事実性と「毎日更新」の境界

- feedは75件。2026-08-02時点で、手動で課題・手法・結果を節分類したものは1件、残り74件は`summary-unclassified`です。
- 未検証74件は、要旨の文を位置だけで手法・結果へ自動分類しません。画面にも未検証と表示します。
- 日次同期が自動更新するのは論文feedです。音声、PV、AIモーション、手動レビューは自動生成済みとは表示しません。
- Extraの人物は論文著者ではなく、理解を助ける比喩的な案内役です。UIにもその区別を表示します。
- OpenAI Voice素材は現在0件です。静的PagesでAPIキーを要求せず、選択肢をdisabledにして字幕へ戻します。ローカルまたは信頼できるサーバーで事前生成した音声をmanifestへ登録した場合だけ有効化されます。

## 無料動画生成の運用方針

DeepSeekとMoonshot Kimiの公開APIには、現時点で動画生成モデルがありません。利用する場合は台本・絵コンテ・プロンプト補助に限定します。Grok、Kling、Hailuo、Vidu、PixVerseなどのWeb無料枠は、枚数・規約・透かし・商用可否が変わるため、運用上の保証値は**0本/日**です。

従ってサイト本体は無料動画がなくても動きます。

1. Lightは静的な読書体験
2. FullはCSS/Canvas風のデータモーション
3. ExtraはWebPを背景・人物・小物へ分けた多層CSSモーション
4. 公開PVはRemotionによる確定レンダー
5. 外部I2Vは、手動レビューを通過した場面だけを上書きする任意の強化素材

現在のApple M1 / 8GBでは、Wan 14B、HunyuanVideo、現行LTX-Video級を毎日ローカル生成するのは実用的ではありません。ComfyUI adapterは将来のGPU機または軽量workflow用のlocalhost接続口であり、モデルや重みは同梱せず、既定でdry-runです。

providerキューを作るコマンド:

```bash
cd /Users/monokuma/Documents/ResearchPhantom-Studio
npm run motion:queue
npm run motion:provider -- --run --provider manual-web --job rp-uk37f0:question
```

既定の525ジョブは、`ready=1 / held=6 / blocked=518`です。未検証論文の生成を拒否し、課金APIは上限0ドル、実呼出しなし、正の上限と二重確認がなければ進みません。

## 外部I2V素材の取り込み

必ず手元へ保存して目視レビューしてから実行します。ログインcookie、API token、署名付きURLをリポジトリへ持ち込みません。

```bash
npm run motion:import -- \
  --input "/absolute/path/to/reviewed-scene.mp4" \
  --paper rp-uk37f0 \
  --scene question \
  --provider grok-imagine \
  --label "Grok Imagine" \
  --prompt-file templates/prompts/rp-uk37f0/01-question.md \
  --rights-confirmed \
  --dry-run

# probe結果と映像を確認後、--dry-runだけ外して登録する。
# 既存場面を意図して差し替える場合だけ--replaceも付ける。
```

公開時はAI来歴表示を保持します。プラットフォームの透かしや来歴マークを消す・隠す・cropする運用は禁止です。

## 重要な保守境界

1. GitHub PagesへAPIキーを置かない。音声も動画も事前生成物だけを相対URLで配信する。
2. 元feedが75件未満、既存件数の90%未満、既存IDの80%未満、schema不正、HTTP失敗の場合は上書きしない。
3. `src/character/` と `src/data/` は独立させ、共有仕様は`src/shared/`で後方互換にする。
4. 場面変更、論文変更、一時停止ではmotion動画も停止し、読込失敗時は既存WebPへ戻す。動画の音は捨て、字幕・VOICEVOX/OpenAI Voice manifestを同期の正とする。
5. 塗りつぶしボタンは`--bb-stamp-bg` / `--bb-stamp-fg`の対で使う。紙の繊維を本文上の疑似要素で覆わない。
6. 200名は支援キャストであり著者と呼ばない。manifestのprovenanceと原画像SHAを維持する。

## 検証

```bash
cd /Users/monokuma/Documents/ResearchPhantom-Studio
npm ci
npm test
npm run dev
```

2026-08-02のローカル最終結果:

- build: 71ファイル、13.7 MiB
- Node tests: 50/50 pass
- `npm audit --omit=dev`: 0 vulnerabilities
- 公開候補の秘密鍵パターン: 0ファイル
- 25 MiB超の公開候補: 0ファイル
- provider queue: 525件、`ready=1 / held=6 / blocked=518`
- Chromium 1280px: Light / Full / Extraの切替、paper queryの引継ぎ、横はみ出し0
- Full: 再生後900msでtimelineが0→26へ進み、停止後は`aria-pressed=false`
- Extra: `data-playing=true`、感情`curious`、`guide-character-curious`、口パク表示、助演No.001→002の更新を確認
- Extra完成PV: 540×960 H.264/AAC、103.125秒、実再生時に`currentTime > 0`
- ページ音: 手動選択で5種類、操作可能
- OpenAI Voice: 素材0件のためoptionの`disabled=true`
- Chromium 390×844: Extra/Fullの論文drawerは閉じている間`inert`、開閉後にfocusがボタンへ戻り、横はみ出し0
- 一連のPC/モバイル操作でconsole errors 0 / warnings 0

- GitHub Pages workflow: クラウド上で同じ50テストを通過しdeploy success
- 公開版Chromium: Light / Extra / Fullをサブパス間で移動し、画像、feed、助演、再生タイムラインを検証。console errors 0 / warnings 0
- 日次sync workflow: 2026-08-02に手動起動しsuccess。上流に差分がなかったためcommit/deployは意図どおりskip

## 公開先

- Repository: https://github.com/RyoSAKu610/ResearchPhantom-Studio
- Light: https://ryosaku610.github.io/ResearchPhantom-Studio/
- Full: https://ryosaku610.github.io/ResearchPhantom-Studio/data-motion.html
- Extra: https://ryosaku610.github.io/ResearchPhantom-Studio/character-story.html
