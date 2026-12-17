import { request } from "node:http";
import { isCompileReply, type CompilerLanguage, type CompileOutcome, type CompilePayload, type ErrorCode, type LanguageList, type SourceFile } from "./protocol.ts";

export type { CompilerLanguage, SourceFile, Diagnostic, CompileOutcome, ErrorCode } from "./protocol.ts";

/** The service is down, busy or refused the request; the message says which. */
export class CompilerUnavailable extends Error {}
export class CompilerBadRequest extends CompilerUnavailable {}
export class CompilerTooLarge extends CompilerUnavailable {}
export class CompilerUnknownLanguage extends CompilerUnavailable {}
export class CompilerUnknownApi extends CompilerUnavailable {}
export class CompilerBusy extends CompilerUnavailable {}
export class CompilerNotReady extends CompilerUnavailable {}
export class CompilerSandboxFailed extends CompilerUnavailable {}
export class CompilerInternal extends CompilerUnavailable {}

const errors = {
  bad_request: CompilerBadRequest,
  too_large: CompilerTooLarge,
  unknown_language: CompilerUnknownLanguage,
  unknown_api: CompilerUnknownApi,
  busy: CompilerBusy,
  not_ready: CompilerNotReady,
  sandbox_failed: CompilerSandboxFailed,
  internal: CompilerInternal,
} satisfies Record<ErrorCode, typeof CompilerUnavailable>;

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function apiError(status: number, body: string): CompilerUnavailable {
  const reply = parseBody(body);
  const code = reply && typeof reply === "object" && "code" in reply ? reply.code : undefined;
  const message = reply && typeof reply === "object" && "error" in reply && typeof reply.error === "string" ? reply.error : body;
  const Failure = typeof code === "string" && Object.hasOwn(errors, code) ? errors[code as ErrorCode] : CompilerUnavailable;
  return new Failure(message.slice(0, 500) || `コンパイラが ${status} を返しました`);
}

const LANGUAGES_TTL_MS = 5 * 60 * 1000;
const RETRY_MS = 5000;

export class CompilerClient {
  readonly #socket: string;
  readonly #abi: string | undefined;
  readonly #timeoutMs: number;
  #languages: CompilerLanguage[] = [];
  #refreshAt = 0;
  #pending?: Promise<CompilerLanguage[]>;

  constructor(socket: string, { abi, timeoutMs = 240_000 }: { abi?: string; timeoutMs?: number } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) throw new RangeError("Invalid timeoutMs");
    this.#abi = abi;
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
  }

  /** Languages the service can build now; refreshed in the background, so a tool list never waits on it. */
  languages(): CompilerLanguage[] {
    if (!this.#pending && Date.now() >= this.#refreshAt) void this.refresh().catch(() => undefined);
    return structuredClone(this.#languages.filter((l) => l.ready && (!this.#abi || !l.abi || l.abi.includes(this.#abi))));
  }

  async refresh(): Promise<CompilerLanguage[]> {
    this.#pending ??= this.#fetch().finally(() => { this.#pending = undefined; });
    return structuredClone(await this.#pending);
  }

  async #fetch(): Promise<CompilerLanguage[]> {
    try {
      const { body } = await this.#call("GET", "/v1/languages");
      const { languages } = JSON.parse(body) as LanguageList;
      if (!Array.isArray(languages)) throw new CompilerUnavailable("Invalid compiler language list");
      this.#languages = languages;
      this.#refreshAt = Date.now() + LANGUAGES_TTL_MS;
      return languages;
    } catch (error) {
      // Startup races should not leave a healthy compiler invisible for the full cache TTL.
      this.#refreshAt = Date.now() + RETRY_MS;
      throw error;
    }
  }

  async guide(language: string): Promise<string> {
    if (!/^[a-z0-9-]+$/.test(language)) throw new CompilerUnavailable(`言語 ${language} はありません`);
    return (await this.#call("GET", `/v1/languages/${language}/guide`)).body;
  }

  async compile(language: string, files: SourceFile[], optimize: CompilePayload["optimize"] = "size"): Promise<CompileOutcome> {
    const { body } = await this.#call("POST", "/v1/compile", { language, files, optimize, abi: this.#abi });
    const res = parseBody(body);
    if (!isCompileReply(res)) throw new CompilerUnavailable("Invalid compiler response");
    return res.ok ? { ...res, wasm: Buffer.from(res.wasm, "base64") } : res;
  }

  #call(method: string, path: string, payload?: CompilePayload): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const data = payload === undefined ? undefined : JSON.stringify(payload);
      const req = request(
        { socketPath: this.#socket, method, path, timeout: this.#timeoutMs, headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            if (status === 200) return resolve({ status, body });
            reject(apiError(status, body));
          });
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new CompilerUnavailable("コンパイラが時間内に答えませんでした")));
      req.on("error", (e) => reject(e instanceof CompilerUnavailable ? e : new CompilerUnavailable(`コンパイラにつながりません(${(e as NodeJS.ErrnoException).code ?? e.message})`)));
      req.end(data);
    });
  }
}
