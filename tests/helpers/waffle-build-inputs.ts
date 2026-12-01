import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const wasiBuildScripts = [
  "scripts/wasi-build.ts",
  "scripts/build/verify-wasi-guests.ts",
  "scripts/build/waffle-release-inputs.ts",
  "scripts/build/waffle-host-interface.ts",
];

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function waffleBuildFixture(
  root: string,
  builder: string,
  patch: string,
  commandCwdPatch = "exact command-cwd patch",
) {
  const waffle = {
    hostInterface: 1,
    revision: hash(builder + patch).slice(0, 40),
    version: "0.0.91",
    specifier: "0.0.91",
    tarball: "https://registry.npmjs.org/@waffle-os/runtime/-/runtime-0.0.91.tgz",
    buildInputs: {
      packagePath: "packages/waffle",
      builderSha256: hash(builder),
      patchSha256: hash(patch),
      commandCwdPatchSha256: hash(commandCwdPatch),
    },
  };
  const put = (path: string, text: string) => {
    const file = resolve(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  put(
    "package.json",
    JSON.stringify({
      waffleHostInterface: waffle.hostInterface,
      devDependencies: { "@waffle-os/runtime": waffle.specifier },
      peerDependencies: { "@waffle-os/runtime": "*" },
    }),
  );
  put("sources.lock.json", JSON.stringify({ waffle }));
  put(
    "node_modules/@waffle-os/runtime/package.json",
    JSON.stringify({
      name: "@waffle-os/runtime",
      waffleHostInterface: waffle.hostInterface,
      version: waffle.version,
      exports: { "./tooling": "./tooling.mjs" },
    }),
  );
  put(
    "node_modules/@waffle-os/runtime/tooling.mjs",
    `export * from ${JSON.stringify(import.meta.resolve("@waffle-os/runtime/tooling"))};\n`,
  );
  put("node_modules/@waffle-os/runtime/scripts/build-wasi-libc.sh", builder);
  const staged = `.build/waffle-inputs/${waffle.revision}/packages/waffle`;
  put(`${staged}/scripts/build-wasi-libc.sh`, builder);
  put(`${staged}/patches/wasi-libc/preopen-scan.patch`, patch);
  put(`${staged}/patches/wasi-libc/command-cwd-startup.patch`, commandCwdPatch);
  return waffle;
}
