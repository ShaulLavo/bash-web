import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(
  new URL("../../.github/workflows/release.yml", import.meta.url),
  "utf8",
);
const run = workflow
  .split("      - name: Push canonical bash-web@<version> tag at verified npm gitHead\n")[1]
  ?.split("        run: |\n")[1];
assert.ok(run);
const script = run
  .split("\n")
  .map((line) => line.replace(/^ {10}/, ""))
  .join("\n");
const sha = "a".repeat(40);

/** Runs the tag step against a registry that serves the version from `visibleAt` seconds on. */
function checkRegistry(visibleAt: number, versionBump = true) {
  const dir = mkdtempSync(join(tmpdir(), "release-registry-"));
  try {
    writeFileSync(join(dir, "package.json"), '{"version":"9.9.9"}');
    writeFileSync(
      join(dir, "git"),
      `#!/bin/bash
case "$1 $2" in
  "show ${sha}:package.json") echo '{"version":"1.0.1"}' ;;
  "show ${sha}~1:package.json") echo '{"version":"${versionBump ? "1.0.0" : "1.0.1"}"}' ;;
  "ls-remote --tags") exit 0 ;;
  "tag -f") echo "$3 $4" > "$TEST_DIR/tag" ;;
  "push origin") exit 0 ;;
  *) echo "unexpected git: $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/bash
count=$(cat "$TEST_DIR/count" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$TEST_DIR/count"
[[ "$*" == *https://registry.npmjs.org/bash-web/1.0.1 ]] || exit 1
if (( $(date +%s) < ${visibleAt} )); then printf 404; exit 0; fi
while (( $# )); do if [[ "$1" == -o ]]; then shift; output=$1; fi; shift; done
printf '{"name":"bash-web","version":"1.0.1","gitHead":"${versionBump ? sha : "b".repeat(40)}"}' > "$output"
printf 200
`,
      { mode: 0o755 },
    );
    // A fake clock: `sleep` advances it and `date +%s` reads it.
    writeFileSync(
      join(dir, "date"),
      `#!/bin/bash
[[ "$*" == +%s ]] || { echo "unexpected date: $*" >&2; exit 1; }
cat "$TEST_DIR/clock" 2>/dev/null || echo 0
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(dir, "sleep"),
      `#!/bin/bash
clock=$(cat "$TEST_DIR/clock" 2>/dev/null || echo 0)
echo $((clock + $1)) > "$TEST_DIR/clock"
`,
      { mode: 0o755 },
    );
    const result = spawnSync("bash", ["-c", script], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_DIR: dir, GITHUB_SHA: sha },
      encoding: "utf8",
    });
    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
      count: Number(readFileSync(join(dir, "count"), "utf8")),
      clock: existsSync(join(dir, "clock")) ? Number(readFileSync(join(dir, "clock"), "utf8")) : 0,
      tag: existsSync(join(dir, "tag")) ? readFileSync(join(dir, "tag"), "utf8").trim() : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("uses the triggering commit even after Changesets changes the checkout and waits for npm", () => {
  const result = checkRegistry(130);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.count, 14);
  assert.equal(result.tag, `bash-web@1.0.1 ${sha}`);
});

test("waits out npm's slowest observed publish delay", () => {
  // bash-web@0.0.114 appeared on npm 9m11s after publish returned.
  const result = checkRegistry(551);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.clock, 560);
  assert.equal(result.tag, `bash-web@1.0.1 ${sha}`);
});

test("skips an unpublished Changesets version when the triggering commit did not bump", () => {
  const result = checkRegistry(0, false);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.count, 1);
  assert.equal(result.tag, null);
  assert.match(result.stdout, /No release published/);
});

test("fails closed after the registry deadline", () => {
  const result = checkRegistry(Number.MAX_SAFE_INTEGER);
  assert.equal(result.status, 1);
  assert.equal(result.clock, 1200);
  assert.equal(result.count, 121);
  assert.equal(result.tag, null);
  assert.match(result.stderr, /failed to verify npm metadata .* after 121 checks in 1200s/);
});
