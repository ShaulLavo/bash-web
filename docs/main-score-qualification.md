# Qualify an exact main source

An explicit main qualification dispatch measures an unchanged main checkout and publishes its cumulative compatibility floor. Ordinary branch dispatches only qualify their branch against main. PR observations remain excluded from main evidence.

The `main_source` input is a full commit SHA. Preparation requires it to equal authenticated current main and selects its actual first parent as the predecessor. The executor workflow and controller can come from a separate immutable commit so a reviewed repair branch can qualify a main commit whose historical workflow cannot do so.

The binding records both commits and the executor ref. Admission requires the executor's workflow, SDK setup, controller imports and dependency manifests to match the consuming resolver's immutable Git blobs. The measured checkout supplies its own unchanged build scripts, Waffle harness, source pins and oracle. Controller files are never copied into it.

Preparation resolves the predecessor. Folding preserves its passes, every earlier admitted observation of this source and the fresh observation. A successful producer and upload alone do not admit a dispatch result: the entire dispatch workflow must complete successfully. Repository, workflow, branch, source, predecessor, run, attempt, producer, upload logs and archive digests remain mandatory.

Admission considers every successful dispatch record for the matching source. Each executor's controller closure must match the consuming controller, including the root version blobs in `package.json` and `bun.lock`. A newer branch dispatch does not supersede an earlier successful record.

This protocol does not allow arbitrary branch dispatches, PR scores, source substitutions, static baselines or skipped main edges. It cannot qualify a source with an unresolved predecessor.

## Run after source review

Replace `REVIEWED_BRANCH` with the independently reviewed executor branch. Keep its controller files unchanged while the qualification runs.

```bash
main_source=$(gh api repos/waffle-computer/bash-web/git/ref/heads/main --jq '.object.sha')
gh workflow run ci.yml --repo waffle-computer/bash-web --ref REVIEWED_BRANCH -f main_source="$main_source"
```

Confirm that the resulting run's immutable executor SHA matches the reviewed controller. Admission records that SHA separately from the measured main SHA and requires the whole workflow, including its aggregate, to finish successfully. It scans at most 3,200 dispatch runs and 32 attempts per run. An exhausted, incomplete or unstable listing is an explicit prerequisite failure.

Later admission accepts the captured source's first-parent main ancestry. Main may advance after preparation. A genuine ordinary main push with the admitted controller unchanged can carry all accumulated requirements into its normal cumulative floor. Once that floor is admitted, later consumers can inherit it without re-admitting the historical executor closure, including after package or lockfile changes. Compact raw and floor artifacts retain the existing 90-day lifetime.

If main advances only through documentation changes that leave scoring inputs unchanged, wait for its cumulative floor to be published and admitted. Then retry failed jobs on the existing reviewed release head without rebasing it. The retry can capture the new main floor while retaining the reviewed head and successful jobs. All source, run, attempt, artifact and loss checks still apply.

## Dependency merge token

Configure the repository secret `DEPENDENCY_MERGE_TOKEN` before enabling the dependency publisher. Use a repository-scoped fine-grained personal access token or GitHub App installation token with **Contents: write** and **Pull requests: write**, plus the implicit metadata read permission. No branch-protection bypass is needed. The identity must be allowed to merge the reviewed PR under the repository's normal rules.

Only the final auto-merge command uses this token. Branch publication, status reporting and dispatch use `github.token`. The publisher fails with a configuration error when the dedicated token is absent. It never falls back to `GITHUB_TOKEN`, whose merges suppress the required push workflows.
