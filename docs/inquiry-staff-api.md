# WEB 管理画面と GAS の問い合わせ対応 API

## 共通形式

現行 WEB の `src/lib/line/gas-chat.ts` と `src/lib/line/gas-operator.ts` が使う GAS Web アプリ `/exec` に JSON を POST する。WEB サーバーが管理者の認証・権限・有効状態を確認し、ログイン済みスタッフの ID を `actor` に使う。担当変更時は変更先スタッフも WEB で検証する。共有秘密をブラウザーへ渡さない。

外側は `{ kind, ts, body, sig }`。内側は JSON 文字列の `body` で、`{ v: 1, kind, op, requestId, ...fields }` を含む。`ts` は現在時刻の epoch ミリ秒、`sig` は UTF-8 の `ts + "." + body` に対する HMAC-SHA256（Base64）。`requestId` は `req_` + 32 桁の16進数。`actor` は `[A-Za-z0-9_.:-]{1,64}`。署名の時刻差は既存の `APP.MAX_CLOCK_SKEW_MS` を適用する。

| kind | GAS スクリプトプロパティと WEB サーバー環境変数の名前 | 本文上限 |
|---|---|---|
| `chat_api` | `CHAT_API_SECRET` | 16,384 UTF-16 コード単位 |
| `operator_state` | `GAS_OPERATOR_API_SECRET` | 8,192 UTF-16 コード単位 |

応答の共通フィールドは `{ ok, kind, v: 1, requestId, op? }`。外側の認証や内側の基本検証に失敗した場合は `requestId: null`。エラーには `error` と `retryable` を含む。GAS の ContentService のリダイレクトを WEB のサーバー側で追従する。HTTP ステータスへの変換は WEB が行い、`conflict` と `in_progress` は 409、照合が必要な送信の `result: "unknown"` は 503 とする。照合結果待ちの `in_progress` は同じ送信キーで再確認する。ガードにより確定的に拒否された操作は案件を再取得する。

## 現行 WEB が利用する操作

| kind / op | 本文の追加フィールド | 成功応答の追加フィールド |
|---|---|---|
| `chat_api / list_conversations` | `actor`, `limit?`, `cursor?` | `result: "ok"`, `degraded`, `conversations`, `nextCursor` |
| `chat_api / get_messages` | `actor`, `lineUserId`, `limit?`, `before?`, `inquiryId?` | `result: "ok"`, `lineUserId`, `messages`, `hasMore`, `nextCursor`, `replyContext` |
| `chat_api / send_reply` | `actor`, `lineUserId`, `inquiryId`, `expectedUpdatedAt`, `replyToMessageId`, `text`, `idempotencyKey` | `result: "sent"`, `message`, `lineMessageIds`, `replayed`, `resent` |
| `operator_state / get` | `lineUserId` | `result: "ok"`, `state` |
| `operator_state / set` | `lineUserId`, `actor`, `mode: "auto" \| "operator"`, `ifStateToken`, `reason?`（200文字まで） | `result: "changed" \| "unchanged"`, `state` |

`conversations` の各要素は `lineUserId, displayName, blocked, lastMessageAt, lastDirection, lastSummary, lastStatus, unansweredCount, messageCount, mode, inquiryId, inquiryStatus`。顧客単位でまとめ、一覧の表示には判定行の案件を優先する。受付行から履歴を参照するため、受付を経由していない通常の Bot 会話は対象外。

`replyContext` は `{ inquiryId, expectedUpdatedAt, replyToMessageId }`。顧客単位で取得した場合は自動返信の判定行の案件を返し、案件指定で取得した場合は指定案件を返す。対象案件がなければ `null`。WEB は返信を書き始めた時点の3項目を下書きと一緒に保持し、ブラウザーから管理 API を経由して署名付き `send_reply` にそのまま渡す。画面の自動更新や送信直前の再取得で下書きの返信対象を置き換えない。会話画面の判定行が変わった場合や案件の版・返信対象が変わった場合は `conflict` を返す。3項目を送らない旧クライアントには `bad_request` を返す。WEB と GAS の反映は合わせて行う。

`messages` の各要素は `messageId, direction, type, text, at, status, verified, actor, inquiryId, errorCode, updatedAt`。受信の `status` は `received` または `received_unverified`、送信は `pending / sent / failed / unknown`。追加フィールドは `lineMessageId, lineMessageIds, webhookEventId, contentWebhookEventId, replyToMessageId, channel, sentAt, externalRoute, senderIdentification, recordedBy, recordedAt`。内部の `messageId` は操作対象を示す安定 ID。受付本文の ID は `receipt:<受付ID>` で、LINE が付与した ID は別フィールドに入る。従来の案件行で根拠のない ID と署名検証状態は `null`。

`state` は `lineUserId, mode, autoReplyEnabled, source, degraded, inquiryId, since, suppressedCount, lastSuppressedAt, invalidFlagRows, stateToken`。古い `ifStateToken` で書き込むと `conflict` と最新 `state` を返す。既存のシート判定を使用し、GAS API でのモード切替も対象ユーザーの最新行に反映する。シート判定不能時はプロパティから縮退状態を返す。対応完了と自動返信の再開は別操作。

一覧は最大100件、既定50件。`cursor` と `before` に直前の `nextCursor` をそのまま渡し、最終ページは `null`。一覧取得は新しい順、各メッセージ・履歴ページ内の表示順は古い順。

## 受付ID単位の操作

次の操作も `chat_api` の v1 に含まれる。各操作に `actor` が必要。`list_inquiries` 以外は `lineUserId` と `inquiryId` が必要。書き込みでは直前に読んだ `expectedUpdatedAt` を送る。これは日時形式ではなく `st_` で始まる案件の版で、新着・担当・返信・対応状態の変更に伴って更新される。古い版に対しては `conflict` と最新 `inquiry` を返す。

| op | 追加の本文フィールド | 成功応答の追加フィールド |
|---|---|---|
| `list_inquiries` | `lineUserId?`, `limit?`, `cursor?` | `result: "ok"`, `inquiries`, `nextCursor` |
| `get_inquiry` | `limit?`, `before?` | `result: "ok"`, `inquiry`, `events`, `nextCursor` |
| `assign_inquiry` | `assigneeId`（解除は `null`） | `result: "changed" \| "unchanged"`, `inquiry` |
| `complete_inquiry` | 共通フィールドのみ | `result: "changed"`, `inquiry` |
| `send_reply` | `replyToMessageId`, `text`, `idempotencyKey` | WEB 会話画面と同じ |
| `record_external_reply` | `replyToMessageId`, `externalRoute?: "official_account_manager" \| "other"`, `text?`, `sentAt?`（分かる場合の ISO 8601） | `result: "changed"`, `inquiry` |
| `reconcile_reply` | `replyMessageId`, `outcome: "sent" \| "failed"`, `sentAt?`（送信時刻を確認できた場合のみ） | `result: "changed"`, `inquiry`, `message` |

`inquiry` は `inquiryId, lineUserId, receivedAt, category, assigneeId, legacyAssignee, status, completedBy, completedAt, lastReplyBy, lastReplyAt, replyToMessageId, unansweredCount, expectedUpdatedAt`。状態は `UNHANDLED / IN_PROGRESS / RESOLVED / CANCELLED`。完了後、Bot が停止中に署名検証済みの新着を受信すると再開し、元の完了は履歴に残る。Bot 再開後は通常の自動応答・新規受付の経路を使う。

`events` には `intake / inbound / assignment / completion / reply / external_reply` が入る。共通項目は `id, type, inquiryId, lineUserId, actor, at`。受付本文の `at` は GAS の受付保存時刻で、`receivedAt` は本文の LINE イベント時刻。受信メッセージの表示と返信対象の順序には LINE イベント時刻を使い、旧データなどで取得できない場合は保存時刻を使う。担当変更では `from / to` と `fromStatus / toStatus`、手入力からの移行時は `fromLegacyAssignee` も入る。完了では `actor / at` が完了者と完了日時。WEB 返信は `actor` が送信したスタッフ、`sentAt` が LINE の初回受付成功を GAS が観測した時刻。初回結果不明の後に LINE の重複受付 ID で成功を確認できても、初回の正確な送信日時が分からない場合は `sentAt: null`。返信の表示・集計順には `sentAt` を優先し、時刻不明時はイベントの記録時刻を使う。最終返信の時刻が不明でも `lastReplyBy` に元の返信者を反映し、`lastReplyAt` は `null` とする。照合を記録したスタッフは `reconciledBy` に入る。

## 返信・運用

受付から送信結果の保存までの経路は[異常系点検表](inquiry-failure-modes.md)を参照。

- 未割当の案件から返信すると送信予約時に自分の担当になる。割当済みなら担当本人が返信または完了する。
- 同じ LINE メッセージ ID または本文の Webhook イベント ID を持つ受信への WEB 返信は、受付をまたいで1件まで。送信権を台帳に確保してから LINE を呼ぶ。同じユーザーの送信結果が未確定の間は、別のキーによる返信・担当変更・完了・Bot モード切替を止める。
- 同じ送信の再試行には同じ `idempotencyKey`（16〜64 文字の英数・`_`・`-`）を使う。記録済みの本文・認証済みスタッフ・対象が一致する場合だけ同じ操作を再利用する。結果の履歴への保存に失敗した場合は同じ送信キーでプロパティから結果を復元する。送信予約が残り結果を復元できない場合は、最大7分の予約期限後に reconciliation_required を返す。記録済みの結果が不明の場合は、初回予約から23時間以内に限り同じ LINE retry key で送信結果を確認できる。LINE の受付リクエスト ID がない 409 は不明のまま扱う。
- 初回の LINE 429 は `result: "failed"`、`error: "line_rate_limited"`、`retryable: true` を返す。LINE の `Retry-After`（指定がなければ1秒）を待つ。待機期限は LINE の結果と共にプロパティに確保してから問い合わせ対応履歴に保存し、同じ LINE 宛先への WEB 返信では受付IDや送信キーを変えても適用する。待機中の応答には残り時間を `retryAfterMs` で返す。最初の予約から23時間以内に、同じ返信対象・版・本文と同じキーで再試行できる。待機中に案件が変われば `conflict` となる。結果不明のあとに 429 を受けても、それ以前の LINE 受付結果は不明のままなので同じキーを使う。他の確定的な拒否は `failed` を返し、原因を解消したあと新しいキーで試行できる。
- `reconcile_reply` は WEB で照合権限のあるスタッフに制限し、送信記録を確認できた場合だけ使う。`failed` は未送信を確認した場合に選ぶ。確認不能の間は結果不明を維持する。
- 外部経路での送信前に案件を取得し、WEB と外部で同時に対応しない。Official Account Manager の送信は GAS が捕捉できないため、確認したスタッフが送信後に `record_external_reply` を使う。新着が入っていた場合は同じ案件の最新版を取得し、送信時に確認した元の `replyToMessageId` を指定する。指定した受信が同じ受付に属することを検証し、後から届いた受信は未回答のまま残す。イベントには `channel: "external"`、`senderIdentification: "unavailable"`、`actor: null`、`recordedBy`、記録日時 `at`、外部返信日時 `sentAt`（不明なら `null`）を記録する。この操作は LINE を呼び出さない。
- 既存の「問い合わせ管理」行と受付IDを使い、WEB で行う担当・返信・完了の正本は GAS の「問い合わせ対応履歴」に置く。「担当者」「回答日時」等の手入力値は旧データとして参照され、旧担当名からスタッフ ID を推定しない。案件制御は WEB 経由で行い、履歴シートはスタッフが手編集しない。WEB の権限判定が終わるまで両 API の共有秘密は配備しない。
- 「問い合わせ管理」の `LINEイベントID` は受付を発生させたイベントを指す。本文の LINE イベント時刻は `本文LINE受信日時` 列に保存する。「担当者に送る」では、参照した本文メッセージのイベント ID、LINE メッセージ ID、イベント時刻を使う。同じ本文を参照する受付は1件にまとめる。自動返信停止中に受信した本文を WEB に載せるには署名検証済みリレーが必要。有人対応への振り分けと履歴保存は Bot 切替と同じロック内で行う。履歴の書き込みに失敗した受信は、Bot 再開後でも再配信時に元の受付へ保存する。履歴に保存済みのイベントには再配信時も Bot は応答しない。直接受信された停止中イベントは従来どおり件数と最終受信時刻だけを記録する。
