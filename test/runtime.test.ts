import { test } from "node:test";
import assert from "node:assert/strict";
import { createSandbox, MAX_MEMORY_PAGES, MAX_MODULE_BYTES, ModuleRejected } from "wasmsandbox";
const sandbox = createSandbox();
const { prepare: prepareModule } = sandbox;

// Small modules written out byte by byte, so the tests need no Wasm toolchain.

function u32(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}
/** i32.const takes a signed LEB128. */
function i32(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) return [0x41, ...out, b];
    out.push(b | 0x80);
  }
}
const str = (s: string) => [...u32(Buffer.byteLength(s)), ...Buffer.from(s)];
const section = (id: number, body: number[]) => [id, ...u32(body.length), ...body];
const vec = (items: number[][]) => [...u32(items.length), ...items.flat()];
const I32 = 0x7f;

interface Spec {
  types: Array<[number[], number[]]>;
  imports?: Array<[string, string, number]>;
  /** [min, max?] in pages. */
  memory?: [number, number?];
  exports?: Array<[string, number, number]>;
  /** Function bodies (type index, locals, code) after the imports. */
  funcs?: Array<[number, number[]]>;
  data?: Array<[number, string]>;
}

function wasm(spec: Spec): Uint8Array {
  const bytes = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
  bytes.push(...section(1, vec(spec.types.map(([p, r]) => [0x60, ...vec(p.map((t) => [t])), ...vec(r.map((t) => [t]))]))));
  if (spec.imports) bytes.push(...section(2, vec(spec.imports.map(([m, n, t]) => [...str(m), ...str(n), 0, ...u32(t)]))));
  if (spec.funcs) bytes.push(...section(3, vec(spec.funcs.map(([t]) => u32(t)))));
  if (spec.memory) bytes.push(...section(5, vec([spec.memory[1] === undefined ? [0, ...u32(spec.memory[0])] : [1, ...u32(spec.memory[0]), ...u32(spec.memory[1])]])));
  if (spec.exports) bytes.push(...section(7, vec(spec.exports.map(([n, kind, i]) => [...str(n), kind, ...u32(i)]))));
  if (spec.funcs) bytes.push(...section(10, vec(spec.funcs.map(([, code]) => { const body = [0, ...code, 0x0b]; return [...u32(body.length), ...body]; }))));
  if (spec.data) bytes.push(...section(11, vec(spec.data.map(([at, s]) => [0, ...i32(at), 0x0b, ...str(s)]))));
  return Uint8Array.from(bytes);
}

const LOOP = [0x03, 0x40, 0x0c, 0x00, 0x0b]; // loop br 0 end

test("checks uploads and caps their memory", async () => {
  const ok = await prepareModule(wasm({ types: [[[], []]], memory: [1], funcs: [[0, []]], exports: [["_start", 0, 0], ["memory", 2, 0]] }));
  assert.deepEqual(ok.info.memory, { min: 1, max: MAX_MEMORY_PAGES });
  const declared = await prepareModule(wasm({ types: [[[], []]], memory: [1, 4], funcs: [[0, []]], exports: [["_start", 0, 0], ["memory", 2, 0]] }));
  assert.deepEqual(declared.info.memory, { min: 1, max: 4 });

  const rejects = async (spec: Spec, pattern: RegExp) => {
    await assert.rejects(prepareModule(wasm(spec)), (e: unknown) => e instanceof ModuleRejected && pattern.test(e.message));
  };
  await rejects({ types: [[[], []]], memory: [MAX_MEMORY_PAGES + 1], funcs: [[0, []]], exports: [["_start", 0, 0], ["memory", 2, 0]] }, /初期サイズ/);
  await rejects({ types: [[[], []]], imports: [["env", "open", 0]], memory: [1], funcs: [[0, []]], exports: [["_start", 0, 1], ["memory", 2, 0]] }, /env\.open/);
  await rejects({ types: [[[], []]], memory: [1], funcs: [[0, []]], exports: [["main", 0, 0], ["memory", 2, 0]] }, /_start/);
  await assert.rejects(prepareModule(Buffer.from("not wasm")), /Wasmのバイナリではありません/);
});

/** A module that sends `request` through host.call and prints the answer. */
function asker(request: string, namespace = "wasmsandbox", probe = false): Uint8Array {
  return wasm({
    types: [[[I32, I32, I32, I32], [I32]], [[], []]],
    imports: [[namespace, "call", 0], ["wasi_snapshot_preview1", "fd_write", 0]],
    memory: [1],
    funcs: [[1, [
      ...(probe ? [...i32(0), ...i32(Buffer.byteLength(request)), ...i32(1024), ...i32(1), 0x10, 0, 0x1a] : []),
      ...i32(512), ...i32(1024), 0x36, 2, 0,
      ...i32(516), ...i32(0), ...i32(Buffer.byteLength(request)), ...i32(1024), ...i32(4096), 0x10, 0, 0x36, 2, 0,
      ...i32(1), ...i32(512), ...i32(1), ...i32(600), 0x10, 1, 0x1a,
    ]]],
    exports: [["_start", 0, 2], ["memory", 2, 0]],
    data: [[0, request]],
  });
}
test("the same guest sees only the tools provided to that invocation", async () => {
  const { module } = await prepareModule(asker(JSON.stringify({ fn: "lookup", key: "鳥" })));
  const results = await Promise.all(["birds", "colours", "trees", "cars", "people"].map(async (domain) => {
    const run = await sandbox.run(module, { tools: { lookup: async ({ key }) => [domain, key] } });
    return JSON.parse(run.stdout.toString()).value;
  }));
  assert.deepEqual(results, ["birds", "colours", "trees", "cars", "people"].map((d) => [d, "鳥"]));
  const denied = await sandbox.run(module);
  assert.ok(JSON.parse(denied.stdout.toString()).error);
});

test("host namespaces and prepared modules belong to the chosen project", async () => {
  const inventory = createSandbox({ hostModule: "inventory" });
  const bytes = asker('{"fn":"stock"}', "inventory");
  await assert.rejects(prepareModule(bytes), ModuleRejected);
  const { module } = await inventory.prepare(bytes);
  await assert.rejects(sandbox.run(module), ModuleRejected);
  assert.throws(() => createSandbox({ hostModule: "wasi_snapshot_preview1" }));
  const run = await inventory.run(module, { tools: { stock: () => 9 } });
  assert.deepEqual(JSON.parse(run.stdout.toString()), { value: 9 });
});

test("a size probe followed by a larger buffer does not repeat an operation", async () => {
  let calls = 0;
  const { module } = await prepareModule(asker('{"fn":"add"}', "wasmsandbox", true));
  const run = await sandbox.run(module, { tools: { add: () => ++calls } });
  assert.deepEqual(JSON.parse(run.stdout.toString()), { value: 1 });
  assert.equal(calls, 1);
});

test("invalid JSON, unregistered names and failures become guest-readable errors", async () => {
  const tools = { fail: async () => { throw new Error("failed"); } };
  for (const request of ["{", '{"fn":"missing"}', '{"fn":"constructor"}', '{"fn":"fail"}']) {
    const { module } = await prepareModule(asker(request));
    const run = await sandbox.run(module, { tools });
    assert.equal(run.exitCode, 0);
    const reply = JSON.parse(run.stdout.toString());
    assert.ok(reply.error);
    if (request.includes("fail")) assert.equal(reply.error, "failed");
  }
});

test("nested invocations work even when all slots are in use and do not inherit handlers", async () => {
  const { module } = await prepareModule(asker('{"fn":"delegate"}'));
  const results = await Promise.all(Array.from({ length: 4 }, () => sandbox.run(module, {
    tools: {
      async delegate(_, child) {
        const empty = await child.run(module);
        assert.ok(JSON.parse(empty.stdout.toString()).error);
        const run = await child.run(module, { tools: { delegate: () => 42 } });
        return JSON.parse(run.stdout.toString()).value;
      },
    },
  })));
  assert.deepEqual(results.map((r) => JSON.parse(r.stdout.toString())), Array(4).fill({ value: 42 }));
});

test("timeouts stop guest execution and notify pending tools; the next call succeeds", async () => {
  const { module } = await prepareModule(wasm({ types: [[[], []]], memory: [1], funcs: [[0, LOOP]], exports: [["_start", 0, 0], ["memory", 2, 0]] }));
  await assert.rejects(sandbox.run(module, { wallTimeMs: 100 }), /上限/);
  const { module: slow } = await prepareModule(asker('{"fn":"ask"}'));
  let cancelled = false;
  await assert.rejects(sandbox.run(slow, {
    wallTimeMs: 700,
    tools: {
      ask: (_, { signal }) => new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => { cancelled = true; resolve(); }, { once: true });
      }),
    },
  }), /上限/);
  assert.equal(cancelled, true);
  const ok = await sandbox.run(slow, { tools: { ask: () => 17 } });
  assert.deepEqual(JSON.parse(ok.stdout.toString()), { value: 17 });
});
test("checked bytes remain loadable at the module size boundary", async () => {
  const base = wasm({ types: [[[], []]], memory: [1], funcs: [[0, []]], exports: [["_start", 0, 0], ["memory", 2, 0]] });
  const padding = (size: number) => {
    const bodySize = size - base.length - 5; // custom section: id and a four-byte length
    const data = Buffer.alloc(size);
    data.set(base);
    data.set([0, ...u32(bodySize)], base.length);
    return data;
  };
  await assert.rejects(prepareModule(padding(MAX_MODULE_BYTES)), ModuleRejected);
  const saved = await prepareModule(padding(MAX_MODULE_BYTES - 2));
  assert.equal(saved.bytes.length, MAX_MODULE_BYTES);
  const reopened = await createSandbox().prepare(saved.bytes);
  assert.equal(reopened.info.sha256, saved.info.sha256);
});
