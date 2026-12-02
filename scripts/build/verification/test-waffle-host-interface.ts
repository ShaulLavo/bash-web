import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { registryTarball } from "../bun-lock.ts";
import { checkReleaseMetadata } from "../check-waffle-release.ts";
import { installedFamilyNames, readMetadata, verifyInstalledWaffle } from "../installed-waffle.ts";
import { assertPackageHostInterface, parseHostInterface } from "../waffle-host-interface.ts";
import { verifyInstalledPrograms } from "../waffle-program-release.ts";

const required = parseHostInterface(1, "test");
const identity = (bytes: Uint8Array) => ({
  bytes: bytes.byteLength,
  sha256: createHash("sha256").update(bytes).digest("hex"),
});
const directFamilies = [
  "@waffle-os/base",
  "@waffle-os/git",
  "@waffle-os/python",
  "@waffle-os/ripgrep",
];
const baseFamilies = installedFamilyNames.filter(
  (name) => name !== "@waffle-os/base" && name !== "@waffle-os/git" && name !== "@waffle-os/python",
);
// An isolated install: families that only @waffle-os/base declares are invisible from the root.
const familyPath = (name: string) =>
  directFamilies.includes(name)
    ? `node_modules/${name}`
    : `node_modules/@waffle-os/base/node_modules/${name}`;
const lockEntry = (name: string, version: string) => [
  `${name}@${version}`,
  "",
  {},
  "sha512-fixture",
];
const pins = (names: readonly string[]) => Object.fromEntries(names.map((name) => [name, "15"]));

function fixture(context: TestContext) {
  const parent = resolve(import.meta.dirname, "../../../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "host-interface-test-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, value: unknown) => {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), typeof value === "string" ? value : JSON.stringify(value));
  };
  const change = (path: string, update: (value: Record<string, unknown>) => void) => {
    const value = readMetadata(resolve(root, path));
    update(value);
    put(path, value);
  };
  const runtimeUrl = registryTarball("@waffle-os/runtime", "107");
  const runtimeSpecifier = "107";
  const runtimeIdentity = { url: runtimeUrl, ...identity(Buffer.from("runtime")) };
  const gitDependency =
    "git+https://github.com/example/unrelated.git#0123456789012345678901234567890123456789";
  const packages = installedFamilyNames.map((name) => ({
    name,
    version: "15",
    url: registryTarball(name, "15"),
    waffleHostInterface: 1,
    closureDependencies: name === "@waffle-os/base" ? pins(baseFamilies) : {},
    registryDependencies: name === "@waffle-os/git" ? { unrelated: gitDependency } : {},
    artifacts: ["guest.wasm", "guest-program.json"].map((path) => ({
      path,
      ...identity(Buffer.from(path)),
    })),
  }));
  for (const pkg of packages) {
    put(`${familyPath(pkg.name)}/package.json`, {
      name: pkg.name,
      version: pkg.version,
      main: "index.js",
      waffleHostInterface: 1,
      peerDependencies: { "@waffle-os/runtime": "*" },
      dependencies: { ...pkg.closureDependencies, ...pkg.registryDependencies },
    });
    put(
      `${familyPath(pkg.name)}/index.js`,
      'throw new Error("family imported before validation");',
    );
    for (const artifact of pkg.artifacts)
      put(`${familyPath(pkg.name)}/${artifact.path}`, artifact.path);
  }
  const release = {
    schema: "waffle-program-release/3",
    version: "15",
    sourceCommit: "0123456789012345678901234567890123456789",
    tagState: "tagged",
    dirty: false,
    runtime: { version: "107", waffleHostInterface: 1, ...runtimeIdentity },
    packages,
  };
  const bytes = Buffer.from(JSON.stringify(release));
  put("sources.lock.json", {
    waffle: {
      version: "107",
      hostInterface: 1,
      specifier: runtimeSpecifier,
      tarball: runtimeUrl,
      archiveBytes: runtimeIdentity.bytes,
      archiveSha256: runtimeIdentity.sha256,
    },
    wafflePrograms: {
      version: "15",
      revision: release.sourceCommit,
      runtime: runtimeIdentity,
      releaseManifest: identity(bytes),
    },
  });
  put("package.json", {
    waffleHostInterface: 1,
    dependencies: pins(directFamilies),
    peerDependencies: { "@waffle-os/runtime": "*" },
    devDependencies: { "@waffle-os/runtime": runtimeSpecifier },
  });
  put("node_modules/@waffle-os/runtime/package.json", {
    name: "@waffle-os/runtime",
    version: "107",
    main: "index.js",
    waffleHostInterface: 1,
  });
  put("node_modules/@waffle-os/runtime/index.js", "");
  put("bun.lock", {
    packages: Object.fromEntries(
      [["@waffle-os/runtime", lockEntry("@waffle-os/runtime", "107")]].concat(
        packages.map((pkg) => [pkg.name, lockEntry(pkg.name, pkg.version)]),
      ),
    ),
  });
  return { root, put, change, bytes, runtimeUrl, gitDependency, release };
}

for (const value of [
  undefined,
  null,
  "1",
  0,
  -1,
  1.5,
  NaN,
  Infinity,
  -Infinity,
  Number.MAX_SAFE_INTEGER + 1,
]) {
  test(`host metadata rejects ${String(value)}`, () => {
    assert.throws(() => parseHostInterface(value, "test"), /host interface/);
    assert.throws(
      () => assertPackageHostInterface({ waffleHostInterface: value }, required, "test"),
      /host interface/,
    );
  });
}

test("wildcard peers share one physical runtime and preserve unrelated Git edges", (context) => {
  const f = fixture(context);
  assert.equal(existsSync(resolve(f.root, "node_modules/@waffle-os/coreutils")), false);
  const result = verifyInstalledPrograms(f.root, f.bytes);
  assert.equal(result.directories.size, 8);
  assert.equal(result.artifactCount, 16);
});

for (const name of [
  "@waffle-os/runtime",
  "@waffle-os/base",
  "@waffle-os/python",
  "@waffle-os/git",
]) {
  test(`${name} missing or mismatched metadata fails without importing family code`, (context) => {
    const f = fixture(context);
    const path = `${name === "@waffle-os/runtime" ? `node_modules/${name}` : familyPath(name)}/package.json`;
    f.change(path, (pkg) => {
      delete pkg.waffleHostInterface;
    });
    assert.throws(() => verifyInstalledWaffle(f.root), /host interface/);
    f.change(path, (pkg) => {
      pkg.waffleHostInterface = 2;
    });
    assert.throws(() => verifyInstalledWaffle(f.root), /host interface mismatch/);
  });
}

test("a nested runtime fails even with matching metadata and one claimed lock entry", (context) => {
  const f = fixture(context);
  f.put("node_modules/@waffle-os/base/node_modules/@waffle-os/runtime/package.json", {
    name: "@waffle-os/runtime",
    main: "index.js",
    waffleHostInterface: 1,
  });
  f.put("node_modules/@waffle-os/base/node_modules/@waffle-os/runtime/index.js", "");
  assert.throws(() => verifyInstalledWaffle(f.root), /duplicate physical runtime/);
});

test("bun.lock rejects a second runtime entry", (context) => {
  const f = fixture(context);
  f.change("bun.lock", (lock) => {
    Object.assign(Object(lock.packages), {
      "@waffle-os/base/@waffle-os/runtime": lockEntry("@waffle-os/runtime", "107"),
    });
  });
  assert.throws(() => verifyInstalledWaffle(f.root), /exactly one bun\.lock entry/);
});

test("bun.lock must select the released family version", (context) => {
  const f = fixture(context);
  f.change("bun.lock", (lock) => {
    Object.assign(Object(lock.packages), {
      "@waffle-os/coreutils": lockEntry("@waffle-os/coreutils", "14"),
    });
  });
  assert.throws(() => verifyInstalledPrograms(f.root, f.bytes), /unselected lock entry/);
});

for (const [name, check] of [
  ["@waffle-os/runtime", (f: ReturnType<typeof fixture>) => verifyInstalledWaffle(f.root)],
  [
    "@waffle-os/coreutils",
    (f: ReturnType<typeof fixture>) => verifyInstalledPrograms(f.root, f.bytes),
  ],
] as const) {
  test(`bun.lock must fetch ${name} from the default registry`, (context) => {
    const f = fixture(context);
    f.change("bun.lock", (lock) => {
      const packages = Object(lock.packages);
      packages[name] = [packages[name][0], "https://mirror.invalid/archive.tgz"].concat(
        packages[name].slice(2),
      );
    });
    assert.throws(() => check(f), /must fetch from the default registry/);
  });
}

for (const path of ["guest.wasm", "guest-program.json"]) {
  test(`changed ${path} is rejected independently of host compatibility`, (context) => {
    const f = fixture(context);
    f.put(`${familyPath("@waffle-os/coreutils")}/${path}`, "changed bytes");
    assert.throws(() => verifyInstalledPrograms(f.root, f.bytes), /mismatch/);
  });
}

for (const change of [
  { field: "url", value: "https://example.test/unreviewed-runtime.tgz" },
  { field: "bytes", value: 999 },
  { field: "sha256", value: "b".repeat(64) },
]) {
  test(`program release runtime identity rejects changed ${change.field}`, (context) => {
    const f = fixture(context);
    const release = {
      ...f.release,
      runtime: { ...f.release.runtime, [change.field]: change.value },
    };
    assert.throws(
      () =>
        checkReleaseMetadata(
          release,
          readMetadata(resolve(f.root, "sources.lock.json")).waffle,
          "programs",
          "15",
        ),
      /program release runtime .*mismatch/,
    );
    const bytes = Buffer.from(JSON.stringify(release));
    f.change("sources.lock.json", (sources) => {
      Object.assign(Object(sources.wafflePrograms), { releaseManifest: identity(bytes) });
    });
    assert.throws(
      () => verifyInstalledPrograms(f.root, bytes),
      /program release runtime .*mismatch/,
    );
  });
}

test("a same-interface runtime update does not require a family rebind", (context) => {
  const f = fixture(context);
  f.change("sources.lock.json", (sources) => {
    Object.assign(Object(sources.waffle), {
      version: "108",
      specifier: "108",
      tarball: registryTarball("@waffle-os/runtime", "108"),
      archiveBytes: 8,
      archiveSha256: "c".repeat(64),
    });
  });
  f.change("node_modules/@waffle-os/runtime/package.json", (pkg) => {
    pkg.version = "108";
  });
  f.change("package.json", (pkg) => {
    pkg.devDependencies = { "@waffle-os/runtime": "108" };
  });
  f.change("bun.lock", (lock) => {
    Object.assign(Object(lock.packages), {
      "@waffle-os/runtime": lockEntry("@waffle-os/runtime", "108"),
    });
  });
  assert.equal(verifyInstalledPrograms(f.root, f.bytes).artifactCount, 16);
  assert.equal(
    readFileSync(resolve(f.root, "node_modules/@waffle-os/base/package.json"), "utf8").includes(
      '"version":"15"',
    ),
    true,
  );
});

test("release metadata cannot infer compatibility from an older schema or a runtime version", () => {
  assert.throws(
    () =>
      checkReleaseMetadata(
        { name: "@waffle-os/runtime", version: "107" },
        { hostInterface: 1 },
        "runtime",
        "107",
      ),
    /host interface/,
  );
  assert.throws(
    () =>
      checkReleaseMetadata(
        { schema: "waffle-program-release/1", version: "15" },
        { hostInterface: 1 },
        "programs",
        "15",
      ),
    /waffle-program-release/,
  );
});

for (const path of ["package.json", "node_modules/@waffle-os/base/package.json"]) {
  test(`${path} cannot publish a runtime dependency or optional peer`, (context) => {
    const f = fixture(context);
    f.change(path, (pkg) => {
      pkg.optionalDependencies = { "@waffle-os/runtime": f.runtimeUrl };
    });
    assert.throws(() => verifyInstalledWaffle(f.root), /forbidden Waffle/);
    f.change(path, (pkg) => {
      delete pkg.optionalDependencies;
      pkg.peerDependenciesMeta = { "@waffle-os/runtime": { optional: true } };
    });
    assert.throws(() => verifyInstalledWaffle(f.root), /peer is required/);
  });
}

test("unrelated Git edges and the pinned release manifest cannot change", (context) => {
  const f = fixture(context);
  f.change("node_modules/@waffle-os/git/package.json", (pkg) => {
    pkg.dependencies = { unrelated: "changed" };
  });
  assert.throws(() => verifyInstalledPrograms(f.root, f.bytes), /changed dependency edges/);
  assert.throws(
    () => verifyInstalledPrograms(f.root, Buffer.concat([f.bytes, Buffer.from(" ")])),
    /mismatch/,
  );
});
