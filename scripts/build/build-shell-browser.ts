import { resolve } from "node:path";
import { buildWasiShell, shellTargetDirectory } from "../wasi-build.ts";
import { stageVerifiedShellGuest } from "./stage-shell-guest.ts";

const root = resolve(import.meta.dirname, "../..");
const target = shellTargetDirectory(root);
buildWasiShell(["-p", "shell-engine", "--bin", "shell-runtime"]);
stageVerifiedShellGuest(resolve(target, "wasm32-wasip1/release/shell-runtime.wasm"));
