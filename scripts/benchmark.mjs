#!/usr/bin/env node

import { spawn } from "node:child_process";
import os from "node:os";
import {
  access, mkdir, readFile, readdir, rm, stat, writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONFIG = resolve(ROOT, "benchmark.config.example.json");
const DEFAULT_REPOSITORY = "https://github.com/geastack/examples.git";

function parseArgs(argv) {
  const [mode = "scan", ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = rest[i + 1];
    if (!value || value.startsWith("--")) options[key] = true;
    else { options[key] = value; i += 1; }
  }
  return { mode, options };
}

function runCommand(command, cwd, { env = process.env, capture = true } = {}) {
  return new Promise((resolvePromise, reject) => {
    const startedAt = performance.now();
    const child = spawn(command, {
      cwd, shell: true, windowsHide: true,
      detached: process.platform !== "win32",
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      env,
    });
    let stdout = "";
    let stderr = "";
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
    }
    child.once("error", reject);
    child.once("close", (code, signal) => resolvePromise({
      code, signal, durationMs: performance.now() - startedAt, stdout, stderr,
    }));
  });
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function ensureExamples(directory, repository) {
  if (await exists(join(directory, ".git"))) return;
  if (await exists(directory)) {
    throw new Error(`Source directory exists but is not a Git checkout: ${directory}`);
  }
  await mkdir(dirname(directory), { recursive: true });
  console.log(`Cloning ${repository} into ${directory}`);
  const result = await runCommand(`git clone --depth 1 "${repository}" "${directory}"`, ROOT);
  if (result.code !== 0) throw new Error(`git clone failed:\n${result.stderr || result.stdout}`);
}

async function discoverProjects(sourceDirectory) {
  const appsDirectory = join(sourceDirectory, "apps");
  const entries = await readdir(appsDirectory, { withFileTypes: true });
  const directories = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(appsDirectory, entry.name);
    if (await exists(join(candidate, "package.json"))) directories.push(candidate);
    try {
      for (const child of await readdir(candidate, { withFileTypes: true })) {
        if (!child.isDirectory()) continue;
        const nested = join(candidate, child.name);
        if (await exists(join(nested, "package.json"))) directories.push(nested);
      }
    } catch { /* unreadable app directory */ }
  }

  const projects = [];
  for (const directory of [...new Set(directories)].sort()) {
    const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    const configNames = [
      "vite.config.ts", "vite.config.mts", "vite.config.mjs",
      "vite.config.js", "vite.config.cjs",
    ];
    const viteConfigs = [];
    for (const name of configNames) {
      const path = join(directory, name);
      if (await exists(path)) viteConfigs.push({ path: name, content: await readFile(path, "utf8") });
    }
    const configText = viteConfigs.map(item => item.content).join("\n");
    const deps = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ];
    const hasGeaBuildScript = Object.values(manifest.scripts ?? {}).some(script => /\bgea\s+build\b/.test(script));
    const hasGeaRuntime = manifest.gea?.runtime === "gea";
    const importsGeajsVite = /@geajs\/vite-plugin/.test(configText);
    const supportsGeaIrOutEnv = deps.includes("@geajs/vite-plugin") && importsGeajsVite;
    let pipelineKind = "unknown";
    if (hasGeaRuntime && hasGeaBuildScript && supportsGeaIrOutEnv) pipelineKind = "geastack-gea-cli-vite-ir";
    else if (deps.includes("@geastack/geatsc-plugin-gea") || /@geastack\/geatsc-plugin-gea/.test(configText)) pipelineKind = "geastack-geatsc-plugin";
    else if (supportsGeaIrOutEnv) pipelineKind = "geajs-vite-plugin";
    projects.push({
      id: manifest.gea?.id ?? manifest.name ?? directory.split(/[\\/]/).at(-1),
      name: manifest.gea?.name ?? manifest.name ?? null,
      relativeDirectory: directory.slice(sourceDirectory.length + 1).replaceAll("\\", "/"),
      entry: manifest.gea?.entry ?? null,
      runtime: manifest.gea?.runtime ?? null,
      scripts: manifest.scripts ?? {},
      dependencies: deps,
      viteConfigs: viteConfigs.map(item => item.path),
      pipeline: {
        kind: pipelineKind,
        hasGeaRuntime,
        hasGeaBuildScript,
        supportsGeaIrOutEnv,
        irEnabledInViteConfig: /\bir\s*:\s*\{[^}]*\benabled\s*:\s*true/s.test(configText),
        irOutput: configText.match(/\boutFile\s*:\s*["'`]([^"'`]+)["'`]/)?.[1] ?? null,
      },
    });
  }
  return projects;
}

async function sha256File(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function readIrSummary(path) {
  try {
    const ir = JSON.parse(await readFile(path, "utf8"));
    return {
      validJson: true,
      validGeaIr: ir.schema === "gea-ir" && ir.version === 1 &&
        Array.isArray(ir.modules) && Array.isArray(ir.components) && Array.isArray(ir.stores),
      schema: ir.schema ?? null,
      version: ir.version ?? null,
      moduleCount: Array.isArray(ir.modules) ? ir.modules.length : null,
      componentCount: Array.isArray(ir.components) ? ir.components.length : null,
      storeCount: Array.isArray(ir.stores) ? ir.stores.length : null,
    };
  } catch (error) {
    return { validJson: false, parseError: String(error) };
  }
}

async function getArtifact(projectDirectory, relativePath) {
  const path = resolve(projectDirectory, relativePath);
  if (!await exists(path)) return { exists: false, path: relativePath };
  const [metadata, sha256, summary] = await Promise.all([
    stat(path), sha256File(path), readIrSummary(path),
  ]);
  return {
    exists: true, path: relativePath, bytes: metadata.size,
    mtimeMs: metadata.mtimeMs, sha256, ...summary,
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}

function summarize(values) {
  if (!values.length) {
    return { count: 0, minMs: null, medianMs: null, p90Ms: null, p95Ms: null, maxMs: null };
  }
  return {
    count: values.length,
    minMs: Math.min(...values),
    medianMs: median(values),
    p90Ms: percentile(values, 0.90),
    p95Ms: percentile(values, 0.95),
    maxMs: Math.max(...values),
  };
}

async function collectEnvironment(sourceDirectory, projects) {
  const npmResult = await runCommand("npm --version", ROOT);
  const lockPath = join(sourceDirectory, "package-lock.json");
  let lockPackages = {};
  try {
    const lock = JSON.parse(await readFile(lockPath, "utf8"));
    lockPackages = lock.packages ?? {};
  } catch { /* lockfile metadata is optional */ }

  const geaPackages = {};
  for (const project of projects) {
    const manifestPath = join(projectDirectory(project), "package.json");
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      const declared = {
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
      };
      for (const [name, version] of Object.entries(declared)) {
        if (!name.startsWith("@geastack/") && !name.startsWith("@geajs/")) continue;
        const lockEntry = lockPackages[`node_modules/${name}`];
        geaPackages[name] = {
          declared: version,
          installed: lockEntry?.version ?? null,
        };
      }
    } catch { /* missing project manifests are represented by an empty package map */ }
  }

  const cpuList = os.cpus();
  return {
    platform: process.platform,
    platformRelease: os.release(),
    arch: process.arch,
    node: process.version,
    npm: npmResult.code === 0 ? npmResult.stdout.trim() : null,
    cpuModel: cpuList[0]?.model ?? null,
    logicalCpuCount: cpuList.length,
    totalMemoryBytes: os.totalmem(),
    geaPackages,
  };
}

async function loadConfig(path) {
  if (!await exists(path)) {
    throw new Error(`Missing config: ${path}. Copy benchmark.config.example.json to benchmark.config.json.`);
  }
  return JSON.parse(await readFile(path, "utf8"));
}

async function installSource(config, { install = false } = {}) {
  const directory = resolve(ROOT, config.source?.directory ?? ".cache/examples");
  await ensureExamples(directory, config.source?.repository ?? DEFAULT_REPOSITORY);
  const command = config.source?.installCommand;
  if (install && command && !await exists(join(directory, "node_modules"))) {
    console.log(`Installing source workspace: ${command}`);
    const result = await runCommand(command, directory);
    if (result.code !== 0) throw new Error(`Install failed:\n${result.stderr || result.stdout}`);
  }
  return directory;
}

function projectDirectory(project) {
  return isAbsolute(project.directory) ? project.directory : resolve(ROOT, project.directory);
}

function projectEnv(project, directory) {
  const env = { ...process.env, ...(project.env ?? {}) };
  const key = project.irEnvVariable === null ? null : (project.irEnvVariable ?? "GEA_IR_OUT");
  if (key) env[key] = resolve(directory, project.irFile);
  return env;
}

async function writeReport(report, outputOption) {
  const filename = `${report.mode}-${new Date().toISOString().replaceAll(":", "-")}.json`;
  const path = resolve(ROOT, outputOption ?? join("results", filename));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nWrote ${path}`);
  console.log(JSON.stringify(report.results ?? report, null, 2));
  return report;
}

async function runBuild(config, options) {
  const sourceDirectory = await installSource(config, { install: true });
  const projects = config.projects ?? [];
  if (!projects.length) throw new Error("No projects configured.");
  const runs = Number(options.runs ?? config.runs ?? 30);
  const warmupRuns = Number(options["warmup-runs"] ?? config.warmupRuns ?? 2);
  if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(warmupRuns) || warmupRuns < 0) {
    throw new Error("runs must be a positive integer and warmupRuns must be a non-negative integer.");
  }
  const results = [];
  for (const project of projects) {
    const directory = projectDirectory(project);
    if (!await exists(directory)) {
      results.push({ id: project.id, status: "skipped", reason: `Directory not found: ${directory}` });
      continue;
    }
    if (!project.buildCommand || !project.irFile) {
      results.push({ id: project.id, status: "skipped", reason: "buildCommand and irFile are required" });
      continue;
    }
    const samples = [];
    const warmupSamples = [];
    for (const [phase, count, target] of [
      ["warmup", warmupRuns, warmupSamples],
      ["measured", runs, samples],
    ]) {
      for (let run = 1; run <= count; run += 1) {
        console.log(`[${project.id}] build ${phase} ${run}/${count}: ${project.buildCommand}`);
        const result = await runCommand(project.buildCommand, directory, { env: projectEnv(project, directory) });
        const ir = await getArtifact(directory, project.irFile);
        target.push({
          run, exitCode: result.code, signal: result.signal,
          durationMs: result.durationMs, ir,
          stderrTail: result.stderr.slice(-4000),
        });
      }
    }
    const validSamples = samples.filter(sample =>
      sample.exitCode === 0 && sample.ir.exists && sample.ir.validGeaIr
    );
    const durations = validSamples.map(sample => sample.durationMs);
    results.push({
      id: project.id,
      status: validSamples.length === runs ? "ok" : "failed",
      build: {
        command: project.buildCommand, warmupSamples, samples,
        warmupRuns, requestedRuns: runs,
        successfulRuns: validSamples.length,
        failedRuns: runs - validSamples.length,
        statistics: summarize(durations),
        allRunsProducedValidIr: validSamples.length === runs,
      },
    });
  }
  const environment = await collectEnvironment(sourceDirectory, projects);
  return writeReport({
    schemaVersion: 3, mode: "build", generatedAt: new Date().toISOString(),
    environment, sourceDirectory, results,
  }, options.output);
}

function waitForClose(child, timeoutMs = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolvePromise => {
    const timer = setTimeout(resolvePromise, timeoutMs);
    child.once("close", () => { clearTimeout(timer); resolvePromise(); });
  });
}

async function terminateProcessTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    await new Promise(resolvePromise => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore",
      });
      killer.once("error", resolvePromise);
      killer.once("close", resolvePromise);
    });
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    await waitForClose(child, 2000);
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }
  }
  await waitForClose(child, 2000);
}

function findInitialBuildFailure(output) {
  const patterns = [
    /error during build:/i,
    /\bbuild failed\b/i,
    /\brolluperror\b/i,
    /\bidentifier .+ has already been declared\b/i,
  ];
  for (const pattern of patterns) {
    const match = output.match(pattern);
    if (match) {
      const line = output.slice(0, match.index).split(/\r?\n/).length;
      return output.split(/\r?\n/)[line - 1]?.trim() || match[0];
    }
  }
  return null;
}

async function waitForInitialBuild(path, timeoutMs, getOutput, getSpawnError, getExitCode) {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    const spawnError = getSpawnError();
    const failure = findInitialBuildFailure(getOutput());
    if (spawnError || failure) {
      return {
        ready: false,
        status: "initial-build-failed",
        error: spawnError ?? failure,
      };
    }
    const exitCode = getExitCode();
    if (exitCode !== null) {
      return {
        ready: false,
        status: "initial-build-failed",
        error: `Watch process exited before producing the initial IR (exit code: ${exitCode}).`,
      };
    }
    if (await exists(path)) return { ready: true, status: "ready", error: null };
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  return {
    ready: false,
    status: "initial-build-timeout",
    error: `Initial IR build timed out after ${timeoutMs}ms.`,
  };
}

async function waitForArtifactChange(path, beforeMtimeNs, timeoutMs, settleMs, startedAt) {
  let lastMtimeNs = beforeMtimeNs;
  let lastChangeAt = null;
  while (performance.now() - startedAt < timeoutMs) {
    if (await exists(path)) {
      const current = await stat(path, { bigint: true });
      if (current.mtimeNs > beforeMtimeNs && current.mtimeNs !== lastMtimeNs) {
        lastMtimeNs = current.mtimeNs;
        lastChangeAt = performance.now();
      }
      if (lastChangeAt !== null && performance.now() - lastChangeAt >= settleMs) {
        return { updated: true, latencyMs: lastChangeAt - startedAt };
      }
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  return { updated: false, latencyMs: null };
}

async function runWatch(config, options) {
  const sourceDirectory = await installSource(config, { install: true });
  const projects = config.projects ?? [];
  if (!projects.length) throw new Error("No projects configured.");
  const runs = Number(options.runs ?? config.watchRuns ?? 30);
  const warmupRuns = Number(options["warmup-runs"] ?? config.watchWarmupRuns ?? 2);
  if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(warmupRuns) || warmupRuns < 0) {
    throw new Error("runs must be a positive integer and warmupRuns must be a non-negative integer.");
  }
  const timeoutMs = Number(options.timeout ?? config.watchTimeoutMs ?? 60000);
  const settleMs = Number(config.settleMs ?? 500);
  const warmupMs = Number(options.warmup ?? config.watchWarmupMs ?? 1000);
  const results = [];

  for (const project of projects) {
    const directory = projectDirectory(project);
    if (!await exists(directory)) {
      results.push({ id: project.id, status: "skipped", reason: `Directory not found: ${directory}` });
      continue;
    }
    if (!project.watchCommand || !project.irFile || !project.changeFile) {
      results.push({ id: project.id, status: "skipped", reason: "watchCommand, irFile and changeFile are required" });
      continue;
    }
    const irPath = resolve(directory, project.irFile);
    const sourcePath = resolve(directory, project.changeFile);
    if (!await exists(sourcePath)) {
      results.push({ id: project.id, status: "skipped", reason: `changeFile not found: ${sourcePath}` });
      continue;
    }

    const samples = [];
    const warmupSamples = [];
    for (const [phase, count, target] of [
      ["warmup", warmupRuns, warmupSamples],
      ["measured", runs, samples],
    ]) {
      for (let run = 1; run <= count; run += 1) {
      const originalSource = await readFile(sourcePath);
      const mutation = project.mutation;
      if (!mutation || typeof mutation.from !== "string" || typeof mutation.to !== "string" || mutation.from === mutation.to) {
        target.push({ run, status: "error", editError: "A semantic mutation with distinct string 'from' and 'to' values is required." });
        continue;
      }
      const originalText = originalSource.toString("utf8");
      const occurrences = originalText.split(mutation.from).length - 1;
      if (occurrences !== 1) {
        target.push({ run, status: "error", editError: `Mutation source must occur exactly once; found ${occurrences} occurrences.` });
        continue;
      }
      const mutatedSource = Buffer.from(originalText.replace(mutation.from, mutation.to), "utf8");
      await mkdir(dirname(irPath), { recursive: true });
      await rm(irPath, { force: true });
      const child = spawn(project.watchCommand, {
        cwd: directory, shell: true, windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"], env: projectEnv(project, directory),
      });
      let stdout = "";
      let stderr = "";
      let exitCode = null;
      let spawnError = null;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", error => { spawnError = String(error); });
      child.once("close", code => { exitCode = code; });

      let initialBuildReady = false;
      let initialBuildStatus = null;
      let initialBuildError = null;
      let initialIr = null;
      let updatedIr = null;
      let update = { updated: false, latencyMs: null };
      let editError = null;
      try {
        const initialBuild = await waitForInitialBuild(
          irPath,
          timeoutMs,
          () => `${stdout}\\n${stderr}`,
          () => spawnError,
          () => exitCode,
        );
        initialBuildReady = initialBuild.ready;
        initialBuildStatus = initialBuild.status;
        initialBuildError = initialBuild.error;
        if (initialBuildReady) {
          if (warmupMs) await new Promise(resolvePromise => setTimeout(resolvePromise, warmupMs));
          initialIr = await getArtifact(directory, project.irFile);
          const before = await stat(irPath, { bigint: true });
          const editStartedAt = performance.now();
          await writeFile(sourcePath, mutatedSource);
          update = await waitForArtifactChange(irPath, before.mtimeNs, timeoutMs, settleMs, editStartedAt);
          if (update.updated) updatedIr = await getArtifact(directory, project.irFile);
        }
      } catch (error) {
        editError = String(error);
      } finally {
        await writeFile(sourcePath, originalSource);
        await terminateProcessTree(child);
      }

      const ir = updatedIr ?? await getArtifact(directory, project.irFile);
      const irContentChanged = Boolean(initialIr?.sha256 && ir.sha256 && initialIr.sha256 !== ir.sha256);
      target.push({
        run,
        status: editError ? "error" : initialBuildStatus !== "ready" ? initialBuildStatus : !update.updated ? "no-update" : irContentChanged ? "updated-and-changed" : "updated-but-identical",
        updateLatencyMs: update.latencyMs,
        initialBuildReady, initialBuildStatus, initialBuildError, initialIr, exitCode, spawnError, ir,
        irBytesChanged: irContentChanged, irContentChanged,
        mutation: { file: project.changeFile, from: mutation.from, to: mutation.to },
        editError,
        stdoutTail: stdout.slice(-4000), stderrTail: stderr.slice(-4000),
      });
      console.log(`[${project.id}] watch ${phase} ${run}/${count}: ${target.at(-1).status}`);
      }
    }
    const latencies = samples.filter(sample => sample.status === "updated-and-changed").map(sample => sample.updateLatencyMs);
    results.push({
      id: project.id,
      status: latencies.length === runs ? "ok" : "incomplete",
      watch: {
        command: project.watchCommand, warmupSamples, samples,
        warmupRuns, requestedRuns: runs,
        successfulRuns: latencies.length,
        failedRuns: runs - latencies.length,
        statistics: summarize(latencies),
      },
    });
  }

  const environment = await collectEnvironment(sourceDirectory, projects);
  return writeReport({
    schemaVersion: 3, mode: "watch", generatedAt: new Date().toISOString(),
    environment, sourceDirectory, results,
  }, options.output);
}

async function main() {
  const { mode, options } = parseArgs(process.argv.slice(2));
  const configPath = resolve(ROOT, options.config ?? DEFAULT_CONFIG);
  if (mode === "scan" || mode === "install") {
    const config = await loadConfig(configPath).catch(async error => {
      if (mode === "scan" && !await exists(configPath)) {
        return { source: { repository: DEFAULT_REPOSITORY, directory: ".cache/examples" } };
      }
      throw error;
    });
    const sourceDirectory = await installSource(config, { install: mode === "install" });
    if (mode === "install") return;
    const projects = await discoverProjects(sourceDirectory);
    console.log(JSON.stringify({
      schemaVersion: 2, mode: "scan", generatedAt: new Date().toISOString(),
      sourceDirectory, projectCount: projects.length, projects,
    }, null, 2));
    return;
  }
  const config = await loadConfig(configPath);
  if (mode === "build") await runBuild(config, options);
  else if (mode === "watch") await runWatch(config, options);
  else throw new Error(`Unknown mode "${mode}". Use scan, install, build, or watch.`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
