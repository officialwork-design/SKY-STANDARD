# 既存 LINE・メイン GAS を使うスタッフ限定 LIVE 通知（2026-12-10 採用）

スタッフ限定 LIVE 予約の受付と管理者承認を、既存の公式 LINE とメイン GAS から運営グループ「SS オペレーター」へ送る。メールは指定スタッフの許可リスト宛に限る。専用テスト資源は停止状態で保持する。

## 許可窓

| 設定先 | 設定 | 採用条件 |
| --- | --- | --- |
| WEB 通知ワーカー | `STAFF_LIVE_LINE_ALLOWED_UNTIL` | 未来かつ最大3時間先の UTC ISO 8601。起票時と送信時を照合する。 |
| WEB 通知ワーカー | `STAFF_LIVE_LINE_DESTINATION_ID` | 検証済み OPERATIONS の SS オペレーター宛先 `cmx30fzvt0001s601z0d14aew` と一致。 |
| メイン GAS | `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL` | 未来かつ最大3時間先の UTC ISO 8601（末尾 `Z`）。受信時と LINE プッシュ直前に照合する。 |
| メイン GAS | `GROUP_NOTIFICATION_LIVE` | `ON` の間だけスタッフ通知を受理する。 |

期限が未設定・形式不正・経過済み・3時間超の場合は閉じる。両側が開いている間に発生した版 `7` イベントだけを WEB が送る。閉じている間に発生したイベントは WEB が `SKIPPED / STAFF_LIVE_NOT_PERMITTED` で確定する。GAS は期限切れやスタッフ識別条件の欠落を `FAILED / STAFF_LIVE_NOT_PERMITTED` で返し、LINE プッシュを行わない。

## 受信契約と宛先

- `payloadVersion: 1`、`channel: LINE`、`audience: OPERATIONS`、版 `7`、論理宛先キー `staff-live-line`、真偽値の `safeSnapshot.staffLive: true` と `safeSnapshot.test: true` を要求する。種別は `REQUEST_RECEIVED` と `REQUEST_APPROVED`。旧 `reservation_event` はスタッフ識別子付きの通知を拒否する。
- WEB は既存の `GAS_WEBAPP_URL` と `RESERVATION_WEBHOOK_SECRET` を使う。GAS は既存の LINE トークンで、`GROUP_NOTIFICATION_ROUTES` の SS オペレーターのルートを使用する。ルートの有効状態、種別、スコープ、グループ ID と管理 URL から計算した通常方式の `routeVersion` を照合する。`staff-live-line` は配信台帳の論理キーとして保持する。
- 本文先頭は「【テスト予約】」。内部予約 ID、SS-予約番号、金額を表示する。再試行でもイベント・本文・宛先・キーを固定する。GAS で発生から23時間を超えるイベントを止め、LINE の受付結果が不明なら WEB 台帳で照合する。
- 版 `7` を旧ワーカーの版 `2`・`6` から隔離する。顧客 LINE、通常運営向けの別配信、直接 LINE 送信へのフォールバックは設けない。検証終了後は WEB と GAS の期限を両方閉じる。

メイン GAS の配備、ワーカー切替、検証、停止・切り戻しは承認を得て実施する。 [配備手順と台帳照合](deployment-staff-live-notification-20261210.md)
