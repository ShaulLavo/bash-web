import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { lockedVersion, readBunLock, registryTarball } from "./bun-lock.ts";
import { packageDirectory } from "./package-directory.ts";
import {
  assertPackageHostInterface,
  assertRuntimePeer,
  metadataRecord,
  parseHostInterface,
} from "./waffle-host-interface.ts";

export const installedFamilyNames = [
  "@waffle-os/coreutils",
  "@waffle-os/findutils",
  "@waffle-os/grep",
  "@waffle-os/ripgrep",
  "@waffle-os/sed",
  "@waffle-os/base",
  "@waffle-os/python",
  "@waffle-os/git",
];

export function readMetadata(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  return metadataRecord(value);
}

// Every installed @waffle-os family, each looked up from the package that depends on it.
function familyDirectories(root: string): Map<string, string> {
  const directories = new Map<string, string>();
  const visit = (from: string) => {
    const dependencies = readMetadata(resolve(from, "package.json")).dependencies ?? {};
    for (const name of Object.keys(metadataRecord(dependencies))) {
      if (!name.startsWith("@waffle-os/") || directories.has(name)) continue;
      const directory = packageDirectory(from, name);
      directories.set(name, directory);
      visit(directory);
    }
  };
  visit(root);
  return directories;
}

function runtimeLockEntry(root: string, selected: Record<string, unknown>): void {
  const version = lockedVersion(readBunLock(root), "@waffle-os/runtime");
  assert.equal(version, selected.version, "Unselected Bun runtime release");
  assert.equal(
    selected.tarball,
    registryTarball("@waffle-os/runtime", version),
    "Unselected runtime archive",
  );
}

export function verifyInstalledWaffle(
  root: string,
  families: readonly string[] = installedFamilyNames,
) {
  const selected = metadataRecord(readMetadata(resolve(root, "sources.lock.json")).waffle);
  const required = parseHostInterface(selected.hostInterface, "sources.lock.json.waffle");
  const consumer = readMetadata(resolve(root, "package.json"));
  assertPackageHostInterface(consumer, required, "bash-web");
  assertRuntimePeer(consumer, "bash-web");
  assert.equal(
    metadataRecord(consumer.devDependencies)["@waffle-os/runtime"],
    selected.specifier,
    "Unselected build runtime",
  );
  runtimeLockEntry(root, selected);
  const require = createRequire(resolve(root, "package.json"));
  const runtimeEntry = realpathSync(require.resolve("@waffle-os/runtime"));
  const runtimeDirectory = packageDirectory(root, "@waffle-os/runtime");
  const runtime = readMetadata(resolve(runtimeDirectory, "package.json"));
  assertPackageHostInterface(runtime, required, "installed Waffle");
  assert.equal(runtime.version, selected.version, "Installed Waffle release mismatch");
  const installed = familyDirectories(root);
  const directories = new Map<string, string>();
  for (const name of families) {
    const directory = installed.get(name);
    assert.ok(directory, `Cannot locate installed package ${name}`);
    const metadata = readMetadata(resolve(directory, "package.json"));
    assertPackageHostInterface(metadata, required, name);
    assertRuntimePeer(metadata, name);
    const familyRequire = createRequire(resolve(directory, "package.json"));
    assert.equal(
      realpathSync(familyRequire.resolve("@waffle-os/runtime")),
      runtimeEntry,
      `${name}: duplicate physical runtime`,
    );
    directories.set(name, directory);
  }
  return { required, runtimeDirectory, runtimeEntry, directories };
}
