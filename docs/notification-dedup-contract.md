# 通知の重複排除と予約番号の連携契約

Phase 7.3 の V2 予約通知には、BACK の `NotificationEvent` と配信台帳を使用する。対象イベントと BACK 草案の照合結果は [Phase 7.3 契約照合](phase7-3-contract-reconciliation.md) に記載する。

## 業務イベントと予約の識別

- BACK/V2 は確定した予約・決済状態と通知イベントを同じトランザクションで保存する。ワーカーが参照するのはコミット済みイベント。申請・決済処理の開始、Webhook の受信、処理中、照合失敗、ロールバックから完了通知を起票しない。
- 共通キーは BACK が保存した `NotificationEvent.eventKey`。形式は `<reservationId>:<type>[:<operationKey>]`。LINE 側は再配信時も値をそのまま扱う。`eventKey` の一意制約で起票を重複排除する。DB 行 ID の `NotificationEvent.id` は配信行が参照する内部 ID。
- 連携用の `reservationId` は V2 の `Reservation.id`（CUID）。`ReservationRequest.reservationId` とも同じ値で結合する。受け渡す項目は `payloadVersion`（現行は `1`）、`eventKey`、`type`、`reservationId`、`occurredAt`、`safeSnapshot`。日時は ISO 8601、表示時は JST。金額は JPY の10進文字列。`safeSnapshot` は種別に必要な表示用項目だけに絞り、管理理由、顧客の氏名・体重、決済事業者参照 ID、LINE 宛先の生値を連携値に含めない。

## 予約番号と対応表

- 表示用の V2 番号は BACK の `Reservation.reservationNumber` が正本。イベント発生時点の値を `safeSnapshot.number` に保存する。既存の `SKY-`、`TEST-`、`SS-` の表記・採番を維持する。
- 旧システムとの照合が必要になったときは、`(環境, 発行元, 既存予約番号) → V2 Reservation.id` の対応を別に保持する。1つの組は1つの V2 ID だけに対応し、同じ V2 ID に複数の別名を登録できる。番号の発行元が確定した発行記録を確認し、V2 側で CUID の存在を検証する。番号の一致や形式からの推測で登録しない。
- 配信時は照合済みの CUID に対して本人確認・同意・有効な配信設定を確認する。番号未付与、対応の欠落・競合、本人との連携が確認できない配信は保留する。対応表の格納先、登録権限、既存データの照合手順は実接続前の課題。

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

Phase 7.2 の汎用再送は初回に加えて最大3回、基本間隔は1分、5分、15分。「処理中」のまま中断された行は15分経過後に回収できる。初回から23時間で自動再送を停止する。V2 配信の上限や一意制約は BACK のものを適用する。

Phase 7.3 の `createV2NotificationMock_` は V2 のイベント・配信・試行をテストプロセスのメモリに保持する。宛先解決、文面、通信はテストから注入し、宛先は `mock:` で始まる値に制限する。既存の GAS Webhook、トリガー、送信ログからは呼び出さない。テストは [notification-dedup.mock.test.js](../tests/notification-dedup.mock.test.js) を参照。
