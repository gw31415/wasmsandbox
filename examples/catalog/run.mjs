import { readFile } from "node:fs/promises";
import { createSandbox } from "wasmsandbox";
import { CompilerClient } from "wasmsandbox/client";

const socket = process.env.WASM_COMPILER_SOCKET;
if (!socket) throw new Error("Set WASM_COMPILER_SOCKET to the compiler's Unix socket");
const compiler = new CompilerClient(socket, { abi: "catalog/1" });
const content = await readFile(new URL("main.c", import.meta.url), "utf8");
const built = await compiler.compile("c", [{ path: "main.c", content }]);
if (!built.ok) throw new Error(built.log);

const catalog = createSandbox({ hostModule: "catalog" });
const { module } = await catalog.prepare(built.wasm);
for (const stock of [7, 12]) {
  const result = await catalog.run(module, {
    tools: { stock: ({ sku }) => sku === "pencil" ? stock : 0 },
  });
  if (result.exitCode !== 0) throw new Error(result.logs.join("\n"));
  console.log(JSON.parse(result.stdout.toString()).value);
}
