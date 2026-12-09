# 運営 LINE グループ通知の配備手順（2026-12-10）

本番操作は個別承認を得た司令塔が実施する。切り戻し先は既存 Web アプリのバージョン 14（2026-11-06）。運営宛先は全域を担当するグループ1件とし、`scopes: [{}]` を使う。

## 1. GAS のコードを反映し、既存デプロイを更新する

1. `npm test` の結果を確認する。対象 GAS のスクリプト ID、現行バージョン 14、既存デプロイ ID、Web アプリのアクセス設定を制限された運用記録に控える。
2. 本番 GAS の `GROUP_NOTIFICATION_LIVE` が未設定または `OFF` であることを確認し、`OFF` を明示してから `clasp push` する。対象は `src/gas`。本番シートがライブラリ HEAD を参照する場合、保存済みコードの変更はこの時点で管理メニューにも反映される。
3. Apps Script の「デプロイを管理」で既存 Web アプリを編集し、「新バージョン」で更新する。CLI を使う場合は `clasp deploy -i <既存デプロイID> -d "運営LINEグループ通知"`。既存デプロイの `/exec` URL、実行ユーザー、アクセス設定を確認する。「LINE接続チェック」の Web アプリ版表示で `2026-12-10.1` を確認する。

## 2. Script Properties を確認し、OFF のまま配備確認する

本番の通知連携で確認するプロパティ名

- `GROUP_NOTIFICATION_LIVE`
- `GROUP_NOTIFICATION_ROUTES`
- `GROUP_NOTIFICATION_ADMIN_BASE_URL`
- `RESERVATION_WEBHOOK_SECRET`
- `LINE_CHANNEL_ACCESS_TOKEN`
- `SPREADSHEET_ID`
- `ADMIN_USERS`

専用テスト GAS で使うプロパティ名

- `GROUP_NOTIFICATION_LIVE`
- `GROUP_NOTIFICATION_TEST`
- `GROUP_NOTIFICATION_TEST_GROUP_ID`
- `GROUP_NOTIFICATION_TEST_RUN_ID`
- `GROUP_NOTIFICATION_TEST_EVENT_TYPE`
- `LINE_CHANNEL_ACCESS_TOKEN`
- `SPREADSHEET_ID`
- `ADMIN_USERS`

配備確認では `OFF` のまま、既存 Webhook と管理メニューの設定を引き継いでいることを点検する。GAS はこの状態で `group_notification` に `FAILED / GROUP_DELIVERY_DISABLED` を返し、LINE を呼び出さない。WEB 側の配信台帳では確定失敗となるため、OFF 期間中は次節の設定を配信ワーカーへ反映しても、運営向けの展開・送信が始まらないようにする。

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

## 4. 専用テストグループで確認する

1. 専用 LINE 公式アカウントの Messaging API 設定でグループ参加を許可する。テスト担当者だけの新規 LINE グループを作成し、そのテスト用アカウントを招待する。
2. テストチャネルの署名を検証する専用 Webhook で、ボット招待時の `join` イベントの `source.groupId` を確認する。参加済みなら、グループ内でテスト用メッセージを投稿し、署名検証済みのグループイベントから同じフィールドを確認する。取得した値を専用 GAS の `GROUP_NOTIFICATION_TEST_GROUP_ID` に設定する。
3. `npm run test-env:build` を実行し、生成された `build/test-env/all-in-one.gs` とテスト用マニフェストを専用 GAS のエディタに反映する。専用スプレッドシートに空の「送信ログ」タブを作り、そのシート、実行者の Google アカウント、テストチャネルのトークンを専用 GAS の Script Properties に設定する。
4. 専用 GAS で `GROUP_NOTIFICATION_LIVE=OFF`、`GROUP_NOTIFICATION_TEST=ON` とし、新しい `GROUP_NOTIFICATION_TEST_RUN_ID` を設定する。独立した試験では `GROUP_NOTIFICATION_ROUTES` を空欄にできる。
5. GAS エディタで `runGroupNotificationTest` を実行する。イベント種別を未設定にすると `REQUEST_RECEIVED` を送る。テストグループで「【テスト】【新規予約受付】」、送信ログで「成功」「イベントID」「送信ID」を確認する。同じ実行 ID で再実行して `duplicate: true`、同じ送信 ID、受信とログが各1件であることを確認する。
6. 実行 ID を変え、`GROUP_NOTIFICATION_TEST_EVENT_TYPE` に `FLIGHT_REMINDER`、`RESERVATION_CHANGE_REQUESTED`、`RESERVATION_CANCELLED`、`FLIGHT_CANCELLED` を順に指定する。前日通知、追加決済依頼額、全額返金額、一部返金額を確認する。一時エラーは「次回試行日時」以降に専用環境の再送トリガーまたは管理メニュー「失敗した通知を再送」で確認できる。初回を含め最大6試行、初回から23時間未満。「確認待ち」はグループの受信状況を確認する。

エディタ実行で確認できるのは専用テスト宛先への合成通知。署名付き `group_notification`、15種別の受付、再送時の同一キー、受付 ID 付き HTTP 409 の判定は `npm test` のモックで確認する。WEB と GAS の実接続試験が必要な場合は、両方を隔離し、テストチャネルに属する専用グループを使う。

## 5. LIVE を有効にする

1. テスト結果と運営宛先を照合し、個別承認後に本番 GAS の `GROUP_NOTIFICATION_LIVE=ON` に切り替える。
2. 合意した開始時刻に WEB の運営向け設定を適用し、ワーカーで反映を確認する。過去の通知を一括で起票すると重複し得るため、対象は開始時刻以降の予約イベントに限定する。
3. 最初の対象イベントで WEB の配信・試行台帳と運営グループの受信を照合する。通常の仮決済成功では `REQUEST_RECEIVED` が起票される。変更・追加決済、取消・返金の同一操作は購読条件が合えば各1通に集約される。LINE の一時制限・通信失敗は同じ配信行を再試行する。受付 ID のない HTTP 409 や結果不明のまま上限に達した場合は `UNKNOWN` のまま照合する。

## 停止と切り戻し

- **本番の即時停止**は GAS の `GROUP_NOTIFICATION_LIVE=OFF`。新規の LINE 呼び出しを止め、処理中の試行は WEB 台帳で受付結果を確認する。継続停止時は WEB の運営向け GAS 設定を適用前の状態に戻す。共有の URL・署名設定を別機能で使っている場合は、運営配信の設定だけを切り離す。停止中の確定失敗や受付不明を再開時に新しいキーで一括再送しない。
- **コードの切り戻し**は OFF と WEB 側停止を確認してから、Apps Script の「デプロイを管理」で同じデプロイ ID を編集し、バージョン 14 に戻す。CLI では `clasp deploy -i <既存デプロイID> -V 14`。同じ `/exec` URL がバージョン 14 を参照することを確認する。管理メニューがライブラリ HEAD を参照する場合は、Web アプリのバージョン切り替えと別に HEAD の復元要否を判断する。
- **試験の停止**は専用 GAS の `GROUP_NOTIFICATION_TEST=OFF`。専用の再送トリガーを停止し、必要に応じて専用ボットをテストグループから退出させる。

## 既存導線の確認

- WEB の V2 は与信成立後に `REQUEST_RECEIVED` を起票する。参照した WEB の GAS 呼び出しは V2 運営通知、LINE Webhook リレー、有人対応状態、チャット API。旧 `reservation_event` の送信元は確認されなかった。旧 GAS の `BOOKING_RECEIVED` は予約管理シートへの同期と、予約に紐づく顧客宛の通知を扱う。
- WEB カレンダーの当日選択は公式 LINE への「お問い合わせ」を表示する。LINE トークで「お問い合わせ」→「フライト予約について」→「オペレーターに相談」と進み、希望日時・人数などを送ると受付 ID が発行される。運営通知は既存の問い合わせ通知設定を使う。
- LINE の「予約確認」は SKY-／TEST- の本人確認と、SS- の V2 案内に対応する。SS- のリンクを表示するには ID管理の `V2_RESERVATION_CONFIRM_URL` と Script Properties の `V2_RESERVATION_CONFIRM_ALLOWED_HOST` が必要。
