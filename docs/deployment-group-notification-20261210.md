# 運営 LINE グループ通知の配備手順（2026-12-10）

スタッフ限定 LIVE 予約の受付・承認は、[メイン GAS と既存ワーカーの配備手順](deployment-staff-live-notification-20261210.md)を参照する。

本番操作は個別承認を得た司令塔が実施する。切り戻し先は既存 Web アプリのバージョン 14（2026-11-06）。運営宛先は全域を担当するグループ1件とし、`scopes: [{}]` を使う。

## 1. GAS のコードを反映し、既存デプロイを更新する

## 0. 2026-12-11 正式構成での配備（この節を優先する）

- 正式な GAS は外部 GAS `1qi9…pI`（スクリプトプロパティの置き場）とシートのバインド GAS `1iKc…AYaL` の2つだけ。旧 GAS `1zlk…axmff` は移行と確認が終わるまで残し、その後に削除する。
- 外部 GAS の既存デプロイ @3（`…u6RK`、Web のチャット・LINE Webhook リレー・LIFF が参照）は**編集しない**。以下の手順 1〜3 の「既存デプロイを更新する」は、この配備には適用しない。
- 手順:
  1. `clasp pull` で 1qi9 の HEAD を退避する（復元用）。
  2. `clasp push` → `clasp version` → `clasp deploy -V <版>` で**新しいデプロイ**を作る。
  3. 直後に退避した元のコードを `clasp push` し、HEAD を元に戻す。時間主導トリガー（`triggerFlightReminders`・`triggerRetryFailedSends`）と、ライブラリ HEAD を参照する管理メニューは、元のコードで動き続ける。
  4. 通知ワーカーの `GAS_WEBAPP_URL` だけを新しいデプロイの `/exec` に変える。
- 手順 2〜3 の間（1分以内）にトリガーが起動すると、統合版の同名関数が動く。2つのトリガー関数の本体は 1qi9 と同一で、呼び出し先は旧 GAS @15 が本番で動かしていた a754bfd0 のロジック（テスト 412 件合格）。`GROUP_NOTIFICATION_LIVE=ON` のため旧経路の停止条件も働かない。2〜3 は連続して実行し、間に手作業を挟まない。
- 切り戻し: ワーカーの `GAS_WEBAPP_URL` を旧 GAS @15（`…U-nA`）に戻し、新しいデプロイをアーカイブする。@3 と HEAD は変えていないので戻す操作は不要。

配備前の記録には、バージョン 14 の `/exec` が返す `build` と、管理メニューで復元するコードの `APP.BUILD` をそれぞれ残す。

1. `npm test` の結果を確認する。対象 GAS のスクリプト ID、現行バージョン 14、既存デプロイ ID、Web アプリのアクセス設定を制限された運用記録に控える。本番シートの「拡張機能 → Apps Script」で `SkyStandard` の参照先を開き、ライブラリ ID、`developmentMode`（`true` は HEAD、`false` は固定版）、`version`、管理メニューの復元元の版番号を控える。HEAD の場合は下記の `clasp pull --versionNumber 14` で版 14 のコードとマニフェストを配備前に取得し、管理メニューの復元元として保管する。配備前の HEAD に必要な変更がある場合は、その保存済みコードも別の空ディレクトリで `clasp pull` して控え、採用する復元元を配備前に確定する。
2. 本番 GAS の `GROUP_NOTIFICATION_LIVE` が未設定または `OFF` であることを確認し、`OFF` を明示してから `clasp push` する。対象は `src/gas`。本番シートがライブラリ HEAD を参照する場合、保存済みコードの変更はこの時点で管理メニューにも反映される。固定版を参照する場合は配備前に記録した版で動作を確認する。
3. Apps Script の「デプロイを管理」で既存 Web アプリを編集し、「新バージョン」で更新する。CLI を使う場合は `clasp deploy -i <既存デプロイID> -d "運営LINEグループ通知"`。既存デプロイの `/exec` URL、実行ユーザー、アクセス設定を確認する。「LINE接続チェック」の Web アプリ版表示で `2026-12-11.1-chat-group-notify` を確認する。

## 2. Script Properties を確認し、OFF のまま配備確認する

本番の通知連携で確認するプロパティ名

- `GROUP_NOTIFICATION_LIVE`
- `GROUP_NOTIFICATION_ROUTES`
- `GROUP_NOTIFICATION_STAFF_LIVE_FROM` と `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL`（初期配備時は未設定。開窓時の日時形式はスタッフ限定 LIVE の配備手順を参照）
- `GROUP_NOTIFICATION_TEST_GROUP_ID`（既存の隔離試験用グループがある場合の除外 ID）
- `GROUP_NOTIFICATION_ADMIN_BASE_URL`
- `RESERVATION_WEBHOOK_SECRET`
- `LINE_CHANNEL_ACCESS_TOKEN`
- `SPREADSHEET_ID`
- `ADMIN_USERS`

専用テスト GAS で使うプロパティ名

- `GROUP_NOTIFICATION_LIVE`
- `GROUP_NOTIFICATION_TEST`
- `GROUP_NOTIFICATION_TEST_GROUP_ID`
- `GROUP_NOTIFICATION_TEST_RECIPIENT_KEY`（署名付きスタッフ予約通知用の WEB 側宛先 ID）
- `GROUP_NOTIFICATION_ADMIN_BASE_URL`（署名付き通知用の認証付きスタッフ予約管理 URL）
- `RESERVATION_WEBHOOK_SECRET`（署名付き通知用。隔離 WEB と共有）
- `GROUP_NOTIFICATION_ROUTES`（最新の本番ルート設定を専用テスト GAS にも登録）
- `GROUP_NOTIFICATION_TEST_RUN_ID`（エディタから合成通知を送る場合）
- `GROUP_NOTIFICATION_TEST_EVENT_TYPE`（エディタから合成通知を送る場合）
- `LINE_CHANNEL_ACCESS_TOKEN`
- `SPREADSHEET_ID`
- `ADMIN_USERS`

配備確認では `OFF` のまま、既存 Webhook と管理メニューの設定を引き継いでいることを点検する。GAS は通常の `group_notification` に `FAILED / GROUP_DELIVERY_DISABLED`、署名済みのスタッフ限定 LIVE 通知に `FAILED / STAFF_LIVE_NOT_PERMITTED` を返す。どちらも LINE を呼び出さない。OFF 期間中は次節の設定を配信ワーカーへ反映しても、運営向けの展開・送信が始まらないようにする。

本番の `GROUP_NOTIFICATION_TEST` は `OFF` または未設定とする。既存の隔離試験グループを除外する場合、`GROUP_NOTIFICATION_TEST_GROUP_ID` にその ID を指定する。形式は `C` と16進数32桁。全運営ルートの `groupId` が大文字小文字を区別せず除外 ID と異なることを確認する。既存の隔離試験環境では、引き続き専用グループと最新の本番ルートを照合する。

## 3. WEB 設定を準備する

| WEB の設定名 | 設定内容 |
| --- | --- |
| `GAS_WEBAPP_URL` | 更新した既存 GAS Web アプリの HTTPS `/exec` URL |
| `RESERVATION_WEBHOOK_SECRET` | GAS の同名プロパティと同じ署名用シークレット |
| `NOTIFICATION_GAS_FROM_TIME` | 本番 ON 後、運営通知を開始する時刻。UTC の ISO 8601 形式で指定 |
| `NOTIFICATION_GAS_ADMIN_BASE_URL` | 認証付き管理画面の HTTPS 一覧 URL。GAS の `GROUP_NOTIFICATION_ADMIN_BASE_URL` と完全一致させる |
| `NOTIFICATION_GAS_ROUTES` | 検証済み運営宛先の内部 ID をキーとする JSON。各値に `events` と `scopes` を設定 |

1. 承認済みの本番グループを WEB の検証済み LINE 宛先（`NOTIFICATION_LINE_VERIFIED_DESTINATIONS`）に含める。OWNER が通知管理で配信先を登録し、`ACTIVE`、未停止、現行ワーカーと同じ `NOTIFICATION_LINE_PROVIDER_SCOPE` であることを確認する。宛先の検証時刻は配信対象イベントの起票時刻以前である必要がある。
2. GAS の `GROUP_NOTIFICATION_ROUTES` も同じ内部宛先 ID をキーにする。両方に下記の `events` と `scopes` を設定し、GAS 側の値にだけ `groupId` と `enabled: true` を加える。ここで使う LINE グループは承認済みの本番宛先1件。

```json
{
  "events": [
    "REQUEST_RECEIVED", "REQUEST_APPROVED", "REQUEST_REJECTED", "REQUEST_EXPIRED",
    "RESERVATION_CHANGE_REQUESTED", "RESERVATION_CHANGED",
    "ADDITIONAL_PAYMENT_REQUESTED", "ADDITIONAL_PAYMENT_COMPLETED",
    "RESERVATION_CANCEL_REQUESTED", "RESERVATION_CANCELLED", "REFUND_COMPLETED",
    "PAYMENT_FAILED", "PAYMENT_REVIEW_REQUIRED", "FLIGHT_REMINDER", "FLIGHT_CANCELLED"
  ],
  "scopes": [{}]
}
```

3. 本番ワーカーの設定・反映時刻を調整し、GAS の ON 前に新設定で運営向け配信を展開しない。配信開始時刻だけを未来にすると、その時刻より前のイベントは運営宛先に展開されないまま処理済みになり得る。既存の顧客向け処理に関わる共有設定は適用前に影響を確認する。
4. BACK の実行版が対象の起票、GAS 経由の配信、変更・決済と取消・返金の集約に対応していることを確認する。前日リマインダーの金額は WEB のマイグレーション `20261209223000_notification_reminder_amount` の適用を前提とする。

`NOTIFICATION_SEND_FAILED` は管理画面で確認する。スタッフ試験は通知管理の試験履歴で扱う。

## 4. 既存の隔離試験環境で通常通知を確認する

スタッフ限定 LIVE の検証はメイン GAS の配備手順に従う。この節は合成通知と隔離 WEB のデモ TEST（版 `5`）を既存の試験環境で確認する場合に使う。 [スタッフ限定 LIVE の配備手順](deployment-staff-live-notification-20261210.md)

1. 専用 LINE 公式アカウントの Messaging API 設定でグループ参加を許可する。テスト担当者だけの新規 LINE グループを作成し、そのテスト用アカウントを招待する。
2. テストチャネルの署名を検証する専用 Webhook で、ボット招待時の `join` イベントの `source.groupId` を確認する。参加済みなら、グループ内でテスト用メッセージを投稿し、署名検証済みのグループイベントから同じフィールドを確認する。取得した値を専用 GAS の `GROUP_NOTIFICATION_TEST_GROUP_ID` に設定する。
3. `npm run test-env:build` を実行し、生成された `build/test-env/all-in-one.gs` とテスト用マニフェストを専用 GAS のエディタに反映する。専用スプレッドシートに空の「送信ログ」タブを作り、そのシート、実行者の Google アカウント、テストチャネルのトークンを専用 GAS の Script Properties に設定する。
4. 専用 GAS で `GROUP_NOTIFICATION_LIVE=OFF`、`GROUP_NOTIFICATION_TEST=ON` とし、新しい `GROUP_NOTIFICATION_TEST_RUN_ID` を設定する。専用 GAS の `GROUP_NOTIFICATION_ROUTES` に最新の本番ルート設定を登録する。無効化されたルートも含め、全グループ ID をテスト宛先と大文字小文字を区別せず比較する。本番ルート設定が空、不正、または一致するグループ ID がある場合、合成通知と署名付きスタッフ予約通知の送信を拒否する。
5. GAS エディタで `runGroupNotificationTest` を実行する。イベント種別を未設定にすると `REQUEST_RECEIVED` を送る。テストグループで「【テスト】【新規予約受付】」、送信ログで「成功」「イベントID」「送信ID」を確認する。同じ実行 ID で再実行して `duplicate: true`、同じ送信 ID、受信とログが各1件であることを確認する。
6. 実行 ID を変え、`GROUP_NOTIFICATION_TEST_EVENT_TYPE` に `REQUEST_APPROVED`、`FLIGHT_REMINDER`、`RESERVATION_CHANGE_REQUESTED`、`RESERVATION_CANCELLED`、`FLIGHT_CANCELLED` を順に指定する。承認、前日通知、追加決済依頼額、全額返金額、一部返金額を確認する。一時エラーは「次回試行日時」以降に専用環境の再送トリガーまたは管理メニュー「失敗した通知を再送」で確認できる。初回を含め最大6試行、初回から23時間未満。「確認待ち」はグループの受信状況を確認する。

### 公開予約のスタッフ試験を WEB と通す

1. 専用テストビルドの Web アプリを使う。専用 GAS は `GROUP_NOTIFICATION_TEST=ON`、`GROUP_NOTIFICATION_LIVE=OFF` とし、隔離 WEB の宛先 ID を `GROUP_NOTIFICATION_TEST_RECIPIENT_KEY` と一致させる。専用 GAS の `GROUP_NOTIFICATION_ROUTES` に最新の本番ルート設定を登録する。管理 URL は `/admin/payjp-test/reservation` を使い、`GROUP_NOTIFICATION_ADMIN_BASE_URL` と WEB の `NOTIFICATION_GAS_ADMIN_BASE_URL` を一致させる。
2. 隔離 WEB は署名付き `group_notification` を専用 GAS にだけ送る。対象は `REQUEST_RECEIVED` と `REQUEST_APPROVED`。専用テストグループ ID と管理 URL から既存の方式で `routeVersion` を計算し、再試行には配信行の同じ宛先、ペイロード、`retryKey` を使う。
3. 同一予約で「【テスト】【新規予約受付】」と「【テスト】【予約確定】」が各1件届き、SS-予約番号と管理画面に渡す内部 ID が一致することを確認する。結果と試行履歴は WEB の通知台帳で確認する。LINE の受付 ID が付いた HTTP 409 は送信済みとして扱う。

WEB の既存の TEST ワーカーは LINE の直接送信を使用する。この手順を通すには、隔離 WEB の運営通知を専用 GAS 経由に接続し、同じ配信の直接送信経路を止める変更が必要。署名付きの受付・承認、宛先分離、同一キーでの再送は `npm test` のモックで確認する。

## 5. LIVE を有効にする

スタッフ通知の期限は WEB と GAS の両方で閉じた状態から始める。旧ワーカーの最終実行と未送信0件の確認を終えてから切り替える。 [切替順と二重鍵の操作](deployment-staff-live-notification-20261210.md)

1. テスト結果と運営宛先を照合し、個別承認後に本番 GAS の `GROUP_NOTIFICATION_LIVE=ON` に切り替える。
2. 合意した開始時刻に WEB の運営向け設定を適用し、ワーカーで反映を確認する。過去の通知を一括で起票すると重複し得るため、対象は開始時刻以降の予約イベントに限定する。
3. 最初の対象イベントで WEB の配信・試行台帳と運営グループの受信を照合する。通常の仮決済成功では `REQUEST_RECEIVED` が起票される。変更・追加決済、取消・返金の同一操作は購読条件が合えば各1通に集約される。LINE の一時制限・通信失敗は同じ配信行を再試行する。受付 ID のない HTTP 409 や結果不明のまま上限に達した場合は `UNKNOWN` のまま照合する。

## 停止と切り戻し

- **本番の即時停止**は GAS の `GROUP_NOTIFICATION_LIVE=OFF`。運営グループ通知と旧 `reservation_event` 経由の新規送信を止める。処理中の試行は WEB 台帳で受付結果を確認する。継続停止時は WEB の運営向け GAS 設定を適用前の状態に戻す。共有の URL・署名設定を別機能で使っている場合は、運営配信の設定だけを切り離す。停止中の確定失敗や受付不明を再開時に新しいキーで一括再送しない。
- **Web アプリの切り戻し**は OFF と WEB 側停止を確認してから、Apps Script の「デプロイを管理」で同じデプロイ ID を編集し、バージョン 14 に戻す。CLI では `clasp deploy -i <既存デプロイID> -V 14`。同じ `/exec` URL がバージョン 14 を参照することを確認する。
- **管理メニューの切り戻し**では、固定版なら配備前に記録したライブラリ ID・版番号・`developmentMode: false` を確認し、参照先を変えていた場合は戻す。HEAD なら、管理メニューが参照するメイン GAS の保存済みコード・マニフェストを下記の手順で戻す。Web アプリの版を切り替えても HEAD の保存済みコードは更新されない。
- **スタッフ限定 LIVE の停止**は正式 WEB（Cloud Run）と LINE 通知ワーカーで許可期限を解除して反映を照合し、続いてメイン GAS で許可窓の開始と終了を解除する。 [スタッフ通知の停止と切り戻し](deployment-staff-live-notification-20261210.md#停止と切り戻し)
- **隔離試験の停止**は専用 GAS の `GROUP_NOTIFICATION_TEST=OFF`。専用の再送トリガーを停止し、必要に応じて専用ボットをテストグループから退出させる。

### HEAD 参照時の復元

1. 空の作業ディレクトリに `.clasp.json` を作り、`scriptId` に記録済みの本体 GAS のスクリプト ID、`rootDir` に `.` を指定する。このディレクトリで版 14 のコードを取得する。配備前に取得済みの場合は、保管した同じディレクトリを使う。

   ```bash
   clasp pull --versionNumber 14
   clasp status
   ```

2. 対象が本体 GAS であることと、アップロード対象が復元元のコードと `appsscript.json` の一式であることを確認する。配備前の HEAD の控えを復元元に決めていた場合は、そのディレクトリで同じ確認を行う。OFF と WEB 側停止の確認後、復元元のディレクトリで `clasp push --force` を実行して HEAD を復元する。
3. スプレッドシートのライブラリ設定を配備前に記録した HEAD 参照に合わせ、下記の管理メニュー確認を行う。

### 配備後・切り戻し後の管理メニュー確認

1. 管理者アカウントで対象スプレッドシートを再読み込みし、「SKY STANDARD」メニューの表示と、記録したライブラリ ID・参照モードを確認する。
2. 「初期設定 → ID・URL設定チェック」で管理者として実行でき、既存の設定を読み出せることを確認する。「システム管理 → トリガー状態確認」で既存トリガー数と最終実行時刻を確認する。
3. 「初期設定 → LINE接続チェック」で疎通テストの確認には「いいえ」を選ぶ。配備後は `/exec` とビルド表示を手順1の期待値と照合する。切り戻し後は `/exec` がバージョン 14 を参照し、配備前に記録した `build` を返すことを確認する。管理メニュー側は復元元コードまたは固定参照版のビルド ID を照合する。

## 既存導線の確認

- WEB の V2 は与信成立後に `REQUEST_RECEIVED` を起票する。参照した WEB の GAS 呼び出しは V2 運営通知、LINE Webhook リレー、有人対応状態、チャット API。旧 `reservation_event` の送信元は確認されなかった。旧 GAS の `BOOKING_RECEIVED` は予約管理シートへの同期と、予約に紐づく顧客宛の通知を扱う。
- WEB カレンダーの当日選択は公式 LINE への「お問い合わせ」を表示する。LINE トークで「お問い合わせ」→「フライト予約について」→「オペレーターに相談」と進み、希望日時・人数などを送ると受付 ID が発行される。運営通知は既存の問い合わせ通知設定を使う。
- LINE の「予約確認」は SKY-／TEST- の本人確認と、SS- の V2 案内に対応する。LIFF の配備と切り戻しでは、[予約確認画面の配備手順](deployment.md#4-予約確認画面liff)に従い、対象版の HTML・JS・CSS を一組で反映する。SS- のリンクを表示するには ID管理の `V2_RESERVATION_CONFIRM_URL` と Script Properties の `V2_RESERVATION_CONFIRM_ALLOWED_HOST` が必要。予約一覧の「別の予約番号を入力する」から SS- を入力し、連絡先なしで承認済みの V2 リンクが表示されることと、案内先が未設定の環境では LINE の問い合わせに進めることを確認する。
