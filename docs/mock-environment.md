# LIFF予約確認のローカルモック

予約確認画面から GAS の `doPost` を実行し、LINE IDトークンの検証、予約の検索と本人確認、シート同期を架空のデータで確認できます。テストごとにブラウザコンテキストと GAS のインメモリ環境を作り直します。

## 実行方法

リポジトリ直下で実行します。ブラウザ検証には Node.js 18 以降、Playwright または playwright-core 1.48 以降と、ローカルで実行できる Chromium が必要です。依存パッケージを別のローカル環境に配置している場合は、`NODE_PATH` でその `node_modules` を指定できます。Chromium の実行ファイルを明示する場合は `LIFF_MOCK_CHROMIUM_PATH` を指定します。

```sh
node tests/e2e/liff-booking-mock.check.js
```

GAS の4ケースはブラウザなしでも実行できます。

```sh
node --test --test-name-pattern='^GAS ' tests/e2e/liff-booking-mock.check.js
```

`src/web/booking/config.json` は Git の無視対象です。新しいチェックアウトでファイルが見つからない場合は、`config.example.json` の形式に合わせ、次のテスト値で作成してください。

```json
{
  "liffId": "1000000000-MockLIFF",
  "apiUrl": "https://gas-booking.test/exec"
}
```

## 確認できる動作

- 本人の予約一覧と詳細、別アカウントの予約の除外、予約番号と連絡先による本人確認、一覧の再取得、インメモリの予約管理シートへの反映。
- 未ログインからテスト用ログインページへの遷移、遷移できない場合の案内、再ログイン案内。
- 設定ファイルの欠落、設定値の不足、SDKの読み込み失敗、初期化エラー、IDトークンの取得失敗と認証失敗。
- API通信失敗、初期化とAPI応答待ちのローディング画面およびタイムアウト。
- LINEのreply・pushとメールのインメモリ記録、ブラウザとGASでの許可外通信の遮断。

ブラウザのHTTPリクエストは、ローカルの画面資材、LIFF SDKの代替スクリプト、ログイン画面、GASのモック応答として配信します。許可リスト外のHTTPリクエストは中断し、WebSocketは接続を閉じ、Service Workerは無効にします。GASの `UrlFetchApp` はLINEのトークン検証、reply・push、予約APIの一覧取得と紐付けにインメモリで応答します。許可外の呼び出しは記録し、GASが例外を捕捉した場合もテストを失敗させます。

LINEの通知とLIFFの `sendMessages` は通信処理を置き換えているため、実送信は0件です。SpreadsheetApp、スクリプトプロパティ、メールも同じテストプロセス内で処理します。実機のLINEログイン、GASのデプロイ先からの応答やリダイレクト、通知の配信到達は検証範囲外です。
