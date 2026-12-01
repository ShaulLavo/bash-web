import { isFileSizeLimitError, type TurnFilesystem } from "../fs";
import type { DirectorySnapshot, ManifestSnapshot } from "../segments/types";

const decoder = new TextDecoder();
const maxManifestBytes = 1024 * 1024;

export async function readManifest(
  filesystem: TurnFilesystem,
  cwd: string,
  directory: DirectorySnapshot | undefined,
): Promise<ManifestSnapshot | undefined> {
  if (!directory?.names.has("package.json")) return undefined;
  let bytes: Uint8Array | undefined;
  try {
    bytes = await filesystem.readFile(`${cwd.replace(/\/$/, "")}/package.json`, {
      maxBytes: maxManifestBytes,
    });
  } catch (error) {
    if (isFileSizeLimitError(error)) return undefined;
    throw error;
  }
  if (!bytes || bytes.length > maxManifestBytes) return undefined;
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== "object") return undefined;
    const object = value as Record<string, unknown>;
    return {
      name: typeof object.name === "string" ? object.name : undefined,
      version: typeof object.version === "string" ? object.version : undefined,
      private: object.private === true,
    };
  } catch {
    return undefined;
  }
}
