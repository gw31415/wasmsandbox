import { MessageChannel, Worker } from "node:worker_threads";
import type { GuestModule } from "./module.ts";
import type { WorkerInput, WorkerMessage } from "./worker.ts";

export const MAX_STDOUT = 4 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;
const MAX_LOG_LINES = 100;
const MAX_LOG_LINE = 2000;
const WORKER_URL = new URL("./worker.js", import.meta.url);

export interface Execution {
  exitCode: number;
  stdout: Buffer;
  logs: string[];
}

interface Task {
  module: GuestModule;
  hostModule: string;
  stdin: Uint8Array;
  host: (request: string) => Promise<string>;
  deadline: number;
  signal: AbortSignal;
  nested: boolean;
}

export async function execute(task: Task): Promise<Execution> {
  const { deadline, nested } = task;
  const wallTimeMs = deadline - Date.now();
  const timeUp = () => new Error(`実行時間の上限(${Math.round(Math.max(0, wallTimeMs) / 100) / 10}秒)を超えました`);
  if (wallTimeMs <= 0) throw timeUp();
  // A waiting parent already holds a slot; taking another could deadlock the pool.
  if (!nested && !(await slot(deadline))) throw timeUp();
  try {
    if (Date.now() >= deadline) throw timeUp();
    return await executeIn(task, timeUp);
  } finally {
    if (!nested) release();
  }
}

// At most this many modules run at once; the rest wait their turn, and the
// wait counts toward their time.
const MAX_RUNNING = 4;
let running = 0;
const waiting: Array<() => void> = [];

/** Waits for a free slot until `deadline`; false when time ran out first. */
function slot(deadline: number): Promise<boolean> {
  if (running < MAX_RUNNING) {
    running++;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const take = () => {
      clearTimeout(timer);
      running++;
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(take), 1);
      resolve(false);
    }, Math.max(0, deadline - Date.now()));
    waiting.push(take);
  });
}

function release(): void {
  running--;
  waiting.shift()?.();
}

async function executeIn(task: Task, timeUp: () => Error): Promise<Execution> {
  const { module, hostModule, stdin, host, deadline, signal } = task;
  signal.throwIfAborted();
  const worker = takeWorker();
  const { port1, port2 } = new MessageChannel();
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const input: WorkerInput = { module, hostModule, stdin, port: port2, signal: flag.buffer, maxStdout: MAX_STDOUT, maxStderr: MAX_STDERR };
  let healthy = false;
  try {
    const done = await new Promise<Extract<WorkerMessage, { type: "done" }>>((resolve, reject) => {
      let ended = false;
      const finish = (fn: () => void) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        worker.off("error", onError);
        worker.off("exit", onExit);
        port1.off("message", onMessage);
        fn();
      };
      const onError = (e: unknown) => finish(() => reject(e));
      const onAbort = () => onError(signal.reason);
      const onExit = (code: number) => onError(new Error(`Wasmの実行が止まりました(${code})`));
      const onMessage = (message: WorkerMessage) => {
        if (Date.now() >= deadline) return onError(timeUp());
        if (message.type === "done") return finish(() => resolve(message));
        void host(message.request).then((response) => {
          if (ended) return;
          port1.postMessage({ response });
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
        }).catch(onError);
      };
      const timer = setTimeout(() => onError(timeUp()), Math.max(0, deadline - Date.now()));
      signal.addEventListener("abort", onAbort, { once: true });
      worker.on("error", onError);
      worker.on("exit", onExit);
      port1.on("message", onMessage);
      try {
        worker.postMessage(input, [port2]);
      } catch (error) {
        port2.close();
        onError(error);
      }
    });
    healthy = true;
    if (done.error) throw new Error(done.error);
    const logs = done.stderr.length === 0 ? [] : new TextDecoder()
      .decode(done.stderr)
      .split("\n")
      .filter((l) => l.trim())
      .slice(0, MAX_LOG_LINES)
      .map((l) => l.slice(0, MAX_LOG_LINE));
    const stdout = Buffer.from(done.stdout.buffer, done.stdout.byteOffset, done.stdout.byteLength);
    return { exitCode: done.exitCode, stdout, logs };
  } finally {
    port1.close();
    // A thread that ran out of time (or broke) is thrown away; one that finished waits for the next run.
    if (healthy) giveBack(worker);
    else void worker.terminate();
  }
}

// Starting a thread costs tens of milliseconds, so finished ones are kept for the next run.
const MAX_IDLE_WORKERS = MAX_RUNNING;
const idle: Worker[] = [];
// Each idle thread holds tens of MB, so past one, threads unused this long are stopped.
const IDLE_TRIM_MS = 10 * 60_000;
const idleSince = new WeakMap<Worker, number>();
let trimTimer: NodeJS.Timeout | null = null;

function takeWorker(): Worker {
  return idle.pop() ?? spawn();
}

function park(worker: Worker): void {
  idleSince.set(worker, Date.now());
  idle.push(worker);
  armTrim();
}

/** Taken last-in first-out, so the front of `idle` has waited longest. */
function armTrim(): void {
  if (trimTimer || idle.length <= 1) return;
  const due = (idleSince.get(idle[0]!) ?? 0) + IDLE_TRIM_MS;
  trimTimer = setTimeout(() => {
    trimTimer = null;
    const cutoff = Date.now() - IDLE_TRIM_MS;
    while (idle.length > 1 && (idleSince.get(idle[0]!) ?? 0) <= cutoff) void idle.shift()!.terminate();
    armTrim();
  }, Math.max(0, due - Date.now()));
  trimTimer.unref();
}

function spawn(): Worker {
  const worker = new Worker(WORKER_URL, { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 } });
  worker.unref();
  worker.on("exit", () => {
    const i = idle.indexOf(worker);
    if (i >= 0) idle.splice(i, 1);
  });
  return worker;
}

function giveBack(worker: Worker): void {
  if (idle.length < MAX_IDLE_WORKERS) park(worker);
  else void worker.terminate();
}

/** Starts threads ahead of the first runs. */
export function warmWorkers(count = 2): void {
  while (idle.length < Math.min(count, MAX_IDLE_WORKERS)) park(spawn());
}

/** How many threads wait for a run (for tests). */
export function idleWorkers(): number {
  return idle.length;
}
