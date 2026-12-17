// The wire API is versioned independently of a project’s guest ABI.

export interface CompilerLanguage {
  id: string;
  name: string;
  version: string;
  entry: string[];
  extensions: string[];
  paths: string;
  maxFiles: number;
  timeoutMs?: number;
  libraries: string[];
  ready: boolean;
  abi?: string[];
}

export interface SourceFile {
  path: string;
  content: string;
}

export interface Diagnostic {
  file: string;
  line: number;
  col: number;
  severity: "error" | "warning" | "note";
  message: string;
}

export interface CompilePayload {
  language: string;
  files: SourceFile[];
  abi?: string;
  optimize?: "size" | "speed";
}

interface BuildReport {
  log: string;
  durationMs: number;
  cached: boolean;
  language: string;
  version: string;
}

export type CompileSuccess<T> = BuildReport & { ok: true; wasm: T; sha256?: string };
export type CompileFailure = BuildReport & { ok: false; stage: "compile" | "link" | "limit"; diagnostics: Diagnostic[] };
export type CompileOutcome = CompileSuccess<Buffer> | CompileFailure;
export type CompileReply = CompileSuccess<string> | CompileFailure;
export interface LanguageList { languages: CompilerLanguage[] }

export type ErrorCode =
  | "bad_request" | "too_large" | "unknown_language" | "unknown_api"
  | "busy" | "not_ready" | "sandbox_failed" | "internal";

export interface ErrorReply {
  error: string;
  code: ErrorCode;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDiagnostic(d: unknown): d is Diagnostic {
  return isObject(d) && typeof d.file === "string" && typeof d.message === "string"
    && Number.isSafeInteger(d.line) && Number.isSafeInteger(d.col)
    && (d.severity === "error" || d.severity === "warning" || d.severity === "note");
}

export function isCompileReply(value: unknown): value is CompileReply {
  if (!isObject(value) || typeof value.language !== "string" || typeof value.version !== "string"
      || typeof value.log !== "string" || typeof value.cached !== "boolean" || !Number.isFinite(value.durationMs)) return false;
  if (value.ok === false) {
    return (value.stage === "compile" || value.stage === "link" || value.stage === "limit")
      && Array.isArray(value.diagnostics) && value.diagnostics.every(isDiagnostic);
  }
  // Buffer.from silently discards invalid base64. Don't turn a broken reply into partial Wasm.
  return value.ok === true && (value.sha256 === undefined || typeof value.sha256 === "string")
    && typeof value.wasm === "string" && value.wasm.length > 0 && value.wasm.length % 4 === 0
    && /^[A-Za-z0-9+/]+={0,2}$/.test(value.wasm);
}
