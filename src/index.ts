import { errorMessage } from "./errors.ts";
import { prepareModule, ModuleRejected, WASI_MODULE, type GuestModule } from "./module.ts";
import { execute, type Execution } from "./pool.ts";

export { ModuleRejected, MAX_MEMORY_PAGES, MAX_MODULE_BYTES, type GuestModule, type ModuleInfo } from "./module.ts";
export { warmWorkers, idleWorkers, MAX_STDOUT, type Execution } from "./pool.ts";
export type { CompilerLanguage, SourceFile, Diagnostic, CompileOutcome } from "./client.ts";

export type PreparedModule = Awaited<ReturnType<typeof prepareModule>>;

export interface RunOptions {
  stdin?: Uint8Array;
  /** Only own, enumerable handlers are available. No tools are inherited by a child run. */
  tools?: Tools;
  /** Queue and tool time count towards this deadline. Defaults to 5 seconds. */
  wallTimeMs?: number;
}

export interface ToolContext {
  /** Aborted on timeout or once the handler returns. Pass to cancellable host operations. */
  readonly signal: AbortSignal;
  /** A single level of guest composition, in the current slot and within its deadline. */
  run(module: GuestModule, options?: RunOptions): Promise<Execution>;
}

export type Tool = (request: Readonly<Record<string, unknown>>, context: ToolContext) => unknown | Promise<unknown>;
export type Tools = Readonly<Record<string, Tool>>;

export interface Sandbox {
  prepare(bytes: Uint8Array): Promise<PreparedModule>;
  run(module: GuestModule, options?: RunOptions): Promise<Execution>;
}

export function createSandbox({ hostModule = "wasmsandbox" }: { hostModule?: string } = {}): Sandbox {
  if (!hostModule.trim() || hostModule === WASI_MODULE) throw new TypeError("Choose a distinct host import module");
  // A raw WebAssembly.Module does not carry proof that memory was capped or its imports checked.
  const accepted = new WeakSet<GuestModule>();

  async function run(module: GuestModule, options: RunOptions = {}, parent?: { deadline: number; signal: AbortSignal }): Promise<Execution> {
    if (!accepted.has(module)) throw new ModuleRejected("Use the module returned by this sandbox's prepare()");
    const limit = options.wallTimeMs ?? (parent ? undefined : 5000);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 0x7fffffff)) {
      throw new RangeError("wallTimeMs must be an integer between 1 and 2147483647");
    }
    const now = Date.now();
    const deadline = Math.min(parent?.deadline ?? Infinity, limit === undefined ? Infinity : now + limit);
    const handlers = new Map(Object.entries(options.tools ?? {}));
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent.signal, controller.signal]) : controller.signal;
    const host = async (message: string) => {
      const call = new AbortController();
      const scope = AbortSignal.any([signal, call.signal]);
      let active = false;
      try {
        const request = JSON.parse(message) as Record<string, unknown>;
        const handler = typeof request?.fn === "string" ? handlers.get(request.fn) : undefined;
        if (typeof handler !== "function") throw new Error(handlers.size ? `fn は ${[...handlers.keys()].join("・")} のどれかです` : "No tools available");
        scope.throwIfAborted();
        const value = await handler(request, {
          signal: scope,
          async run(child, opts) {
            scope.throwIfAborted();
            if (parent || active) throw new Error("Only one child may run in this slot");
            active = true;
            try {
              return await run(child, opts, { deadline, signal: scope });
            } finally {
              active = false;
            }
          },
        });
        return JSON.stringify({ value: value ?? null });
      } catch (error) {
        return JSON.stringify({ error: errorMessage(error) });
      } finally {
        call.abort();
      }
    };
    try {
      return await execute({ module, hostModule, stdin: options.stdin ?? new Uint8Array(), host, deadline, signal, nested: !!parent });
    } finally {
      controller.abort();
    }
  }

  return {
    async prepare(bytes) {
      const result = await prepareModule(bytes, hostModule);
      accepted.add(result.module);
      return result;
    },
    run: (module, options) => run(module, options),
  };
}
