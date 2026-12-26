# Cafe Code

コーディングエージェントと落ち着いて作業するためのデスクトップ・ブラウザーアプリ。
Codex、Claude Code、Gemini、Grok Build、OpenCode、Axiom を自分のサブスクリプションのまま並べて使えます。
タブ、分割ペイン、エンドツーエンド暗号化のリモート接続、離席しても止まらないセッション実行に対応しています。

Made in Japan with love. [English](README.md)

![プロジェクトサイドバー、展開したエージェントスレッドグループ、作業ログ、Mermaid 図、稼働中サブエージェント、ドック表示したタスク・使用量サイドバーを含む Cafe Code の通常画面](./docs/images/cafe-code-desktop.png)

_現在のソース版 UI に架空のプロジェクトと会話を表示しています。使える機能は選択したプロバイダーと CLI バージョンによって異なります。_

## Cafe Code を作った理由

多くのエージェントツールは単一ベンダーのアプリに閉じ込めるか、チャット欄にエディター丸ごとをくっつけます。Cafe はどちらも採りません。

- **ネイティブランタイムをそのまま使う。** Codex、Claude Code、Gemini、Grok Build、OpenCode、Axiom と、それぞれのネイティブプロトコル・自分のアカウント・CLI で接続します。各プロバイダー本来のスキル、スラッシュコマンド、サブエージェント、承認フローがそのまま残ります。
- **Full access の単一ワークフロー。** 現在のチャットはすべて Full access で動きます。Build/Plan の切替や Cafe 独自の権限ラッパーを廃止し、各プロバイダーの ask/deny ルールとライブ承認を正としています。
- **エディターもターミナルも内蔵しない。** 使い慣れたエディターとシェルを隣に置いてください。Cafe はローカルファイルを既定のエディターやファイラーで開くだけに徹します。
- **見た目より正確な状態表示。** キュー受付とモデルの実際の取り込みを区別し、古いクォータ取得値は履歴として明示し、結果が不確かな操作は裏で勝手に再試行せず止まります。

## Cafe Code の特徴

### 複数アカウント分離とクォータ表示

**Settings → Agents** で同じプロバイダーのアカウントを複数追加できます。
Codex、Claude、Grok、Gemini の新規アカウントは既定でバックエンド管理の専用ホームを使い、仕事用と個人用の認証・履歴・利用枠を分けます。
5 時間枠・週間枠・クレジット残高はチャットの Usage ポップオーバーや設定画面から確認できます。サイドバーの **Atrium** を開けば、稼働中のエージェント、サブエージェント、トークン量、推定コストを横断して眺められます。

### トンネル不要の暗号化リモート接続

**Settings → Remote access → Relay** をオンにすると、別の Cafe デスクトップ、`relay.cafecode.sh` のブラウザー、カスタムアイコン付きの PWA、リポジトリ内の Android リモートクライアント試験版 (`apps/android`) から自宅や職場のマシンに接続できます。
通信はリレー経由の Noise XX エンドツーエンド暗号化で保護され、直接到達できる環境ではピアツーピアの WebRTC DataChannel へ自動で切り替わります。ネットワークが変わればリレーへ戻ります。
LAN や HTTPS の直接接続も引き続き使え、任意の TOTP 二要素認証、リカバリーコード、owner/client の権限分離に対応しています。

別の Cafe サーバーをペアリングすると、サイドバーにワークスペース切替が現れます。ノート PC で画面を見ながら、エージェント本体はデスクトップ PC や Linux マシン上で動かせます。既読状態は端末間で同期され、モバイル通知はデスクトップが 15 分間操作されなかった時点でまとめて届きます。

### エージェント自身が Cafe を操作する

**Settings → Agents → Agent access → Let agents manage Cafe** は既定でオンになっており、Codex、Claude、Gemini、Grok、ローカル OpenCode の各セッションに Cafe 内蔵の管理 MCP サーバーが接続されます。
親チャットからワーカーチャットを作成し、稼働状況や未回答の質問を確認し、プロバイダーの利用枠を調べ、親チャット直下の折りたたみ可能な**スレッドグループ**へワーカーを整理できます。スウォームを動かしてもトップレベルのサイドバーが散らかりません。

定期実行や後からの実行には、Codex、Claude、Grok、Gemini チャットの **Tasks → Scheduled** を使います。スケジュールはバックエンド側で単発またはカレンダー規則どおりに動きます。エージェントからのスケジュール提案も受け取れますが、課金アカウントを確認して **Approve & enable** を押すまで実行されません。

### 切断・再起動・クラムシェルでも止まらない実行

- **Blue/green デーモンドレイン。** macOS と Linux ではプロバイダーセッションが別デーモンで動きます。Cafe を再ビルド・更新しても旧デーモンは実行中のターンを終えるまで生き続け、新しいセッションだけ新デーモンが引き受けます。
- **バックグラウンド作業と永続キュー。** サブエージェント、バックグラウンドツール、サーバー永続化キューは、メイン応答が終わってもウィンドウを閉じても動作し続けます。
- **macOS でフタを閉じたまま作業。** **Settings → General** の **Keep awake** と **Work with the lid closed** をオンにすると、外部モニターがない状態で MacBook のフタを閉じたときに、エージェントの作業を継続しながら、内蔵ディスプレイをスリープさせるよう macOS に要求します。作業終了時やバッテリー・発熱の余裕がなくなると自動で解除されます。

### Cafe Secrets によるインライン機密隔離

Codex や Claude のチャットで `[sec:VALUE]` と入力すると、認証情報を会話履歴やモデルコンテキストの外に保てます。
Cafe は送信・キュー登録の前に不透明な参照へ置き換え、値はチャット単位のローカル暗号化ボールトへ保存します。セッションには専用のプライベートランナーが渡され、環境変数・標準入力・ファイル経由でのみ展開し、標準出力と標準エラーはチャンク境界をまたいでマスクしてからプロバイダーへ返します。

### 毎日の作業を整える道具

プロジェクトチャットとフォルダー不要の単独チャットを **Desk** のタブと分割ペインで整理できます。
待機中の Codex/Claude チャットは履歴付きで複製できます。画像・ドキュメント添付、拡大・パン対応のインライン画像表示、分離描画された Mermaid 図と数式、図・表の PNG 出力に対応しています。
Codex と Claude ではインタラクティブな HTML 可視化や外部 MCP Apps も会話内にそのまま表示できます。
入力欄の音声入力と、編集可能な確認ウィンドウ付きの macOS グローバル音声入力も備えています（別途 OpenAI API キーが必要です）。
表示言語は **Settings → General** で英語・日本語・韓国語を切り替えられ、テーマ、アクセント色、カスタムアプリアイコン、色に合わせたドット絵サイドバーアートは **Settings → Appearance** で選べます。

![Codex と Gemini を並べて表示した分割ペイン画面](./docs/images/cafe-code-split.png)

## 対応プロバイダー

使いたいプロバイダーだけ **Settings → Agents** または入力欄から認証してください。

| プロバイダー | セットアップ                                                                                                                  | 主な対応内容                                                                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex        | [Codex CLI](https://developers.openai.com/codex/cli) を導入し、設定画面または `codex login` でサインイン。                    | App-server 統合、アカウント別プライベートホーム、スキル、サービスティア、コンテキスト/サブエージェント上限、Cafe Secrets、ライブ可視化、スケジュール。 |
| Claude       | [Claude Code](https://claude.com/product/claude-code) を導入し、`claude auth login` でサインイン。                            | Agent SDK 統合、アカウント別プライベートホーム、プラン利用枠、配信・タスク制御、メッセージ分岐、スラッシュコマンド、Cafe Secrets、可視化。             |
| Gemini       | [Antigravity CLI](https://antigravity.google/docs/install?tab=cli) を導入し、設定画面の **Log in** または `agy acp --login`。 | クロス OS プライベートホーム、リモート OAuth とアカウント確認、思考レベル、ステアリング、ファイル添付、`/usage` クォータ、スケジュール、MCP、Atrium。  |
| Grok Build   | [Grok Build](https://docs.x.ai/build/overview) を導入し、設定画面の **Log in** または `grok login`。                          | Early Access の ACP 統合、デバイスコード認証、ワンクリック CLI 更新、プライベートホーム、セッション内モデル/推論切替、思考要約、ステアリング、利用枠。 |
| OpenCode     | [OpenCode](https://opencode.ai/docs/) と上流プロバイダーを設定、または既存サーバーに接続。                                    | ローカル実行とリモートサーバー接続、ステップ単位のコスト推定、コンテキスト使用率、ローカル実行時の管理 MCP。                                           |
| Axiom        | ネイティブ AxiomCLI または Axiom アプリを導入し、必要時に Cafe の **Log In** をクリック。                                     | ネイティブ ACP 統合、アカウント紐付け履歴、応答 attestation 検証、チャット別 Web 検索トグル、週間利用枠と microUSD クレジット。                        |

Windows インストーラーは、システム PATH を変更せずに確認済みの Node・Codex・Claude オフライン実行環境を準備できます。各プロバイダーのサインインは別途必要です。詳しくは [Windows の同梱実行環境](docs/desktop-releases-and-updates.md#windows-managed-providers)を参照してください。

## ダウンロードとインストール

最新のデスクトップ版は [GitHub Releases](https://github.com/cafeai/cafe-code/releases/latest) から入手できます。

| 環境                 | ダウンロード       | インストール                                             |
| -------------------- | ------------------ | -------------------------------------------------------- |
| macOS・Apple Silicon | arm64 DMG          | DMG を開き、Cafe Code を Applications にドラッグします。 |
| macOS・Intel         | x64 DMG            | DMG を開き、Cafe Code を Applications にドラッグします。 |
| Windows・x64         | EXE インストーラー | 現在のユーザー向けにインストーラーを実行します。         |
| Linux・x64           | AppImage           | 実行権限を付けて起動します。                             |

macOS 配布物は Developer ID で署名・公証済みです。Windows と Linux の配布物は未署名のため、Windows では SmartScreen の警告が出る場合があります。各リリースには `SHA256SUMS.txt` が付属します。ほかの Linux パッケージ形式やアーキテクチャはローカルビルド向けです。

Linux x64 では、[ユーザーインストーラー](docs/linux-packaging.md#install-or-update-with-cafe-code-up)を使うと `sudo` や Node なしでホームディレクトリー配下に導入・更新できます。起動は `cafe-code`、更新は `cafe-code up` です。

配布版は更新を確認しますが、ダウンロードとインストールはユーザーの確認後に行います。Windows、Linux AppImage、`v0.2.1` 以降の署名済み macOS 版はアプリ内更新に対応しています。`0.2.0` 以前の macOS 版は一度だけ DMG での手動更新が必要です。ソース版では配布版アップデーターの代わりに Git ブランチの更新状態を表示します。

古い npm パッケージはデスクトップ版より遅れているため、GitHub リリースまたはソース版を使ってください。

## ソースからのビルドと開発

[`.node-version`](.node-version) に記載された正確な Node.js LTS、Corepack、環境ごとの C/C++ ビルドツールを用意してください。macOS では同梱の Swift・Objective-C・C ヘルパーをビルドするため Xcode Command Line Tools が必要です。Rust (`cargo`・`rustc`) はローカル開発では任意で、導入されている場合は 3 つのネイティブサーバーヘルパー（`cafe-mcp-bridge`、`cafe-process-monitor`、`cafe-webrtc-helper`）をビルドします。未導入時は JavaScript 実装にフォールバックします。macOS リリースパッケージの生成には Rust が必須です。

```bash
git clone https://github.com/cafeai/cafe-code.git
cd cafe-code
corepack enable
corepack yarn install --immutable
corepack yarn prepare
corepack yarn build:desktop
corepack yarn start:desktop
```

`.yarnrc.yml` で依存関係のライフサイクルスクリプトを無効にしているため、依存関係導入後に `corepack yarn prepare` を実行して Effect language-service のコンパイラーパッチを適用してください。

変更監視付きの開発起動:

```bash
corepack yarn dev:desktop
```

ビルド済みチェックアウトで localhost 限定の診断エンドポイントを有効にする場合:

```bash
corepack yarn start:desktop:debug
```

ソースからの起動は `start:desktop` も `dev:desktop` も同じ **Debug** データプロファイル（`~/.cafe-code/.debug`、既定ポート `13773`・`13775`）を共有します。インストール済みの配布版は **Production** プロファイル（`~/.cafe-code`、ポート `3773`・`3775`）を使います。macOS ではコンソール起動時に Ctrl+C を押すまでログをターミナルへ流し続けます。スクリプト用途で即座に戻るには `corepack yarn workspace @cafecode/desktop start --no-follow` を実行してください。

### ローカル検証

フォーマット、リント、リポジトリ監査、Effect コンパイラー検証、型チェック、Node・ブラウザーテスト、最後の強制デスクトップビルドまでまとめて実行します:

```bash
nice -n 15 corepack yarn verify:local
```

macOS・Linux で個別実行する場合は次の順です。Windows では `nice` を外し、コールドビルド時の既定 2 GiB ヒープ超過を防ぐため `typecheck` にのみ 4 GiB の V8 ヒープ上限を指定してください:

```bash
nice -n 10 corepack yarn fmt
nice -n 10 corepack yarn lint
NODE_OPTIONS=--max-old-space-size=4096 nice -n 10 corepack yarn typecheck
nice -n 10 corepack yarn test
nice -n 10 corepack yarn build:desktop --force
```

PR を出す前に[ソース開発ガイド](docs/source-development.md)、[ローカル検証ガイド](docs/test-performance.md)、[Contributing](CONTRIBUTING.md)を確認してください。

## ガイド一覧

すべての詳細ガイドは [English README のガイド表](README.md#guides) にまとめています。主要ドキュメントへの直接リンク:

- [暗号化リレーと WebRTC P2P](docs/relay.md) · [リモート接続・HTTPS・二要素認証](docs/remote-environments.md)
- [Cafe Secrets](docs/cafe-secrets.md) · [管理 MCP](docs/cafe-mcp.md) · [エージェントスレッドグループ](docs/decisions/thread-groups-and-origin.md)
- [スケジュール実行](docs/scheduled-followups.md) · [使用量・クォータ・Atrium](docs/usage-statistics.md) · [macOS クラムシェル作業](docs/decisions/macos-closed-lid-work.md)
- [設定画面の構成](docs/settings-layout.md) · [Desk とタブ](docs/desk-tabs.md) · [Debug/Production データ分離](docs/data-profiles.md)

<p align="center">
  <img src="./assets/app-icon/cafe-code-app-icon-1024.png" alt="Cafe Code ドット絵マスコット" width="160" />
</p>

## 経緯

Cafe Code は 2026 年 5 月に [T3 Code](https://github.com/pingdotgg/t3code) (`v0.0.24`) の fork として始まり、その後は構造も機能範囲も大きく異なるアプリへ発展しました。

- **削ぎ落としたワークフロー。** 内蔵ターミナルドロワー、Build/Plan の切替、Cafe 独自の権限ラッパーを廃止し、各プロバイダー本来のルールとライブ承認を正とする Full access の単一ワークフローへ移行しました。
- **ネイティブランタイムと分離の拡張。** Codex・Claude・OpenCode の実装を大きく見直したうえで、ネイティブの Gemini・Grok Build・Axiom 対応、アカウント別プライベートホーム、クォータ表示、Atrium、Debug/Production データ分離を追加しました。
- **途切れない実行とリモート接続。** Blue/green デーモンドレイン、永続フォローアップキュー、バックエンドスケジュール実行、macOS クラムシェル作業、WebRTC P2P 自動昇格付きの Noise XX 暗号化リレー、HTTPS と TOTP 二要素認証、端末間通知、Android リモートクライアント試験版を構築しました。
- **オーケストレーション・セキュリティ・作業環境。** 内蔵の管理 MCP サーバーと折りたたみ可能なエージェントスレッドグループ、Cafe Secrets、インラインのインタラクティブな HTML 可視化と MCP Apps、Desk のタブと分割ペイン、単独チャット、グローバル音声入力、英語・日本語・韓国語 UI を備えています。

## ライセンス

Cafe Code のライセンスは [AGPL-3.0-or-later](LICENSE) です。T3 Code からの上流帰属表示は [NOTICE.md](NOTICE.md) に残しています。
