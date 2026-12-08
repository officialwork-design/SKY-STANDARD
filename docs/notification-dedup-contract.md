# 通知の二重送信防止・予約番号連携 契約(案)

Phase 7.0 の読み取り専用調査で、GAS 側 ([src/gas/07_Notification.gs](../src/gas/07_Notification.gs)) と
BACK 側 (別リポジトリ `back/src/lib/notifications/worker.ts`) がそれぞれ
独立した冪等キーで通知を送信していることを確認した。将来どちらか一方、または両方が同じ業務イベント
(例: 予約確定)を通知対象にした場合、二重送信になり得る。本書はその防止方式と、両システムで異なる
予約番号表記(`SKY-`/`TEST-` と `SS-`)を連携させる設計案を記す。**この文書はPhase 7.1時点の設計案であり、
BACKとの契約合意前の実装(本番反映)は行わない。**

## 現状(Phase 7.0調査の再確認)

- GAS: `SHEETS.SEND_LOG` の列「冪等キー」に `予約ID:イベント種別:イベントID` を保存し、同じキーの二度目の
  処理をスキップする ([07_Notification.gs:124-134](../src/gas/07_Notification.gs)、`sendFlightReminders_`
  の例は同ファイル末尾)。さらに LINE の `X-Line-Retry-Key` を冪等キーから決定的UUIDに変換して渡す
  (API側の重複送信防止、同ファイル冒頭のコメント参照)。
- BACK: `NotificationEvent.eventKey` が DB一意制約を持ち (別リポジトリ `back/prisma/v2/schema.prisma` の
  `NotificationEvent` モデル)、配信の実体は `NotificationDelivery.idempotencyKey` (UUID、一意制約)。
  送信ワーカー (別リポジトリ `back/src/lib/notifications/worker.ts`) は
  リース・再試行上限・バックオフを持つアウトボックス方式。
- 両者は別々の永続化層(スプレッドシートの送信ログ / PostgreSQLのNotificationEvent)にあり、現状は
  互いのキーを参照していない。GASとBACKの両方が同一の業務イベント(例:決済完了)を対象にする場合、
  この独立性がそのまま二重送信のリスクになる。

## 二重通知防止の設計

### 共通イベントキー

両経路が同一イベントを一意に識別するための共通キーを次の形式で設計する。

```
["notification-event/v1", reservationId, eventType, origin, eventId]
```

を固定順でJSON文字列化したもの。

- `reservationId`: 下記「予約番号連携」で定義する、システム非依存の内部予約識別子。
- `eventType`: 業務イベント種別(例: `BOOKING_CONFIRMED`、`PAYMENT_COMPLETED`)。
- `origin`: そのイベントを最初に確定させたシステム(`GAS` または `BACK`)。
- `eventId`: `origin` 側が一度だけ採番し、自分の確定記録(GASなら予約シートの更新操作、BACKなら
  `NotificationEvent`作成元のトランザクション)に永続化する発生ID。

固定順・JSON化により、同一イベントの再送は常に同じキーを再生成でき、キーの文字列比較だけで重複判定
できる。発生時刻は監査用に別途UTCで保持し、キー自体には含めない(同時刻の別イベントは`eventId`で
区別するため、時刻をキーに含める必要がない)。

GAS単独で検証できる部分として、`src/gas/07_Notification.gs` 末尾に
`commonNotificationEventKey_(reservationId, eventType, origin, eventId)` と
`isValidCommonNotificationEventKey_(key)` を追加した(モック実装、[後述](#モック実装と検証))。
これは試作であり、本番の採番・永続化位置はBACKとの合意後に確定する。

### 配信台帳と送信主体の決定

- 両経路が同じイベント種別を送信候補にし得る場合、共通の配信台帳に
  `(event_key, channel, recipient_id)` の一意制約を設ける案とする。どちらが実際に送信するかは、
  台帳への条件付き挿入(「まだ行がなければ挿入し、挿入できた側だけが送信権を得る」)で決定する。
- 現状(Phase 7.1時点)は運営向けLINE通知をGAS、顧客向けLINE通知をBACKのワーカーが別チャネルとして
  扱っており、台帳の実体・管理主体(GASのスプレッドシート側に置くか、BACKのDB側に置くか)は未合意。
  どちらに置くとしても、もう一方からの参照方法(API呼び出しか、定期的な突き合わせか)を別途設計する
  必要がある。

### 再試行・失敗時の方針

- **一時的失敗**: 同じ配信レコードで上限付きのバックオフ再試行を行う。GAS側は既存の
  `STALE_PROCESSING_MS`(15分)・`RETRY_KEY_SAFE_MS`(23時間)の枠組みを流用できる。BACK側は既存の
  `retryWindow`(23時間)・`maxAttempts`(6回)・`retryDelays`をそのまま使う
  (別リポジトリ `back/src/lib/notifications/worker.ts`)。
- **受付結果が不明な場合**(タイムアウト等): 新しい送信を起こす前に、まず該当の送信操作に使った
  冪等トークン(LINEの`X-Line-Retry-Key`相当)を有効期間内であれば同じ宛先・同じ本文で再利用するか、
  提供元APIに受付状況を照会する。どちらも確認できない場合は保留し、自動では送信しない。
- **恒久的エラー・再試行上限到達**: 自動送信を停止し、人手の確認を要求する(GASの「承認待ち」や
  BACKの`UNKNOWN`終端状態と同じ考え方)。
- 両経路間の切り替え(例: GAS側が一時的に止まりBACK側へ切り替える)を行う場合は、切り替え前に
  旧経路側の未処理・処理中・送信済みの状態を台帳で確認してから新経路に送信させる。

## 予約番号連携の設計

既存の予約番号表記は**変更しない**。GAS/旧システム起源の予約は `SKY-`/`TEST-`、WEB(BACK)起源の予約は
`SS-`(別リポジトリ `back/src/lib/reservation-v2.ts` の `reservationNumber()`)
を、それぞれ従来どおり入力・表示に使い続ける。

- 両表記から参照できる、不変の内部識別子 `reservation_id` を1つ定義し、通知イベントの重複判定・
  予約の同一性確認にはこれだけを使う。
- 対応表 `(環境, 発行元, 予約番号) → reservation_id` を用意し、1つの予約が複数の発行元の番号
  (旧システムの`SKY-`/`TEST-`とWEBの`SS-`)を同時に持ち得るようにする。
- 対応表への登録は、各発行元が自分の確定済みレコード(GASなら予約シートの行、BACKなら
  `Reservation`テーブルの行)に基づいてのみ行う。登録されていない番号や、複数の`reservation_id`に
  競合して対応する番号は、人手で照合するまで保留し、別予約への誤った紐付けや通知をしない。
- 対応表の管理主体(GAS・BACKのどちらが真正データを持つか)、既存予約への遡及的な対応登録の方法は
  未合意(下記「残課題」参照)。

## モック実装と検証

BACKとの契約合意を必要としない範囲として、GAS単独で完結する共通イベントキーの生成・検証ロジックを
`src/gas/07_Notification.gs` 末尾に追加した(新規関数2件のみ、既存関数・既存の冪等キー処理は無変更)。

- `commonNotificationEventKey_(reservationId, eventType, origin, eventId)`: 固定順の値をJSON配列として
  文字列化する。いずれかの引数が空・未指定ならエラーにする。
- `isValidCommonNotificationEventKey_(key)`: 名前空間(`notification-event/v1`)・要素数・各要素の型を
  検証する。

[tests/notification-dedup.mock.test.js](../tests/notification-dedup.mock.test.js) で以下を確認した
(`node --test tests/notification-dedup.mock.test.js`、5件すべて合格)。

- 固定順での文字列化、同一イベントの再送時に同じキーが再生成されること。
- 予約ID・イベント種別・発生元・イベントIDのいずれかが異なれば別キーになること。
- 不正な名前空間・要素数・型を拒否すること。

既存のGASモックテスト一式([tests/gas.test.js](../tests/gas.test.js) 等、`node --test tests/*.test.js`、
335件)も合格を確認し、今回の追加が既存のLINE応答・冪等性・通知処理に影響しないことを確認した。
LINE Messaging APIへの実送信、BACK側ワーカーとの実接続、本番LINE・GAS・LIFFの設定変更は行っていない。

## BACKとの合意が必要な残課題

1. イベント種別ごとの確定条件(例:「決済完了」はPAY.JPの売上確定確認後か、予約ステータス変更時か)、
   どちらの経路がそのイベントの`origin`になるか、`eventId`の採番・永続化位置。
2. 予約番号対応表 `(環境, 発行元, 予約番号) → reservation_id` の管理主体、既存予約(紐付け未登録分)の
   移行・照合方法、両経路で共有する宛先ID(LINEユーザーID)の扱い。
3. 配信台帳の管理主体(GAS/BACKどちらに実体を置くか)、送信主体の決定・切り替え方法、受付結果が
   不明な場合の復旧手順、記録の保持期間。

これらが確定するまで、共通イベントキー・配信台帳・予約番号対応表は設計案の段階に留め、GAS・BACK
いずれの本番経路にも接続しない。
