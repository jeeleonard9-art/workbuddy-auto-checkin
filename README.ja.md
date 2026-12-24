# WorkBuddy 自動チェックイン（workbuddy-auto-checkin）

[简体中文](README.md) | [English](README.en.md) | [日本語](README.ja.md)

> WorkBuddy の毎日チェックインと報酬受け取りを自動化するスキル。1 コマンドでチェックイン・報酬受け取り・残高確認を完了し、Windows ではウィンドウを表示しないバックグラウンド定期実行にも対応します。

## このプロジェクトの目的

`workbuddy-auto-checkin` は **WorkBuddy デスクトップクライアント** 向けのスキルと軽量なバックグラウンドランナーです。WorkBuddy アカウントの毎日のクレジットタスクを自動化します：

- **デイリーチェックイン**：チェックインして 100 クレジットを受け取る
- **成長タスク**：すべての成長タスクを確認し、完了済み／受け取り可能な報酬を自動で受け取る
- **派喵喵旅行（Buddy 猫の旅行）**：旅行が到着済みなら報酬を受け取る。猫が家にいて当日まだ出発していない場合は自動で出発させ、翌日受け取れる報酬を用意する
- **クレジット残高**：現在の残高を取得して報告する

次の 2 つの課題を解決します：

1. **毎日手動でクリックする手間をなくす**：WorkBuddy のチャットからこのスキルを呼び出す（またはスクリプトを直接実行する）だけで、チェックイン・報酬受け取り・残高確認を一度に完了し、Markdown レポートを出力します。
2. **WorkBuddy 標準の自動化はクライアントが起動している間しか動かない**：本プロジェクトでは Windows タスクスケジューラによる実行方式も提供します。指定時刻になると、Windows が **非表示デスクトップ** 上で一時的な WorkBuddy インスタンスを静かに起動し、チェックイン完了後にそのインスタンスを終了します。**ウィンドウは表示されず、マウスやフォーカスも奪わず、LLM のトークンも消費しません**。WorkBuddy がすでに起動している場合はそのまま再利用し、**使用中のクライアントは終了しません**。

> 本プロジェクトは、ログイン済みの WorkBuddy デスクトップクライアントが提供するローカル IPC ブリッジを通じて、チェックイン・タスク報酬受け取り・旅行の受け取り／出発・残高照会の API のみを呼び出します。キャンペーンのルールを回避することはなく、アカウント情報を変更せず、ログイン認証情報の読み取り・保存・送信も行いません。

## 仕組み

| シナリオ | 実行経路 |
|---|---|
| チャットから呼び出し／手動実行 | `scripts/run-daily.js` → ローカルの `wbipc` 名前付きパイプ（HMAC ハンドシェイク）→ チェックイン／報酬／残高 API → stdout に Markdown レポート |
| Windows でのウィンドウなし定期実行 | タスクスケジューラ `WorkBuddy-DailyCheckin` → `conhost --headless` で `runner/daily-checkin.ps1` を起動 → 起動中のクライアントがあれば再利用、なければ非表示デスクトップで一時インスタンスを起動 → IPC の準備完了を待機 → `scripts/auto-run.js` がチェックインスクリプトを実行 → 一時プロセスツリーを終了し一時エンドポイントを削除 |

スキルは状態を先に確認する冪等な設計です。チェックイン済み・受け取り済みの手順は自動的にスキップされるため、繰り返し実行しても二重受け取りやクレジットの減算は発生しません。

## 特徴

- **UI クリックなし**：デスクトップクライアント内蔵のローカル IPC ブリッジを利用するため、最小化中やバックグラウンドでも動作
- **高い冪等性**：チェックイン・成長タスク・旅行報酬はそれぞれ状態を確認してから受け取り
- **認証情報を保存しない**：認証はクライアントのローカル IPC により注入され、スクリプトはトークンやパスワードを読み書きしない
- **トークン消費を抑える設計**：`SKILL.md` は約 2 KB に簡潔化し、コマンドは 1 つだけ。スクリプトの stdout がそのまま読みやすい Markdown レポートになる
- **隠れたバックグラウンド実行**：専用の非表示 Windows デスクトップで一時クライアントを動作させるため、ウィンドウのちらつきやフォーカス奪取がない
- **ユーザーセッションを保護**：既存の WorkBuddy プロセスを検出した場合は再利用のみ行い、終了しない
- **監査可能**：各実行は `logs/run-*.json` に記録（直近 30 回分を保持）。レポートとランナーログも保存される

## リポジトリ構成

```text
workbuddy-auto-checkin/
├─ SKILL.md                 # AI アシスタント向けの簡潔なスキル説明（単一コマンド入口）
├─ README.md                # 简体中文 README
├─ README.en.md             # English README
├─ README.ja.md             # 日本語 README（本ファイル）
├─ scripts/
│  ├─ run-daily.js          # チェックイン／報酬受け取り／残高確認のメインスクリプト
│  ├─ auto-run.js           # IPC 準備完了を待って run-daily.js を呼び出す（ランナー用）
│  └─ wbipc.js              # ローカル IPC クライアント（名前付きパイプ＋HMAC＋JSON-RPC）
├─ test/                    # 実クライアント不要の mock IPC 回帰テスト
├─ package.json             # npm test / npm run check
├─ runner/
│  ├─ daily-checkin.ps1     # ウィンドウなしランナー：非表示デスクトップ起動・実行・後片付け
│  ├─ daily-checkin.vbs     # 任意の wscript サイレント起動入口
│  ├─ install-task.ps1      # 毎日のタスクを登録
│  └─ uninstall-task.ps1    # タスクを削除
├─ references/
│  └─ api.md                # API パス・フィールド・エラーコード・IPC プロトコル説明
└─ LICENSE
```

## 動作環境

- **WorkBuddy デスクトップクライアント**：インストール済みかつログイン済みであること（手動モードは Windows / macOS で利用可能。本リポジトリの非表示バックグラウンドランナーは現在 Windows 10/11 のみ対応）
- **Node.js 18+**：WorkBuddy には `%USERPROFILE%\.workbuddy\binaries\node\versions\...\node.exe` に Node が同梱されており、ランナーが自動検出します。手動実行時は `node` コマンドを使用します
- **PowerShell 5.1+**：Windows のバックグラウンド定期実行でのみ必要

## インストール

`SKILL.md` がスキルのルートに配置されるよう、本リポジトリを WorkBuddy のスキルディレクトリに配置します：

```powershell
# 方法 1：git clone
git clone https://github.com/jeeleonard9-art/workbuddy-auto-checkin.git "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin"

# 方法 2：リポジトリの ZIP をダウンロードして次へ展開
# %USERPROFILE%\.workbuddy\skills\workbuddy-auto-checkin\
```

動作確認（読み取り専用の確認で、報酬は受け取りません）：

```powershell
node "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin\scripts\run-daily.js" --dry-run
```

## 使い方

### 1. チャットからスキルを呼び出す／手動実行

WorkBuddy のチャットで「workbuddy-auto-checkin でチェックイン」と依頼するとスキルが読み込まれます。スキル内部では次の 1 コマンドだけを実行します：

```bash
node "<skill-dir>/scripts/run-daily.js"
```

`<skill-dir>` は `SKILL.md` を含むスキルディレクトリです（Windows では絶対パスを使用）。

| オプション | 動作 |
|---|---|
| （なし） | フル実行：チェックイン → 成長タスク受け取り → 旅行報酬受け取り（到着済みの場合）→ 猫を出発させる（家にいて未出発の場合）→ 残高確認 |
| `--dry-run` | 読み取り専用：状態と残高のみ取得し、受け取りや出発は行わない |
| `--no-depart` | 受け取りのみ行い、旅行には出発させない |
| `--json` | 生の JSON レポートを出力（デバッグ用） |
| `--help` | クライアントへ接続せずに使い方を表示 |

成功時は stdout に Markdown レポート（チェックイン／成長タスク／派喵喵旅行／合計、クレジット残高、失敗項目）が出力され、そのままユーザーへの報告に使えます。

### 2. Windows でのウィンドウなし定期実行

PowerShell で実行します（管理者権限は不要）：

```powershell
cd "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin\runner"

# タスク登録：既定では毎日 11:59（24 時間制 HH:mm）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-task.ps1

# 時刻を変更する例（08:30）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-task.ps1 -Time "08:30"

# タスク削除
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-task.ps1
```

タスク名は `WorkBuddy-DailyCheckin` で、動作は次のとおりです：

- **クライアントが起動中**：既存の WorkBuddy をそのまま使ってチェックインし、**使用中のクライアントは終了しません**。IPC がまだ準備できていない場合は最大 30 秒待ちます
- **クライアントが未起動**：専用の非表示デスクトップ上で一時的な `WorkBuddy-app.exe` を起動し、ローカル IPC の準備完了を待ち（既定で最大 180 秒）、チェックイン後に一時プロセスツリーを終了して非表示デスクトップを閉じ、一時的な `wbipc/endpoint.json` を削除します
- **ポップアップなし・フォーカス奪取なし**：非表示デスクトップには可視ウィンドウがないため、マウスや入力フォーカスを奪いません
- **LLM の利用枠を消費しない**：バックグラウンドでは Node.js スクリプトを直接実行し、AI セッションを作成しません
- **タスク設定**：重複実行を無視、ログイン後に実行時刻を過ぎていた場合は追いかけ実行、バッテリー駆動時も実行、実行上限 10 分
- **レポートとログ**：
  - レポート：`logs/reports/daily-YYYY-MM-DD.md`
  - ランナーログ：`runner/runner.log`
  - 監査 JSON：`logs/run-*.json`（直近 30 回分を保持）

> タスクは現在のユーザーがログインしているセッションでのみ実行されます。PC の電源が切れている場合やログアウト中は実行されず、次回ログイン時に追いかけ実行されます。

### 3. 冪等性と安全上の境界

- チェックイン：本日すでにチェックイン済みならスキップ。API が `1001` / `10001` を返した場合もチェックイン済みとして扱う
- 成長タスク：状態が `completed` / `claimable` のときのみ受け取る
- 旅行：到着済みのときのみ受け取る。受け取り成功後に状態を再読込し、帰宅しており当日未出発なら出発させる。旅行中はスキップ
- 状態取得に失敗した場合、空の結果を「未チェックイン」や「在宅」とはみなさないため、誤った受け取りや出発は行わない
- 呼び出すのはチェックイン、タスク報酬、旅行の受け取り／出発、残高照会の API のみ。プロフィール変更、支払い、メッセージ送信は行わない
- 認証情報の読み取り・書き込み・外部送信は行わない。認証はクライアントのローカル IPC により注入される

## トラブルシューティング

| 症状／コード | 意味と対処 |
|---|---|
| `E_NO_ENDPOINT` / `E_BAD_ENDPOINT` | `%USERPROFILE%\.workbuddy\wbipc\endpoint.json` が見つからない、または解析できない。先に WorkBuddy デスクトップクライアントを起動してログインする |
| `ENOENT` / `E_HANDSHAKE_TIMEOUT` / `E_CONNECT_TIMEOUT` | IPC の名前付きパイプが存在しない、またはハンドシェイクがタイムアウトした。クライアントが終了または再起動中の可能性があるため、クライアントを開き直して 1 回だけ再試行する |
| `E_NOT_CONNECTED` / `E_NO_PIPE` | クライアントが未ログイン、または IPC チャネルが利用できない。先に WorkBuddy にログインする |
| チェックインが `1002` を返す | キャンペーン条件を満たしていない（未開始／終了済み）。そのまま報告する |
| `travel-depart` が失敗 | 旅行は追加の最適化項目であり、チェックインや成長タスクの報酬には影響しない。失敗として記載するだけでよい |
| 定期タスクが実行されない | `runner/runner.log` とタスクスケジューラの `WorkBuddy-DailyCheckin` の「前回の実行結果」を確認する。タスクはユーザーがログインしている間のみ実行される |

## 免責事項

- 本プロジェクトは個人の自動化ツールであり、Tencent / WorkBuddy 公式とは関係ありません。
- ご自身の WorkBuddy アカウントに対してのみ使用し、WorkBuddy の利用規約およびキャンペーンルールを遵守してください。クライアントの更新により API が変更された場合、スクリプトの調整が必要になることがあります。

## 開発とテスト

サードパーティ依存は不要で、Node.js 18+ があれば実行できます：

```bash
npm run check
npm test
```

テストはローカルの mock IPC broker を起動し、ハンドシェイク、dry-run、受け取り後の出発、状態取得失敗時に書き込みしないことを確認します。

## ライセンス

[MIT](LICENSE)
