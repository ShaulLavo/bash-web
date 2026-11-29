import { build } from "vite";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "../..");
const output = resolve(root, "dist/product-shell");
await build({
  configFile: false,
  root: resolve(root, "tests"),
  base: "/product-shell/",
  publicDir: false,
  build: {
    target: "esnext",
    outDir: output,
    emptyOutDir: true,
    rollupOptions: { input: resolve(root, "tests/product-shell.html") },
  },
});
await copyFile(
  resolve(root, "public/programs/shell-engine.wasm"),
  resolve(root, "dist/product-shell/shell-engine.wasm"),
);

// Build the job fixture in an application that resolves bash-web from the actual npm archive.
const scratch = await mkdtemp(resolve(root, ".build/packed-shell-"));
try {
  const run = promisify(execFile);
  const { stdout } = await run(
    "npm",
    ["pack", "--ignore-scripts", "--silent", "--pack-destination", scratch],
    {
      cwd: root,
      timeout: 30000,
    },
  );
  const installed = resolve(scratch, "node_modules/bash-web");
  await mkdir(installed, { recursive: true });
  await run(
    "tar",
    ["-xzf", resolve(scratch, stdout.trim()), "-C", installed, "--strip-components=1"],
    {
      timeout: 30000,
    },
  );
  await symlink(
    resolve(root, "node_modules/@waffle-os"),
    resolve(scratch, "node_modules/@waffle-os"),
    "dir",
  );
  const consumer = resolve(scratch, "package.json");
  await writeFile(consumer, JSON.stringify({ name: "packed-shell-consumer", type: "module" }));
  const require = createRequire(consumer);
  assert.equal(require.resolve("bash-web/guest"), resolve(installed, "dist/shell-guest.js"));
  await mkdir(resolve(scratch, "helpers"));
  await copyFile(resolve(root, "tests/session-job.html"), resolve(scratch, "session-job.html"));
  await copyFile(
    resolve(root, "tests/helpers/session-job-page.ts"),
    resolve(scratch, "helpers/session-job-page.ts"),
  );
  await build({
    configFile: false,
    root: scratch,
    base: "/product-shell/",
    publicDir: false,
    build: {
      target: "esnext",
      outDir: output,
      emptyOutDir: false,
      rollupOptions: { input: resolve(scratch, "session-job.html") },
    },
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}
