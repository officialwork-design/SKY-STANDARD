# スタッフ限定 LIVE 予約の LINE 通知の配備手順（2026-12-10）

対象は既存のメイン GAS、公式 LINE、SS オペレーターの運営グループ、WEB 通知ワーカー。一般顧客への通知は停止し、メールは指定されたスタッフ宛先に限る。配備、通常通知の切替、実通知、実課金はそれぞれ個別承認を得た担当者が実施する。

## 設定と照合

| 設定先 | 設定 | 内容 |
| --- | --- | --- |
| メイン GAS | `GROUP_NOTIFICATION_LIVE` | 初期配備は `OFF`。通常運営通知の承認後に `ON`。 |
| メイン GAS | `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL` | 初期配備および検証終了後は削除。検証中のみ、現在より未来かつ最大3時間先の UTC ISO 8601（末尾 `Z`）を設定する。 |
| メイン GAS | `GROUP_NOTIFICATION_ROUTES` | 通常運営ルートのキー `cmx30fzvt0001s601z0d14aew` が SS オペレーターの現行グループを指すことを確認する。有効状態、対象イベント、スコープを WEB と照合する。 |
| メイン GAS | `GROUP_NOTIFICATION_ADMIN_BASE_URL` | 既存の認証付き HTTPS の `/admin/reservations`。WEB の `NOTIFICATION_GAS_ADMIN_BASE_URL` と完全一致させる。 |
| メイン GAS / WEB | `RESERVATION_WEBHOOK_SECRET` | 既存の共有 HMAC 鍵（Secret v2）。値・署名・リクエスト本文はログへ転記しない。 |
| メイン GAS | `LINE_CHANNEL_ACCESS_TOKEN` | 既存の公式 LINE チャネル用トークン。運営グループへの参加と登録済み宛先を設定画面で照合する。 |
| WEB ワーカー | `GAS_WEBAPP_URL` | 既存メイン GAS の HTTPS `/exec` URL。 |
| WEB ワーカー | `STAFF_LIVE_LINE_DESTINATION_ID` | 検証済み OPERATIONS 宛先 `cmx30fzvt0001s601z0d14aew`。 |
| WEB ワーカー | `STAFF_LIVE_LINE_ALLOWED_UNTIL` | 初期配備および検証終了後は未設定。検証中のみ GAS 側と同じ UTC 期限を設定する。 |

メイン GAS の `GROUP_NOTIFICATION_TEST` は `OFF` または未設定とする。GAS-B のライブラリ参照モード・版を配備前に控える。作成済みのテスト専用資源は停止状態で保持する。

## 実施順（APOLLO 案の手順3〜6）

3. **メイン GAS を LIVE OFF で配備する。** LINE PR #4 の `6bc37040` と追補を含む版を使う。`npm test` の結果を確認し、現行デプロイ ID・版・アクセス設定、`/exec` のビルド ID、管理メニューの参照版と復元元コードを控える。両方の期限を未設定にし、`GROUP_NOTIFICATION_LIVE=OFF` で既存デプロイを更新する。メイン GAS の `/exec` の build `2026-12-10.5` を確認する。「LINE接続チェック」は疎通テストを断って Web アプリ版を照合し、「ID・URL設定チェック」と「トリガー状態確認」で管理メニューを点検する。固定参照版の場合は記録したライブラリ版を照合する。 [運営通知の配備と復元手順](deployment-group-notification-20261210.md)
4. **承認後、通常運営通知を切り替える。** 両方のスタッフ通知期限を閉じたまま、旧ワーカーを最終実行し、停止後に進行中実行と旧経路の未送信が各0件であることを台帳で確認する。旧ワーカーの手動実行・再試行も停止する。合意した UTC 開始時刻を WEB の `NOTIFICATION_GAS_FROM_TIME` に設定し、GAS を `GROUP_NOTIFICATION_LIVE=ON` にして対応済みワーカーだけを有効にする。先行する候補配備の実行版とスケジューラーの参照を照合する。
5. **承認と SS オペレーターへの事前周知後、検証時間帯だけ二重鍵を開く。** 指定スタッフのメール許可リストを照合する。同じ UTC 期限をメイン GAS、次に WEB ワーカーへ設定し、設定が両方で反映された時刻を記録する。その時刻以降に検証用スタッフ予約（12–14 時枠）を作成し、受付 LINE とメールを照合する。別途実課金の承認を得て管理者が承認・売上確定し、承認 LINE とメールを照合する。LINE は両方とも先頭が「【テスト予約】」で、予約 ID、SS-予約番号、金額が一致することを確認する。検証の終了・中止時は直ちにメイン GAS の `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL` を削除し、WEB の `STAFF_LIVE_LINE_ALLOWED_UNTIL` を解除する。スタッフ検証の受付・承認と版 `7` の手動実行・再試行を閉じ、両側の設定反映と進行中の試行を台帳で照合する。通常運営通知の承認が継続していれば `GROUP_NOTIFICATION_LIVE=ON` を維持する。
6. **台帳を読み取り確認する。** 版 `7` の受付・承認イベントと SS オペレーター向け LINE 配信が各種別1件、版 `2` への混入と一般顧客宛が各0件であることを確認する。メールは指定スタッフ宛先だけに届いたことを確認する。対象予約が売上集計・運航スケジュール・通常販売在庫に含まれないことを照合する。LINE が受理済みまたは結果不明の試行は受信記録と突き合わせる。

## 受信、期限、再試行

- WEB は予約の同意版 `staff-live-payjp-v2-v1` で識別し、版 `7` のまま起票・取得・再試行する。両側の許可窓が開いている間に発生した予約・承認だけを送る。WEB で起票時刻と送信時刻を照合し、閉じていた期間のイベントは `SKIPPED / STAFF_LIVE_NOT_PERMITTED` で確定する。再度窓を開いても遡及送信しない。旧ワーカー（版 `2`・`6`）からの隔離は、復帰予定の Digest も含めて照合する。
- 署名は既存の `group_notification.v1.<ts>.<payload>` に対する HMAC-SHA256。本文は版 `7`、`recipientKey: staff-live-line`、真偽値の `safeSnapshot.staffLive: true` と `safeSnapshot.test: true`、SS-予約番号、`REQUEST_RECEIVED` または `REQUEST_APPROVED` を使う。`routeVersion` は通常運営と同様に `JSON.stringify(["group-notification-v2", groupId, adminBase])` から既存の UUID v4 方式で生成する。
- GAS は受信時と LINE プッシュ直前に許可期限を確認する。LINE への試行前に期限が切れた場合やスタッフ識別条件が欠落した場合は `FAILED / STAFF_LIVE_NOT_PERMITTED` を返す。イベント発生時刻から23時間でも失効する。先行試行の受付結果が不明な場合は WEB 台帳で `UNKNOWN` を維持し、試行履歴と LINE の受信記録で照合する。
- WEB は配信本文と `retryKey` を固定し、GAS は `JSON.stringify(["group-notification-staff-live-v1", eventId, reservationId, type])` から同一イベントの LINE 用キーを生成する。LINE の 2xx と有効な受付 ID 付き 409 は `ACCEPTED`、受付 ID のない 409 は `UNKNOWN`。一時エラーの再試行は初回を含め最大6回で、両側の許可窓と23時間期限の範囲内に限る。結果不明の試行を新しいイベント・キーで再送しない。

## 旧ワーカーとの混入照合

旧・新スケジューラーと手動実行を止め、進行中実行が0件になってから、ENGINE が対象 Digest の実際のスキーマ・取得条件と下記の読み取り用クエリを照合する。承認済みの担当者が結果と隔離履歴を確認する。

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

混入があれば停止を継続し、台帳と旧ワーカーの直接送信記録で照合する。未送信の行は再取得・再試行の対象から隔離し、結果不明は `UNKNOWN` として履歴を保存する。再開前に `unexpanded_events`、`sendable_deliveries`、`unfinished_attempts` がすべて0件であることを確認する。

## 停止と切り戻し

1. 手順5のとおりスタッフ通知の期限を両側で閉じる。通常通知も止める場合は `GROUP_NOTIFICATION_LIVE=OFF` にし、新旧ワーカーの起動と手動再試行を止め、進行中の試行を台帳で照合する。
2. 停止状態で同じデプロイ ID を配備前に記録した承認済みの GAS 版へ戻し、WEB のワーカーと設定を承認済みの復帰先へ戻す。版 `7` の行は台帳に保持し、復帰するワーカーが版 `7` を取得・再試行しないことと、旧経路の未送信が0件であることを確認する。
3. 同じ `/exec` の `build` とデプロイ版を配備前の記録に照合する。GAS-B が HEAD 参照なら保存済みのコードとマニフェストも復元し、固定版参照なら記録したライブラリ版を照合する。管理メニューの疎通テストでは「いいえ」を選ぶ。承認後に通常通知だけを再開し、スタッフ通知の期限は閉じたままにする。 [運営通知の切り戻し手順](deployment-group-notification-20261210.md#停止と切り戻し)
