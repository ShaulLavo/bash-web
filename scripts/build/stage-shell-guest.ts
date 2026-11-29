import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyWasiGuest } from "./verify-wasi-guests.ts";
import { stripNames } from "./wasm-name-sections.ts";
import pkg from "../../package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "../..");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The named input must have passed Waffle's WASI guest verifier. */
export function stageVerifiedShellGuest(path: string) {
  const named = readFileSync(path);
  const { bytes } = stripNames(named);
  const provenance = {
    version: pkg.version,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    waffleHostInterface: pkg.waffleHostInterface,
    waffleVersion: pkg.devDependencies["@waffle-os/runtime"],
    namedWasmSha256: sha256(named),
    sha256: sha256(bytes),
    bytes: bytes.byteLength,
  };
  const module = `export const shellGuest = Object.freeze({
  url: new URL("./shell-engine.wasm", import.meta.url).href,
  sha256: ${JSON.stringify(provenance.sha256)},
  bytes: ${provenance.bytes},
});\n`;
  const staged = resolve(root, ".build/browser");
  const demo = resolve(root, "public/programs");
  const dist = resolve(root, "dist");
  for (const directory of [staged, demo, dist]) mkdirSync(directory, { recursive: true });
  writeFileSync(resolve(staged, "shell-guest.js"), module);
  writeFileSync(
    resolve(staged, "shell-engine.provenance.json"),
    `${JSON.stringify(provenance, null, 2)}\n`,
  );
  writeFileSync(resolve(staged, "shell-engine.wasm"), bytes);
  for (const name of ["shell-guest.js", "shell-engine.provenance.json", "shell-engine.wasm"])
    copyFileSync(resolve(staged, name), resolve(dist, name));
  copyFileSync(resolve(staged, "shell-engine.wasm"), resolve(demo, "shell-engine.wasm"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = resolve(root, ".build/shell/wasm32-wasip1/release/shell-runtime.wasm");
  verifyWasiGuest(path, undefined, "waffle_program_support::runtime::wasi");
  stageVerifiedShellGuest(path);
}
