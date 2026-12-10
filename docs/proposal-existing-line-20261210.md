# 既存 LINE・メイン GAS を使うスタッフ限定 LIVE 通知（2026-12-10 採用）

スタッフ限定 LIVE 予約の受付と管理者承認を、既存の公式 LINE とメイン GAS から運営グループ「SS オペレーター」へ送る。メールは指定スタッフの許可リスト宛に限る。専用テスト資源は停止状態で保持する。

## 許可窓

| 設定先 | 設定 | 採用条件 |
| --- | --- | --- |
| 正式 WEB（Cloud Run）と LINE 通知ワーカー | `STAFF_LIVE_LINE_ALLOWED_UNTIL` | GAS と同じ UTC 期限。正式 WEB の起票時とワーカーの送信時に照合する。 |
| WEB 通知ワーカー | `STAFF_LIVE_LINE_DESTINATION_ID` | 検証済み OPERATIONS の SS オペレーター宛先 `cmx30fzvt0001s601z0d14aew` と一致。 |
| メイン GAS | `GROUP_NOTIFICATION_STAFF_LIVE_FROM` | 開窓時点の現在時刻を UTC の `YYYY-MM-DDTHH:mm:ss.sssZ` 形式（`Date.toISOString()`）で設定する。 |
| メイン GAS | `GROUP_NOTIFICATION_STAFF_LIVE_UNTIL` | 開始から最大3時間先の UTC の `YYYY-MM-DDTHH:mm:ss.sssZ` 形式（`Date.toISOString()`）。 |
| メイン GAS | `GROUP_NOTIFICATION_LIVE` | `ON` の間だけスタッフ通知を受理する。 |

WEB は起票時と送信時に期限を照合し、WEB の許可窓が閉じていた期間のイベントを `SKIPPED / STAFF_LIVE_NOT_PERMITTED` で確定する。GAS は受信時と LINE プッシュ直前に、署名済み `occurredAt` が開始・終了の範囲内（両端を含む）、受信時刻が終了以下、窓の長さが3時間以内であることを確認する。条件を満たさない場合や設定・スタッフ識別条件が欠落した場合は `FAILED / STAFF_LIVE_NOT_PERMITTED` を返し、LINE プッシュを行わない。

## 受信契約と宛先

- `payloadVersion: 1`、`channel: LINE`、`audience: OPERATIONS`、版 `7`、論理宛先キー `staff-live-line`、真偽値の `safeSnapshot.staffLive: true` と `safeSnapshot.test: true` を要求する。種別は `REQUEST_RECEIVED` と `REQUEST_APPROVED`。旧 `reservation_event` はスタッフ識別子付きの通知を拒否する。
- WEB は既存の `GAS_WEBAPP_URL` と `RESERVATION_WEBHOOK_SECRET` を使う。GAS は既存の LINE トークンで、`GROUP_NOTIFICATION_ROUTES` の SS オペレーターのルートを使用する。ルートの有効状態、種別、スコープ、グループ ID と管理 URL から計算した通常方式の `routeVersion` を照合する。`staff-live-line` は配信台帳の論理キーとして保持する。
- 本文先頭は「【テスト予約】」。内部予約 ID、SS-予約番号、金額を表示する。再試行でもイベント・本文・宛先・キーを固定する。GAS で発生から23時間を超えるイベントを止め、LINE の受付結果が不明なら WEB 台帳で照合する。
- 版 `7` を旧ワーカーの版 `2`・`6` から隔離する。顧客 LINE、通常運営向けの別配信、直接 LINE 送信へのフォールバックは設けない。開窓はメイン GAS、正式 WEB・ワーカーの順。閉窓は正式 WEB・ワーカー、メイン GAS の順とし、各段の反映を照合する。

メイン GAS の配備、ワーカー切替、検証、停止・切り戻しは承認を得て実施する。 [配備手順と台帳照合](deployment-staff-live-notification-20261210.md)
