# wasmsandbox

プロジェクト固有のボットや SDK に依存しない WebAssembly コンパイラと実行器です。
**コンパイル時に使うもの**は言語パックで、**実行中に呼び出せるもの**は呼び出しごとの `tools` で決まります。
コンパイラは別プロセスです。ビルド済みの Wasm を動かすだけなら必要ありません。

| 入口 | 役割 |
|---|---|
| `wasmsandbox` | Wasm を検査し、上限を書き込んで Worker で実行する |
| `wasmsandbox/client` | コンパイルを Unix ソケット越しに依頼する |
| `wasmsandbox/compiler` | 言語パックのロード、コンパイルキュー、HTTP API を自分のサービスに組み込む |
| `wasmsandbox-compiler` | 上記 API を Linux で動かすための CLI |

## 使う

Node.js 22.19 以上、ES modules。npm レジストリには公開せず、Git のコミットを指定して使います。

```sh
npm install 'git+https://github.com/gw31415/wasmsandbox.git#<commit>'
```

```js
import { readFile } from "node:fs/promises";
import { createSandbox } from "wasmsandbox";

const sandbox = createSandbox({ hostModule: "catalog" });
const { module, info } = await sandbox.prepare(await readFile("catalog.wasm"));
const result = await sandbox.run(module, {
  stdin: Buffer.from('{"query":"pencil"}'),
  wallTimeMs: 2000,
  tools: {
    stock: ({ sku }) => sku === "pencil" ? 7 : 0,
  },
});

console.log(info.sha256, result.exitCode, result.stdout.toString(), result.logs);
```

- `prepare` は `{ module, bytes, info }` を返します。保存用の `bytes` はメモリ上限を反映した後のバイト列です。別のプロセスで読むときは再度 `prepare` します。別の sandbox や `WebAssembly.compile` で作ったモジュールを直接 `run` には渡せません。
- `run` ごとに新しいインスタンスを作り、指定したツールだけを登録します。ツール名はオブジェクト自身の列挙可能なキーです。省略時は空です。ツールは同期でも非同期でも構いません。引数と結果は JSON で表せる値を使います。
- タイムアウト・トラップは例外、ゲストの通常終了は `{ exitCode, stdout, logs }` です。ツールの例外メッセージはゲストに返るため、機微な情報を含めず、権限・引数・回数はアプリケーション側で検査してください。
- ツールの第 2 引数 `{ signal, run }` は呼び出し中だけ有効です。ホストの I/O に `signal` を渡すと終了時に中止できます。メインスレッドでの同期処理や既に起きた副作用は取り消せません。子の Wasm は `await run(child, { tools })` で実行でき、1 段・同時 1 件、親の期限内です。親のツールは継承されません。

## ゲスト側の取り決め

WASI Preview 1 のコマンドで、`memory` と `_start` を export します。外部ツールを呼ぶ場合は `<hostModule>.call`（既定は `wasmsandbox.call`）を import します。

```text
call(reqPtr: i32, reqLen: i32, replyPtr: i32, capacity: i32) -> i32
   {"fn":"stock","sku":"pencil"}  →  {"value":7} または {"error":"..."}
```

ポインタはゲストのメモリ上の位置、長さは UTF-8 のバイト数です。戻り値は書き込んだバイト数。バッファ不足のときは必要なサイズの負数です。同じリクエストを続けて再試行すれば、ツールは二重に実行されません。[C の例](examples/catalog/main.c)

モジュールは 8 MiB、線形メモリは 64 MiB まで。stdout は 4 MiB、stderr は先頭 64 KiB から最大 100 行（各 2,000 文字）です。ファイルシステム・ネットワークをゲストには公開しません。WASI は標準入出力、時計、乱数などの部分実装です。実行枠は同一ライブラリ内で 4 件、既定の制限時間はキュー待ちとツール呼び出しを含め 5 秒です。Worker はプロセス分離ではありません。ホストの信頼境界に応じて専用アカウントや OS の制約も併用します。

## ソースから動かす

```js
import { CompilerClient } from "wasmsandbox/client";

const client = new CompilerClient("/run/catalog/compiler.sock", { abi: "catalog/1" });
await client.refresh();
console.log(client.languages()); // 準備できていて ABI が合う言語
const built = await client.compile("c", [{ path: "main.c", content: source }]);
if (!built.ok) throw new Error(built.log);
const { module } = await sandbox.prepare(built.wasm);
```

`abi` は言語パックが受け付けるビルド契約です。実行時の import 名（`hostModule`）とは独立しています。省略時は言語パックの先頭の ABI、パックでも未指定なら `wasmsandbox/1` です。
[セットアップとパックの追加方法](compiler/README.md) と [同じ C モジュールに別の在庫を渡す例](examples/catalog/run.mjs) を参照してください。

## 開発

```sh
npm ci
npm run check
npm test
```

依存先で TypeScript を実行する必要はありません。インストール時の `prepare` が JavaScript と型定義を生成します。テストにコンパイラのシステム設定や実ツールチェーンは不要です。
