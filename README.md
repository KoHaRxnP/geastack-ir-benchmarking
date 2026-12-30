# GeaStack IR Benchmarking

A dependency-free Node.js harness for measuring GeaStack example IR generation
and source-change-to-IR-update latency.

The harness uses the real Vite configurations in `geastack/examples`. The
examples' app build scripts invoke `gea build --target web`; their Vite
configuration imports `@geajs/vite-plugin`, which exposes the IR output
through the `GEA_IR_OUT` environment variable. The plugin writes the
`gea-ir.json` artifact during Vite's `generateBundle` phase. Vite's
`build --watch` mode therefore exercises the same IR-generation hook on
subsequent source changes.

This is not an LSP benchmark and does not claim to measure compiler-internal
incremental analysis. It measures the end-to-end Vite/IR artifact pipeline.

## Requirements

- Node.js 20.19+
- Git
- npm

The harness itself has no third-party dependencies.

## Quick start

```sh
npm install
npm run scan
npm run build
npm run watch
```

The first command installs the harness dependencies (none are required). The
first benchmark run clones `geastack/examples` into `.cache/examples` and
runs `npm ci` in that workspace. The example configuration already includes
four real apps:

- `counter-jsx`: small JSX component / state example
- `watch`: larger app with shared components and stores
- `virtual-list`: list-rendering workload
- `analog-clock`: compact UI workload

Each app uses its own checked-in Vite config and `@geajs/vite-plugin`.
`GEA_IR_OUT` is set by the harness to a dedicated file under
`.gea-benchmark/gea-ir.json`, keeping the IR artifact separate from the
normal `dist` output.

To customize the run, copy `benchmark.config.example.json` to
`benchmark.config.json`. Do not commit machine-specific output paths or
benchmark results unless you intend to publish them.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run scan` | Clone/update is not automatic; scan the checked-out examples tree and classify app build pipelines |
| `npm run build` | Run clean Vite builds and record build time plus IR metadata |
| `npm run watch` | Start Vite build-watch, apply a configured semantic source mutation, and measure IR rewrite latency plus IR-content change |
| `npm run install:examples` | Install the examples workspace with `npm ci` |

Override the config, warm-up count, or measured repetition count:

```sh
node scripts/benchmark.mjs build --config benchmark.config.json --warmup-runs 2 --runs 30
node scripts/benchmark.mjs watch --config benchmark.config.json --warmup-runs 2 --runs 30
```

Warm-up runs execute before measured runs and are stored separately; they are
never included in latency statistics. The defaults are two warm-ups and 30
measured runs for both modes. Increase the run count when measurements are
noisy, and keep machine load and power settings consistent.

## Configuration

Each project entry supports:

| Field | Required | Description |
| --- | --- | --- |
| `id` | yes | Stable result identifier |
| `directory` | yes | Project directory, relative to the benchmark repository or absolute |
| `buildCommand` | build | Reproducible one-shot build command |
| `watchCommand` | watch | Long-running watcher command; it must create the IR once on startup |
| `irFile` | yes | IR artifact path relative to the project directory |
| `irEnvVariable` | no | Environment variable receiving the absolute IR output path; defaults to `GEA_IR_OUT` |
| `changeFile` | watch | Existing source file to mutate during the watch test |
| `mutation.from` | watch | Exact source text that must occur exactly once |
| `mutation.to` | watch | Replacement text; must differ from `mutation.from` |
| `env` | no | Additional environment variables for build/watch commands |

Global settings:

- `runs`: measured clean build repetitions (default: 30);
- `warmupRuns`: clean build warm-up repetitions, excluded from statistics (default: 2);
- `watchRuns`: measured watcher repetitions (default: 30);
- `watchWarmupRuns`: watcher warm-up repetitions, excluded from statistics (default: 2);
- `watchWarmupMs`: quiet period after the watcher's initial IR output (default: 1000);
- `watchTimeoutMs`: timeout for initial IR generation and each update (default: 60000);
- `settleMs`: quiet period after the IR artifact's timestamp changes (default: 500).

The watch test deletes only the dedicated benchmark IR artifact, starts the
watch process, waits for its initial build, then replaces the configured
`mutation.from` text with `mutation.to`. The source text must occur exactly
once; otherwise the sample fails rather than silently measuring the wrong edit.
The original source is restored in a `finally` block and the entire process
tree is terminated (`taskkill /T /F` on Windows).

A watch sample counts as successful only when the IR artifact is rewritten
and its SHA-256 differs from the initial artifact (`updated-and-changed`).
A timestamp update with identical IR bytes is recorded separately as
`updated-but-identical` and does not count as a successful semantic update.
The report captures the post-mutation IR before restoring the original source,
and records the mutation and before/after IR hashes for auditability.

## Results

Reports are written to `results/<mode>-<timestamp>.json` by default.
`--output <path>` overrides the destination.

Build results include:

- warm-up and measured samples in separate arrays;
- successful measured-run count and failure count;
- min, median, p90, p95, and max wall-clock duration;
- process exit status and stderr tail;
- IR file existence, byte size, modification time, SHA-256;
- JSON validity, schema/version, and available module/component/store counts.

Watch results include:

- per-run initial build status and diagnostic output;
- semantic source-edit-to-IR-rewrite latency;
- whether the IR SHA-256 changed after the edit;
- warm-up and measured samples in separate arrays;
- successful measured-run count and failure count;
- min, median, p90, p95, and max latency for updates that also changed IR content;

Both report types include environment metadata: OS/platform release, architecture,
Node.js and npm versions, CPU model and logical core count, total memory, and
declared/lockfile-resolved versions of GeaStack/GeaJS dependencies found in
configured example manifests. Package versions are best-effort and may be null
when a package is not represented in the examples workspace lockfile.

Percentiles use the nearest-rank method: sort successful measured samples and
select the value at rank `ceil(p × n)` (one-based). Warm-up runs, failed
commands, invalid IR artifacts, and unsuccessful watch updates are excluded
from latency statistics. Failure counts remain visible separately.
- watcher exit status and captured output.

A run is marked successful only when the command exits successfully and the IR
artifact exists and matches the `gea-ir` schema/version contract. A failed
initial build is reported immediately as `initial-build-failed` when
Vite/compiler error output or an early process exit is detected. If no failure
signal or IR artifact appears before the configured deadline, the sample is
reported as `initial-build-timeout`. A missing post-edit update is reported as
`no-update`, not as a zero or fabricated latency.

## Interpreting results

- `build.durationMs` is end-to-end command wall time, not compiler CPU time.
- Statistics use measured runs only; warm-up samples are retained for inspection but excluded.
- p90/p95 are nearest-rank estimates and should not be over-interpreted with very small sample counts.
- `watch.updateLatencyMs` begins immediately before the source edit and ends
  when the IR file's high-resolution modification timestamp changes.
- `ir.sha256` helps distinguish byte-identical output from changed output.
- Build and watch results should be compared separately.
- Use the same machine, Node version, lockfile, power mode, and filesystem for
  meaningful comparisons.

This harness does not currently report per-process CPU time, peak RSS,
per-module invalidation sets, or compiler-internal work. Those require process
tree instrumentation or compiler hooks and must not be inferred from wall time.

## Troubleshooting

- If cloning fails, check Git/network access and remove a partially created
  `.cache/examples` directory before retrying.
- If `npm ci` fails, run it manually in `.cache/examples` to inspect the
  package-manager diagnostics.
- If a project produces no IR, verify that its Vite config loads
  `@geajs/vite-plugin` and that `GEA_IR_OUT` is present in the command
  environment.
- If watch reports `initial-build-failed`, inspect `initialBuildError` and
  the captured Vite output; the source mutation is not attempted.
- If watch reports `initial-build-timeout`, verify that the watcher emits a
  valid initial IR artifact and that its output contains recognizable Vite
  build diagnostics when compilation fails.
- If watch reports `no-update`, inspect the captured Vite output and confirm
  that the selected `changeFile` belongs to the app's dependency graph.

## License

MIT
