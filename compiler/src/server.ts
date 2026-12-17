import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { CompileReply, ErrorReply, LanguageList } from "../../src/protocol.ts";
import { BoxFailed, Busy, type Compiler, NotReady } from "./compiler.ts";
import { describe, guide } from "./languages.ts";
import { parseCompileRequest, RequestError, SourceTooLarge, UnknownLanguage } from "./request.ts";

// The HTTP API, served on a Unix socket only. It knows sources and Wasm and
// nothing of who asks: limits per person belong to the caller.
//
//   GET  /v1/health                  { ok, running, waiting, compiled, cached }
//   GET  /v1/languages               { languages: [...] }
//   GET  /v1/languages/{id}/guide    Markdown for whoever writes the code
//   POST /v1/compile                 { language, files: [{ path, content }], abi?, optimize? }
//        -> { ok: true, wasm (base64), sha256, log, durationMs, cached, language, version }
//         | { ok: false, stage, diagnostics, log, durationMs, cached, language, version }

const MAX_BODY = 2 * 1024 * 1024;

export function createApi(compiler: Compiler, log: (message: string) => void = () => {}): Server {
  return createServer((req, res) => {
    handle(compiler, req, res, log).catch((e) => {
      log(`要求の処理に失敗: ${e instanceof Error ? e.stack : String(e)}`);
      if (!res.headersSent) send(res, 500, { error: "コンパイラの内部エラーです", code: "internal" });
      else res.end();
    });
  });
}

async function handle(compiler: Compiler, req: IncomingMessage, res: ServerResponse, log: (message: string) => void): Promise<void> {
  const url = new URL(req.url ?? "/", "http://compiler");
  const path = url.pathname;
  if (req.method === "GET" && path === "/v1/health") return send(res, 200, { ok: true, ...compiler.status() });
  if (req.method === "GET" && path === "/v1/languages") {
    return send(res, 200, { languages: [...compiler.languages.values()].map((l) => describe(l, compiler.ready(l))) });
  }
  const guidePath = /^\/v1\/languages\/([a-z0-9-]+)\/guide$/.exec(path);
  if (req.method === "GET" && guidePath) {
    const language = compiler.languages.get(guidePath[1]!);
    if (!language) return send(res, 404, { error: "その言語はありません", code: "unknown_language" });
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    res.end(guide(language));
    return;
  }
  if (req.method === "POST" && path === "/v1/compile") {
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      if (e instanceof RequestError) return send(res, 413, { error: e.message, code: "too_large" });
      return send(res, 400, { error: "JSON として読めません", code: "bad_request" });
    }
    try {
      const request = parseCompileRequest(body, compiler.languages);
      const result = await compiler.compile(request);
      log(`${request.language.id} ${result.ok ? `成功 ${result.wasm.length}B` : `失敗(${result.stage})`} ${result.cached ? "キャッシュ" : `${result.durationMs}ms`}`);
      return send(res, 200, result.ok ? { ...result, wasm: result.wasm.toString("base64") } : result);
    } catch (e) {
      if (e instanceof RequestError) {
        const code = e instanceof UnknownLanguage ? "unknown_language" : e instanceof SourceTooLarge ? "too_large" : "bad_request";
        return send(res, 400, { error: e.message, code });
      }
      if (e instanceof Busy || e instanceof NotReady || e instanceof BoxFailed) {
        if (e instanceof BoxFailed) log(e.message);
        const code = e instanceof Busy ? "busy" : e instanceof NotReady ? "not_ready" : "sandbox_failed";
        return send(res, 503, { error: e.message, code });
      }
      throw e;
    }
  }
  send(res, 404, { error: "そのAPIはありません", code: "unknown_api" });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    function collect(chunk: Buffer) {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new RequestError(`要求は${MAX_BODY / 1024 / 1024}MBまでです`));
        // Destroying the request closes its socket before the 413 can be sent.
        req.off("data", collect);
        chunks.length = 0;
        req.resume();
        return;
      }
      chunks.push(chunk);
    }
    req.on("data", collect);
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

type Health = { ok: true } & ReturnType<Compiler["status"]>;

function send(res: ServerResponse, status: 200, body: Health | LanguageList | CompileReply): void;
function send(res: ServerResponse, status: 400 | 404 | 413 | 500 | 503, body: ErrorReply): void;
function send(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
}
