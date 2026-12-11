# スタッフ限定 LIVE 予約の LINE 通知の配備手順（2026-12-10）

対象は既存のメイン GAS、公式 LINE、SS オペレーターの運営グループ、正式 WEB（Cloud Run）、LINE 通知ワーカー。一般顧客への通知は停止し、メールは指定されたスタッフ宛先に限る。配備、通常通知の切替、実通知、実課金はそれぞれ個別承認を得た担当者が実施する。

## 設定と照合

| 設定先 | 設定 | 内容 |
| --- | --- | --- |
| メイン GAS | `GROUP_NOTIFICATION_LIVE` | 初期配備は `OFF`。通常運営通知の承認後に `ON`。 |
| メイン GAS | `GROUP_NOTIFICATION_STAFF_LIVE_FROM` | 初期配備および検証終了後は削除。開窓時点の現在時刻を UTC の `YYYY-MM-DDTHH:mm:ss.sssZ` 形式（`Date.toISOString()`）で設定する。 |
| メイン GAS | `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL` | 初期配備および検証終了後は削除。開始時刻より未来かつ開始から最大3時間先の UTC の `YYYY-MM-DDTHH:mm:ss.sssZ` 形式（`Date.toISOString()`）を設定する。 |
| メイン GAS | `GROUP_NOTIFICATION_ROUTES` | 通常運営ルートのキー `cmx30fzvt0001s601z0d14aew` が SS オペレーターの現行グループを指すことを確認する。有効状態、対象イベント、スコープを WEB と照合する。 |
| メイン GAS | `GROUP_NOTIFICATION_ADMIN_BASE_URL` | 既存の認証付き HTTPS の `/admin/reservations`。WEB の `NOTIFICATION_GAS_ADMIN_BASE_URL` と完全一致させる。 |
| メイン GAS / WEB | `RESERVATION_WEBHOOK_SECRET` | 既存の共有 HMAC 鍵（Secret v2）。値・署名・リクエスト本文はログへ転記しない。 |
| メイン GAS | `LINE_CHANNEL_ACCESS_TOKEN` | 既存の公式 LINE チャネル用トークン。運営グループへの参加と登録済み宛先を設定画面で照合する。 |
| WEB ワーカー | `GAS_WEBAPP_URL` | 既存メイン GAS の HTTPS `/exec` URL。 |
| WEB ワーカー | `STAFF_LIVE_LINE_DESTINATION_ID` | 検証済み OPERATIONS 宛先 `cmx30fzvt0001s601z0d14aew`。 |
| 正式 WEB（Cloud Run）と LINE 通知ワーカー | `STAFF_LIVE_LINE_ALLOWED_UNTIL` | 初期配備および検証終了後はどちらも未設定。検証中のみ GAS 側と同じ UTC 期限を各実行先に設定する。 |

メイン GAS の `GROUP_NOTIFICATION_TEST` は `OFF` または未設定とする。GAS-B の管理メニューで使う `SkyStandard` のライブラリ参照モード・版を配備前に控える。作成済みのテスト専用資源は停止状態で保持する。

## 実施順（APOLLO 案の手順3〜6）

3. **メイン GAS を LIVE OFF で配備する。** LINE PR #4 の `6bc37040` と追補を含む版を使う。`npm test` の結果を確認し、現行デプロイ ID・版・アクセス設定と `/exec` のビルド ID を記録する。管理メニューが参照するメイン GAS の保存済みコード・マニフェストと `APP.BUILD` を控え、Web アプリのデプロイ版とは別に復元元として記録する。メイン GAS の許可窓の開始と終了、正式 WEB と LINE 通知ワーカーの期限がすべて未設定であることを照合し、`GROUP_NOTIFICATION_LIVE=OFF` で既存デプロイを更新する。メイン GAS の `/exec` の build `2026-12-11.1-chat-group-notify` を確認する。「LINE接続チェック」は疎通テストを断って Web アプリ版を照合し、「ID・URL設定チェック」と「トリガー状態確認」で管理メニューを点検する。固定参照版の場合は記録したライブラリ版を照合する。 [運営通知の配備と復元手順](deployment-group-notification-20261210.md)
4. **承認後、通常運営通知を切り替える。** スタッフ通知窓を閉じたまま、新旧ワーカーと手動実行・再試行を停止し、進行中実行が0件であることを確認する。旧ワーカーの最終実行より先に、対象 Digest で版 `2` への混入照合と隔離を行い、取得・再試行可能な混入が0件であることを確認する。その後に旧ワーカーを最終実行し、停止後に進行中実行と旧経路の未送信が各0件であることを台帳で確認する。合意した UTC 開始時刻を WEB の `NOTIFICATION_GAS_FROM_TIME` に設定し、GAS を `GROUP_NOTIFICATION_LIVE=ON` にして対応済みワーカーだけを有効にする。実行版とスケジューラーの参照先を照合する。 [旧ワーカーとの混入照合](#旧ワーカーとの混入照合)
5. **承認と SS オペレーターへの事前周知後、検証時間帯だけ二重鍵を開く。** 指定スタッフのメール許可リストを照合する。
   1. メイン GAS に現在の UTC 時刻を `GROUP_NOTIFICATION_STAFF_LIVE_FROM` として、共通の期限を `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL` として設定する。本番メイン GAS の Script Properties で両端と `GROUP_NOTIFICATION_LIVE=ON` の反映を照合し、反映時刻を記録する。
   2. 正式 WEB（Cloud Run）と LINE 通知ワーカーにそれぞれ GAS と同じ `STAFF_LIVE_LINE_ALLOWED_UNTIL` を設定する。受付・承認のトラフィックを受ける正式 WEB のリビジョンと、スケジューラーが起動するワーカーの実行版・実効設定を照合し、各反映時刻を記録する。
   3. 全設定の反映を照合してから検証用スタッフ予約（12–14 時枠）を作成し、受付 LINE とメールを照合する。別途実課金の承認を得て管理者が承認・売上確定し、承認 LINE とメールを照合する。LINE は両方とも先頭が「【テスト予約】」で、予約 ID、SS-予約番号、金額が一致することを確認する。
   4. 検証終了・中止時はスタッフ検証の受付・承認と版 `7` の手動実行・再試行を止める。正式 WEB と LINE 通知ワーカーの `STAFF_LIVE_LINE_ALLOWED_UNTIL` を解除し、両方の実行先への反映を照合する。続いてメイン GAS の `GROUP_NOTIFICATION_STAFF_LIVE_FROM` と `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL` を削除し、反映を照合する。各反映時刻を記録し、進行中の試行を台帳で照合する。通常運営通知の承認が継続していれば `GROUP_NOTIFICATION_LIVE=ON` を維持する。
6. **台帳を読み取り確認する。** 版 `7` の受付・承認イベントと SS オペレーター向け LINE 配信が各種別1件、版 `2` への混入と一般顧客宛が各0件であることを確認する。メールは指定スタッフ宛先だけに届いたことを確認する。対象予約が売上集計・運航スケジュール・通常販売在庫に含まれないことを照合する。LINE が受理済みまたは結果不明の試行は受信記録と突き合わせる。

## 受信、期限、再試行

- WEB は予約の同意版 `staff-live-payjp-v2-v1` で識別し、版 `7` のまま起票・取得・再試行する。WEB で起票時とワーカー送信時の有効な期限を照合し、WEB の許可窓が閉じていた期間のイベントは `SKIPPED / STAFF_LIVE_NOT_PERMITTED` で確定する。再度窓を開いても遡及送信しない。旧ワーカー（版 `2`・`6`）からの隔離は、復帰予定の Digest も含めて照合する。
- 署名は既存の `group_notification.v1.<ts>.<payload>` に対する HMAC-SHA256。本文の `occurredAt` も署名対象。本文は版 `7`、`recipientKey: staff-live-line`、真偽値の `safeSnapshot.staffLive: true` と `safeSnapshot.test: true`、SS-予約番号、`REQUEST_RECEIVED` または `REQUEST_APPROVED` を使う。`routeVersion` は通常運営と同様に `JSON.stringify(["group-notification-v2", groupId, adminBase])` から既存の UUID v4 方式で生成する。
- GAS は署名済みの `occurredAt` を受信時に、`FROM` と `UNTIL` を受信時と LINE プッシュ直前に検証する。各値は実在する UTC 日時の `Date.toISOString()` 形式と完全一致する必要がある。両時点で `occurredAt` が `FROM` 以上かつ `UNTIL` 以下、現在時刻が `UNTIL` 以下、窓の長さが0より大きく3時間以内であることを照合する。日時や設定の欠落・不正、窓外の発生、期限切れ、スタッフ識別条件の欠落は `FAILED / STAFF_LIVE_NOT_PERMITTED` を返す。イベント発生時刻から23時間でも失効する。先行試行の受付結果が不明な場合は WEB 台帳で `UNKNOWN` を維持し、試行履歴と LINE の受信記録で照合する。
- WEB は配信本文と `retryKey` を固定し、GAS は `JSON.stringify(["group-notification-staff-live-v1", eventId, reservationId, type])` から同一イベントの LINE 用キーを生成する。LINE の 2xx と有効な受付 ID 付き 409 は `ACCEPTED`、受付 ID のない 409 は `UNKNOWN`。一時エラーの再試行は初回を含め最大6回で、両側の許可窓と23時間期限の範囲内に限る。結果不明の試行を新しいイベント・キーで再送しない。

## 旧ワーカーとの混入照合

旧ワーカーの最終実行前と、切り戻し後の再開前に、それぞれ以下を実施する。旧・新スケジューラーと手動実行・再試行を止め、進行中実行が0件になってから、ENGINE が対象 Digest の実際のスキーマ・取得条件と下記の読み取り用クエリを照合する。承認済みの担当者が結果と隔離履歴を確認する。

```sql
BEGIN TRANSACTION READ ONLY;
WITH mixed_events AS (
  SELECT e.id, e."expandedAt"
  FROM public."NotificationEvent" e
  WHERE e."routingPolicyVersion" = 2
    AND (
      e."safeSnapshot" ? 'staffLive'
      OR EXISTS (
        SELECT 1 FROM public."ReservationRequest" r
        WHERE r."reservationId" IN (e."reservationId", e."reservationRequestId")
          AND r."consentVersion" = 'staff-live-payjp-v2-v1'
      )
      OR EXISTS (
        SELECT 1 FROM public."NotificationDelivery" d
        WHERE d."eventId" = e.id AND d.channel = 'LINE'
          AND d."recipientKey" = 'staff-live-line'
      )
    )
), mixed_deliveries AS (
  SELECT d.id, d.status
  FROM public."NotificationDelivery" d
  JOIN mixed_events e ON e.id = d."eventId"
  WHERE d.channel = 'LINE'
)
SELECT
  (SELECT count(*) FROM mixed_events) AS mixed_events,
  (SELECT count(*) FROM mixed_deliveries) AS mixed_line_deliveries,
  (SELECT count(*) FROM mixed_events WHERE "expandedAt" IS NULL) AS unexpanded_events,
  (SELECT count(*) FROM mixed_deliveries d
    WHERE d.status IN ('PENDING', 'RETRY_WAIT', 'SENDING')
       OR EXISTS (
         SELECT 1 FROM public."FlightReminderRetry" r WHERE r."deliveryId" = d.id
       )) AS sendable_deliveries,
  (SELECT count(*) FROM public."NotificationDeliveryAttempt" a
    JOIN mixed_deliveries d ON d.id = a."deliveryId"
    WHERE a."finishedAt" IS NULL) AS unfinished_attempts;
ROLLBACK;
```

混入があれば停止を継続し、台帳と旧ワーカーの直接送信記録で照合する。承認済みの担当者が対象 Digest の展開・自動取得・手動再試行・リマインダー再試行の条件に従い、混入したイベントと配信行を隔離する。結果不明は `UNKNOWN` として履歴を保存し、同じクエリを再実行する。旧ワーカーの最終実行または切り戻し後の再開の前に `unexpanded_events`、`sendable_deliveries`、`unfinished_attempts` がすべて0件であることを確認する。

## 停止と切り戻し

1. 手順5のとおり正式 WEB・LINE 通知ワーカー、メイン GAS の順にスタッフ通知窓を閉じ、各反映を照合する。切り戻す場合はさらに `GROUP_NOTIFICATION_LIVE=OFF` にし、新旧ワーカーの起動と手動再試行を止め、進行中の試行が0件であることを台帳で照合する。
2. 停止状態で同じデプロイ ID を配備前に記録した承認済みの GAS 版へ戻し、WEB のワーカーと設定を承認済みの復帰先へ戻す。版 `7` の行は台帳に保持し、復帰するワーカーが版 `7` を取得・再試行しないことと、旧経路の未送信が0件であることを確認する。
3. 同じ `/exec` の `build` とデプロイ版を配備前の記録に照合する。管理メニューの `SkyStandard` が HEAD を参照する場合は、手順3で控えた、管理メニューが参照するメイン GAS の保存済みコード・マニフェストをメイン GAS に復元し、その `APP.BUILD` と参照設定を記録に照合する。固定版参照の場合は記録したライブラリ ID・版を照合する。管理メニューの疎通テストでは「いいえ」を選ぶ。 [運営通知の切り戻し手順](deployment-group-notification-20261210.md#停止と切り戻し)
4. 復帰先 Digest で版 `2` の混入照合と隔離を再実施し、取得・再試行可能な混入が0件であることを確認する。スタッフ通知窓が正式 WEB・LINE 通知ワーカー・メイン GAS で閉じていることを再照合し、承認後に通常通知だけを再開する。 [旧ワーカーとの混入照合](#旧ワーカーとの混入照合)
