# Building Amira

[简体中文](zh/building.md) · [日本語](ja/building.md) · [Documentation](../README.md)

Use Bun **1.4.2** in a checkout of this repository:

```sh
bun install --frozen-lockfile
bun run build                       # Current platform and architecture
bun run build --target bun-windows-x64
bun run build:all                   # All seven targets
bun run build:all --version 0.1.0-nightly.20261011 --channel next
```

The default version comes from `packages/cli/package.json`; `--version` overrides it. The default channel is `stable`; `--channel stable|next` overrides it. Bun can cross-compile all targets on one machine, downloading the matching Bun runtime when needed.

| Target | Archive |
| --- | --- |
| `bun-windows-x64` | `.zip` |
| `bun-windows-x64-baseline` | `.zip` |
| `bun-linux-x64` | `.tar.gz` |
| `bun-linux-x64-baseline` | `.tar.gz` |
| `bun-linux-arm64` | `.tar.gz` |
| `bun-darwin-x64` | `.tar.gz` |
| `bun-darwin-arm64` | `.tar.gz` |

The x64 baseline targets support older CPUs without AVX2. Output is `dist/amira-<target>/amira` (`amira.exe` on Windows), with an archive at `dist/amira-<target>.zip` or `.tar.gz`. `dist/SHA256SUMS` contains SHA-256 checksums for the archives. `dist/` is ignored by Git.

The single-file executable includes the Bun runtime, built-in assets and Worker entrypoints; users do not need Bun installed to run it. External TypeScript extensions are supported; JSX extensions are not supported in the compiled executable.

## Check a build

Run these commands on a machine matching the executable's OS and architecture:

```sh
./dist/amira-bun-linux-x64/amira --version
./dist/amira-bun-linux-x64/amira --self-check
```

On Windows, use `dist/amira-bun-windows-x64/amira.exe`. `--version` prints the version, channel and target. The hidden `--self-check` prints JSON and exits non-zero if a Worker did not send `ready` (including inline fallback), a built-in theme is unreadable, or Windows Job Objects are unavailable. It does not need provider credentials or access a live API.

## CI and nightlies

CI runs on pushes to `main` and pull requests, with Bun 1.4.2 on Ubuntu, Windows and macOS. Each runner installs the frozen lockfile, checks architecture, types and lint, then runs tests before building and smoke-testing its native executable. Tests use the repository's isolated test home; live-test opt-ins are not enabled.

Only CI uses `scripts/ci-test.ts`: it keeps the human test log and writes a JUnit report. After a test failure, it reruns only the failing test files once, with the same test-home preload and environment. If every rerun passes, CI succeeds and adds a `flaky test` warning for each originally failing test. A repeated failure, missing or invalid report, or test-runner crash still fails CI, with the existing failure annotations. Architecture, type and lint failures are never retried. Local `bun run check` is unchanged and does not retry tests.

The extensions compatibility workflow (`.github/workflows/extensions-compat.yml`) is warn-only for now: it never fails a build. On pushes to `main`, pull requests, manual runs, and a daily schedule it checks out the public `CAMB-dev/amira-extensions` repo, links each official extension to this Amira checkout with its `link-amira` script, then runs the extension's `typecheck` and `test` scripts when they exist. An extension with a `tsconfig.json` but no `typecheck` script is typechecked with this checkout's `tsc`. Extensions that need a desktop, a browser or language servers (`computer-use-uia`, `browser`, `lsp`) are typechecked only. Each result is written to the run's step summary, and a final job lists which extensions failed, so a public-API breakage (for example a changed `ViewSegment` in `@amira/api`) surfaces here instead of silently breaking a published extension.

The nightly workflow runs daily at **18:00 UTC**, or manually from GitHub Actions. It checks `main` and skips when there are no commits since the previous nightly. After all three platforms pass the same checks, one runner cross-compiles all seven targets for channel `next`. Separate native runners verify archive checksums, extract archives and smoke-test Windows x64, Linux x64 (both including baseline), and macOS ARM64 without installing Bun. macOS x64 smoke is skipped because `macos-13` was retired in December 2025; Linux ARM64 currently has no native smoke runner.

Download nightlies from [GitHub Releases](https://github.com/CAMB-dev/Amira/releases). They are prereleases tagged `v<X.Y.Z>-nightly.<YYYYMMDD>`, with a numeric suffix if that tag already exists. The base version drops any RC suffix from the CLI source version: `1.2.3-rc.1` still produces `v1.2.3-nightly.<YYYYMMDD>`, so discovery and retention use the same tag format. Notes list commits since the previous nightly. Every release includes all archives and `SHA256SUMS`; assets are uploaded to a draft before it is published, and published releases are never overwritten or edited. Only the newest **14 nightly prereleases** are retained; older nightly releases and their tags are deleted, while non-nightly releases are untouched.

## Tagged stable releases and npm

The tagged release workflow adds signed manifests and platform-specific npm packages. See [installation and release setup](install.md) for supported platforms, verification and the maintainer checklist. The nightly workflow also publishes signed manifests and advances the `next` channel to the newest nightly. Install scripts and `amira update` ship with releases; see [installation and verification](install.md) for the install commands, self-update, rollback and offline switches.

Stage all five platform packages plus the launcher after `build:all`:

```sh
bun scripts/npm-pack.ts
cd dist/npm/amira
npm pack --dry-run --ignore-scripts
```

For a local packaging smoke test, build the matching npm target (use `bun-windows-x64-baseline` or `bun-linux-x64-baseline` on x64), then pass that target to `bun scripts/npm-pack.ts --target <target>`. Staging reads the version, channel and targets from `dist/build.json`, so stale binaries from earlier builds cannot silently be included. The generated packages include LICENSE and the required NOTICE attribution. Staging replaces only the generated `dist/npm/` subtree; it does not publish anything.
