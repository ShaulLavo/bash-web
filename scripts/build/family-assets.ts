import { resolve } from "node:path";
import { baseFamilyDirectory } from "./package-directory.ts";

const families = {
  coreutils: [
    "env",
    "clear",
    "cat",
    "echo",
    "cut",
    "tr",
    "head",
    "nl",
    "which",
    "ls",
    "mkdir",
    "seq",
    "sort",
    "tail",
    "uniq",
    "wc",
    "touch",
    "rm",
    "cp",
    "mv",
    "date",
    "b2sum",
    "cksum",
    "md5sum",
    "sha1sum",
    "sha224sum",
    "sha256sum",
    "sha384sum",
    "sha512sum",
    "sum",
  ],
  findutils: ["find", "xargs"],
  grep: ["grep"],
  ripgrep: ["rg"],
  sed: ["sed"],
} as const;

const cooperativeFamilies = new Set(["cat", "mkdir", "seq", "tail"]);

const owners = new Map<string, string>();
for (const [family, names] of Object.entries(families)) {
  for (const name of names) owners.set(name, `@waffle-os/${family}`);
}

export const familyProgramNames = Array.from(owners.keys());

export function familyWasmPath(name: string): string {
  const owner = owners.get(name);
  if (!owner) throw new Error(`Unknown family program: ${name}`);
  const root = resolve(import.meta.dirname, "../..");
  return resolve(baseFamilyDirectory(root, owner), "dist", `${name}.wasm`);
}

export function familyWasiAdapter(name: string): string | undefined {
  return cooperativeFamilies.has(name) ? "waffle_program_support::runtime::wasi" : undefined;
}
