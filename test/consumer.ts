import { createSandbox, type Tools, type PreparedModule } from "wasmsandbox";
import { CompilerClient } from "wasmsandbox/client";
import { Compiler, loadLanguages } from "wasmsandbox/compiler";

const sandbox = createSandbox({ hostModule: "inventory" });
const tools: Tools = { get: ({ key }, { signal }) => ({ key, ok: !signal.aborted }) };
const consume = async (bytes: Uint8Array) => {
  const prepared: PreparedModule = await sandbox.prepare(bytes);
  return sandbox.run(prepared.module, { tools });
};
export { CompilerClient, Compiler, loadLanguages, consume };
