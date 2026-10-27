// Build upstream less 710 for wasm32-wasip1 with its LESS_WASI patch, linked
// against ncurses 6.6 libtinfow with a compiled-in xterm-256color entry.
//
//   node scripts/build-less.ts <work-directory> [--native-control]
//
// The work directory must not exist. The guest is written to
// <work>/less.wasm. --native-control also builds unpatched and patched less
// natively (LESS_WASI off) and requires the two binaries to be byte-identical.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lessSource, ncursesSource, prepareSource, sha256 } from "./less-source.ts";
import { functionNames, verifyWasiGuest } from "./verify-wasi-guests.ts";
import { wasiBuildConfiguration, wasiSysrootCommand } from "./wasi-build.ts";

const root = resolve(import.meta.dirname, "..");
const sourceDateEpoch = "1767225600";

// What a less built from this recipe may import. Signals go through Waffle's
// existing typed runtime_proc.signal import; nothing else outside preview1.
const allowedRuntimeImports = new Set(["runtime_proc.signal"]);
// No non-local jumps of any kind, and no in-process libc signal emulation.
const forbiddenFunctions =
  /^(setjmp|longjmp|_setjmp|_longjmp|sigsetjmp|siglongjmp|__wasm_setjmp|__wasm_setjmp_test|__wasm_longjmp|signal|raise|bsd_signal|__sysv_signal)$/;

function cleanEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: process.env.HOME,
    LC_ALL: "C",
    SOURCE_DATE_EPOCH: sourceDateEpoch,
    ...extra,
  };
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  execFileSync(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
}

/** Wasm section ids in file order. */
function sectionIds(bytes: Uint8Array) {
  const ids: number[] = [];
  let offset = 8;
  const integer = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = bytes[offset++];
      assert.notEqual(byte, undefined, "truncated Wasm integer");
      value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return value;
      shift += 7;
    }
  };
  while (offset < bytes.length) {
    ids.push(bytes[offset++]);
    const size = integer();
    offset += size;
  }
  return ids;
}

/** Guards specific to less on top of the shared guest verifier. */
export function verifyLessGuest(path: string) {
  const bytes = readFileSync(path);
  const module = new WebAssembly.Module(bytes);
  assert.ok(!sectionIds(bytes).includes(13), `${path}: exception tags are not allowed`);
  const imports = WebAssembly.Module.imports(module);
  for (const entry of imports) {
    const name = `${entry.module}.${entry.name}`;
    if (entry.module === "wasi_snapshot_preview1") continue;
    assert.ok(allowedRuntimeImports.has(name), `${path}: unexpected import ${name}`);
  }
  assert.ok(
    imports.some((entry) => entry.module === "runtime_proc" && entry.name === "signal"),
    `${path}: signals must be registered through runtime_proc.signal`,
  );
  for (const name of functionNames(module).keys()) {
    assert.doesNotMatch(name, forbiddenFunctions, `${path}: forbidden function ${name}`);
  }
}

function hostTic() {
  const version = execFileSync("tic", ["-V"], { encoding: "utf8" }).trim();
  // The fallback xterm-256color entry is compiled by the build host's tic.
  assert.match(version, /^ncurses 6\.6\b/, `tic must be ncurses 6.6, found ${version}`);
  return { tic: execFileSync("which", ["tic"], { encoding: "utf8" }).trim(), version };
}

function buildTinfo(source: string, build: string, sdk: string, sysroot: string) {
  const { tic } = hostTic();
  mkdirSync(build);
  const env = cleanEnvironment({
    CC: resolve(sdk, "bin/clang"),
    AR: resolve(sdk, "bin/llvm-ar"),
    RANLIB: resolve(sdk, "bin/llvm-ranlib"),
    BUILD_CC: "cc",
    CPPFLAGS: "-D_WASI_EMULATED_SIGNAL",
    CFLAGS: `--target=wasm32-wasip1 --sysroot=${sysroot} -O2`,
  });
  run(
    resolve(source, "configure"),
    [
      "--host=wasm32-unknown-wasi",
      "--build=x86_64-pc-linux-gnu",
      "--with-termlib",
      "--with-fallbacks=xterm-256color",
      `--with-tic-path=${tic}`,
      `--with-infocmp-path=${tic.replace(/tic$/, "infocmp")}`,
      "--disable-database",
      "--disable-db-install",
      "--disable-home-terminfo",
      "--without-shared",
      "--without-progs",
      "--without-tests",
      "--without-cxx",
      "--without-cxx-binding",
      "--without-ada",
      "--without-manpages",
      "--without-debug",
      "--without-profile",
      "--without-gpm",
      "--without-dlsym",
      "--without-pkg-config",
    ],
    build,
    env,
  );
  run("make", ["-C", "include"], build, env);
  run("make", ["-C", "ncurses", "-j4", "../lib/libtinfow.a"], build, env);
  return build;
}

function buildWasiLess(source: string, build: string, tinfo: string, sdk: string, sysroot: string) {
  mkdirSync(build);
  const target = `--target=wasm32-wasip1 --sysroot=${sysroot}`;
  const env = cleanEnvironment({
    CC: resolve(sdk, "bin/clang"),
    CPPFLAGS: `-DLESS_WASI=1 -D_WASI_EMULATED_SIGNAL -I${resolve(tinfo, "include")}`,
    CFLAGS: `${target} -O2`,
    // less's Makefile links with LDFLAGS only, so the sysroot must be named here too.
    LDFLAGS: `${target} -L${resolve(tinfo, "lib")} -Wl,--max-memory=268435456 -Wl,--strip-debug`,
    // Headers name SIG_IGN as a libc symbol; signal() and raise() stay unlinked.
    LIBS: "-lwasi-emulated-signal",
  });
  run(
    resolve(source, "configure"),
    [
      "--host=wasm32-unknown-wasi",
      "--build=x86_64-pc-linux-gnu",
      "--with-secure",
      "--with-regex=posix",
    ],
    build,
    env,
  );
  const defines = readFileSync(resolve(build, "defines.h"), "utf8");
  assert.match(defines, /^#define SECURE_COMPILE 1$/m, "less must be compiled in secure mode");
  assert.match(defines, /^#define HAVE_POLL 1$/m, "less must use poll()");
  run("make", ["-j4", "less"], build, env);
  return resolve(build, "less");
}

function buildNativeLess(source: string, build: string) {
  mkdirSync(build);
  const env = cleanEnvironment({ CFLAGS: "-O2" });
  run(resolve(source, "configure"), ["--with-secure"], build, env);
  run("make", ["-j4", "less"], build, env);
  return readFileSync(resolve(build, "less"));
}

export async function buildLess(work: string, nativeControl: boolean) {
  assert.ok(!existsSync(work), `Use a fresh work directory: ${work}`);
  mkdirSync(work, { recursive: true });
  const [command, args] = wasiSysrootCommand(root);
  execFileSync(command, args, { cwd: root, stdio: "inherit" });
  const { sdk, sysroot } = wasiBuildConfiguration(root);

  const ncurses = await prepareSource(root, work, ncursesSource, "ncurses", true);
  const tinfo = buildTinfo(ncurses, resolve(work, "ncurses-build"), sdk, sysroot);
  const less = await prepareSource(root, work, lessSource, "less", true);
  const built = buildWasiLess(less, resolve(work, "less-build"), tinfo, sdk, sysroot);
  const output = resolve(work, "less.wasm");
  copyFileSync(built, output);
  verifyWasiGuest(output, sdk);
  verifyLessGuest(output);
  console.log(
    `less.wasm ${readFileSync(output).byteLength} bytes sha256 ${sha256(readFileSync(output))}`,
  );

  if (!nativeControl) return output;
  const upstream = await prepareSource(root, work, lessSource, "less-upstream", false);
  const native = buildNativeLess(upstream, resolve(work, "native-upstream"));
  const patched = buildNativeLess(less, resolve(work, "native-patched"));
  assert.ok(native.equals(patched), "patched less without LESS_WASI differs from upstream");
  console.log(`native control: patched == upstream, sha256 ${sha256(native)}`);
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const work = process.argv[2];
  assert.ok(work, "Pass a fresh work directory");
  await buildLess(resolve(work), process.argv.includes("--native-control"));
}
