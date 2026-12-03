# AGENTS.md

Repository notes for anyone — human or agent — changing Numiq.

## What this is

Numiq is a TypeScript data-science engine published as an npm package. It has **no runtime
dependencies**, and that is enforced in CI rather than trusted: `check:no-runtime-deps`
fails the build if a runtime dependency appears.

The library is pure: parsing, transforms, and statistics run in-process with no I/O except
the explicit `load*` helpers.

## Commands

```bash
npm run verify      # the gate — run this before every commit
npm run build       # tsc to dist/ (ESM + CJS + browser entry)
npm run test        # vitest unit + integration
npm run test:types  # type-level contract tests
npm run bench       # benchmarks (see benchmarks/README.md)
```

`verify` chains typecheck, lint, format check, cycle check, tests, type tests, package
checks, and the no-runtime-deps check. A release is not ready until `verify` is green on
the merged branch, not just on the feature branch.

Other useful scripts: `npm run typecheck:examples`, `npm run typecheck:benchmarks`,
`npm run examples`, `npm run check:cycles`, `npm run test:package`.

## Layout

| Path                                                | Holds                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| `src/core/`                                         | `Dataset`, `Query`, grouping, joins, preparation, schema, pipeline |
| `src/analytics/`                                    | `describe()`, statistics, advanced statistics                      |
| `src/io/`                                           | loaders, parsers, normalization                                    |
| `src/display/`                                      | table rendering                                                    |
| `src/insights/`, `src/metrics/`                     | higher-level analysis helpers                                      |
| `src/utils/`                                        | value cloning, comparison, freezing                                |
| `benchmarks/`                                       | benchmark harness and recorded results                             |
| `tests/unit/`, `tests/integration/`, `tests/types/` | vitest suites                                                      |

## Conventions

- **Strict TypeScript.** `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noUnusedLocals`, `noUnusedParameters`, `isolatedModules`. Indexing an array yields
  `T | undefined`; assert or narrow rather than adding `!`.
- **Imports carry the `.js` extension** (NodeNext), even from `.ts` sources.
- **No import cycles.** `check:cycles` fails on any. Keep `utils/` at the bottom of the
  dependency graph.
- **Errors** come from `src/errors/`. Use the specific class (`ValidationError`,
  `ColumnNotFoundError`, `FormatError`) rather than a bare `Error`.
- **Comments explain why, not what.** Non-obvious invariants, workarounds, and deliberate
  trade-offs get a comment; a restatement of the code does not.

## Invariants worth knowing before you change anything

- **Datasets are immutable.** Rows are frozen at construction and `#rows` is frozen. A
  transform never mutates; it builds a new dataset. `data` returns a deep copy on every
  read, which is the documented contract.
- **Cells are normalized once.** `createDataset` runs `normalizeCell` on input; derived
  datasets are marked `NORMALIZED` and only clone. Adding normalization to a derived path
  changes behaviour for already-clean data.
- **`describe()` shares one sort and one frequency pass.** Statistics read the same sorted
  array and the same counts. If you add a statistic, take it from those; do not re-sort or
  re-hash. `tests/unit/describe.test.ts` pins each value against its standalone function.
- **`sort()` relies on stable sort for ties.** Missing values sort last in both directions.
  `tests/unit/dataset.test.ts` covers tie order and missing-value order.
- **Group order is first-appearance order**, not sorted, so results are deterministic.
- **The public surface is tested for parity.** `tests/unit/api.test.ts` asserts that every
  named export also appears on the default export. Adding an export means adding it to both
  and updating `tests/types/exports.test-d.ts`.
- **Deprecate before removing.** `docs/compatibility.md` promises a deprecated API keeps
  working for at least one minor release with a `@deprecated` tag naming the replacement.
  `getQualityReport()` and `toTable()` are deprecated in 2.0.0 and must survive until
  3.0.0, so delete them only with the next major. Check `@deprecated` comments with
  `grep -n "@deprecated" src/**/*.ts`.
- **`unique()` returns values, `uniqueCount()` returns the count.** They were the same
  method before 2.0.0 and the swap is the release's one silent behaviour change. Do not
  "fix" a caller by switching one for the other without checking which question it asks.

## Performance work

**Measure first.** `benchmarks/` exists so a change can be justified by a number instead
of a hunch. The method (warmup, median of nine samples, seeded data) is in
`benchmarks/README.md`, along with recorded results and known limits.

When optimizing:

1. Run `npm run bench` and keep the output.
2. Find where the time actually goes — profile, do not guess. Two hypotheses in v0.12.0
   were wrong and were reverted rather than kept.
3. Make one change.
4. Re-run the tests **and** the benchmark. A change that does not move a number beyond
   noise (roughly 8% here) is not worth keeping.
5. Revert anything unproven, including your own work.

`describe()` and `sort()` are the hot paths that matter. `toTable()` is bounded by
`maxRows` and is not one.

## Stable surface (since 1.0.0)

The API is frozen and follows semantic versioning; the policy is in
`docs/compatibility.md`. Before adding an export, ask whether it is necessary — a new
export is a permanent commitment, not a convenience. Anything not exported is internal and
free to change in a minor release.

- **Every export is documented.** `docs/api.md` covers all 98 runtime exports. An export
  without documentation is an incomplete change.
- **No breaking change without a major release** and a note in `docs/migration.md`.
- **Node 18, 20, and 22 are the support matrix**, enforced by CI. `engines.node` is `>=18`
  because `test-package.mjs` avoids `import.meta.dirname` (Node 20.11+) for that reason.
- **The local-file sandbox is a security boundary, not a preference.** Absolute paths,
  `..`, path separators on both platforms, null bytes, and symlinks resolving outside
  `dataset/` are refused; containment is checked on `realpath` results.
  `tests/integration/loaders.test.ts` pins each case — including a symlink escape, which
  is the one only `realpath` catches. Do not relax these to make a test pass.

## Release flow

Feature branch → PR → squash merge → annotated tag → GitHub release. Verify on merged
`main` before tagging. The spec files in the repo root are local-only and gitignored; do
not commit them.

### Always confirm the release on the registry

A green publish workflow is **not** proof the version is live. After every release, check
the registry itself and do not report success until it answers:

```bash
npm view @munachi-me/numiq version --prefer-online   # must print the new version
```

Two traps, both hit during 1.0.5:

- **Propagation lag.** `npm publish` returns after the registry accepts the upload, but the
  packument stays stale for roughly 90 seconds. Effect: `@munachi-me/numiq/1.0.5` returned
  `404` and `dist-tags.latest` still showed the previous version while the workflow log
  plainly said `+ @munachi-me/numiq@1.0.5`. Re-poll; do not start debugging the workflow.
- **Stale local packument cache.** A plain `npm install pkg@version` can fail with
  `ETARGET` on a version that does exist. Use `--prefer-online` for verification installs.

Check `dist-tags.latest`, not just the version's existence: a publish can land without
moving `latest`. Also confirm the GitHub Packages copy, since it publishes in a separate
step and can fail while npmjs succeeds (or the reverse).

Version propagation is the one step where "the automation exited 0" and "the artifact
exists" genuinely differ, so verify the artifact and not the automation.

CI (`.github/workflows/ci.yml`) runs `npm run verify` and a clean consumer install on Node
18/20/22.

Publishing is a separate, explicitly approved step. `.github/workflows/publish.yml` runs on
a `v*` tag and authenticates to npm with **OIDC trusted publishing** — there is no
`NPM_TOKEN` secret anywhere. It refuses to publish unless the tag matches
`package.json` and the tagged commit is an ancestor of `main`. GitHub Packages reuses the
ephemeral `GITHUB_TOKEN`.

Trusted publishing needs npm CLI 11.5.1+ and Node 22.14+, so the workflow installs
`npm@11` explicitly rather than trusting the runner image. It also omits `registry-url`
on `setup-node`: that input writes an `.npmrc` with `_authToken=${NODE_AUTH_TOKEN}`, which
is empty in this workflow and can shadow the OIDC exchange. A preflight step checks
`ACTIONS_ID_TOKEN_REQUEST_URL` so a permissions mistake fails in seconds, not after the
full verify run.

`publishConfig.access` is `public` because scoped packages default to _restricted_. Without
it both CI and a local `npm publish` would publish a private package. `provenance` is
deliberately not in `publishConfig`: that would apply to local publishes too, where
provenance signing fails outside an OIDC environment. CI gets provenance automatically.

### Publishing locally

Local publishing still works and needs no config change. It requires a maintainer's own
npm login with 2FA:

```bash
npm login          # interactive, 2FA
npm publish        # uses publishConfig.access: public
```

Trusted publishing is additive, not exclusive: it removes the need for a token _in CI_.
It does not block an authorised human from publishing locally. Whichever path runs second
will be rejected by the registry as an already-published version, so pick one per release.

### One-time maintainer setup for OIDC

The trusted-publisher link on npm must be created interactively by a maintainer with 2FA.
Granular tokens that bypass 2FA are rejected with E403 for this action, so it cannot be
scripted or done by an agent. Configure once:

```bash
npm trust github @munachi-me/numiq --file publish.yml --repo munachi-me/numiq --allow-publish
```

Never publish without the developer's approval.

## Git write access in the agent sandbox

The sandbox credentials are **read-only** for this repository, even though
`GET /repos/munachi-me/numiq` reports `permissions.push: true` (that field reflects the
human account, not the installation token in use).

- `GITHUB_TOKEN` authenticates and can read refs and contents, but `git push` fails with
  `403`, and `POST /git/refs` returns `Resource not accessible by integration`
  (`x-accepted-github-permissions: metadata=read`).
- `OH_GIT_CREDENTIAL_ACCESS_TOKEN_GITHUB` is a JWT that git rejects outright.

So: commit locally, then hand off. Do not retry push variants — the failure is
authorisation, not transport. The remote URL holds no credentials, so no cleanup is needed
after a failed attempt.

## Audit findings: chunked reading and data spaces (2.0.0 prep)

Bugs found by comparing implementations against each other and against ground truth,
rather than by reading code. All fixed with regression tests that fail without the fix.

**`chunkDelimited` vs `parseDelimited`.** The chunked reader tokenizes the whole text, then
rebuilds each chunk as header-then-rows so `parseDelimited` does the actual parsing. That
keeps casting and type inference in one place, but it means every option has to be
translated by hand, and three were translated wrongly:

- Blank records must be dropped *before* `skipRows`, exactly as `parseDelimited` does.
  Otherwise a leading blank line becomes the header.
- `header: false` needs a synthetic header (`column_1`… or the caller's `columns`). Passing
  `columns` through to a chunk that already claims `header: true` throws.
- `collectChunks` must fall back to a whole-file parse when no chunk is produced, or a
  header-only file loses its columns.

Fuzzing `parseDelimited` against `collectChunks` and concatenated chunks over random
ragged/blank/headerless input is the cheapest way to catch this class of bug; 400 cases now
agree on columns, rows, and rejection messages.

**`ChunkProgress.lastRecord`** is documented as a zero-based index and must be
`start + slice.length - 1`. `reduceChunks` must forward the progress the generator emitted,
not recompute it.

**`findRelationship` with an explicit name** must verify the relationship connects the two
datasets asked about. Accepting any name and using its columns silently joins on the wrong
keys whenever both datasets share column names — plausible rows, no error.

**`pairedValues` truncates to the shorter array.** Deliberate (`correlationMatrix` has
ragged columns), documented, not changed. Check `n` when inputs come from different sources.

## Release state

`main` is level with `origin/main` at the `v2.0.3` commit. `v1.2.0`, `v1.3.0`, `v1.4.0`,
`v2.0.0`, `v2.0.1`, `v2.0.2` and `v2.0.3` are tagged, released on GitHub, and published to npm
**and** GitHub Packages; registry `latest` is `2.0.3`.

2.0.3 shipped from CI: pushing the tag ran Publish, which published to both registries with
signed provenance, and the GitHub release was created from the CHANGELOG entry. `npm view`
still reported `2.0.2` for several minutes afterwards and `npm install` failed with `ETARGET`
until the CDN caught up, so judge a release by the authenticated packument and a real install,
not by the first `npm view`.

The sandbox `GITHUB_TOKEN` cannot push: it is a read-only GitHub App installation token despite
`GET /repos/...` reporting `push: true`, and it fails with `403 Resource not accessible by
integration`. Pushing needs a user PAT supplied per session; pass it inline to git and never
write it to `.npmrc`, `.gitconfig`, or a tracked file:

```
git -c credential.helper= push https://<PAT>@github.com/munachi-me/numiq.git main
git -c credential.helper= push https://<PAT>@github.com/munachi-me/numiq.git v2.0.3
```

Publishing 2.0.1 locally made the tag-triggered Publish workflow fail at its npm step with
`You cannot publish over the previously published versions: 2.0.1`. That was the registry's
duplicate check, not a defect, but the workflow treated it as a failure and so skipped its
GitHub Packages step, which is why that registry had to be published to by hand.

Since 2.0.2 the npm step accepts that duplicate check on a tag push, so a local publish
followed by a tag no longer marks the run red or strands GitHub Packages. It only accepts it
when the message names the exact `package.json` version, so a mismatch still fails. Publishing
locally and letting the tag run is now safe, though publishing only via CI is still simpler.

GitHub Packages publishes with the same tarball and needs a user PAT in a temp userconfig:
`@munachi-me:registry=https://npm.pkg.github.com/` plus
`//npm.pkg.github.com/:_authToken=...`. The sandbox `GITHUB_TOKEN` authenticates (`npm whoami`
works) but the registry scope may reject an upload; a classic PAT with `write:packages` works.
Verify it with `npm view @munachi-me/numiq version --registry=https://npm.pkg.github.com/`.

The `GITHUB_TOKEN` in the sandbox is a **read-only GitHub App installation token** despite
`GET /repos/...` reporting `permissions.push: true` (that field describes the human account).
Writes fail with `403 Resource not accessible by integration`, and the credential helper
returns no password. Pushing needs a real user PAT, supplied per session — never write it to
`.npmrc`, `.gitconfig`, or a tracked file.

npm publishing needs a userconfig outside the repo:
`npm publish --userconfig=/tmp/npmrc.publish` where that file holds
`//registry.npmjs.org/:_authToken=...` and is mode 600. The first `npm publish` of a new
version may be accepted while the public packument still lags; confirm with an authenticated
`GET /@munachi-me%2Fnumiq` (it lists the new version before the CDN does), then verify with a
real install rather than trusting a tarball HEAD request, which 404s during propagation.
