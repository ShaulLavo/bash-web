import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { test } from "node:test";
import { assertPackageHostInterface, parseHostInterface } from "../waffle-host-interface.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  return record(value);
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

function strings(value: unknown): string[] {
  assert.ok(Array.isArray(value));
  return value.map(text);
}

const root = resolve(import.meta.dirname, "../../..");
async function readJson(path: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await readFile(resolve(root, path), "utf8"));
  return record(value);
}
const pkg = await readJson("package.json");
const lock = await readJson("package-lock.json");
const sources = await readJson("sources.lock.json");
const sourceWaffle = record(sources.waffle);
const bunLock = await readFile(resolve(root, "bun.lock"), "utf8");

test("browser entry uses a placement-only Waffle peer and an exact development install", () => {
  const peerDependencies = record(pkg.peerDependencies);
  const devDependencies = record(pkg.devDependencies);
  const peer = text(peerDependencies["@waffle-os/runtime"]);
  const version = text(sourceWaffle.version);
  assert.equal(peer, "*");
  const pin = text(devDependencies["@waffle-os/runtime"]);
  assert.equal(pin, version);
  assert.equal(sourceWaffle.specifier, pin);
  assertPackageHostInterface(
    pkg,
    parseHostInterface(sourceWaffle.hostInterface, "selected Waffle"),
    "bash-web",
  );
  assert.match(text(sourceWaffle.revision), /^[0-9a-f]{40}$/);
  assert.match(text(sourceWaffle.archiveSha256), /^[0-9a-f]{64}$/);
  const peerMetadata = optionalRecord(pkg.peerDependenciesMeta);
  const waffleMetadata = optionalRecord(peerMetadata?.["@waffle-os/runtime"]);
  assert.notEqual(waffleMetadata?.optional, true);
  const packages = record(lock.packages);
  const rootPackage = record(packages[""]);
  assert.equal(record(rootPackage.peerDependencies)["@waffle-os/runtime"], peer);
  assert.equal(record(rootPackage.devDependencies)["@waffle-os/runtime"], pin);
  const lockedWaffle = record(packages["node_modules/@waffle-os/runtime"]);
  const resolved = lockedWaffle.resolved;
  assert.equal(resolved, sourceWaffle.tarball);
  const integrity = text(lockedWaffle.integrity);
  assert.match(integrity, /^sha512-/);
  assert.ok(bunLock.includes(integrity));
  assert.equal(lockedWaffle.version, sourceWaffle.version);
  assert.ok(!strings(pkg.trustedDependencies).includes("@waffle-os/runtime"));
  assert.ok(bunLock.includes(pin));
  assert.ok(bunLock.includes('"trustedDependencies"'));
  assert.ok(
    Object.keys(optionalRecord(pkg.allowScripts) ?? {}).every(
      (name) => !name.startsWith("@waffle-os/runtime@"),
    ),
  );
  const exports = record(pkg.exports);
  assert.equal(exports["."], "./src/index.ts");
  assert.equal(exports["./shell"], "./src/shell.ts");
  assert.equal(exports["./prompt"], "./src/prompt/index.ts");
  assert.equal(exports["./session"], "./src/session.ts");
  assert.equal(exports["./worker"], "./dist/shell-worker.js");
  assert.deepEqual(exports["./guest"], {
    types: "./src/shell-guest.d.ts",
    default: "./dist/shell-guest.js",
  });
  assert.ok(strings(pkg.files).includes("src"));
});

test("the installed Waffle package declares the accepted source and export paths", async () => {
  const installed = await readJson("node_modules/@waffle-os/runtime/package.json");
  assert.equal(installed.version, sourceWaffle.version);
  assertPackageHostInterface(
    installed,
    parseHostInterface(sourceWaffle.hostInterface, "selected Waffle"),
    "installed Waffle",
  );
  const rootExport = record(record(installed.exports)["."]);
  assert.equal(rootExport.browser, "./index.ts");
  assert.equal(rootExport.node, "./dist/index.js");
});

test("shipped shell source contains no vendored runtime or Bun program implementation", async () => {
  for (const path of ["third-party/bun-wasm", "src/browser/bun", "public/programs/bun.wasm"]) {
    await assert.rejects(stat(resolve(root, path)), { code: "ENOENT" });
  }
  assert.equal(optionalRecord(pkg.dependencies)?.["@bun-wasm/runtime"], undefined);
  assert.equal(optionalRecord(pkg.devDependencies)?.["@bun-wasm/runtime"], undefined);
  assert.equal(optionalRecord(pkg.peerDependencies)?.["@bun-wasm/runtime"], undefined);
});

test("package excludes generated product integration assets after browser qualification", async (context) => {
  const scratchRoot = resolve(root, ".build");
  await mkdir(scratchRoot, { recursive: true });
  const scratch = await mkdtemp(resolve(scratchRoot, "integration-package-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(resolve(scratch, "dist/product-shell/assets"), { recursive: true });
  await writeFile(resolve(scratch, "package.json"), JSON.stringify(pkg));
  const stableAssets = [
    "shell-worker.js",
    "shell-guest.js",
    "shell-engine.wasm",
    "shell-engine.provenance.json",
  ];
  for (const asset of stableAssets) await writeFile(resolve(scratch, "dist", asset), asset);
  await writeFile(resolve(scratch, "dist/product-shell/product-shell.html"), "<!doctype html>");
  await writeFile(resolve(scratch, "dist/product-shell/assets/editor.js"), "export {};\n");
  const run = promisify(execFile);
  const { stdout } = await run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: scratch,
    timeout: 30000,
  });
  const packed: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(packed));
  const files = record(packed[0]).files;
  assert.ok(Array.isArray(files));
  const paths = files.map((file: unknown) => text(record(file).path));
  for (const asset of stableAssets) assert.ok(paths.includes(`dist/${asset}`));
  assert.deepEqual(
    paths.filter((path) => path.startsWith("dist/product-shell/")),
    [],
  );
});

test("worker preparation bundles the public Waffle FS worker and finish-build restores its assets", async (context) => {
  // This isolated packaging fixture owns only its scratch directory and child commands.
  // The existing dependency install is borrowed by a symlink, never copied or removed.
  const scratchRoot = resolve(root, ".build");
  await mkdir(scratchRoot, { recursive: true });
  const scratch = await mkdtemp(resolve(scratchRoot, "browser-worker-package-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(resolve(scratch, "scripts/build"), { recursive: true });
  await mkdir(resolve(scratch, "src/runtime"), { recursive: true });
  await symlink(resolve(root, "node_modules"), resolve(scratch, "node_modules"), "dir");
  await writeFile(resolve(scratch, "src/runtime/worker.ts"), "export const shellWorker = true;\n");
  for (const script of [
    "scripts/build/build-worker.ts",
    "scripts/build/finish-build.ts",
    "scripts/serve.ts",
  ])
    await copyFile(resolve(root, script), resolve(scratch, script));
  const run = promisify(execFile);
  await run(process.execPath, [resolve(scratch, "scripts/build/build-worker.ts")], {
    timeout: 30000,
  });
  const prepared = new Map<string, Buffer>();
  for (const worker of ["shell-worker", "fs-worker"]) {
    const bytes = await readFile(resolve(scratch, `.build/browser/${worker}.js`));
    assert.ok(bytes.byteLength > 0);
    assert.deepEqual(await readFile(resolve(scratch, `dist/${worker}.js`)), bytes);
    prepared.set(worker, bytes);
  }
  for (const asset of ["shell-guest.js", "shell-engine.wasm", "shell-engine.provenance.json"])
    await writeFile(resolve(scratch, ".build/browser", asset), asset);
  // Vite replaces dist, then finish-build restores the stable package URLs.
  await rm(resolve(scratch, "dist"), { recursive: true });
  await mkdir(resolve(scratch, "dist"));
  const finishBuild = resolve(scratch, "scripts/build/finish-build.ts");
  const umask = `data:text/javascript,${encodeURIComponent("process.umask(0o077);")}`;
  await run(process.execPath, ["--import", umask, finishBuild], { timeout: 30000 });
  for (const [worker, bytes] of prepared) {
    assert.deepEqual(await readFile(resolve(scratch, `dist/${worker}.js`)), bytes);
  }
  for (const asset of ["shell-guest.js", "shell-engine.wasm", "shell-engine.provenance.json"])
    assert.equal(await readFile(resolve(scratch, "dist", asset), "utf8"), asset);
  await run(process.execPath, ["--check", resolve(scratch, "dist/serve.mjs")], { timeout: 30000 });
  assert.equal((await stat(resolve(scratch, "dist/serve.mjs"))).mode & 0o777, 0o644);
});
