import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CompilerClient, CompilerUnavailable, CompilerBadRequest, CompilerTooLarge, CompilerUnknownLanguage, CompilerUnknownApi,
  CompilerBusy, CompilerNotReady, CompilerSandboxFailed, CompilerInternal,
} from "wasmsandbox/client";

const report = { language: "alpha", version: "1", cached: false, log: "", durationMs: 12 };

test("a project chooses the ABI and sees only compatible, ready language packs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wasmsandbox-"));
  const socket = join(dir, "compiler.sock");
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/languages") return res.end(JSON.stringify({ languages: [
      { id: "alpha", abi: ["catalog/2"], ready: true, timeoutMs: 3000 },
      { id: "beta", abi: ["other/1"], ready: true },
      { id: "gamma", abi: ["catalog/2"], ready: false },
    ] }));
    if (req.url === "/v1/languages/alpha/guide") return res.end("build a module");
    if (req.url === "/v1/compile") {
      let body = "";
      for await (const part of req) body += part;
      calls.push(JSON.parse(body));
      return res.end(JSON.stringify({ ...report, ok: true, wasm: "AGFzbQ==", sha256: "test-digest" }));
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
  assert.equal(client.languages()[0]?.timeoutMs, 3000);
  assert.equal(await client.guide("alpha"), "build a module");
  await assert.rejects(client.guide("missing"), CompilerUnavailable);
  const files = [{ path: "main", content: "example" }];
  const result = await client.compile("alpha", files, "speed");
  assert.ok(result.ok);
  assert.equal(result.sha256, "test-digest");
  assert.deepEqual(result.wasm, Buffer.from([0, 97, 115, 109]));
  await new CompilerClient(socket).compile("alpha", files);
  assert.deepEqual(calls, [
    { language: "alpha", files, optimize: "speed", abi: "catalog/2" },
    { language: "alpha", files, optimize: "size" },
  ]);
});
test("one background request is shared and a transient startup failure retries promptly", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 123 });
  const dir = mkdtempSync(join(tmpdir(), "wasmsandbox-"));
  const socket = join(dir, "compiler.sock");
  let requests = 0;
  const server = createServer((_, res) => {
    if (++requests === 1) return res.writeHead(503).end("starting");
    return res.end(JSON.stringify({ languages: [{ id: "ok", ready: true, abi: ["demo/1"] }] }));
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  const client = new CompilerClient(socket);
  await assert.rejects(Promise.all([client.refresh(), client.refresh()]), CompilerUnavailable);
  assert.equal(requests, 1);
  assert.deepEqual(client.languages(), []);
  t.mock.timers.tick(5001);
  const seen = new Promise<void>((resolve) => { server.once("request", () => resolve()); });
  assert.deepEqual(client.languages(), []);
  await seen;
  const result = await client.refresh();
  assert.equal(requests, 2);
  result[0]!.id = "changed";
  assert.equal(client.languages()[0]!.id, "ok");
});

test("the client maps each error code but preserves untyped, old and future responses", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wasmsandbox-"));
  const socket = join(dir, "compiler.sock");
  let status = 503;
  let body = "";
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(status).end(body);
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  const client = new CompilerClient(socket);
  const compile = () => client.compile("alpha", [{ path: "main", content: "" }]);
  for (const [code, Failure] of [
    ["bad_request", CompilerBadRequest], ["too_large", CompilerTooLarge],
    ["unknown_language", CompilerUnknownLanguage], ["unknown_api", CompilerUnknownApi],
    ["busy", CompilerBusy], ["not_ready", CompilerNotReady],
    ["sandbox_failed", CompilerSandboxFailed], ["internal", CompilerInternal],
    [undefined, CompilerUnavailable], ["future", CompilerUnavailable], ["constructor", CompilerUnavailable],
  ] as const) {
    body = JSON.stringify({ error: "same message", code });
    await assert.rejects(compile(), (e) => e instanceof CompilerUnavailable && e.message === "same message" && e.constructor === Failure);
  }
  body = "offline";
  await assert.rejects(compile(), { message: "offline" });
  status = 200;
  const diagnostic = { file: "main", line: 1, col: 2, severity: "error", message: "invalid" };
  const failed = { ...report, ok: false, stage: "compile", diagnostics: [diagnostic] };
  const compiled = { ...report, ok: true, wasm: "AGFzbQ==" };
  body = JSON.stringify(failed);
  assert.deepEqual(await compile(), failed);
  body = JSON.stringify(compiled);
  assert.deepEqual(await compile(), { ...compiled, wasm: Buffer.from([0, 97, 115, 109]) });
  for (const invalid of [
    null, {}, { ok: true, wasm: "AGFzbQ==" }, { ...compiled, wasm: 1 }, { ...compiled, wasm: "!!!!" },
    { ...compiled, sha256: null }, { ...compiled, cached: "false" }, { ...failed, stage: "unknown" },
    { ...failed, diagnostics: [null] }, { ...failed, diagnostics: [{ ...diagnostic, line: "1" }] },
  ]) {
    body = JSON.stringify(invalid);
    await assert.rejects(compile(), CompilerUnavailable);
  }
  body = "{";
  await assert.rejects(compile(), CompilerUnavailable);
});
