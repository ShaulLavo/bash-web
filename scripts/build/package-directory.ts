import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

// Finds `name` the way Node would from the package in `from`, without importing it.
// Isolated installs expose only declared dependencies, so a package that bash-web gets
// through another package must be looked up from the package that declares it.
export function packageDirectory(from: string, name: string): string {
  const lookup = createRequire(resolve(from, "package.json")).resolve.paths(name) ?? [];
  const found = lookup.map((path) => resolve(path, name)).find((path) => existsSync(path));
  assert.ok(found, `Cannot locate installed package ${name} from ${from}`);
  return realpathSync(found);
}

// coreutils, findutils, grep, sed and ripgrep arrive through @waffle-os/base.
export function baseFamilyDirectory(root: string, name: string): string {
  return packageDirectory(packageDirectory(root, "@waffle-os/base"), name);
}
