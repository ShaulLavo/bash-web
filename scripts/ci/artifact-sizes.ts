import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { measurePromptSize } from "../browser/measure-prompt-size.ts";
import { stripNames } from "../build/wasm-name-sections.ts";
import { shellTargetDirectory } from "../wasi-build.ts";

const brotliAsync = promisify(brotliCompress);

async function measureWasm(path: string, omitNames = false) {
  const artifact = await readFile(path);
  if (artifact.length === 0) throw new Error(`Empty WASI artifact: ${path}`);
  const bytes = omitNames ? stripNames(artifact).bytes : artifact;
  const brotli = await brotliAsync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  return [bytes.length, gzipSync(bytes, { level: 9 }).length, brotli.length];
}

export async function measureWasiSizes(root: string, release: string) {
  const familyModule = pathToFileURL(resolve(root, "scripts/build/family-assets.ts"));
  const { familyProgramNames, familyWasmPath }: typeof import("../build/family-assets.ts") =
    await import(familyModule.href);
  // Rust includes checkout-dependent symbol hashes in the Wasm name section.
  const shell = ["shell-engine.wasm", "shell-runtime.wasm"].map(
    async (label) => [label, await measureWasm(resolve(release, label), true)] as const,
  );
  const utilities = familyProgramNames.map(
    async (program) => [`${program}.wasm`, await measureWasm(familyWasmPath(program))] as const,
  );
  return Object.fromEntries(await Promise.all(shell.concat(utilities)));
}

async function measure(root: string) {
  const release = resolve(shellTargetDirectory(root), "wasm32-wasip1/release");
  const [wasi, prompt] = await Promise.all([
    measureWasiSizes(root, release),
    measurePromptSize(root),
  ]);
  return {
    ...wasi,
    "prompt eager": [prompt.eagerBytesGzip],
    "prompt config graph": [prompt.configGraphBytesGzip],
    "prompt config incremental": [prompt.configIncrementalBytesGzip],
    "prompt status incremental": [prompt.statusIncrementalBytesGzip],
    "prompt objects incremental": [prompt.objectsIncrementalBytesGzip],
    "prompt total": [prompt.totalBytesGzip],
  };
}

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function readSizes(path: string) {
  const data: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error(`Invalid artifact sizes in ${path}`);
  const sizes = new Map<string, readonly number[]>();
  for (const [label, size] of Object.entries(data)) {
    if (!Array.isArray(size) || ![1, 3].includes(size.length) || !size.every(isSize))
      throw new Error(`Invalid size for ${label} in ${path}`);
    sizes.set(label, size);
  }
  if (sizes.size === 0) throw new Error(`Missing measurements in ${path}`);
  return sizes;
}

async function report(headPath: string, basePath?: string) {
  const head = await readSizes(headPath);
  const lines = [
    "### WASI and prompt artifact sizes",
    "",
    "WASI values are raw / gzip-9 / Brotli-11 bytes. The two shell binaries are measured without their Wasm name sections.",
    "Prompt values are gzip bytes.",
    "",
  ];
  if (!basePath) {
    lines.push("| Artifact | Bytes |", "| --- | ---: |");
    for (const [label, size] of head) lines.push(`| ${label} | ${size.join(" / ")} |`);
    return lines.join("\n");
  }
  const base = await readSizes(basePath);
  lines.push(
    "| Artifact | Merge base (B) | PR head (B) | Delta (B) |",
    "| --- | ---: | ---: | ---: |",
  );
  for (const label of new Set(Array.from(base.keys()).concat(Array.from(head.keys())))) {
    const before = base.get(label);
    const after = head.get(label);
    if (before && after && before.length !== after.length)
      throw new Error(`Inconsistent encodings for ${label}`);
    const delta = (after ?? before ?? []).map(
      (_, index) => (after?.[index] ?? 0) - (before?.[index] ?? 0),
    );
    const signed = delta.map((value) => (value > 0 ? `+${value}` : String(value)));
    lines.push(
      `| ${label} | ${before?.join(" / ") ?? "—"} | ${after?.join(" / ") ?? "—"} | ${signed.join(" / ")} |`,
    );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const [command, path, baseline] = process.argv.slice(2);
  if (command === "measure" && path) console.log(JSON.stringify(await measure(path)));
  else if (command === "report" && path) console.log(await report(path, baseline));
  else throw new Error("Use artifact-sizes.ts measure ROOT or report HEAD_JSON [BASE_JSON]");
}
