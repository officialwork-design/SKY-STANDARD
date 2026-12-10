# スタッフ限定 LIVE 予約の LINE 通知

> 専用環境の追加構築は中止。以下は LINE PR #4 の専用構成の記録。今後の構成は [既存 LINE・メイン GAS を使う提案](proposal-existing-line-20261210.md)を参照する。

スタッフ限定 LIVE の予約受付と承認を、承認済みテスト LINE グループへ送る。業務 ID 17 の 50 円プランを使う検証が対象。予約・課金・送信・本番切替はそれぞれの承認範囲内で実施し、一般受付は停止を維持する。

## WEB PR #14 が満たす GAS の受信契約

WEB の現行スナップショットはスタッフ LIVE の LINE イベントを通常 LIVE と同じ版 `2` で保存し、スタッフ用トークンで LINE に直接送信する。以下の契約に合わせて起票・配信を変更し、専用 GAS への接続に切り替える。

| `routingPolicyVersion` | 用途 |
| --- | --- |
| `0` | 配送対象外 |
| `1` | MOCK LINE |
| `2` | 通常 LIVE LINE |
| `3` / `4` | TEST / LIVE メール |
| `5` | デモ TEST LINE |
| `6` | 顧客専用 LINE イベント・LINE リマインダー |
| **`7`** | **スタッフ限定 LIVE LINE** |

- 起票時はスタッフ LIVE の識別を予約の同意版から行い、LINE イベントを `2` に保存しない。新ワーカーの展開・取得・再試行は、専用経路で `7` と `staffLive: true` の両方を確認する。`7` は通常運営・顧客 LINE の展開や旧ワーカーの対象外にする。専用設定が欠ける場合は保留し、通常 GAS・直接 LINE 送信へのフォールバックを設けない。メールはスタッフ用許可リストと既存のメール経路で照合する。
- 既存の署名付き `group_notification` を使う。外形は `{kind, ts, payload, sig}`、`ts` は Unix ミリ秒、`payload` は JSON 文字列、`sig` は HMAC-SHA256 の16進表記。署名対象は `group_notification.v1.<ts>.<payload>`。GAS の時刻許容差は ±5分。
- 本文には既存の `payloadVersion: 1`、`channel: "LINE"`、`audience: "OPERATIONS"`、`eventId`、`eventKey`、`reservationId`、`occurredAt`、`routeVersion`、`retryKey` を含め、`routingPolicyVersion: 7` と `recipientKey: "staff-live-line"` を指定する。`safeSnapshot` に真偽値の `staffLive: true` と `test: true`、SS-予約番号、搭乗日時、人数、金額（円の数字文字列）を保持する。型検証・スナップショット作成時も識別子を保持する。種別は `REQUEST_RECEIVED` と `REQUEST_APPROVED` の2つのみ。
- 起票から展開・取得・再試行まで、版 `7` と両方の `safeSnapshot` フラグを保持する。展開後は `recipientKey` を保存し、送信前にも3条件と宛先キーを照合する。`staffLive` フィールドは `safeSnapshot` に置く。GAS はトップレベルの `staffLive`・`test`、文字列の `"true"`、版・宛先キーの欠落や不一致を拒否する。
- `routeVersion` は UTF-8 の `JSON.stringify(["group-notification-staff-live-v1", groupId, adminBase, botBasicId])` を SHA-256 でハッシュし、先頭16バイトの version・variant を UUID v4 形式に整える。既存 WEB の `groupRouteVersion` と同じ変換を使い、入力配列を上記に置き換える。3つの設定値は専用 GAS と完全一致させる。宛先 ID は送信ペイロードに記載しない。
- 本文、宛先構成、配信行の `retryKey`（UUID v4）を固定し、再試行では署名時刻と署名のみを更新する。GAS はスタッフ LIVE の LINE 用キーを `JSON.stringify(["group-notification-staff-live-v1", eventId, reservationId, type])` から同じ UUID 方式で生成する。並行実行や同じイベントへの配信行の再作成でも LINE に同じキーを渡す。受付と承認は別のキーになる。イベント ID・発生時刻は不変とし、再起票で結果不明を解消しない。

### 試行結果と再送

| GAS の応答 | WEB ワーカーの扱い |
| --- | --- |
| `ACCEPTED` | LINE の 2xx、または有効な `X-Line-Accepted-Request-Id` 付き 409。配信行と試行履歴を更新し、再送を終える。端末の実受信は検証担当者が照合する。 |
| `RETRY` | 一時的な 429、5xx、通信障害。バックオフと応答の `delayMs`（`Retry-After`）の長い方を採用し、同じ配信行を再試行する。GAS からの応答消失も同じ本文で再試行する。 |
| `FAILED` | 署名・設定・ルート不一致、送信停止、月間クォータなど。原因コードを記録する。先行試行に結果不明があれば `UNKNOWN` を維持し、宛先やキーの変更を伴う再送は行わない。 |
| `UNKNOWN` | 受付 ID のない 409、またはイベント発生から23時間の経過。試行履歴とテストグループの受信を照合し、再送を止める。 |

自動再試行の上限は初回を含む6回かつイベント発生から23時間未満。GAS は受信時と、ボット照合およびロック取得を終えたプッシュ直前に期限を確認する。再試行の待機で期限に達する場合はワーカーで終端化する。受付・承認には「テスト｜スタッフ限定 LIVE」、SS-予約番号、内部予約 ID、合計金額を表示し、「新規予約受付／承認待ち」と「予約確定」を区別する。

## APOLLO 向け設定

設定値の登録・照合は権限のある担当者が管理画面で行い、秘密値・署名・リクエスト本文を端末出力、チケット、作業ログへ転記しない。

| 場所 | 設定名と用途 |
| --- | --- |
| 専用テスト GAS の Script Properties | `GROUP_NOTIFICATION_STAFF_LIVE=OFF` で初期配備。`ON` は承認後のみ。併せて `GROUP_NOTIFICATION_TEST=ON`、`GROUP_NOTIFICATION_LIVE=OFF` がスタッフ LIVE の送信条件。 |
| 専用テスト GAS の Script Properties | `GROUP_NOTIFICATION_TEST_GROUP_ID` は署名検証済みのテストグループ ID。`GROUP_NOTIFICATION_STAFF_LIVE_BOT_BASIC_ID` は検証済みテストボットの Basic ID。`LINE_CHANNEL_ACCESS_TOKEN` はそのテストボット用。 |
| 専用テスト GAS の Script Properties | `GROUP_NOTIFICATION_ROUTES` に最新の運営用グループ一覧を登録する。無効ルートも含め、テストグループ ID が1件でも一致すると停止する。`GROUP_NOTIFICATION_ADMIN_BASE_URL` は認証付き HTTPS の `/admin/reservations`。デモ TEST の `/admin/payjp-test/reservation` と設定を分ける。 |
| 専用テスト GAS の Script Properties | `STAFF_LIVE_RESERVATION_WEBHOOK_SECRET` にスタッフ LIVE 専用 GAS とワーカーが共有する HMAC 鍵を設定する。通常運営 GAS や Phase 6a デモとは異なる鍵を使い、スタッフ LIVE 専用 GAS の `RESERVATION_WEBHOOK_SECRET` は未設定にする。専用鍵を旧プロパティに登録済みの場合は、停止状態で移して旧プロパティを削除する。 |
| Secret Manager / LINE ワーカー | スタッフ専用鍵の Secret リソース名の提案は `sky-standard-test-staff-live-reservation-webhook-secret`。固定バージョンを `STAFF_LIVE_RESERVATION_WEBHOOK_SECRET`（ENGINE との環境変数名案）として LINE ワーカーに注入し、通常運営用の `RESERVATION_WEBHOOK_SECRET` と分ける。個別承認後に当該実行主体へこの Secret の参照権限を付与する。 |
| LINE ワーカー | 接続先と照合用設定の環境変数名案は `STAFF_LIVE_GAS_WEBAPP_URL`（専用 GAS の HTTPS `/exec`）、`STAFF_LIVE_GAS_ADMIN_BASE_URL`、`STAFF_LIVE_LINE_GROUP_ID`、`STAFF_LIVE_LINE_BOT_BASIC_ID`。宛先キー `staff-live-line` は通常運営ルートの JSON に登録しない。LINE トークンは専用 GAS 側に置く。 |
| 通常運営 GAS | 関連版を反映する場合は `GROUP_NOTIFICATION_LIVE=OFF` でステージし、通常運営の有効化は個別承認で管理する。`GROUP_NOTIFICATION_STAFF_LIVE` を `OFF`、`GROUP_NOTIFICATION_TEST` を `OFF` または未設定とする。既存の署名鍵は運営用に維持する。 |

### HMAC 鍵のローテーション

1. 専用ワーカーの取得・送信を停止し、進行中の試行を待って台帳の結果を照合する。専用 GAS の `GROUP_NOTIFICATION_STAFF_LIVE=OFF` を確認する。鍵更新中に業務イベントを送ると確定失敗になるため、ワーカーを停止したまま進める。
2. Secret Manager に新バージョンを登録し、専用 GAS の `STAFF_LIVE_RESERVATION_WEBHOOK_SECRET` を新値に入れ替える。ワーカーの参照先を新しい固定バージョンへ更新する。両側が受け付ける鍵はそれぞれ1つ。再試行では、同じ保存済み本文を新しい鍵と時刻で署名する。
3. 承認済みの隔離試験で新設定を照合する。復帰時は GAS の送信有効化、ワーカー再開の順に行う。不具合時は停止状態で GAS とワーカーの両方を旧鍵へ戻す。復帰と切り戻し期間の終了を確認してから旧 Secret バージョンを無効化する。

## 配備順

1. **旧プロパティの削除を確認してから、GAS 最新版を停止状態で配備する。**
   - 専用テスト GAS の送信元ジョブを止め、進行中の試行を照合し、`GROUP_NOTIFICATION_STAFF_LIVE=OFF`、`GROUP_NOTIFICATION_LIVE=OFF`、`GROUP_NOTIFICATION_TEST=OFF` を確認する。
   - 権限のある担当者が対象 GAS に紐付く管理メニューの「ID・URL設定チェック」を開き、秘密情報欄で `RESERVATION_WEBHOOK_SECRET` が「未設定」であることを読み取りで確認する。対象 GAS の「プロジェクトの設定」→「スクリプト プロパティ」ではキー名だけを照合し、旧キーの行自体がないことを確認する。作業記録はキーの有無と診断結果だけを記載し、値は表示・転記しない。
   - **旧キーが残っている、診断が「OK」を示す、または削除済みと確認できない場合は配備を中断する。** 停止中に専用鍵を `STAFF_LIVE_RESERVATION_WEBHOOK_SECRET` に移し、旧キーを削除して再確認する。通常運営 GAS の予約通知鍵は維持する。
   - `npm test` とビルドを確認し、専用プロジェクト・シート・チャネルへ `npm run test-env:build` の成果物を配備する。専用 `/exec` の build `2026-12-10.4` を確認する。管理メニューの「LINE接続チェック」と「接続・設定診断」でも、対象に紐付くライブラリと `/exec` の版を記録と照合する。`2026-12-10.3` が返れば旧版として扱い、停止を維持する。本番 GAS の受信防御も更新対象なら `src/gas` のみを、既存の [運営通知の配備手順](deployment-group-notification-20261210.md) に沿って送信停止状態で配備する。
2. **WEB 側の GAS 接続設定を準備する。** 専用 URL・設定・Secret の固定バージョンをワーカーに指定し、ジョブ／スケジューラーの切替前の Digest、GAS の直前のデプロイ版番号と `/exec` の `build`、管理メニューの参照モードと復元元のビルド ID を控える。スタッフ LIVE の受付ゲートと新ワーカーの実行は保留する。ENGINE の起票・ワーカー対応と GUARD のレビュー・CI を確認する。
3. **テストグループと停止中の受信口を確認する。** 検証担当者は、テストボットの参加と署名検証済みの `join` 記録から設定されたグループ ID を照合する。専用ボットの Basic ID と全運営ルートの除外を確認する。承認済みの隔離試験では、手順1の鍵設定を確認してから停止中の専用 `/exec` に検証リクエストを送る。`group_notification` は `GROUP_DELIVERY_DISABLED`、旧 `reservation_event` は専用鍵で署名した空の JSON オブジェクト（`payload` は文字列 `"{}"`）で `ok: false, error: not_configured` を期待する。応答 JSON のエラーコードのみを記録し、予約管理・送信ログに追加がないことと LINE の送信が発生していないことを確認する。期待と異なる場合は停止を維持する。業務予約イベントの実送信は手順6で行う。
4. **旧ワーカーを停止し、下記の再開条件を満たす。** 受付を閉じたまま、稼働予定の Web とワーカーの版を照合する。送信先をモックにした検証で、旧 Digest は版 `7` を展開・取得・再試行せず、新 Digest は専用経路だけで版 `7` を展開・取得・再試行することを確認する。未展開イベントと `PENDING`・`RETRY_WAIT`・期限切れリースの `SENDING` 配信行をそれぞれ検証し、手動再試行も確認する。専用 GAS の設定欠落・接続失敗時に通常 GAS と LINE 直接送信へ流れないことを確認する。
5. **承認後に専用 GAS と新ワーカーを有効化する。** 専用環境で `GROUP_NOTIFICATION_TEST=ON`、`GROUP_NOTIFICATION_STAFF_LIVE=ON`、`GROUP_NOTIFICATION_LIVE=OFF` を確認する。旧スケジューラーを停止したまま新スケジューラーだけを再開し、対応済み Web のスタッフ LIVE 受付を検証予約に限って開く。
6. **LINE とメールの実受信を照合する。** 承認された検証予約1件について受付・承認を行い、同じ SS-番号で、テストグループに LINE が各1件、許可されたアドレスにメールが規定どおり届くことを確認する。承認には実課金の個別承認が必要。運営グループへの配信行・送信が0件であることと、通常業務からの分離を確認する。

## 切替と切り戻しに共通する再開条件

GAS はスタッフ識別子（`staffLive` フィールド、版 `7`、宛先 `staff-live-line`）付きの通知に、専用経路の全条件と専用鍵を要求する。`GROUP_NOTIFICATION_LIVE=OFF` は本ビルドの旧 `reservation_event` も予約同期・送信ログ登録・送信の前に止める。旧ワーカーの直接送信と、識別子がすべて欠落した通常形式の通知は WEB 側で止める。

ENGINE は PR #14 に、配備・復帰予定のワーカー Digest ごとの結果を記録する。モックで受付・承認の版 `7` が専用 GAS だけへ送られること、条件の欠落や専用設定・通信障害で旧経路へ流れないこと、旧 Digest が版 `7` を展開・取得・自動／手動再試行しないことを確認する。版 `2` の照合はスタッフ識別子がすべて欠落したケースも対象とし、未展開イベント、顧客・運営の配信行、手動再試行要求、進行中の試行を含める。対象 Digest の実際の取得条件で隔離済みの行が再取得されないことを検証し、承認済みの切替作業で手順4の件数を記録する。

1. スタッフ LIVE の受付・承認経由の起票を停止する。旧・新スケジューラーを停止し、対象ジョブの手動起動と管理画面からの再試行も止める。ジョブの実行一覧で進行中実行が 0 件になったことを確認する。リース期限切れだけで実行終了とは判定せず、試行台帳と照合する。
2. ENGINE が対象 Digest のスキーマと取得条件に照らして、下記の読み取り専用クエリ案を確定する。予約の同意版で識別子が落ちたイベントも拾い、展開済み配信は顧客・運営の両方を対象にする。`mixed_*` は履歴を含む混入件数、残り3項目は再開判定に使う。承認済みの担当者が停止中に実行し、時刻・対象 Digest・件数を記録する。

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

3. 混入があれば停止を継続し、候補を配信・試行台帳と旧ワーカーの直接送信記録に照合する。既知のスタッフ予約は予約 ID 台帳とも突合し、上記条件で拾えない既知の行は ENGINE が照合条件に追加する。隔離は ENGINE が確認した承認済みの手段で行う。未展開イベントは配信行を追加せず `expandedAt` を確定して展開候補から外す。展開済みの待機行は送信試行がなければ `SKIPPED`、試行結果が確定できなければ `UNKNOWN` とし、取得と自動・手動再試行から除外する。待機中の手動再試行要求も無効化する。受付済みの行は結果と受付 ID を保持し、イベント、配信・試行の履歴、冪等キーを保存する。結果不明の行の再送や版 `7` への再起票は行わない。
4. 再照合で `unexpanded_events`、`sendable_deliveries`、`unfinished_attempts` がすべて 0 件であることを確認する。`mixed_*` に履歴が残る場合は全件の隔離と履歴照合を完了し、復帰予定の Digest で手動再試行を含めて再取得されないことを確認する。いずれかを確認できない場合は受付と該当ジョブの停止を維持する。

## 切り戻し

1. 専用 GAS の `GROUP_NOTIFICATION_STAFF_LIVE` を `OFF` にする。スタッフ LIVE 受付・承認経由の起票、新旧スケジューラー、手動起動・再試行を停止する。上記と同じ手順で進行中実行、版 `2` のイベント・配信行、直接送信の試行履歴を照合し、再開条件3項目が 0 件になるまで停止する。既に LINE に渡ったリクエストは台帳と受信記録で照合する。
2. 停止状態で承認済みの GAS 版・ワーカー Digest に戻す。復帰する Digest が版 `7` の未展開イベントと展開済み配信行を展開・取得・自動／手動再試行の全経路で除外できることをモックで確認する。版 `7` の行は同じ版・宛先・冪等キーのまま保留する。復帰先 GAS に専用鍵を旧プロパティとして設定しない。
3. 同じ `/exec` が承認済みの復帰先デプロイ版を参照し、ヘルスチェックが記録した復帰先ビルド ID を返すことを確認する。管理メニューは参照モードと復元元の版を個別に照合する。復帰先が `2026-12-10.3` の場合は旧版として記録し、スタッフ LIVE の受付・送信は停止を維持する。復帰後の再開条件を確認し、承認後に通常通知のスケジューラーだけを再開する。
