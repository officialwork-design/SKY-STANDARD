# Phase 7.4 LINE 通知の実装計画

2026-12-08 にユーザーが承認した7項目を対象とする。今回の実装は、`SS-` の案内、旧 ID 対応表の照合インターフェース、隔離モックによる検証まで。V2 の実連携と LINE-05 の QA 解除は、判断事項と着手条件の充足後に行う。[承認記録](notification-decision-form-phase74.md) ｜ [通知契約](notification-dedup-contract.md)

## 承認済み仕様の実装

下表のパスは各担当リポジトリを基準とする。通知イベントキーの `Reservation.id` は V2 の CUID。配信行は `(eventId, channel, audience, recipientKey)`、試行行は `(deliveryId, attemptNumber)` で識別する。

| 項目 | 現状 | 目標 | 担当・対象ファイル | 重複排除キー | テスト | 着手の前提条件 |
| --- | --- | --- | --- | --- | --- | --- |
| 1. 通知対象 | BACK ワーカーは運航側と顧客に配信行を作成できる。顧客宛先は予約の LINE 連携から解決する。GAS の V2 配信は隔離モックのみ。 | 対象の確定イベントを運航側と、本人確認・同意済みの LINE 連携顧客に、宛先ごとに配信する。 | BACK `src/lib/notifications/worker.ts`、`customer-line.ts`。GAS `src/gas/07_Notification.gs` は隔離検証。FRONT は V2 確認画面の担当。 | 共通の配信行キー。宛先と本文を固定し、再送は同じ `X-Line-Retry-Key`。 | 宛先ごとに1通、宛先の解除・変更・同意撤回時の保留、同一キーでの再試行、受付 ID を伴う 409。 | 配信台帳の所有者と送信経路を確定し、運航側の宛先と顧客連携・同意を確認する。 |
| 2. 確定コミット後のみ | BACK はドメイン処理のトランザクション内で通知イベントを起票する。ワーカーが台帳を読む。 | 対象の変更・キャンセル・返金は、確定した状態とともに起票し、コミット後に配信する。 | BACK `src/lib/notifications/events.ts`、`worker.ts`、`src/lib/reservation-management.ts` および項目4・5の確定処理。GAS `src/gas/07_Notification.gs` の既存 Webhook と V2 台帳を接続しない。 | `<Reservation.id>:<type>[:<operationKey>]`。再処理時は BACK が保存した `eventKey` を利用。 | ロールバック、受付、決済途中、照合失敗で完了通知が発生しない。コミット後の再処理で1件。 | BACK で業務更新と起票のトランザクション境界、配信ワーカーの参照条件を確認する。 |
| 3. 便区分 | 現行の通知契約に便区分はない。 | 今回のイベント項目・宛先・文面・配信数に便区分を導入しない。 | BACK `src/lib/notifications/events.ts`、`worker.ts`。GAS `src/gas/07_Notification.gs`。各既存の判定を確認。 | 共通キーに便区分を加えない。 | 同一イベントの再処理は、プランや便の表示項目にかかわらず宛先ごとに1通。 | 既存のイベント入力と宛先設定を確認する。 |
| 4. 追加決済 | BACK は差額精算の確定処理で `RESERVATION_CHANGED` を起票する。正本の変更文面は現状、変更成立を案内する。 | 追加決済の確定案内を変更通知に含める。 | BACK `src/lib/reservation-change-settlement.ts`、`src/lib/reservation-live-settlement.ts`、`src/lib/notifications/events.ts`、`templates.ts`。GAS `src/gas/07_Notification.gs` は件数の隔離検証。 | `<CUID>:RESERVATION_CHANGED:<精算 UUID>`。同額変更は確定リビジョン。 | 追加決済の成功は変更通知1通、処理中・失敗は0通。差額のない変更に追加決済文言が出ないことと再処理の抑止を確認。 | BACK が確定した追加決済の有無と表示項目をスナップショットに定義し、文面を承認する。 |
| 5. 返金 | BACK は `REFUND_COMPLETED` を `Refund.id` で起票する。取消と同時確定する経路では返金スナップショットに取消を含め、別の取消イベントはメール向けのみの経路がある。 | 取消と返金が同時確定した LINE 通知は宛先ごとに1通。確定した部分返金は返金ごとに1通。返金を伴わない取消には取消通知を送る。 | BACK `src/lib/reservation-live-refund.ts`、`src/lib/reservation-request-refund.ts`、`src/lib/reservation-live-settlement.ts`、`src/lib/notifications/templates.ts`。GAS `src/gas/07_Notification.gs` は隔離検証。 | `<CUID>:REFUND_COMPLETED:<Refund.id>`。返金なしの取消は `<CUID>:RESERVATION_CANCELLED:<確定リビジョンまたは操作由来 ID>`。 | 取消・返金の同時確定で1通、部分返金の別 ID で各1通、同じ返金 ID の再処理で追加0通、返金失敗で完了通知0通。 | BACK が通常・運航都合・照合・差額返金の各経路と LINE 配信件数を確認する。 |
| 6. 通知文面 | BACK の `renderNotice` が運航側・顧客向けの LINE 文面を生成する。GAS の既存テンプレートは管理シートで管理する。 | BACK の `templates.ts` を正本にし、承認済み文面を使う。承認まで対象の GAS テンプレートは `有効=OFF`。 | BACK `src/lib/notifications/templates.ts`、`worker.ts`。GAS `src/gas/07_Notification.gs`（旧経路のテンプレート・再送）。 | 文面変更だけでイベントキー・配信行・リトライキーを作り直さない。初回送信後の再送は同じ本文。 | 運航側・顧客ごとの文面、差額精算・返金の差し込み、個人情報の除外、OFF での送信抑止。 | 対象テンプレート、宛先別文面、承認記録、配信経路を確認する。 |
| 7. SS- の予約確認 | `ba97937` は LINE トークで SS 番号の照会・連絡先照合を許していた。V2 の顧客向け予約確認画面は現状なく、`/booking/line-link` は連携画面。 | 名前や予約詳細を参照せず V2 予約確認画面へ案内。許可 HTTPS URL がなければリンクなしでオペレーターへ案内する。 | GAS `src/gas/00_Config.gs`、`06_Reservation.gs`。FRONT は新規の顧客向け V2 予約確認画面。BACK は項目 (a)・(b) の既存連携コードと新規の認可済み照会処理。 | 案内は配信イベントを起票しない。V2 画面の照会対象は本人確認後に `Reservation.id` で特定する。 | URL なし・不正ホスト・正常ホスト、シート/API の呼び出しなし、旧連絡先待ち・旧ボタン、第三者と同じ案内、旧番号の回数制限。 | GAS の案内だけは実装可能。案内 URL の設定と実連携は (a)〜(c) の承認後。 |

GAS の `V2_RESERVATION_CONFIRM_URL` は既存の「ID管理」設定を使う。スクリプトプロパティ `V2_RESERVATION_CONFIRM_ALLOWED_HOST` は完全一致するホスト名1件を管理する。URL に予約番号・個人情報を渡さず、実値は画面と認可の確認を経て承認後に設定する。既存 LIFF の GAS API は `SS-` を一覧から除き、紐付け要求には `v2_guidance` と案内情報を返す。既存 LIFF フロントでその案内を描画する変更は今回の対象外。

## LINE-05 の対応データ

表示・保存済みの `SKY-`、`TEST-`、`SS-` を維持する。旧経路で本人確認する場合は既存の予約照会と LINE アカウント所有者の一致を使う。対応表は予約の識別にのみ使い、閲覧・紐付け・配信の認可は別に確認する。

| 対応表の列案 | 用途 |
| --- | --- |
| `legacyReservationId` | 旧システムの予約レコード内部 ID。表示番号の加工で作らない。完全一致で照合する。 |
| `v2ReservationId` | V2 の `Reservation.id`（CUID）。登録時に存在を検証する。 |
| `environment` / `legacySource` | 環境分離と旧 ID の発行元確認。最初に扱う旧システムの範囲は (d) で承認する。 |
| `evidenceRef` / `approvedBy` / `approvedAt` | 旧・新の発行記録を照合した根拠の参照、承認者、承認日時。個人情報や認証情報を持たせない。 |

所在の推奨案は BACK 管理下の V2 DB に置く専用テーブル。環境単位で旧 ID と V2 ID の両方に一意制約を設ける。正本・登録権限・手順が承認されるまで、GAS の `resolveCanonicalReservation_` が受け取るのはテストから渡された合成の対応行だけ。対応なし・無効・曖昧な行は原因コードをエラーログに残す。通知側では同じ CUID・種別に加えて、同じ確定操作 ID が確認できる場合に限り統合する。旧イベントが同じ操作を表す証拠が得られない場合は保留とし、本配信の `eventKey` は BACK の台帳から取得する。既存 Webhook とリマインドは従来の経路で動作し、対応表や V2 の台帳には接続しない。

## 判断事項

| 項目 | 選択肢 | 推奨 | 影響 |
| --- | --- | --- | --- |
| (a) SS- の本人確認方式 | WEB の `/booking/line-link`（LIFF の ID トークン＋予約の登録メールに送る確認コード）／GAS の登録連絡先照合 | WEB の確認方式を利用し、予約確認画面でも認証済みセッションと予約所有者を照合する。 | WEB 案は BACK の `src/app/api/booking/line-link/[operation]/route.ts`、`src/lib/reservation-line-link.ts`、`reservation-line-identity.ts` と FRONT の既存連携画面を利用できる。GAS 案は連絡先照合の API 契約と試行制限、漏えい防止の検証が必要。 |
| (b) SS- の照会元 | WEB から BACK の V2 データを認可付きで照会／GAS 向け V2 照会 API を新設 | WEB から認可付きで照会し、GAS は案内だけを担当する。 | 現時点で WEB/BACK に GAS が呼べる V2 の `/line/reservations`・`/line/link` 相当は存在しない。WEB 案は BACK の顧客向け照会契約と FRONT の表示実装が必要。GAS 案は機械間認証、認可、返却項目、監査の設計が加わる。 |
| (c) 案内 URL | 新設する V2 顧客向け予約確認画面の HTTPS URL／公開までオペレーター案内 | 公開まではオペレーター案内とし、公開後に承認済みの画面 URL と許可ホストを設定する。 | `/booking/line-link` は連携画面。FRONT の新規画面と BACK の認可を確認してから GAS 設定を反映する。案内 URL に予約 ID を含めない。 |
| (d) LINE-05 の正本と登録 | BACK の V2 DB 専用テーブル／運用承認を伴う管理台帳の専用シート | BACK を正本とし、両システムの発行記録を照合して承認された行だけを登録する。環境別の一意制約、登録権限、変更監査を設ける。 | BACK 案はスキーマ、登録操作、監査の実装が必要。シート案は編集権限、同時更新の排他、取り込み時の双方向一意性を別途担保する。いずれも合意済み実データで QA を実施するまで LINE-05 は BLOCKED。 |

## メイン司令塔への BACK 依頼事項

1. `src/lib/notifications/events.ts` と `worker.ts` を基準に、両宛先の配信台帳、コミット境界、再試行、同意と連携状態の再確認を QA に依頼する。GAS を配信アダプターに採用する場合は、BACK の配信行へ試行結果が戻る契約と HTTP 409 の受付 ID 判定を確定する。
2. 差額精算の確定処理から、追加決済を判別できる表示用スナップショットを `RESERVATION_CHANGED` に渡し、`templates.ts` の運航側・顧客向け文面に反映する。取消・返金が同時確定する各経路で LINE が1通であることと、部分返金が `Refund.id` ごとに起票されることを確認する。
3. (a)〜(c) の決定後、既存の LINE 連携と顧客向け V2 確認画面の認可・照会契約を FRONT と合意する。予約の所有者以外に詳細を返さないことと、認証・認可の回数制限を検証する。
4. (d) の決定後、旧予約の内部 ID の発行元、V2 CUID の実在、環境分離、双方向の一意性、登録権限と監査手順を確定する。照合済み実データの検証と利用承認を個別に行う。

## CONTROLLER_2 委任事項

FRONT を含む判断 (a)〜(d) を取りまとめ、メイン司令塔へ BACK の依頼事項を引き継ぐ。許可ホスト・案内先の実機確認、LINE・GAS・LIFF を使う検証、合意済み対応データでの QA は未実施・CONTROLLER_2委任。外部接続・通知送信・本番設定の更新には別途承認が必要。
