# Linux コンパイラ

`wasmsandbox-compiler` は、管理側が用意した言語パックとツールチェーンでソースを WASI Preview 1 のコマンドに変換します。ビルドごとに bubblewrap で分離し、HTTP + JSON を Unix ソケットで受け付けます。実行時のホストツールやユーザー権限は持ちません。

## 動かす例

Linux x86_64 / arm64、Node.js 22.19 以上、bubblewrap・prlimit、rootfs の作成に mmdebstrap、ツールチェーンの取得に curl・tar・sha256sum が必要です。以下はリポジトリで `npm ci` した後の例です。管理者が信頼した **専用ディレクトリ** を使い、デプロイ時にはソース・言語パック・ツールチェーンをサービスユーザーが書き換えられないようにします。

```sh
export WASM_COMPILER_LANGUAGES="$PWD/examples/languages"
export WASM_COMPILER_HOME=/opt/catalog-compiler
export WASM_COMPILER_JOBS=/var/lib/catalog-compiler/jobs
export WASM_COMPILER_SOCKET=/run/catalog-compiler/compiler.sock

# 管理時のみ。管理者が上の設定を引き継いだシェルで実行
node dist/compiler/src/main.js rootfs base
node dist/compiler/src/main.js setup c

# 専用のサービスユーザーで実行（jobs と socket の親は書き込み可能にしておく）
node dist/compiler/src/main.js serve
```

同一のソケットにアクセスできる別のシェルから次を実行します。

```sh
WASM_COMPILER_SOCKET=/run/catalog-compiler/compiler.sock node examples/catalog/run.mjs
# 7
# 12
```

- `rootfs` と `setup` はビルド前の管理操作です。前者は root 権限とネットワーク、後者はネットワークとツールチェーンの書き込み権限を使います。ビルドリクエストからは呼び出せません。
- `serve` は未使用のソケットを指定してください。既存のファイルや他のサービスを置き換えません。通常終了時にソケットと今回作成した作業ディレクトリを片付けます。異常終了に備えて、ソケットの親はサービス専用の一時ディレクトリ（systemd の RuntimeDirectory など）にしてください。
- 既定は接続元を所有者だけに制限します。`WASM_COMPILER_SOCKET_GID` に数値のグループ ID を設定すると同じグループでも接続できます。ソケットの親ディレクトリも制限してください。ネットワークには公開しません。
- ビルドは既定で同時 1 件（`WASM_COMPILER_CONCURRENCY`）、待ち 8 件までです。言語パック、ソース、最適化、ABI が同じ結果をメモリ上にキャッシュします。
- サービスには別途 OS 側のメモリ・CPU・プロセス数の上限を設定してください。非特権ユーザーで user namespace と bubblewrap が利用できることが前提です。必要に応じて管理者が承認した実行ファイルを `BWRAP`・`PRLIMIT` で指定します。

## 言語パック

`WASM_COMPILER_LANGUAGES/<id>/` に [C の例](../examples/languages/c) のようなディレクトリを用意します。パックの設定とスクリプトを管理するのは導入側です。信頼できないソースから受け取るのはパックが許可したパスと内容だけです。

| ファイル | 役割 |
|---|---|
| `language.json` | 名前、版、入口、許可パス、タイムアウト、ツールチェーン、rootfs、ABI |
| `setup.sh` | ホストで実行。固定したツールチェーンを検証して `$DEST` に配置 |
| `prewarm.sh`（任意） | 隔離環境内で依存を事前ビルド。セットアップ中のみツールチェーンへ書ける |
| `build.sh` | 隔離環境内で `/work/src` を読み、`/work/out/module.wasm` を生成。`ENTRY`、`OPTIMIZE`、`WASM_COMPILER_ABI` を使用可能 |
| `sdk/`、`template/`（任意） | `/lang` 以下の読み取り専用ファイルとして参照 |
| `guide.md`（任意） | 利用者向けの書き方。コンパイラの依存や権限ではない |
| `tests/ok`・`tests/bad`（任意） | CLI の `selftest` がビルドする正常例・エラー例 |

`entry` は `paths` と実際のリクエストの両方で扱える相対パスにします。各区切りの先頭は英数字か `_`、それ以降は英数字・`_`・`-`・`.`、全体で 200 文字までです。
`rootfs` と `toolchain` は英数字で始め、英数字・`_`・`-`・`.` で 64 文字まで指定できます。
`selftest` は読み込んだ言語パックが参照する設置済みの rootfs を名前ごとに一度だけ確認します。言語パックがまだない場合だけ `base` を使います。

ルートファイルシステムの構築スクリプトは `WASM_COMPILER_ROOTFS_SCRIPTS/<name>.sh` で置き換えられます。GUI や bot の設定を読み込む必要はありません。

## Unix API

- `GET /v1/health`：キューとキャッシュの状態
- `GET /v1/languages`：言語、対応 ABI、準備状態
- `GET /v1/languages/<id>/guide`：ガイド
- `POST /v1/compile`：`{language, files: [{path, content}], optimize?: "size" | "speed", abi?}`。成功時は `{ok:true, wasm:base64, ...}`、ビルド失敗時は `{ok:false, stage, diagnostics, log, ...}`。クライアントは成功時の `wasm` を Buffer に戻します。

自前のサービスに組み込む場合は `wasmsandbox/compiler` を import し、`loadLanguages` → `new Compiler({ languages, paths, box })` → `createApi` で組み立てます。直接コンパイルするときも入力は `parseCompileRequest(body, languages)` で検査してください。独自の `box` 実装を使う場合は隔離もその実装側の責任です。
