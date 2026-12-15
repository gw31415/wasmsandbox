import { spawn, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CompilerClient } from "wasmsandbox/client";

const entry = fileURLToPath(new URL("../dist/compiler/src/main.js", import.meta.url));

test("the installed CLI owns its socket and scratch directory, not their parents", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wasmsandbox-"));
  const socket = join(dir, "compiler.sock");
  const marker = join(dir, "keep");
  writeFileSync(marker, "untouched");
  const env = {
    WASM_COMPILER_SOCKET: socket, WASM_COMPILER_HOME: dir, WASM_COMPILER_JOBS: dir,
    WASM_COMPILER_LANGUAGES: fileURLToPath(new URL("../examples/languages/", import.meta.url)),
  };
  const child = spawn(process.execPath, [entry, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const stopped = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await stopped;
    rmSync(dir, { recursive: true, force: true });
  });
  let output = "";
  for await (const data of child.stdout) {
    output += data;
    if (output.includes(socket)) break;
  }
  assert.ok(output.includes(socket));
  const client = new CompilerClient(socket);
  const status = await client.refresh();
  assert.deepEqual(status.map(({ id, abi, ready }) => ({ id, abi, ready })), [{ id: "c", abi: ["catalog/1"], ready: false }]);
  assert.throws(() => execFileSync(process.execPath, [entry, "serve"], { env, stdio: "pipe", timeout: 2500 }), /EADDRINUSE/);
  assert.deepEqual(await client.refresh(), status);
  child.kill("SIGTERM");
  assert.equal((await stopped)[0], 0);
  assert.equal(readFileSync(marker, "utf8"), "untouched");
  assert.deepEqual(readdirSync(dir), ["keep"]);
});
