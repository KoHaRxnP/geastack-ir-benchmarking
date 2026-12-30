import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "scripts", "benchmark.mjs");

async function makeFixture() {
  const temporary = await mkdtemp(join(tmpdir(), "geastack-ir-benchmark-"));
  const source = join(temporary, "examples");
  const app = join(source, "apps", "fixture");
  await mkdir(join(source, ".git"), { recursive: true });
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "package.json"), JSON.stringify({
    name: "fixture",
    scripts: { build: "gea build --target web" },
    dependencies: { "@geajs/vite-plugin": "1.5.0" },
    gea: { id: "fixture", runtime: "gea", entry: "index.tsx" },
  }, null, 2));
  await writeFile(join(app, "vite.config.ts"), "import { geaPlugin } from '@geajs/vite-plugin';\nexport default { plugins: [geaPlugin()] };\n");
  await writeFile(join(app, "index.tsx"), "export const value = 1;\n");
  await writeFile(join(app, "fake-vite.mjs"), `import { watch } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
const source = resolve("index.tsx");
const output = process.env.GEA_IR_OUT;
let sequence = 0;
async function build() {
  await mkdir(dirname(output), { recursive: true });
  const input = await readFile(source, "utf8");
  await writeFile(output, JSON.stringify({
    schema: "gea-ir", version: 1,
    modules: [{ id: "fixture", source: input, sequence: ++sequence }],
    components: [], stores: []
  }));
}
await build();
if (process.argv[2] === "watch") {
  watch(source, () => { build().catch(error => { console.error(error); process.exitCode = 1; }); });
  setInterval(() => {}, 1000);
}
`);
  await writeFile(join(app, "fake-vite-fail.mjs"), `console.error("error during build: synthetic initial build failure");
setInterval(() => {}, 1000);
`);
  const config = join(temporary, "benchmark.config.json");
  await writeFile(config, JSON.stringify({
    source: { directory: source },
    projects: [{
      id: "fixture",
      directory: app,
      buildCommand: "node fake-vite.mjs build",
      watchCommand: "node fake-vite.mjs watch",
      irFile: ".gea-benchmark/gea-ir.json",
      changeFile: "index.tsx",
      mutation: { from: "value = 1", to: "value = 2" }
    }],
    runs: 2,
    warmupRuns: 1,
    watchRuns: 2,
    watchWarmupRuns: 1,
    watchWarmupMs: 100,
    watchTimeoutMs: 10000,
    settleMs: 100
  }, null, 2));
  return { temporary, source, app, config };
}

function runCli(mode, config, output) {
  execFileSync(process.execPath, [CLI, mode, "--config", config, "--output", output], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
}

test("scan identifies Gea CLI-managed Vite IR projects", async t => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.temporary, { recursive: true, force: true }));
  const result = execFileSync(process.execPath, [CLI, "scan", "--config", fixture.config], {
    cwd: ROOT, encoding: "utf8", timeout: 30000,
  });
  assert.match(result, /geastack-gea-cli-vite-ir/);
  assert.match(result, /"supportsGeaIrOutEnv": true/);
});

test("build and watch modes produce and measure a valid IR artifact", async t => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.temporary, { recursive: true, force: true }));
  const buildOutput = join(fixture.temporary, "build.json");
  const watchOutput = join(fixture.temporary, "watch.json");
  runCli("build", fixture.config, buildOutput);
  const build = JSON.parse(await readFile(buildOutput, "utf8"));
  assert.equal(build.results[0].status, "ok");
  assert.equal(build.schemaVersion, 3);
  assert.equal(build.results[0].build.warmupSamples.length, 1);
  assert.equal(build.results[0].build.samples.length, 2);
  assert.equal(build.results[0].build.statistics.count, 2);
  assert.equal(build.results[0].build.statistics.minMs <= build.results[0].build.statistics.maxMs, true);
  assert.equal(build.results[0].build.samples[0].ir.schema, "gea-ir");
  assert.equal(build.results[0].build.samples[0].ir.validJson, true);
  assert.equal(build.results[0].build.samples[0].ir.validGeaIr, true);

  runCli("watch", fixture.config, watchOutput);
  const watch = JSON.parse(await readFile(watchOutput, "utf8"));
  assert.equal(watch.schemaVersion, 3);
  assert.equal(watch.results[0].watch.warmupSamples.length, 1);
  assert.equal(watch.results[0].watch.samples.length, 2);
  assert.equal(watch.results[0].watch.statistics.count, 2);
  assert.equal(watch.results[0].watch.samples[0].status, "updated-and-changed");
  assert.ok(watch.results[0].watch.samples[0].updateLatencyMs >= 0);
  assert.equal(watch.results[0].watch.samples[0].irContentChanged, true);
  assert.equal(typeof watch.environment.logicalCpuCount, "number");
  assert.equal(typeof watch.environment.totalMemoryBytes, "number");
  assert.equal(typeof watch.environment.platform, "string");
  assert.notEqual(
    watch.results[0].watch.samples[0].initialIr.sha256,
    watch.results[0].watch.samples[0].ir.sha256
  );
  assert.equal(await readFile(join(fixture.app, "index.tsx"), "utf8"), "export const value = 1;\n");
});


test("watch mode detects an initial build error without waiting for the timeout", async t => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.temporary, { recursive: true, force: true }));
  const config = JSON.parse(await readFile(fixture.config, "utf8"));
  config.projects[0].watchCommand = "node fake-vite-fail.mjs";
  config.watchTimeoutMs = 10000;
  await writeFile(fixture.config, JSON.stringify(config, null, 2));

  const output = join(fixture.temporary, "watch-failure.json");
  const startedAt = performance.now();
  runCli("watch", fixture.config, output);
  const elapsedMs = performance.now() - startedAt;
  const report = JSON.parse(await readFile(output, "utf8"));
  const sample = report.results[0].watch.samples[0];

  assert.ok(elapsedMs < 3000, `expected early failure detection, took ${elapsedMs}ms`);
  assert.equal(report.results[0].status, "incomplete");
  assert.equal(sample.status, "initial-build-failed");
  assert.equal(sample.initialBuildReady, false);
  assert.equal(sample.initialBuildStatus, "initial-build-failed");
  assert.match(sample.initialBuildError, /error during build: synthetic initial build failure/);
  assert.equal(await readFile(join(fixture.app, "index.tsx"), "utf8"), "export const value = 1;\n");
});
