import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CompilerClient, CompilerUnavailable } from "wasmsandbox/client";

test("a project chooses the ABI and sees only compatible, ready language packs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wasmsandbox-"));
  const socket = join(dir, "compiler.sock");
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/languages") return res.end(JSON.stringify({ languages: [
      { id: "alpha", abi: ["catalog/2"], ready: true },
      { id: "beta", abi: ["other/1"], ready: true },
      { id: "gamma", abi: ["catalog/2"], ready: false },
    ] }));
    if (req.url === "/v1/languages/alpha/guide") return res.end("build a module");
    if (req.url === "/v1/compile") {
      let body = "";
      for await (const part of req) body += part;
      calls.push(JSON.parse(body));
      return res.end(JSON.stringify({ ok: true, wasm: "AGFzbQ==" }));
    }
    res.writeHead(404).end(JSON.stringify({ error: "no guide" }));
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  const client = new CompilerClient(socket, { abi: "catalog/2" });
  await client.refresh();
  assert.deepEqual(client.languages().map(({ id }) => id), ["alpha"]);
  assert.equal(await client.guide("alpha"), "build a module");
  await assert.rejects(client.guide("missing"), CompilerUnavailable);
  const files = [{ path: "main", content: "example" }];
  const result = await client.compile("alpha", files, "speed");
  assert.ok(result.ok);
  assert.deepEqual(result.wasm, Buffer.from([0, 97, 115, 109]));
  await new CompilerClient(socket).compile("alpha", files);
  assert.deepEqual(calls, [
    { language: "alpha", files, optimize: "speed", abi: "catalog/2" },
    { language: "alpha", files, optimize: "size" },
  ]);
});
