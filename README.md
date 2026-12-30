# GeaStack IR Benchmarking

A small, dependency-free Node.js harness for measuring GeaStack IR generation
and rebuild latency against real projects.

It is deliberately separate from Editor Tools: this repository measures the
build/IR pipeline and produces reproducible JSON results. It does not implement
an LSP or attempt to infer compiler semantics.

## Current status

The harness supports:

- discovering example apps and identifying their declared GeaStack/GeaJS build
  tooling;
- measuring clean build command duration;
- measuring file-change-to-IR-update latency in a configured watch process;
- recording IR size, timestamps, process exit status, and per-run results;
- exporting machine-readable JSON.

**Important:** the current `geastack/examples` repository includes applications
whose Vite configuration imports `@geajs/vite-plugin`. That is the GeaJS Vite
plugin, not evidence that the app is generating GeaStack IR through
`@geastack/geatsc-plugin-gea`. The scanner reports this distinction and does
not silently treat a successful app build as a successful GeaStack IR build.
Only projects with a verified IR output file and an explicitly configured
watch command should be used for IR latency conclusions.

## Requirements

- Node.js 20+
- Git
- npm (for the upstream examples workspace)
- The dependencies and toolchain required by each example

No third-party dependency is required by this benchmark harness.

## Quick start

Clone this repository, then:

```sh
npm run scan
```

The first run clones `https://github.com/geastack/examples.git` into
`.cache/examples` unless that directory already exists. It scans
`apps/*/package.json` and reports the app manifest, build tooling, and whether
a GeaStack IR output is explicitly discoverable.

Install the upstream examples workspace when needed:

```sh
node scripts/benchmark.mjs install --config benchmark.config.example.json
```

Copy `benchmark.config.example.json` to `benchmark.config.json`. The projects
array is intentionally empty: populate it only after the scan and source
inspection identify a real GeaStack IR-producing project. Then add verified
build/watch commands and the exact IR output path:

```sh
node scripts/benchmark.mjs build --config benchmark.config.json
node scripts/benchmark.mjs watch --config benchmark.config.json
```

Results are written to `results/<mode>-<timestamp>.json` by default. Use
`--output <path>` to choose another path.

## Configuration

Each project entry supports:

| Field | Required | Description |
| --- | --- | --- |
| `id` | yes | Stable label in result files |
| `directory` | yes | Project directory, relative to this repository or absolute |
| `buildCommand` | build | Command used for a clean build |
| `watchCommand` | watch | Long-running command that rebuilds IR on source changes |
| `irFile` | yes | IR output path relative to the project directory |
| `changeFile` | watch | Existing source file to touch during the watch test |

Global settings:

- `runs`: number of clean build repetitions (default: 3);
- `watchWarmupMs`: delay after starting the watch process (default: 3000);
- `watchTimeoutMs`: maximum wait for the IR output to be rewritten (default: 30000);
- `settleMs`: quiet period after an IR rewrite (default: 500).

The watch test appends a newline to `changeFile`, waits for the configured IR
file to be rewritten, then restores the original source contents. The edit is
intentionally syntax-neutral. It measures the pipeline's response to a source
change without introducing a project-specific code transformation.

Commands are executed through the platform shell in the project directory.
Use commands that are safe to run repeatedly.

## Interpreting results

- `build.durationMs` is wall-clock command duration, not compiler CPU time.
- `watch.updateLatencyMs` measures from the source edit to the observed IR
  file rewrite.
- `ir.bytes` is the generated file size.
- `ir.sha256` allows checking whether two outputs are byte-identical.
- `watch.status = "no-update"` means the watcher did not rewrite the configured
  IR file before the timeout; it is not a numeric latency.
- The scanner's `pipeline.kind` is a heuristic. Inspect the reported config
  paths and source before treating a project as a valid GeaStack IR fixture.

For reliable comparisons, run on the same machine, Node version, dependency
lockfile, power mode, and filesystem. Keep cold-build and watch-update results
separate. Run multiple repetitions and report median and p95 rather than
comparing a single observation.

## Scope and limitations

This first version measures end-to-end command and artifact timings. It does
not yet measure CPU time, peak RSS, per-module invalidation, or incremental
work performed internally by Vite/compiler. Those require process-level
instrumentation or compiler hooks and should be added only after a verified
GeaStack IR fixture is available.
