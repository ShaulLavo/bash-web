import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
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

interface RecordedRead {
  readonly path: string;
  readonly maxBytes: number | undefined;
}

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

function makeOversizedTurnFs(onlyPath?: string): {
  readonly fs: TurnFilesystem;
  readonly reads: RecordedRead[];
} {
  const reads: RecordedRead[] = [];
  const fs = new TurnFilesystem({
    async lookup(path) {
      if (onlyPath !== undefined && path !== onlyPath) return undefined;
      return { kind: "file", ino: 1, mtime: 1, ctime: 1 };
    },
    async readFile(path, options) {
      reads.push({ path, maxBytes: options?.maxBytes });
      const limit = options?.maxBytes ?? 0;
      throw new FileSizeLimitError(path, limit, limit + 1);
    },
  });
  return { fs, reads };
}

function wrapOversizedSuffix(
  root: string,
  suffix: string,
): { readonly fs: PromptFilesystem; readonly reads: RecordedRead[] } {
  const baseFs = realFilesystem(root, true);
  const reads: RecordedRead[] = [];
  const fs: PromptFilesystem = {
    lookup: (path) => baseFs.lookup(path),
    async readFile(path, options) {
      if (path.endsWith(suffix)) {
        reads.push({ path, maxBytes: options?.maxBytes });
        const limit = options?.maxBytes ?? 0;
        throw new FileSizeLimitError(path, limit, limit + 1);
      }
      return baseFs.readFile(path, options);
    },
  };
  return { fs, reads };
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

test("tracked status hashing uses bounded concurrency and keeps acceptedBytes + inFlightCaps <= 8 MiB", async (t) => {
  const parent = await fixture(t, "s17-tracked-budget");
  const root = await makeRepository(parent, "repo");
  // Two 3 MiB files exceed the 3-way split (2.66 MiB) and retry serially; total 7 MiB fits in 8 MiB.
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
  const trackedCalls: Array<{
    readonly path: string;
    readonly maxBytes: number | undefined;
    readonly committedPlusInFlight: number;
  }> = [];
  const wrapped: PromptFilesystem = {
    lookup: (path) => baseFs.lookup(path),
    async readFile(path, options) {
      if (!/\/f[0-2]\.bin$/u.test(path)) return baseFs.readFile(path, options);
      const cap = options?.maxBytes ?? Number.POSITIVE_INFINITY;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      inFlightTrackedCaps += cap;
      trackedCalls.push({
        path,
        maxBytes: options?.maxBytes,
        committedPlusInFlight: acceptedTrackedBytes + inFlightTrackedCaps,
      });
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
  assert.ok(maxInFlight >= 2 && maxInFlight <= 8);
  assert.equal(trackedCalls.length, 5);
  for (const call of trackedCalls) {
    assert.equal(typeof call.maxBytes, "number");
    assert.ok(call.committedPlusInFlight <= HASH_LIMIT);
  }
});

test("tracked file that grows after lookup past remaining hash budget fails closed without hydrating", async (t) => {
  const parent = await fixture(t, "s17-grows-after-lookup");
  const root = await makeCommittedRepository(parent, "repo");
  // Touch tracked.txt so clean-cache cannot skip hashing, while keeping it tiny at lookup time.
  await writeFile(join(root, "tracked.txt"), "small\n");
  const baseFs = realFilesystem(root, true);
  let hydratedOversized = false;
  let grewAfterLookup = false;
  const recorded: RecordedRead[] = [];
  const wrapped: PromptFilesystem = {
    async lookup(path) {
      const entry = await baseFs.lookup(path);
      if (path === root && entry?.kind === "dir" && !grewAfterLookup) {
        grewAfterLookup = true;
        // Grow the real file past HASH_LIMIT after directory lookup returns, before readFile runs.
        await writeFile(join(root, "tracked.txt"), new Uint8Array(HASH_LIMIT + 1));
      }
      return entry;
    },
    async readFile(path, options) {
      if (path.endsWith("/tracked.txt")) recorded.push({ path, maxBytes: options?.maxBytes });
      const bytes = await baseFs.readFile(path, options);
      if (path.endsWith("/tracked.txt") && bytes && bytes.byteLength > HASH_LIMIT) {
        hydratedOversized = true;
      }
      return bytes;
    },
  };
  const snapshot = await scanWorktree(root, wrapped);
  assert.equal(grewAfterLookup, true);
  assert.equal(snapshot.value.worktree.kind, "unknown");
  assert.equal(hydratedOversized, false);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.maxBytes, HASH_LIMIT);
});

function assertCleanWorktree(snapshot: Awaited<ReturnType<typeof scanWorktree>>): void {
  assert.equal(snapshot.value.worktree.kind, "known");
  assert.deepEqual(snapshot.value.worktree.value, {
    conflicted: 0,
    deleted: 0,
    modified: 0,
    typeChanged: 0,
    untracked: 0,
  });
}

async function makeBudgetBoundaryRepo(
  parent: string,
  remainingBytes: number,
  populateSub: (subDir: string) => Promise<void>,
): Promise<string> {
  const root = await makeRepository(parent, "repo");
  await writeFile(join(root, "big0.bin"), new Uint8Array(4 * MiB).fill(65));
  await writeFile(join(root, "big1.bin"), new Uint8Array(4 * MiB - remainingBytes).fill(66));
  const sub = join(root, "sub");
  await mkdir(sub, { recursive: true });
  await populateSub(sub);
  await git(root, "add", ".");
  await git(root, "commit", "-qm", "initial");
  return root;
}

test("tracked symlink exceeding its concurrent batch share still succeeds within the remaining 8 MiB budget", async (t) => {
  const root = await makeBudgetBoundaryRepo(
    await fixture(t, "s17-symlink-batch-retry"),
    100,
    async (sub) => {
      await writeFile(join(sub, "tiny.txt"), "0123456789");
      await symlink("x".repeat(80), join(sub, "link"));
    },
  );
  // Remaining budget entering sub/ is 100 bytes; 2-way batch share is 50 bytes < 80-byte symlink target,
  // while tiny.txt (10 B) + link (80 B) = 90 B fits cleanly inside the 8 MiB budget.
  assertCleanWorktree(await scanWorktree(root, realFilesystem(root, true)));
});

test("empty tracked file still succeeds after exactly 8 MiB of tracked bytes have been hashed", async (t) => {
  const root = await makeBudgetBoundaryRepo(
    await fixture(t, "s17-empty-at-limit"),
    0,
    async (sub) => {
      await writeFile(join(sub, "empty.txt"), new Uint8Array(0));
    },
  );
  const baseFs = realFilesystem(root, true);
  const emptyReads: RecordedRead[] = [];
  const wrapped: PromptFilesystem = {
    lookup: (path) => baseFs.lookup(path),
    readFile(path, options) {
      if (path.endsWith("/sub/empty.txt")) emptyReads.push({ path, maxBytes: options?.maxBytes });
      return baseFs.readFile(path, options);
    },
  };
  assertCleanWorktree(await scanWorktree(root, wrapped));
  assert.equal(emptyReads.length, 1);
  assert.equal(emptyReads[0]?.maxBytes, 0);
});

test("ObjectReader serializes admission, deduplicates concurrent paths, enforces reduced cap past 32 MiB before returning bytes, and never rejects a file that fits once an earlier read misses", async () => {
  const alpha = makeLooseObject(new TextEncoder().encode("alpha"));
  const beta = makeLooseObject(new TextEncoder().encode("beta"));
  const bigOidA = "a".repeat(40);
  const bigOidB = "b".repeat(40);
  const overBudgetOid = "c".repeat(40);
  const missingOid = "1".repeat(40);
  const pathAlpha = `/git/objects/${alpha.oid.slice(0, 2)}/${alpha.oid.slice(2)}`;
  const pathBeta = `/git/objects/${beta.oid.slice(0, 2)}/${beta.oid.slice(2)}`;
  const pathBigA = `/git/objects/${bigOidA.slice(0, 2)}/${bigOidA.slice(2)}`;
  const pathBigB = `/git/objects/${bigOidB.slice(0, 2)}/${bigOidB.slice(2)}`;
  const pathOverBudget = `/git/objects/${overBudgetOid.slice(0, 2)}/${overBudgetOid.slice(2)}`;
  const pathMissing = `/git/objects/${missingOid.slice(0, 2)}/${missingOid.slice(2)}`;
  // Two 20 MiB object files push fileBytes past 32 MiB so the 64 MiB aggregate budget narrows the
  // next read's maxBytes below the 32 MiB per-file limit before the concurrent miss + beta reads.
  const bigPayload = new Uint8Array(20 * MiB);
  const usedBytes = alpha.compressed.length + 2 * bigPayload.length;
  const expectedRemaining = OBJECT_AGGREGATE_LIMIT - usedBytes;
  assert.ok(usedBytes > OBJECT_FILE_LIMIT);
  assert.ok(expectedRemaining > 0 && expectedRemaining < OBJECT_FILE_LIMIT);
  // Fits the 32 MiB per-file limit, but exceeds the narrowed aggregate remaining budget by 1 byte.
  const overBudgetPayload = new Uint8Array(expectedRemaining + 1);
  assert.ok(overBudgetPayload.length <= OBJECT_FILE_LIMIT);
  const files = new Map<string, Uint8Array>([
    [pathAlpha, alpha.compressed],
    [pathBeta, beta.compressed],
    [pathBigA, bigPayload],
    [pathBigB, bigPayload],
    [pathOverBudget, overBudgetPayload],
  ]);
  const counts = new Map<string, number>();
  const caps: Array<{ readonly path: string; readonly maxBytes: number | undefined }> = [];
  let active = 0;
  let maxActive = 0;
  let returnedOversized = false;
  const fs: PromptFilesystem = {
    lookup: makeStaticFs(files).lookup,
    async readFile(path, options) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
      caps.push({ path, maxBytes: options?.maxBytes });
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const bytes = files.get(path);
        if (bytes && options?.maxBytes !== undefined && bytes.length > options.maxBytes) {
          throw new FileSizeLimitError(path, bytes.length, options.maxBytes);
        }
        if (path === pathOverBudget && bytes) returnedOversized = true;
        return bytes;
      } finally {
        active--;
      }
    },
  };
  const work = new WorkBudget(new AbortController().signal, 5000);
  const reader = new ObjectReader(new TurnFilesystem(fs, work), "/git", work);
  const [a1, a2] = await Promise.all([reader.read(alpha.oid), reader.read(alpha.oid)]);
  assert.equal(a1, a2);
  assert.equal(new TextDecoder().decode(a1.bytes), "alpha");
  assert.equal(counts.get(pathAlpha), 1);

  const [bigResA, bigResB] = await Promise.allSettled([reader.read(bigOidA), reader.read(bigOidB)]);
  assert.equal(bigResA.status, "rejected");
  assert.equal(bigResB.status, "rejected");

  // Remaining aggregate budget is now ~24 MiB (< 32 MiB): an oversized read exceeding the narrowed
  // aggregate cap rejects in readFile before returning bytes, a concurrent missing read charges 0
  // bytes, and beta still receives expectedRemaining and succeeds.
  const [overResult, missResult, betaResult] = await Promise.allSettled([
    reader.read(overBudgetOid),
    reader.read(missingOid),
    reader.read(beta.oid),
  ]);
  assert.equal(overResult.status, "rejected");
  assert.equal(isFileSizeLimitError(overResult.reason), true);
  assert.equal(returnedOversized, false);
  assert.equal(missResult.status, "rejected");
  assert.equal(betaResult.status, "fulfilled");
  assert.equal(new TextDecoder().decode(betaResult.value.bytes), "beta");
  assert.equal(maxActive, 1);
  const overCap = caps.find((c) => c.path === pathOverBudget)?.maxBytes;
  const missingCap = caps.find((c) => c.path === pathMissing)?.maxBytes;
  const betaCap = caps.find((c) => c.path === pathBeta)?.maxBytes;
  assert.equal(overCap, expectedRemaining);
  assert.equal(missingCap, expectedRemaining);
  assert.equal(betaCap, expectedRemaining);
});

test("bounded prompt read sites forward exact maxBytes and reject oversized index, ignore, refs, stash, metadata, config, and manifest", async (t) => {
  const diagnostics: string[] = [];
  const configFile = new PromptConfigFile((message) => diagnostics.push(message));
  const oversizedConfig = makeOversizedTurnFs();
  const cfg = await configFile.read(oversizedConfig.fs, "/.config/prompt.json", {});
  assert.deepEqual(cfg.layout, defaultPromptConfig.layout);
  assert.ok(diagnostics.some((d) => d.includes("1 MiB")));
  assert.deepEqual(oversizedConfig.reads, [{ path: "/.config/prompt.json", maxBytes: 1 * MiB }]);

  const oversizedManifest = makeOversizedTurnFs();
  const manifest = await readManifest(oversizedManifest.fs, "/project", {
    path: "/project",
    names: new Set(["package.json"]),
  });
  assert.equal(manifest, undefined);
  assert.deepEqual(oversizedManifest.reads, [{ path: "/project/package.json", maxBytes: 1 * MiB }]);

  const oversizedLooseRef = makeOversizedTurnFs("/git/refs/heads/main");
  assert.deepEqual(await resolveRef(oversizedLooseRef.fs, "/git", "refs/heads/main"), {
    kind: "unknown",
  });
  assert.deepEqual(oversizedLooseRef.reads, [{ path: "/git/refs/heads/main", maxBytes: 4096 }]);

  const oversizedPackedRefs = makeOversizedTurnFs("/git/packed-refs");
  assert.deepEqual(await resolveRef(oversizedPackedRefs.fs, "/git", "refs/heads/main"), {
    kind: "unknown",
  });
  assert.deepEqual(oversizedPackedRefs.reads, [{ path: "/git/packed-refs", maxBytes: 1 * MiB }]);

  const parent = await fixture(t, "s17-oversized-index-ignore");
  const root = await makeCommittedRepository(parent, "repo");
  await writeFile(join(root, ".gitignore"), "*.tmp\n");
  for (const [target, expectedCap] of [
    ["/.git/index", 16 * MiB],
    ["/.gitignore", 64 * 1024],
  ] as const) {
    const wrapped = wrapOversizedSuffix(root, target);
    const snapshot = await scanWorktree(root, wrapped.fs);
    assert.equal(
      snapshot.value.worktree.kind,
      "unknown",
      `${target} should yield unknown worktree`,
    );
    assert.equal(wrapped.reads.length, 1);
    assert.equal(wrapped.reads[0]?.maxBytes, expectedCap);
  }

  const headWrapped = wrapOversizedSuffix(root, "/.git/HEAD");
  const headRepo = await readRepository(new TurnFilesystem(headWrapped.fs), context(root));
  assert.ok(headRepo);
  assert.equal(headRepo.head.kind, "unknown");
  assert.equal(headWrapped.reads.length, 1);
  assert.equal(headWrapped.reads[0]?.maxBytes, 1 * MiB);

  await writeFile(join(root, "tracked.txt"), "dirty\n");
  await git(root, "stash", "push", "-qm", "wip");
  const stashWrapped = wrapOversizedSuffix(root, "/logs/refs/stash");
  const stashRepo = await readRepository(new TurnFilesystem(stashWrapped.fs), context(root));
  assert.ok(stashRepo);
  assert.deepEqual(stashRepo.stash, { present: true });
  assert.equal(stashWrapped.reads.length, 1);
  assert.equal(stashWrapped.reads[0]?.maxBytes, 64 * 1024);
});
