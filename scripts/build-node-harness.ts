import { build } from "esbuild";
import { resolve } from "node:path";
import { verifyInstalledWaffle } from "./build/installed-waffle.ts";

const root = resolve(import.meta.dirname, "..");
verifyInstalledWaffle(root);
await build({
  absWorkingDir: root,
  entryPoints: {
    api: "scripts/build/waffle-node-api.ts",
    root: "scripts/build/waffle-root-worker.ts",
    child: "scripts/build/waffle-child-worker.ts",
    shell: "src/runtime/worker.ts",
    preview1: "@waffle-os/runtime/workers/preview1",
    fs: "scripts/build/waffle-fs-worker.ts",
    thread: "scripts/build/node-worker-thread.ts",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  conditions: ["browser", "node"],
  // Native harnesses pass their own guest URL and build before the browser guest is staged.
  external: ["node:*", "bash-web/guest"],
  target: "node26",
  outdir: ".build/node",
  outExtension: { ".js": ".mjs" },
});
