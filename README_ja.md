<div align="center">

[English](README_en.md) | [中文](README.md) | **日本語**

<img src="docs/assets/brand/pagekin-icon-256.png" width="96" height="96" alt="Pagekin のロゴ：角がめくれた一枚の紙と、2 つの丸い目" />

# Pagekin

**作者が主導する、オープンソースの AI 長編小説執筆ソフト。書くのはあなた、Pagekin は手伝い役です。**

無料 · Windows / macOS / Linux（プレビュー） · 作品は自分のパソコンに保存 · モデルは自分で選んで接続（DeepSeek、OpenAI、Gemini、または Ollama のローカルモデル）

<a href="https://github.com/EthanYoQ/Pagekin/releases/latest"><img src="https://img.shields.io/badge/%E7%84%A1%E6%96%99%E3%83%80%E3%82%A6%E3%83%B3%E3%83%AD%E3%83%BC%E3%83%89-Windows%20%7C%20macOS%20%7C%20Linux%EF%BC%88%E3%83%97%E3%83%AC%E3%83%93%E3%83%A5%E3%83%BC%EF%BC%89-2b4c8c?style=for-the-badge" alt="Windows 版、macOS 版、Linux 版（プレビュー）のインストーラーを無料ダウンロード" /></a>
<a href="https://github.com/EthanYoQ/Pagekin"><img src="https://img.shields.io/github/stars/EthanYoQ/Pagekin?style=for-the-badge&logo=github&label=Star&color=e3a008" alt="GitHub で Pagekin に Star を付ける" /></a>

<p>
  <a href="https://trendshift.io/repositories/90923?utm_source=repository-badge&amp;utm_medium=badge&amp;utm_campaign=badge-repository-90923" target="_blank" rel="noopener noreferrer">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://trendshift.io/api/badge/repositories/90923?theme=dark" />
      <img src="https://trendshift.io/api/badge/repositories/90923" alt="EthanYoQ/Pagekin — GitHub Trending (TypeScript) デイリーランキング | Trendshift" width="250" height="55" />
    </picture>
  </a>
</p>

<sub>旧名は「AI 小说作家 / AI Novel Writer」。中国語名は「书童」で、昔の書生に付き添った少年の世話係を指します。</sub>

</div>

<p align="center">
  <img src="docs/assets/readme/pagekin-hero-en.webp" alt="Pagekin の画面（英語表示）：本棚、章の本文、登場人物のタイムライン、ブループリントの AI チェック、注釈による改稿、実行状況" width="100%" />
</p>

> [!TIP]
> **右上の ⭐ Star を押しておくと、あとで Pagekin をすぐに見つけられます。** Star が増えると、長編を書くほかの作者も GitHub で Pagekin を見つけやすくなります。新しいバージョンの通知を受け取るには、Watch → Custom → Releases を選んでください。

## Pagekin を選ぶ理由

**小説を書く人へ：**

- **どの工程も、決めるのはあなたです。** モデルを設定せずに本文から自分で書き始めることも、AI に草稿を書かせることもできます。改稿は段落ごとに元の文章と見比べてどちらを残すかを選べ、AI があなたの文章を勝手に上書きすることはありません。
- **第 100 章を書くときも、第 3 章を覚えています。** 登場人物の状態や物語の秘密の知情範囲は章ごとに管理され、伏線は回収の時期が来ると知らせてくれます。章のブループリントは項目単位や連続した複数章の連動調整にも対応しています。
- **インストールしたら、すぐ書き始められます。** インストーラーを入れてすぐ手書きで始めることも、必要なときにモデル（クラウドの API キー、OpenCode Go、またはローカルの Ollama・LM Studio）を追加することもできます。書きかけの原稿の取り込みや、参考書の分析とチェックポイント再開にも対応しています。

**AI ツールを作る人へ：**

- **製品としての考え方：** 長編小説のための AI は、ワンクリックで作品を生成するものではなく、作者がすべての工程を主導するものであるべきです。
- **オープンソースの長編向け状態管理：** 章のブループリント、章ごとにさかのぼれる登場人物の状態と関係、物語の秘密の知情境界、回収予定の章を持つ伏線、3 つの本棚に分かれたナレッジベースを備えています。長くなり続ける会話には頼らず、章ごとに必要なコンテキストを組み立てます。
- **ローカルファーストで、モデルは自由：** 作品はパソコン上の作品フォルダーと SQLite データベースに保存されます。OpenAI 互換、OpenAI Responses、Gemini、Anthropic の各プロトコルに対応し、Ollama や LM Studio を使えばすべてローカルで動かせます。ライセンスは GPL-3.0 です。

## 3 ステップで始める

1. [Releases](https://github.com/EthanYoQ/Pagekin/releases/latest) から、お使いの OS 用のインストーラーをダウンロードします（Windows では `winget install --id EthanYoQ.Pagekin --exact --source winget` でもインストールできます）。開けないときは[インストールガイド（英語）](docs/guide/install.en.md)をご覧ください。
2. 作品を新規作成すると、「本文」からモデル未設定のまま自分で書き始められます。AI 執筆・レビュー・分析を使うときは、「設定」でモデル（クラウドの API キー、またはローカルの Ollama・LM Studio）を追加します。
3. 必要に応じて「作品設定 → 物語の構成 → ブループリント → 本文」の順に進めながら、ブループリント、登場人物、執筆 Skill を整えます。

<details>
<summary><b>インストーラーとシステムの警告</b></summary>

| システム | インストーラー |
| --- | --- |
| Windows x64 | `ai-novel-writer-setup-<バージョン>.exe` |
| macOS Apple Silicon（M1～M4 など） | `ai-novel-writer-mac-arm64-<バージョン>-installer.dmg` |
| macOS Intel | `ai-novel-writer-mac-x64-<バージョン>-installer.dmg` |
| Ubuntu 24.04（プレビュー、x64） | `ai-novel-writer-linux-x64-<バージョン>.deb` |

Windows 版のインストーラーはコード署名されていないため、発行元不明の警告が表示されることがあります。Mac 版のインストーラーは ad-hoc 署名のみで、Developer ID による署名も公証も受けていないため、Gatekeeper にブロックされることがあります。このプロジェクトの公式 GitHub Release から入手したものであることを確認してから、開くことを許可してください。手順は[ダウンロードとインストール（英語）](docs/guide/install.en.md)にあります。Linux 版の deb も署名されておらず、アプリ内更新はありません。

</details>

まだモデルがない場合は、[2 章分のサンプル原稿で章分割を試す（英語）](https://www.orz.md/en/ai-novel-writer/#manuscript-import)か、[デモ動画（英語）](https://www.orz.md/en/ai-novel-writer/watch/grayglass/)をご覧ください。

## ドキュメント

詳しいガイドは、現在のところ英語版と中国語版だけです。次のリンクは英語版を開きます。

| 知りたいこと | リンク先 |
| --- | --- |
| 各機能の使い方（本棚、小説の分析と模倣、ブループリント、登場人物のタイムライン、伏線、レビューと改稿、注釈、ゴミ箱、ナレッジベース、執筆 Skill） | [機能ガイド](docs/guide/features.en.md) |
| 対応モデルと、Ollama・LM Studio のローカルモデルの接続方法 | [モデルとサービス](docs/guide/models.en.md) |
| インストール、アップグレード、署名に関する警告への対処 | [ダウンロードとインストール](docs/guide/install.en.md) |
| データの保存場所と送信先、オフラインでの利用 | [データ、プライバシー、よくある質問](docs/guide/faq.en.md) |
| 自分の原稿を使った練習（英語・中国語） | [小説作者のための練習室](docs/examples/fiction-workbench/README.md) |
| 動画チュートリアルと公式サイト | [Pagekin 公式サイト](https://www.orz.md/en/ai-novel-writer/) |

<details>
<summary><b>よくある質問</b></summary>

**Pagekin は無料ですか？** 無料です。GPL-3.0 のオープンソースソフトウェアです。クラウドモデルの利用料金は、プロバイダーに直接お支払いください。Ollama のローカルモデルなら費用はかかりません。

**日本語で使えますか？** 画面の表示言語には日本語を選べます。ただし、実行ログと一部の生成診断は英語のままです。作品の執筆言語は中国語と英語だけで、日本語での執筆にはまだ対応していません。

**作品はアップロードされますか？** 作品は自分のパソコンに保存されます。モデルを使う操作では、次の内容があなたの設定したモデルサービスに送信されます。

- 執筆やレビューなどに使うモデル：関連する本文や設定。
- 検索モデル：検索語（その章のブループリントと入力した検索語から作成。改稿時は修正の指示と選んだ指摘も使用）、ナレッジベースに取り込んだ資料の段落、定稿にした章の本文の段落、分析と模倣のために取り込んだ参考小説の段落。「ベクトルインデックスを確認して再構築」を押すと、確認のために 1 段落、再構築が必要な場合はナレッジベースのすべての段落。検索モデルを設定していなくても、デフォルトモデルの設定に埋め込み用途が含まれていれば、同じ内容がデフォルトモデルに送信されます。
- リランクモデル（設定した場合）：検索語と、検索で見つかった段落。

このほか、WebDAV を接続してバックアップを開始したときは、作品のアーカイブがその WebDAV にアップロードされます。送信先の一覧は[データの保存場所と送信先（英語）](docs/guide/faq.en.md#data-and-privacy)にあります。

オフラインで書くには、デフォルトモデル、「工程別モデル」、検索モデル、リランクモデルのうち、使うものをすべてパソコン上か LAN 内に置く必要があります。検索モデルもリランクモデルも設定せず、デフォルトモデルの設定にも埋め込み用途が含まれていない場合、検索はローカルの全文検索になり、ネットワークは不要です。

書童には、任意で参加できるソフトウェア改善プログラムがあります。案内が表示されるのは中国語の画面だけで、「参与」（「参加する」の意味）を押すか、設定で自分でオンにするまで始まりません。参加すると、機能の使用状況や区分・結果カテゴリを週に 1 回、匿名で送信します。バージョンや OS などの概要も少し含まれ、条件に合う新規ユーザーの場合は進み具合も数回送信します。執筆内容、タイトル、プロンプト、ファイルのパス、API キーは送信しません。設定からいつでも参加をやめられます。送信する全フィールドの一覧は[ソフトウェア改善プログラムの説明（英語）](docs/guide/faq.en.md#what-does-the-software-improvement-program-send)をご覧ください。

**どのくらいの長さまで書けますか？前後で矛盾しませんか？** 総章数は自分で決められ、固定の上限はありません。AI には作品全体ではなく、その章に必要なブループリント、登場人物、世界観、それまでのあらすじ、直前の章の全文、扱うべき伏線を渡します。ナレッジベースに関連する段落があれば、それも加わります。登場人物の状態は、その章の時点のものを使います。「AIチェック」で、保存済みでまだ定稿にしていない章のブループリントを登場人物のタイムラインや物語の秘密の知情範囲と照合できます。

**書きかけの小説を取り込んで、続きを書けますか？** 書けます。本棚では「自分の原稿を取り込む」「文体だけ学ぶ」「参考書を分析」の3つの用途を選べます。対応形式は `.txt`、`.md`、`.text`、`.epub` です。「自分の原稿を取り込む」を選ぶと章分割をプレビューしたうえで次の章から続きを書けます。設定ページで文体のサンプルを抽出する場合は、別の読み込み機能で `.txt`、`.md`、`.docx` を使用できます。

**以前のバージョンから 1.6.2 にアップグレードするときの注意点は？** 1.5.6 以前のバージョンから 1.6.2 へアップグレードする前に、大切な作品を必ずバックアップしてください。現在お使いの旧バージョンで作品を開き、「設定 → プロジェクトのバックアップ」（Settings → Project backup）から「ローカルアーカイブをエクスポート」（Export local archive）を選んで保存します。プロジェクトバックアップ機能のない初期バージョンでは、Pagekin を終了してから作品フォルダーごとコピーして控えてください。1.6.2 で作品を開くと作品のデータ形式がアップグレードされ、その後は 1.5.6 以前のバージョンでその作品を開くことも、1.6.2 でエクスポートしたアーカイブを復元することもできません。同じ作品を複数のパソコンで書いている場合は、すべてのパソコンを 1.6.2 にアップグレードしてください。すでに 1.6.0 または 1.6.1 をお使いの場合はデータ形式が同じため、そのままアップグレードできます。1.1.0 以前の作品の扱いなど、詳しくは[アップグレードの説明（英語）](docs/guide/install.en.md#how-do-i-upgrade-to-162)をご覧ください。

</details>

## コミュニティ

[GitHub Discussions](https://github.com/EthanYoQ/Pagekin/discussions) · [バグ報告と機能の提案](https://github.com/EthanYoQ/Pagekin/issues) · [リリースノート](https://github.com/EthanYoQ/Pagekin/releases)

開発に参加したい方は、先に[コントリビューションガイド（英語）](CONTRIBUTING_en.md)をお読みください。ソースからのビルド方法も載っています。

## Star の推移

Pagekin が役に立ったら、右上の ⭐ Star を押してください。このグラフに点が 1 つ増えます。

<a href="https://star-history.com/#EthanYoQ/Pagekin&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=EthanYoQ/Pagekin&type=Date&theme=dark" />
    <img alt="Pagekin の Star 数の推移" src="https://api.star-history.com/svg?repos=EthanYoQ/Pagekin&type=Date" />
  </picture>
</a>

## ライセンス

デスクトップアプリは [GPL-3.0](LICENSE) のオープンソースで、EthanYoQ がメンテナンスしています。DeepSeek Harness プラグイン（開発凍結中、MIT）については、[プラグインの README](plugins/dsh-ai-novel-writer/README.md) をご覧ください。
