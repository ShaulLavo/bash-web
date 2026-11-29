import { chmod, copyFile, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

const source = await readFile(new URL("../serve.ts", import.meta.url), "utf8");
const output = new URL("../../dist/serve.mjs", import.meta.url);
await writeFile(output, stripTypeScriptTypes(source));
await chmod(output, 0o644);
// Vite replaces dist, so restore the stable package asset names.
for (const asset of [
  "shell-worker.js",
  "fs-worker.js",
  "shell-guest.js",
  "shell-engine.wasm",
  "shell-engine.provenance.json",
]) {
  await copyFile(
    new URL(`../../.build/browser/${asset}`, import.meta.url),
    new URL(`../../dist/${asset}`, import.meta.url),
  );
}
