import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { resolve } from "node:path";
import { cargoJobArguments, wasiBuildEnvironment } from "../wasi-build.ts";

const root = resolve(import.meta.dirname, "../..");
function run(command: string, args: readonly string[], options: SpawnSyncOptions = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} ${args.join(" ")} failed`);
}
const ninja = spawnSync("ninja", ["--version"], { encoding: "utf8" });
assert.equal(ninja.error, undefined, "Install the pinned tools with mise install");
assert.equal(ninja.status, 0);
assert.equal(ninja.stdout.trim(), "1.13.2", "Use the pinned Ninja version");
const machete = "cargo-machete";
const version = spawnSync(machete, ["--version"], { encoding: "utf8" });
assert.equal(version.error, undefined, "Install the pinned tools with mise install");
assert.equal(version.status, 0);
assert.equal(version.stdout.trim(), "0.9.2", "Use the pinned cargo-machete version");
run("node", ["scripts/ci/check-shell-parser.ts"]);
run("cargo", ["fmt", "--manifest-path", "shell/Cargo.toml", "--all", "--check"]);
for (const target of [[], ["--target", "wasm32-wasip1"]]) {
  run(
    "cargo",
    [
      "clippy",
      "--locked",
      "--manifest-path",
      "shell/Cargo.toml",
      "--workspace",
      "--all-targets",
    ].concat(cargoJobArguments(), target, ["--", "-D", "warnings"]),
    target.length
      ? { env: wasiBuildEnvironment(root, process.env.CARGO_TARGET_DIR ?? ".build/shell") }
      : {},
  );
}
// Cargo's locked checks above validate the workspace lock before dependency analysis.
// Offline metadata prevents the dependency checker from resolving fresh registry versions.
run(machete, ["--with-metadata", "shell"], { env: { ...process.env, CARGO_NET_OFFLINE: "true" } });
