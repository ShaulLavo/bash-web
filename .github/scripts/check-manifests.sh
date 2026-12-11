#!/usr/bin/env bash
set -euo pipefail

normalize() {
  jq -S '
    def scoped_waffle:
      test("^@waffle-os/(runtime|base|coreutils|findutils|grep|ripgrep|sed|python|git)\\z");
    def exact_version:
      test("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\z");
    def owned_archive:
      test("^((github:ShaulLavo/(tree-sitter-x|tree-sitter-md)#|git\\+https://github.com/(ShaulLavo/bash-web|waffle-computer/kernel)\\.git#|https://github.com/(waffle-computer/kernel|ShaulLavo/(bash-web|ghostty-webgpu|singapore|hotkeys|fregat|bubli))/releases/download/)[^[:space:]]+)\\z");
    def pins:
      with_entries(
        if (.value | type) != "string" then .
        elif ((.key | scoped_waffle) and (.value | exact_version)) or (.value | owned_archive)
        then .value = "<owned-package-pin>" else . end);
    def section($name): if has($name) then .[$name] |= pins else . end;
    section("dependencies") | section("devDependencies") | section("peerDependencies") |
    section("optionalDependencies") | section("overrides") |
    if (.workspaces | type) == "object" and (.workspaces | has("catalog")) then .workspaces.catalog |= pins else . end
  '
}

scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/manifest-validation-XXXXXX")
trap 'rm -rf "$scratch"' EXIT
while IFS= read -r -d '' file; do
  [[ "$file" == package.json || "$file" == */package.json ]] || continue
  git show "HEAD:$file" | normalize > "$scratch/before"
  normalize < "$file" > "$scratch/after"
  if ! cmp -s "$scratch/before" "$scratch/after"; then
    echo "::error::Dependency update changed manifest fields beyond version pins: $file" >&2
    exit 1
  fi
done < <(git diff --name-only -z HEAD)
