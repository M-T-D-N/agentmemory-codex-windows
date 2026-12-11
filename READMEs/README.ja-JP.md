# Windows 版 Codex 向け AgentMemory

[English](../README.md) · [한국어](README.ko-KR.md) · [インストール・更新手順](../INSTALL_FOR_AGENTS.md)

最新の公開 Windows 技術プレビューは **preview.21 / r306**（`0.1.0-preview.21`）です。同じ Release の ZIP、ランチャー、記述ファイル、検証範囲ファイル、チェックサムを使用してください。[preview.21 のダウンロード](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.21) · [この版のインストールガイド](https://github.com/M-T-D-N/agentmemory-codex-windows/blob/v0.1.0-preview.21/packaging/windows-codex/npm/README.md#preview-new-installation-or-managed-update)

アップストリームの AgentMemory 0.9.34 とデータ契約バージョン 5 に対応します。隔離環境で r293 から r306 への直接更新を検証しました。実運用では r305 から r306 に更新しました。実運用の検証範囲は、指定データの保全と、完了した Codex ターン 1 件の自動想起フック、手動検索、ローカル Qwen グラフの原文リンクに限られます。[アップストリームのソース](https://github.com/rohitg00/agentmemory/tree/edc8b497cbe5ff33bb6d411af77f0ee90d243751) · [変更履歴](../CHANGELOG.md) · [配布ソースの Windows CI](https://github.com/M-T-D-N/agentmemory-codex-windows/actions/runs/48727063051)

既存の環境でヘルスチェックが HTTP 503 と `shutdown_failed` を返した場合は、現在のストアと終了ログを保存してから復旧手順を確認してください。[Windows の復旧手順](../packaging/windows-codex/README.md#recovering-a-session-with-a-pending-metadata-update)

対応する Codex Desktop の分岐会話では、アプリが生成した案内文を確認してから、続くユーザーメッセージを読み取ります。前のターンの進捗表示が重複だと確認できれば、次のターンから収集を続けます。判定できない場合は読み取り位置を保持します。ローカル Qwen のグラフ応答を解析できなかった場合は、その理由を個別に記録します。[変更内容と検証範囲](../CHANGELOG.md)

## インストール経路の選択

preview.21 のインストールには上記の固定ガイドを参照してください。以下は公開された 0.9.34 インストーラーの経路です。

| 現在の状態 | 対象と処理 |
|---|---|
| 新規 | 空のインストール先とプロジェクトレジストリを指定します。通常の実行では準備・有効化・サービス確認まで行います。分けて実施する場合は `-Fresh` で準備し、`-ActivatePrepared` で有効化します。 |
| Windows の管理下にある既存環境（r293 を含む） | **既存のインストール先**を指定し、通常の更新をプレビューします。所有者、直前の版、データ契約、ハッシュを確認してからランタイムを更新します。隔離試験で r293 から r306 への直接更新と指定データの保全を確認しました。実運用で検証したのは r305 から r306 への更新です。 |
| アップストリームの既存環境 | 0.9.29 からこのリリースの互換バージョン（0.9.34）までの正規パッケージを対象に、元のホーム・ランタイム・ファイルストアと、新しい空の管理先を個別に指定します。書き込み元の停止、構成、`state_store.db` **ディレクトリ**を確認してからコピーします。対応するローカル native・Compose 構成に限ります。Redis、Docker、所有者を特定できない構成には別の移行手順が必要です。 |
| standalone MCP または npm パッケージのみ | パッケージや `standalone.json` 一つだけでは元のストア全体を特定できません。原本を保持してください。worker に接続していない standalone セッションから完全なポータブルバックアップは作成できません。 |

基準環境は Windows 11 x64、Windows PowerShell 5.1、Node.js 24+ です。新規構成の既定では REST・stream・viewer・Windows MCP がループバックの **3111–3114**、エンジンが **49134** を使用します。インストーラーは実際のポートとパスを検査します。Daemon・Watchdog のタスクおよびローカル DPAPI 認証は現在のユーザーが所有します。ローカル Qwen は任意で、グラフ抽出に使用します。 Codex Desktop と Codex CLI は同じ管理フックとループバック MCP 登録を利用します。 [インストールオプションと復旧の範囲](../INSTALL_FOR_AGENTS.md) · [運用ガイド](../packaging/windows-codex/README.md)

## 収集・検索・グラフの変更

通常のテキストチャットのみを収集します。Codex の正確な exec 実行と realtime_voice 音声チャットは想起・収集を行わず、状態にそれぞれ別の件数を表示します。既存の保存記録は保持し、出典が不明な入力は引き続き確認対象です。

アップストリームにステートレスな `POST /agentmemory/mcp` が追加され、9 個のコアツールに `memory_lesson_recall` が含まれます。Windows 管理下の Codex 接続には個別に認証するループバック `/mcp` を使用します。ソースには MCP ツール 58 個、リソース 6 個、プロンプト 3 個、スキル 17 個があります。HTTP メソッドとパスの組み合わせで数えた REST エンドポイントは 153 件です。MCP 用の HTTP ルート 9 件は [API リファレンス](../plugin/skills/agentmemory-rest-api/REFERENCE.md) に別途掲載しています。管理フック 4 個がセッション・ユーザー入力・最終応答を出典の観測に関連付けます。プロジェクトとエージェントの範囲を維持し、キーワード・保存済みグラフ・任意のベクトル検索は個別に準備状態を確認できます。

同梱のフックと Pi・OMP・DSH コネクターは、ローカルキューが有効な場合、プライバシーフィルターを適用したイベントを送信前に保存します。応答を受け取る前に終了しても、次回は同じイベント ID で再送できます。後続のフックがなくても、稼働中のワーカーがキューに残ったイベントを再処理します。管理下のファイルストアで観測の保存、または原文収集への引き継ぎ記録を確認できた時点で、キューのコピーを削除します。過去の記録から当時の収集元を特定できないイベントはキューに残り、その分の容量を使用します。キューの容量や拒否されたイベントは `/agentmemory-status` で確認できます。

0.9.34 で新しく作るアップストリームのグラフ検索インデックスは 64 個の状態スコープに分かれます。従来の単一スコープは明示的に移行するまで維持され、旧版は新形式を読めません。インデックスは派生データです。検索結果や新しいグラフの標本一つでは、抽出全体やバックアップの完全性を判定できません。 大規模なグラフの再索引は運用切り替え後の別作業です。 [インデックス移行ガイド](../docs/reliability/graph-index-migration.md)

## 検証・サポートの範囲

0.9.34 の新規インストール、管理下の更新、正常再起動、固定した起動前 I/O 障害の復旧、実際の native Codex と運用 Qwen には、最終ソースと配布物に結び付く検証記録が必要です。エンジンの起動を試みた後やデータ契約変更時には、自動ロールバックを保留してデータを保持する場合があります。過去の失敗と未実行項目は元の版の記録に残しています。[公開 r269 の検証](../docs/PREVIEW_19.md) · [r288–r292 の検証・失敗履歴](../docs/PREVIEW_20.md)

ソースビルドには iii 0.25.1、Windows 用パッチ適用済み State 0.22.22、HTTP 0.22.8 および対応するネイティブソースが必要です。公開 preview.19 の利用者は、その版のビルド済みパッケージを使用してください。問い合わせには版・失敗段階・終了コード・機密値を除いた診断を記載してください。Windows アダプターは Codex を使用して開発しており、検証範囲は個々の記録に記載しています。[ビルド手順](../INSTALL_FOR_AGENTS.md#2-verify-the-source-checkout) · [サポート](../SUPPORT.md) · [セキュリティ](../SECURITY.md) · [著作権表示](../NOTICE) · [ライセンス](../LICENSE)

## 公開 preview.19 の動作記録

以下は 0.9.30 系の公開版で記録した検索の範囲、遅延、グラフの起動条件です。0.9.34 の検証状態は上記を参照してください。

## 検索・フィルタ・インデックスと検証範囲

通常の検索は保存済みの原文・lesson と graph を読み、Qwen に回答生成を依頼しません。
Qwen は別の背景 graph 抽出に限定します。件数制限前に正規データの project・話者・
archive・ambient source を確認し、コードと引用文の原文を保持します。候補を
`expandIds` で展開して出典を確認できます。派生 index の圧縮は正規会話の削除ではありません。

preview.14 は複数の開始点から同じ observation に到達したとき、最高スコアの候補と
その context・provenance を保持します。弱い経路が後の直接一致を隠す不具合を修正しました。
回帰検査は両順序、直接一致、短い展開、出典更新と件数制限を確認します。実環境の
履歴検索には期待する原文 ID が固定された50問を使い、正確な結果を release notes に記録します。

preview.13 の約6秒の遅延は MCP 完了まで約1.4秒、その後の再開まで約4.5秒という記録です。
完了後の原因と他の会話の影響は未確定で、今回の順位修正が遅延を解決したとは主張しません。
AdGuard・redirect driver の互換性も未検証です。詳細は
[英語の説明](../README.md#how-search-filtering-and-indexes-work)を参照してください。

## グラフが更新されるタイミング

1. 管理対象 hook が通常の会話を observation として保存し、保存完了後に既存の
   backlog scheduler を起こします。拒否・重複入力は起こさず、通知失敗でも保存済み
   observation は保持します。
2. 現在の Codex モデルが再利用できる決定と検証済みの解決策を選び、公式の
   memory・lesson・graph tools で出典とともに記録します。最終回答の保存だけで
   検証済みの決定として扱うことはありません。
3. 任意のローカル Qwen graph provider が設定済みで利用可能なら、制限付き batch
   で graph を補強します。runtime の準備状態が15秒間安定していることを確認し、
   既に安定していれば observation 保存のたびに待ち直しません。drain ごとに最大
   4 batch を処理し、全 batch を処理した場合は30秒の間隔で継続します。
   通知漏れ・再起動には15分の復旧確認を使います。前景 Qwen 作業による延期では
   cursor を進めません。

Windows adapter は処理可能な未処理 observation があり Qwen が利用できない場合、
既存の LocalAI launcher に条件付き起動を自動要求します。手動保留・メモリ余裕・
共有 GPU の判定は launcher に委ね、保留後は15分の復旧周期で再確認します。
この worker が起動したインスタンスだけを backlog が空になって5分後に解放します。
LocalAI がない環境では実行中 provider の利用を続けます。この公開版はその host
policy や汎用 GPU/RAM 閾値を配布しません。provider 不要の手動 curation と
決定的な構造抽出も利用できます。変更履歴は [CHANGELOG](../CHANGELOG.md)、
各ビルドの検証情報は build manifest を参照してください。
