# SNMP MIB Browser

[English](./README.md) | **日本語**

SNMP MIB ファイルをブラウザ上で閲覧・解析できるクライアントサイド Web アプリケーションです。

複数の MIB ファイルを読み込むだけで、統合された単一の OID ツリーとして確認できます。すべての処理はブラウザ内で完結するため、サーバーへのアップロードやアカウント登録は不要です。

🔗 **ライブデモ:** [https://shmuto.github.io/mib-browser/](https://shmuto.github.io/mib-browser/)

---

## 主な機能

- **フォルダ・複数ファイルの一括読み込み:** ディレクトリをドラッグ＆ドロップまたは選択するだけで、サブディレクトリ内の MIB ファイルも読み込み順を問わず再帰的に取り込めます。
- **統合 OID ツリー:** モジュール間の `IMPORTS` を解決し、SMIv1 の `TRAP-TYPE` 定義も含めて単一の OID 階層に統合します。
- **検索・フィルタリング:** オブジェクト名・OID・説明文での検索、**Traps only**（`NOTIFICATION-TYPE` / `TRAP-TYPE` のみ表示）、単一子ノードの連鎖を折りたたむ **Compact view** に対応しています。
- **ノード詳細表示:** OID、`MODULE::object` 表記、構文（`SYNTAX`）、列挙値（`INTEGER` / `TEXTUAL-CONVENTION`）、通知の varbind、説明文、参照元ファイルを確認できます。
- **診断機能:** 未読み込みの `IMPORTS` 依存関係、配置できない定義、同一モジュール定義の競合（フィールド単位の差分表示）を検出して報告します。
- **大規模コレクション対応:** パースとツリー構築は Web Worker で行い、仮想スクロールによるツリー描画で数万ノード規模の MIB でも軽快に動作します。MIB 本文や DESCRIPTION は表示するまで IndexedDB に置いたままにするため、メモリ使用量も抑えています。

**対応する SMI 構文:** `MODULE-IDENTITY`、`OBJECT-IDENTITY`、`OBJECT IDENTIFIER`、`OBJECT-TYPE`、`TEXTUAL-CONVENTION`、`NOTIFICATION-TYPE`、`TRAP-TYPE`、`OBJECT-GROUP`、`NOTIFICATION-GROUP`、`MODULE-COMPLIANCE`、複数サブ識別子の指定、ルートアーク起点の定義（IEEE 802.1 など）。

---

## プライバシーとアクセス解析

読み込んだ MIB ファイルがブラウザの外に送られることはありません。解析はローカルで行われ、保存先もブラウザの IndexedDB だけです。

公開サイト [shmuto.github.io/mib-browser](https://shmuto.github.io/mib-browser/) では、ページビューの計測に [Cloudflare Web Analytics](https://www.cloudflare.com/web-analytics/) を使用しています。これは **GitHub Pages での公開時のみ** 有効です。ローカル開発（`bun run dev`）、ご自身でのビルド、フォークにはアクセス解析は含まれません。

- ビーコン（`static.cloudflareinsights.com/beacon.min.js`）はデプロイ時に `index.html` へ追加されるもので、アプリのコードには含まれません。アプリが MIB データをビーコンに渡すことはありません。
- Cloudflare によると、Cookie や localStorage は使用せず、ページ読み込みのパフォーマンス情報（URL パス、リファラー、各種タイミング、Core Web Vitals）を送信します。詳細は Cloudflare の [Data origin and collection](https://developers.cloudflare.com/web-analytics/data-metrics/data-origin-and-collection/) と [RUM beacon](https://developers.cloudflare.com/speed/observatory/rum-beacon/) を参照してください。
- コンテンツブロッカーでビーコンをブロックしても、アプリの動作には影響しません。

メンテナー向け: デプロイ用ワークフローは、リポジトリ変数 `CF_BEACON_TOKEN`（Settings → Secrets and variables → Actions → Variables）が設定されているときだけビーコンを埋め込みます。変数を削除すればアクセス解析なしでデプロイされます。

---

## 開発

```bash
bun install
bun run dev        # 開発サーバーを起動
bun test           # ユニットテストを実行
bun run typecheck  # tsc --noEmit で型チェック
bun run build      # 型チェック後、dist/ へ本番ビルド
```

> [!TIP]
> 保存データの破損などでアプリが起動できなくなった場合は、URL に **`?reset=true`** を付けて開くと IndexedDB を初期化できます。

---

## 開発

- [CLAUDE.md](./CLAUDE.md): ビルド・テスト・ベンチマークのコマンド
- [tests/invariants.test.ts](./tests/invariants.test.ts): アーキテクチャ上のルール（モジュール境界、Worker メッセージ、パック済みツリー形式、行の高さ、パーサーのガード）。CI で検査されます
- [test-data/README.md](./test-data/README.md): テスト用フィクスチャ、大規模コーパス生成スクリプト、ブラウザでの計測方法
- 以前の詳細な設計ドキュメント（アーキテクチャ、ツリー構築、パフォーマンスの経緯）は git 履歴の [`511f008`](https://github.com/shmuto/mib-browser/tree/511f008/docs) にあります


---

## ライセンス

MIT License
