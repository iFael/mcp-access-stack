// Deterministic, browser-only asset from the same tested Viewer decoder.
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));
export async function buildBrowserOnlyViewerAsset() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["services/mcp-edge-gateway/src/control-plane/browser-only-viewer-browser-entry.mjs"],
    bundle: true, platform: "browser", format: "iife", target: ["safari17", "chrome120"],
    minify: true, legalComments: "none", write: false, metafile: true,
  });
  const output = result.outputFiles[0];
  if (result.outputFiles.length !== 1 || !output || output.contents.length > 32768 ||
      Object.values(result.metafile.outputs).some(value => value.imports.length !== 0)) {
    throw new Error("viewer browser bundle not isolated");
  }
  return "// Generated from browser-only-viewer-browser-entry.mjs; do not edit.\n" +
    "export const browserOnlyViewerScript = " + JSON.stringify(output.text) + ";\n";
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.stdout.write(await buildBrowserOnlyViewerAsset());
}
