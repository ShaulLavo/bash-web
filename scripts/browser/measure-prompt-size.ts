import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promptSize } from "./prompt-size.ts";

export async function measurePromptSize(root = process.cwd()) {
  const { build }: typeof import("esbuild") = createRequire(resolve(root, "package.json"))(
    "esbuild",
  );
  const output = await mkdtemp(join(tmpdir(), "bash-web-prompt-size-"));
  try {
    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints: ["src/prompt/index.ts"],
      bundle: true,
      splitting: true,
      format: "esm",
      minify: true,
      outdir: output,
      metafile: true,
      logLevel: "silent",
    });
    const entries = await Promise.all(
      Object.keys(metafile.outputs).map(
        async (file) => [file, gzipSync(await readFile(resolve(root, file))).byteLength] as const,
      ),
    );
    const sizes = promptSize(metafile, new Map(entries));
    return { entries, ...sizes };
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(JSON.stringify(await measurePromptSize()));
