// Build only the fixed isolated synthetic service. No workspace-agent runtime,
// secrets, external calls or arbitrary dependencies are bundled.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = resolve(root, "services/mcp-gateway/dist/credentials/qualification-runtime.js");
const result = await build({
  absWorkingDir: root,
  entryPoints: ["services/mcp-gateway/src/credentials/qualification-service-cli.ts"],
  alias: {
    "@vs-code-gpt/local-agent": resolve(root, "services/workspace-agent/src/credentials/credential-handoff.ts"),
    "@mcp-access-stack/edge-protocol": resolve(root, "packages/edge-protocol/src/index.ts"),
  },
  bundle: true, platform: "node", format: "esm", target: "node26",
  minify: true, legalComments: "none", write: false, metafile: true,
});
const allowed = new Set(builtinModules.map(name => name.replace(/^node:/u, "")));
for (const item of Object.values(result.metafile.outputs).flatMap(value => value.imports)) {
  if (!item.external || !allowed.has(item.path.replace(/^node:/u, ""))) throw Error("unexpected_qualification_dependency");
}
const bytes = result.outputFiles[0].contents;
if (bytes.length > 65536) throw Error("qualification_runtime_too_large");
const pin = "0df47cd36d156afc400089204ed701c99a86a8aad04e71fd0d494d97b205a5c3";
if (createHash("sha256").update(bytes).digest("hex") !== pin) throw Error("qualification_runtime_pin_mismatch");
await mkdir(dirname(output), { recursive: true });
await writeFile(output, bytes);
console.log("Qualification runtime SHA256: " + pin);
