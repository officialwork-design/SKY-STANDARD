# 通知の重複排除と予約番号の連携契約

V2 予約通知には、BACK の `NotificationEvent` と配信台帳を使用する。対象イベントと BACK 草案の照合結果は [Phase 7.3 契約照合](phase7-3-contract-reconciliation.md) に記載する。

## 業務イベントと予約の識別

- BACK/V2 は確定した予約・決済状態と通知イベントを同じトランザクションで保存する。ワーカーが参照するのはコミット済みイベント。申請・決済処理の開始、Webhook の受信、処理中、照合失敗、ロールバックから完了通知を起票しない。
- 共通キーは BACK が保存した `NotificationEvent.eventKey`。形式は `<reservationId>:<type>[:<operationKey>]`。LINE 側は再配信時も値をそのまま扱う。`eventKey` の一意制約で起票を重複排除する。DB 行 ID の `NotificationEvent.id` は配信行が参照する内部 ID。
- 連携用の `reservationId` は V2 の `Reservation.id`（CUID）。`ReservationRequest.reservationId` とも同じ値で結合する。受け渡す項目は `payloadVersion`（現行は `1`）、`eventKey`、`type`、`reservationId`、`occurredAt`、`safeSnapshot`。日時は ISO 8601、表示時は JST。金額は JPY の10進文字列。`safeSnapshot` は種別に必要な表示用項目だけに絞り、管理理由、顧客の氏名・体重、決済事業者参照 ID、LINE 宛先の生値を連携値に含めない。

## 予約番号と対応表

- 表示用の V2 番号は BACK の `Reservation.reservationNumber` が正本。イベント発生時点の値を `safeSnapshot.number` に保存する。既存の `SKY-`、`TEST-`、`SS-` の表記・採番を維持する。
- 旧システムとの照合は、承認済み対応表の `legacyReservationId`（旧予約の内部 ID）↔ `v2ReservationId`（V2 の CUID）の明示的な行を使う。1対1を必須とし、環境を分離した対応表で両列を一意にする。表示番号の大文字化・NFKC は入力表記の統一にのみ使う。接頭辞の置換・削除、日付・末尾の比較で同一予約を推定しない。
- GAS の `resolveCanonicalReservation_` は、渡された対応表を内部 ID の完全一致で照合する。欠落、無効な CUID、1対多・多対1・重複行はエラーログに原因のみ記録し、紐付け・重複統合・対象の旧イベントの新規配信を止める。実表の読み込み・登録は判断 (d) の承認後。隔離モックでは同一の CUID・種別・確定操作 ID に対応する旧/V2 イベントを1件として扱う。
- 対応関係は本人確認の根拠にしない。配信時に照合済み CUID に対する本人確認・同意・有効な配信設定を確認する。番号未付与、対応の欠落・競合、本人との連携が確認できない配信は保留する。
- LINE トークで `SS-` を受け付けたときは V2 予約確認画面への案内だけを返す。予約番号を案内 URL・相談ボタンに含めず、予約詳細の照会・表示・紐付けを行わない。案内リンクは ID管理の `V2_RESERVATION_CONFIRM_URL` が HTTPS かつスクリプトプロパティの `V2_RESERVATION_CONFIRM_ALLOWED_HOST` に完全一致するホストのときだけ表示する。未設定・不正時はリンクなしでオペレーターへ案内する。旧 LIFF の GAS API も `SS-` の詳細表示・紐付けを止める。旧番号の照会・本人確認・回数制限は既存の経路を使う。

## 配信台帳と再送

- BACK の `NotificationDelivery` と `NotificationDeliveryAttempt` が V2 の配信状態と試行履歴の正本。配信は `(eventId, channel, audience, recipientKey)`、試行は `(deliveryId, attemptNumber)` で一意。ワーカーが台帳行を原子的に確保し、リース所有者と試行番号を照合して記録する。LINE アダプターを使う場合も、同じ配信行へ結果を反映する。GAS の送信ログから同じ V2 イベントを独立に配信しない。
- 配信行固有の UUID を初回から `X-Line-Retry-Key` として使用し、宛先と本文を固定する。送信の直前に宛先の有効性・連携解除・同意撤回を確認する。宛先が失効・変更されたら、元の配信を別の宛先に付け替えない。
- 一時障害は同じリクエストで BACK の既存ポリシーに従って再試行する。初回から23時間未満、初回を含め最大6試行。基本間隔は1分、5分、15分、1時間、4時間で、BACK ワーカーはジッターや API が要求する待機時間も考慮する。
- HTTP 成功または受付 ID が確認できる HTTP 409 を `ACCEPTED` とする。受付 ID が確認できない409や期限・上限到達で受付結果が不明な配信は `UNKNOWN` として運営に引き継ぐ。受付済みや結果不明の配信に新規キーを発行して自動再送しない。切り替え時は既存行の状態を照合し、導入前の予約・監査ログから一括起票しない。

## GAS 内の既存台帳と隔離モック

Phase 7.1 の JSON 配列キーは GAS 単独試作に残る。V2 の共通キーは BACK の発行値を用いる。Phase 7.2 の汎用 `queueAndSend_` は、`eventKey` を受け取った場合に `notification-delivery/v1:` と `[eventKey, channel, recipientKey]` の JSON で GAS 送信ログ内の配信を識別する。この経路は、スプレッドシートとスクリプトロックを共有する GAS 内でのみ重複を排除する。既存の予約 Webhook と前日リマインドは従来のキーを使う。

| Phase 7.2 の項目 | GAS 側の保存先と扱い |
| --- | --- |
| 配信 ID と一意キー | 送信ログの「送信ID」と「冪等キー」。スクリプトロック内で既存行を確認して登録する。 |
| 試行状態 | 「結果」「エラー内容」「再試行回数」「送信日時」「初回試行日時」。承認が必要な行の初回試行日時は承認時に記録する。 |
| 再送データ | `PENDING_<送信ID>` に宛先と本文を一時保持し、初回 API 呼び出し前に本文を固定する。リトライ UUID は「冪等キー」から決定的に生成し、終端時に保留データを削除する。 |

Phase 7.3 の `createV2NotificationMock_` は V2 のイベント・配信・試行をテストプロセスのメモリに保持する。宛先解決、文面、通信はテストから注入し、宛先は `mock:` で始まる値に制限する。既存の GAS Webhook、トリガー、送信ログからは呼び出さない。テストは [notification-dedup.mock.test.js](../tests/notification-dedup.mock.test.js) を参照。

## Phase 7.4: Retry-After・再送上限

- GAS 共通配信（`queueAndSend_` の `eventKey` 経由）は、HTTP 429 と再試行可能な 5xx の `Retry-After` を読む。秒数（1〜8桁）と HTTP-date を受け付け、過去の日時は0msとする。欠落・不正値はポリシーの待機時間を使う。
- 最大6試行（初回を含む）。基本待機時間は試行順に1分、5分、15分、60分、240分。次回試行日時は失敗判定時刻に基本待機時間と `Retry-After` の長い方を足す。BACK は基本待機時間に0〜20%のジッターを加える。GAS の待機時間は固定。
- 初回試行から23時間が安全期限。予定時刻が期限の1ms前までなら、到達後に同一の宛先・本文・`X-Line-Retry-Key` で再試行できる。予定時刻が期限と一致または超過する場合、実行時に期限へ達した場合、6試行に達した場合は送信ログを「確認待ち」にする。「エラー内容」に停止理由と、応答時に取得できた `Retry-After` のミリ秒値を残す。「次回試行日時」を空にし、保留データを削除する。手動再送の対象からも外し、受付結果を運営が確認する。BACK の V2 台帳で結果不明を示す状態は `UNKNOWN`。
- 共通配信の「初回試行日時」「送信日時」「次回試行日時」はミリ秒精度の ISO 8601 で保存する。従来の JST 日時も読み取る。「次回試行日時」が空の行は基本待機時間で判定する。「処理中」で中断した行の回収は15分経過後かつ基本待機時間の経過後。期限切れを先に判定し、結果更新時はロック内で「処理中」と再試行回数を照合する。
- 旧経路（予約 Webhook、前日リマインドなど）は従来どおり `MAX_SEND_RETRY=3` と既存の再送判定を使う。

### V2 連携の照合

BACK 草案の `NotificationEvent.eventKey` は `<reservationId>:<type>[:<operationKey>]`。モックではこのキーを引き継ぎ、V2 の `Reservation.id`（CUID）で宛先を解決する。4種とも同一キーでの再試行、重複抑止、試行履歴をモックで確認した。4種の型を既存 GAS Webhook に渡しても配信されない。実連携の配信状態と試行履歴の正本は BACK の `NotificationDelivery` と `NotificationDeliveryAttempt`。

| 対象 | BACK 草案と隔離モックの照合 |
| --- | --- |
| 予約変更 | `RESERVATION_CHANGED`。同額変更は確定リビジョン、差額精算は精算 UUID。モックでは精算 UUID を含むキーを維持した。 |
| 追加決済 | BACK に独立した V2 イベント型がなく、差額精算を含む変更の確定後に `RESERVATION_CHANGED` を起票する。モックの `ADDITIONAL_PAYMENT_COMPLETED` は独立通知案の検証専用。 |
| キャンセル | `RESERVATION_CANCELLED`。通常の管理取消は確定リビジョン、返金なしのライブ取消は既存の操作由来 ID。モックではリビジョンを含むキーを維持した。 |
| 返金 | `REFUND_COMPLETED`。操作キーは `Refund.id`。モックでは返金ごとの個別キーと `cancelled` の引き継ぎを確認した。 |

モックは起票元が確定済みイベントを渡す前提で、キーの形式や CUID・種別との一致は検証しない。表示番号は空でない文字列を受け付ける。BACK の顧客配信が要求する `SS-` 形式の検証は BACK 側にある。隔離モックの再送は応答の `delayMs` を受け取り、HTTP ヘッダーの解析は GAS 共通配信のテストで確認する。V2 は受付 ID を確認して HTTP 409 を成功扱いにする。既存 GAS の `lineFetch_` はリトライキー付きの409を成功扱いにするため、この受付確認の差は実接続方式の判断に含める。

## Phase 7.4: 業務仕様判断事項

ユーザーは以下の7項目を 2026-12-08 に承認した。[判断フォーム](notification-decision-form-phase74.md) ｜ [実装計画と判断事項](notification-implementation-plan-phase74.md)

| 項目 | 採用仕様 |
| --- | --- |
| 通知対象 | 運航側の有効な宛先と、本人確認・同意済みの LINE 連携顧客。予約変更（追加決済を含む）・キャンセル・返金が対象。配信単位は宛先ごと。 |
| 通知タイミング | 予約・決済の確定コミット後のみ。 |
| 便区分 | 今回は便区分を定義せず、宛先・文面・重複排除キーに用いない。 |
| 追加決済 | 差額精算が確定した `RESERVATION_CHANGED` に追加決済の案内を含める。キーは予約 CUID・種別・精算 UUID。独立した LINE 通知は起票しない。 |
| 返金 | キャンセルと返金が同時確定した場合、宛先ごとに `REFUND_COMPLETED` 1通でキャンセルも伝える。部分返金は確定した `Refund.id` ごとに1通。同一 `Refund.id` の再処理は同じイベント。 |
| 通知文面 | BACK の `src/lib/notifications/templates.ts` が正本。運航側・顧客向け文面の利用承認まで、対応する GAS テンプレートは `有効=OFF`。 |
| V2 番号の予約確認 | `SS-` は V2 予約確認画面へ案内する。本人確認、照会元、案内 URL は実連携前に決定する。 |
