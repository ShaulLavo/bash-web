import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { FileSizeLimitError, type ReadFileOptions } from "@waffle-os/runtime";
import { PromptConfigFile } from "./config/file";
import { defaultPromptConfig } from "./config/defaults";
import { isFileSizeLimitError, TurnFilesystem } from "./fs";
import {
  context,
  fixture,
  git,
  makeCommittedRepository,
  makeRepository,
  realFilesystem,
} from "./git-test-helpers";
import { WorkBudget } from "./live";
import { readManifest } from "./sources/manifest";
import { ObjectReader } from "./sources/object-reader";
import { readRepository } from "./sources/repo";
import { resolveRef } from "./sources/repo-refs";
import { GitStatusSource } from "./sources/status";
import type { PromptFilesystem } from "./types";

const MiB = 1024 * 1024;
const HASH_LIMIT = 8 * MiB;
const OBJECT_FILE_LIMIT = 32 * MiB;
const OBJECT_AGGREGATE_LIMIT = 64 * MiB;

function makeLooseObject(body: Uint8Array, type: "blob" | "commit" | "tree" = "blob") {
  const header = new TextEncoder().encode(`${type} ${body.length}\0`);
  const raw = new Uint8Array(header.length + body.length);
  raw.set(header);
  raw.set(body, header.length);
  const oid = createHash("sha1").update(raw).digest("hex");
  const compressed = new Uint8Array(deflateSync(raw));
  return { oid, compressed };
}

function makeStaticFs(
  files: ReadonlyMap<string, Uint8Array>,
  onRead?: (path: string, options?: ReadFileOptions) => void,
): PromptFilesystem {
  return {
    async lookup(path) {
      if (files.has(path)) return { kind: "file", ino: 1, mtime: 1000, ctime: 1000 };
      const prefix = path.endsWith("/") ? path : `${path}/`;
      const children = new Map<
        string,
        { kind: "file"; ino: number; mtime: number; ctime: number }
      >();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        children.set(rest.split("/")[0], { kind: "file", ino: 1, mtime: 1000, ctime: 1000 });
      }
      if (children.size > 0) return { kind: "dir", ino: 2, mtime: 1000, ctime: 1000, children };
      return undefined;
    },
    async readFile(path, options) {
      onRead?.(path, options);
      const bytes = files.get(path);
      if (!bytes) return undefined;
      if (options?.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
        throw new FileSizeLimitError(path, options.maxBytes, bytes.byteLength);
      }
      return bytes;
    },
  };
}

function makeOversizedTurnFs(expectedCap: number, onlyPath?: string): TurnFilesystem {
  return new TurnFilesystem({
    async lookup(path) {
      if (onlyPath !== undefined && path !== onlyPath) return undefined;
      return { kind: "file", ino: 1, mtime: 1, ctime: 1 };
    },
    async readFile(path, options) {
      assert.equal(options?.maxBytes, expectedCap);
      throw new FileSizeLimitError(path, expectedCap, expectedCap + 1);
    },
  });
}

function wrapOversizedSuffix(root: string, suffix: string, expectedCap: number): PromptFilesystem {
  const baseFs = realFilesystem(root, true);
  return {
    lookup: (path) => baseFs.lookup(path),
    async readFile(path, options) {
      if (path.endsWith(suffix)) {
        assert.equal(options?.maxBytes, expectedCap);
        throw new FileSizeLimitError(path, expectedCap, expectedCap + 1);
      }
      return baseFs.readFile(path, options);
    },
  };
}

async function scanWorktree(root: string, fs: PromptFilesystem) {
  const turn = context(root);
  const filesystem = new TurnFilesystem(fs);
  const repository = await readRepository(filesystem, turn);
  assert.ok(repository);
  return new GitStatusSource().read({
    filesystem,
    repository,
    context: turn,
    budget: new WorkBudget(new AbortController().signal, 5000),
    config: { ...defaultPromptConfig.segments.git_status, counts: true },
    stale() {},
  });
}

test("isFileSizeLimitError accepts FileSizeLimitError and rejects transport FilesystemError EFBIG", () => {
  assert.equal(isFileSizeLimitError(new FileSizeLimitError("/a", 10, 11)), true);
  assert.equal(isFileSizeLimitError({ name: "FileSizeLimitError" }), true);
  assert.equal(
    isFileSizeLimitError(
      Object.assign(new Error("transport"), { name: "FilesystemError", code: "EFBIG", errno: 22 }),
    ),
    false,
  );
  assert.equal(isFileSizeLimitError(null), false);
});

test("TurnFilesystem caches reads by exact (path, maxBytes) key without aliasing", async () => {
  const payload = new Uint8Array(64).fill(65);
  const calls: Array<number | undefined> = [];
  const fs = new TurnFilesystem(
    makeStaticFs(new Map([["/f", payload]]), (_path, options) => calls.push(options?.maxBytes)),
  );
  await assert.rejects(fs.readFile("/f", { maxBytes: 10 }), (error) => isFileSizeLimitError(error));
  const bounded = await fs.readFile("/f", { maxBytes: 100 });
  assert.equal(bounded?.length, 64);
  const cachedBounded = await fs.readFile("/f", { maxBytes: 100 });
  assert.equal(cachedBounded, bounded);
  const unbounded = await fs.readFile("/f");
  assert.equal(unbounded?.length, 64);
  assert.deepEqual(calls, [10, 100, undefined]);
});

test("tracked status hashing reads serially and keeps acceptedBytes + inFlightCaps <= 8 MiB", async (t) => {
  const parent = await fixture(t, "s17-tracked-budget");
  const root = await makeRepository(parent, "repo");
  const sizes = [3 * MiB, 3 * MiB, 1 * MiB];
  for (let i = 0; i < sizes.length; i++) {
    await writeFile(join(root, `f${i}.bin`), new Uint8Array(sizes[i]).fill(97 + i));
  }
  await git(root, "add", ".");
  await git(root, "commit", "-qm", "initial");
  for (let i = 0; i < sizes.length; i++) {
    const next = new Uint8Array(sizes[i]).fill(97 + i);
    next[0] = 122;
    await writeFile(join(root, `f${i}.bin`), next);
  }
  const baseFs = realFilesystem(root, true);
  let inFlight = 0;
  let maxInFlight = 0;
  let acceptedTrackedBytes = 0;
  let inFlightTrackedCaps = 0;
  let trackedReads = 0;
  const wrapped: PromptFilesystem = {
    lookup: (path) => baseFs.lookup(path),
    async readFile(path, options) {
      if (!/\/f[0-2]\.bin$/u.test(path)) return baseFs.readFile(path, options);
      trackedReads++;
      assert.equal(typeof options?.maxBytes, "number", `tracked read must pass maxBytes: ${path}`);
      const cap = options!.maxBytes!;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      inFlightTrackedCaps += cap;
      assert.ok(
        acceptedTrackedBytes + inFlightTrackedCaps <= HASH_LIMIT,
        `budget violated: accepted=${acceptedTrackedBytes} inFlightCaps=${inFlightTrackedCaps}`,
      );
      try {
        const bytes = await baseFs.readFile(path, options);
        if (bytes) acceptedTrackedBytes += bytes.length;
        return bytes;
      } finally {
        inFlight--;
        inFlightTrackedCaps -= cap;
      }
    },
  };
  const snapshot = await scanWorktree(root, wrapped);
  assert.equal(snapshot.value.worktree.kind, "known");
  assert.equal(snapshot.value.worktree.value.modified, 3);
  assert.equal(trackedReads, 3);
  assert.equal(maxInFlight, 1);
});

test("oversized tracked file beyond remaining hash budget fails closed via maxBytes without hydrating", async (t) => {
  const parent = await fixture(t, "s17-oversized-tracked");
  const root = await makeCommittedRepository(parent, "repo");
  const baseFs = realFilesystem(root, true);
  let hydrated = false;
  const wrapped: PromptFilesystem = {
    lookup: (path) => baseFs.lookup(path),
    async readFile(path, options) {
      if (path.endsWith("/tracked.txt")) {
        assert.equal(typeof options?.maxBytes, "number");
        assert.ok(options!.maxBytes! <= HASH_LIMIT);
        throw new FileSizeLimitError(path, options!.maxBytes!, HASH_LIMIT + 1);
      }
      const bytes = await baseFs.readFile(path, options);
      if (path.endsWith("/tracked.txt")) hydrated = true;
      return bytes;
    },
  };
  const snapshot = await scanWorktree(root, wrapped);
  assert.equal(snapshot.value.worktree.kind, "unknown");
  assert.equal(hydrated, false);
});

test("ObjectReader enforces 32 MiB per-file, 64 MiB aggregate, and deduplicates concurrent path reads", async () => {
  const a = makeLooseObject(new TextEncoder().encode("alpha"));
  const b = makeLooseObject(new TextEncoder().encode("beta"));
  const c = makeLooseObject(new TextEncoder().encode("gamma"));
  const files = new Map<string, Uint8Array>([
    [`/git/objects/${a.oid.slice(0, 2)}/${a.oid.slice(2)}`, a.compressed],
    [`/git/objects/${b.oid.slice(0, 2)}/${b.oid.slice(2)}`, b.compressed],
    [`/git/objects/${c.oid.slice(0, 2)}/${c.oid.slice(2)}`, c.compressed],
  ]);
  const counts = new Map<string, number>();
  let accepted = 0;
  let inFlightCaps = 0;
  let maxConcurrent = 0;
  let active = 0;
  const fs: PromptFilesystem = {
    lookup: makeStaticFs(files).lookup,
    async readFile(path, options) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
      assert.equal(typeof options?.maxBytes, "number");
      const cap = options!.maxBytes!;
      assert.ok(cap <= OBJECT_FILE_LIMIT);
      inFlightCaps += cap;
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      assert.ok(accepted + inFlightCaps <= OBJECT_AGGREGATE_LIMIT);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const bytes = files.get(path);
        if (bytes) accepted += bytes.length;
        return bytes;
      } finally {
        active--;
        inFlightCaps -= cap;
      }
    },
  };
  const work = new WorkBudget(new AbortController().signal, 5000);
  const reader = new ObjectReader(new TurnFilesystem(fs, work), "/git", work);
  const [r1, r2, r3, r4] = await Promise.all([
    reader.read(a.oid),
    reader.read(a.oid),
    reader.read(b.oid),
    reader.read(c.oid),
  ]);
  assert.equal(new TextDecoder().decode(r1.bytes), "alpha");
  assert.equal(r1, r2);
  assert.equal(new TextDecoder().decode(r3.bytes), "beta");
  assert.equal(new TextDecoder().decode(r4.bytes), "gamma");
  assert.equal(counts.get(`/git/objects/${a.oid.slice(0, 2)}/${a.oid.slice(2)}`), 1);
  assert.ok(
    maxConcurrent <= 2,
    `expected at most 2 concurrent 32 MiB reservations, saw ${maxConcurrent}`,
  );
});

test("bounded prompt read sites reject oversized index, ignore, refs, stash, metadata, config, and manifest", async (t) => {
  const diagnostics: string[] = [];
  const configFile = new PromptConfigFile((message) => diagnostics.push(message));
  const cfg = await configFile.read(makeOversizedTurnFs(1 * MiB), "/.config/prompt.json", {});
  assert.deepEqual(cfg.layout, defaultPromptConfig.layout);
  assert.ok(diagnostics.some((d) => d.includes("1 MiB")));

  const manifest = await readManifest(makeOversizedTurnFs(1 * MiB), "/project", {
    path: "/project",
    names: new Set(["package.json"]),
  });
  assert.equal(manifest, undefined);

  assert.deepEqual(
    await resolveRef(makeOversizedTurnFs(4096, "/git/refs/heads/main"), "/git", "refs/heads/main"),
    { kind: "unknown" },
  );
  assert.deepEqual(
    await resolveRef(makeOversizedTurnFs(1 * MiB, "/git/packed-refs"), "/git", "refs/heads/main"),
    { kind: "unknown" },
  );

  const parent = await fixture(t, "s17-oversized-index-ignore");
  const root = await makeCommittedRepository(parent, "repo");
  await writeFile(join(root, ".gitignore"), "*.tmp\n");
  for (const [target, expectedCap] of [
    ["/.git/index", 16 * MiB],
    ["/.gitignore", 64 * 1024],
  ] as const) {
    const snapshot = await scanWorktree(root, wrapOversizedSuffix(root, target, expectedCap));
    assert.equal(
      snapshot.value.worktree.kind,
      "unknown",
      `${target} should yield unknown worktree`,
    );
  }

  const headRepo = await readRepository(
    new TurnFilesystem(wrapOversizedSuffix(root, "/.git/HEAD", 1 * MiB)),
    context(root),
  );
  assert.ok(headRepo);
  assert.equal(headRepo.head.kind, "unknown");

  await writeFile(join(root, "tracked.txt"), "dirty\n");
  await git(root, "stash", "push", "-qm", "wip");
  const stashRepo = await readRepository(
    new TurnFilesystem(wrapOversizedSuffix(root, "/logs/refs/stash", 64 * 1024)),
    context(root),
  );
  assert.ok(stashRepo);
  assert.deepEqual(stashRepo.stash, { present: true });
});
