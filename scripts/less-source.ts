// Upstream less 710 and the ncurses 6.6 terminfo library it links, with the
// two WASI patches bash-web carries. Both archives are release tarballs whose
// detached signatures were checked against the maintainers' keys when pinned.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface PatchedFile {
  readonly path: string;
  readonly upstreamSha256: string;
  readonly patchedSha256: string;
}

export interface SourcePatch {
  readonly path: string;
  readonly sha256: string;
  readonly files: readonly PatchedFile[];
}

export interface LessArchive {
  readonly name: string;
  readonly version: string;
  readonly archiveUrl: string;
  readonly archiveSha256: string;
  readonly archiveBytes: number;
  readonly signatureUrl: string;
  readonly signingKey: string;
  readonly license: readonly string[];
  readonly patch: SourcePatch;
}

export const lessSource: LessArchive & {
  readonly tag: string;
  readonly tagObject: string;
  readonly revision: string;
} = Object.freeze({
  name: "less",
  version: "710",
  // `v710-rel` is an annotated tag of the annotated tag `v710` (36974430) on this commit.
  // Every file the tarball shares with that commit is byte-identical; the tarball
  // adds only generated files (configure, defines.h.in, funcs.h, help.c, man pages).
  tag: "v710-rel",
  tagObject: "a0131aca37cd338de0aea7186f62531a62a9c8a9",
  revision: "050dff7ed495bd8e1d6ef09d37feb1ce0d351534",
  archiveUrl: "https://www.greenwoodsoftware.com/less/less-710.tar.gz",
  archiveSha256: "d1008fb78dcae1323ddab664bcb352a61f022b1b131bd8018548e021d975ec7a",
  archiveBytes: 1017103,
  signatureUrl: "https://www.greenwoodsoftware.com/less/less-710.sig",
  // Mark Nudelman <markn@greenwoodsoftware.com>
  signingKey: "AE27252BD6846E7D6EAE1DD6F153A7C833235259",
  // Dual-licensed; bash-web distributes under the Less License.
  license: ["LICENSE", "COPYING"],
  patch: Object.freeze({
    path: "patches/less-710-wasi.patch",
    sha256: "2be0e644d5ab28d84f4f854f812916055f3c257b2ef9c0c78246947828e8388d",
    files: Object.freeze([
      file(
        "edit.c",
        "c3080a1b2d62c95b3857cc94463e55877711d9f2b1e27d904587af6e48737033",
        "fc0d90fa063525caae35eeb9f6b7972ae2fd6cdb91934990a59adf3ac702f02d",
      ),
      file(
        "less.h",
        "5d56374f035779afcf32bb72f11d2bfa1608ce4c1a80ea00029c2fda3f85bf8f",
        "19a6f31ca3a46eb4523bfae3082faf273514e5de7e465bba63a81223b1342478",
      ),
      file(
        "os.c",
        "5d1556fd3d9814f3112acf065b8fa813d426e8c20bddb7b63407a13cef50c84f",
        "9226a65e4c87c04dae5ae2686a6a9faeec37569185d37de8c23d7d7c2a32a85a",
      ),
      file(
        "screen.c",
        "218f123edfbad86d2589b7cce7f2215f74c5f1c3709538fc3e3392ec0a640784",
        "c7ef17296d42ecc1927a18fb1904f00bea01c9c9e118bf7df464cceaf11bf8a3",
      ),
      file(
        "search.c",
        "42a84b319efd575dca301e0fced90c274a07b280be37878f90305736e607858f",
        "81b3f6dbff2eb1efbbd01264334e13af1afb91c9ebfd12c06d04f8580d0e9eff",
      ),
      file(
        "signal.c",
        "da7aceb62358368f2b3389a0e3291c2f1cf13a3edc2f3f140bcaa3f53ef9d08d",
        "df566b8028ee64b3b1ccb067d0882cb344979dc31a5addd829f0103b328f42e8",
      ),
    ]),
  }),
});

export const ncursesSource: LessArchive = Object.freeze({
  name: "ncurses",
  version: "6.6",
  archiveUrl: "https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz",
  archiveSha256: "355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11",
  archiveBytes: 3791150,
  signatureUrl: "https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz.sig",
  // Thomas E. Dickey <dickey@invisible-island.net>
  signingKey: "19882D92DDA4C400C22C0D56CC2AF4472167BE03",
  license: ["COPYING"],
  patch: Object.freeze({
    path: "patches/ncurses-6.6-wasi.patch",
    sha256: "a54da7d5fc7d2eb01dfd85e6e36d9930d37f37e3c4205a1da8b6388611f2c5a9",
    files: Object.freeze([
      file(
        "configure",
        "8aa32ee5c1edcbc458b51a96534c34cd6cd6dc42f3778d5e52033507a819fbf5",
        "9ddcaf26d065dc39dcbd0f151edbd4862001c7669d739b39dd37a642c89b7c81",
      ),
      file(
        "include/MKterm.h.awk.in",
        "147ef34b607327bb6545d695ab71a8381413735bee1444b9a3e6331c6d5859d1",
        "2de4509eacfa3aff5b8404fc9529f0fca3632dcfd9778e67adb81892f2533215",
      ),
      file(
        "ncurses/curses.priv.h",
        "699cea4f2a3cff209047cc7d79a1af0876fd602bf8daf2455305fcc4b658c62c",
        "2f9f58d6842ad047fb2c680a6ce51d72f8bf8461a89309ce09ffda24b7affa1d",
      ),
      file(
        "ncurses/tinfo/lib_baudrate.c",
        "b73f6326293a6ccd08c758a856fd1e71a692b6a4f9351ac305c8843023d138c6",
        "c3eed6101f9ac652305f400aae4101473813dcd2d92cae4a3dd85203a0bcc37e",
      ),
      file(
        "ncurses/tinfo/lib_kernel.c",
        "6d4fa6f3c61951a228b1589b5153336c99d0c2fa1fd93861a54be8deb608ec4f",
        "44257f8bf5598662f397f17750022571c928ba00abdd13f2780242d59fd9d6c3",
      ),
      file(
        "ncurses/tinfo/lib_raw.c",
        "e33124598803479ab0e7fbbb89435bbf9be95ce2ca2d82a564cab5ba91ab7fda",
        "6390396637a9e5405c1a64b0cc7d3f317f3bdebd6b32777ac600f0514e400e3e",
      ),
      file(
        "ncurses/tinfo/lib_ttyflags.c",
        "b1512db2bab9be03ca26cdf2d8a773842ac5b482a886b7a918e250378eaa5b48",
        "41c689d03df818fc7b268a7c6151ec3dc75179e886a9621e3b529f54b660ebeb",
      ),
    ]),
  }),
});

function file(path: string, upstreamSha256: string, patchedSha256: string): PatchedFile {
  return Object.freeze({ path, upstreamSha256, patchedSha256 });
}

export function sha256(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Download once into `work`, then always check the pinned bytes. */
export async function fetchArchive(archive: LessArchive, work: string) {
  const path = resolve(work, `${archive.name}-${archive.version}.tar.gz`);
  mkdirSync(work, { recursive: true });
  if (!existsSync(path)) {
    const response = await fetch(archive.archiveUrl);
    assert.ok(response.ok, `${archive.name} download failed: ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(bytes.byteLength, archive.archiveBytes, archive.archiveUrl);
    assert.equal(sha256(bytes), archive.archiveSha256, archive.archiveUrl);
    writeFileSync(path, bytes, { flag: "wx" });
  }
  assert.equal(sha256(readFileSync(path)), archive.archiveSha256, path);
  return path;
}

export function applySourcePatch(root: string, source: string, patch: SourcePatch) {
  const patchPath = resolve(root, patch.path);
  assert.equal(sha256(readFileSync(patchPath)), patch.sha256, patch.path);
  for (const entry of patch.files) {
    assert.equal(
      sha256(readFileSync(resolve(source, entry.path))),
      entry.upstreamSha256,
      entry.path,
    );
  }
  execFileSync("git", ["apply", patchPath], {
    cwd: source,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(realpathSync(source)) },
  });
  for (const entry of patch.files) {
    assert.equal(
      sha256(readFileSync(resolve(source, entry.path))),
      entry.patchedSha256,
      entry.path,
    );
  }
}

/** Extract a pinned archive into a fresh `<work>/<name>` and optionally patch it. */
export async function prepareSource(
  root: string,
  work: string,
  archive: LessArchive,
  directory: string,
  patched: boolean,
) {
  const tarball = await fetchArchive(archive, work);
  const source = resolve(work, directory);
  assert.ok(!existsSync(source), `Use a fresh work directory: ${source}`);
  mkdirSync(source);
  execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", source]);
  // Release tarballs ship read-only sources; git apply rewrites files in place.
  execFileSync("chmod", ["-R", "u+w", source]);
  if (patched) applySourcePatch(root, source, archive.patch);
  return source;
}
