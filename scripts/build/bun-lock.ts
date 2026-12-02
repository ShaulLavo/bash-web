import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { metadataRecord } from "./waffle-host-interface.ts";

// bun.lock is JSON with trailing commas. Skip whole strings so only structural commas go.
export function readBunLock(root: string): Record<string, unknown> {
  const text = readFileSync(resolve(root, "bun.lock"), "utf8");
  const json = text.replace(
    /("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g,
    (_, string: string | undefined, close: string | undefined) => string ?? close ?? "",
  );
  return metadataRecord(JSON.parse(json));
}

// The one lock entry that installs `name`, as [resolution, registry, metadata, integrity].
export function lockedPackage(lock: Record<string, unknown>, name: string): unknown[] {
  const entries = Object.entries(metadataRecord(lock.packages)).filter(
    ([, entry]) =>
      Array.isArray(entry) && typeof entry[0] === "string" && entry[0].startsWith(`${name}@`),
  );
  assert.equal(entries.length, 1, `Expected exactly one bun.lock entry for ${name}`);
  const [key, entry] = entries[0];
  assert.equal(key, name, `${name}: bun.lock entry is nested under another package`);
  assert.ok(Array.isArray(entry));
  return entry;
}

export function lockedVersion(lock: Record<string, unknown>, name: string): string {
  return String(lockedPackage(lock, name)[0]).slice(name.length + 1);
}

// Bun records registry packages as name@version, so the archive is the default registry URL.
export function registryTarball(name: string, version: string): string {
  return `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
}
