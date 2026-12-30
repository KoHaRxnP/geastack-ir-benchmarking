#!/usr/bin/env node

import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONFIG = resolve(ROOT, "benchmark.config.json");
const DEFAULT_SOURCE_DIR = resolve(ROOT, ".cache/examples");
const DEFAULT_REPOSITORY = "https://github.com/geastack/examples.git";

function parseArgs(argv) {
  const [mode = "scan", ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) {
      options[key] = true;
    } else {
      options[key] = value;
      index += 1;
    }
  }
  return { mode, options };
}

function runCommand(command, cwd, { capture = true } = {}) {
  return new Promise((resolvePromise, reject) => {
    const startedAt = performance.now();
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
    }
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolvePromise({
        code,
        signal,
        durationMs: performance.now() - startedAt,
        stdout,
        stderr,
      });
    });
  });
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function ensureExamples(sourceDirectory, repository) {
  if (await exists(join(sourceDirectory, ".git"))) return;
  if (await exists(sourceDirectory)) {
    throw new Error(
      `Source directory exists but is not a Git checkout: ${sourceDirectory}. Remove it or choose another directory.`,
    );
  }
  await mkdir(dirname(sourceDirectory), { recursive: true });
  console.log(`Cloning ${repository} into ${sourceDirectory}`);
  const result = await runCommand(
    `git clone --depth 1 "${repository}" "${sourceDirectory}"`,
    ROOT,
  );
  if (result.code !== 0) {
    throw new Error(`git clone failed:\n${result.stderr || result.stdout}`);
  }
}

async function discoverProjects(sourceDirectory) {
  const appsDirectory = join(sourceDirectory, "apps");
  const entries = await readdir(appsDirectory, { withFileTypes: true });
  const appDirectories = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(appsDirectory, entry.name);
    if (await exists(join(candidate, "package.json"))) {
      appDirectories.push(candidate);
    }
    // The examples repository also has one-level nested app workspaces.
    try {
      const children = await readdir(candidate, { withFileTypes: true });
      for (const child of children) {
        if (!child.isDirectory()) continue;
        const nested = join(candidate, child.name);
        if (await exists(join(nested, "package.json"))) {
          appDirectories.push(nested);
        }
      }
    } catch {
      // Ignore unreadable/non-directory entries.
    }
  }

  const projects = [];
  for (const directory of appDirectories.sort()) {
    const packageJson = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    const viteConfigPaths = [
      "vite.config.ts", "vite.config.js", "vite.config.mjs",
      "vite.config.mts", "vite.config.cjs",
    ];
    const viteConfigs = [];
    for (const relativePath of viteConfigPaths) {
      const path = join(directory, relativePath);
      if (await exists(path)) {
        viteConfigs.push({
          path: relativePath,
          content: await readFile(path, "utf8"),
        });
      }
    }

    const allConfigText = viteConfigs.map((item) => item.content).join("\n");
    const dependencyNames = [
      ...Object.keys(packageJson.dependencies ?? {}),
      ...Object.keys(packageJson.devDependencies ?? {}),
      ...Object.keys(packageJson.peerDependencies ?? {}),
    ];
    const geaPluginDependency = dependencyNames.includes("@geastack/geatsc-plugin-gea");
    const geajsPluginDependency = dependencyNames.includes("@geajs/vite-plugin");
    const irEnabled = /\bir\s*:\s*\{[^}]*\benabled\s*:\s*true/s.test(allConfigText);
    const irOutputMatch = allConfigText.match(/\boutFile\s*:\s*["'`]([^"'`]+)["'`]/);
    const envIrOutput = /GEA_IR_(?:OUT|FILE)/.test(allConfigText);
    let pipelineKind = "unknown";
    if (geaPluginDependency || /@geastack\/geatsc-plugin-gea/.test(allConfigText)) {
      pipelineKind = "geastack-plugin-present";
    } else if (geajsPluginDependency || /@geajs\/vite-plugin/.test(allConfigText)) {
      pipelineKind = "geajs-vite-plugin";
    }

    projects.push({
      id: packageJson.gea?.id ?? packageJson.name ?? directory.split(/[\\/]/).at(-1),
      name: packageJson.gea?.name ?? packageJson.name ?? null,
      directory,
      relativeDirectory: directory.slice(sourceDirectory.length + 1).replaceAll("\\", "/"),
      entry: packageJson.gea?.entry ?? null,
      runtime: packageJson.gea?.runtime ?? null,
      scripts: packageJson.scripts ?? {},
      dependencies: dependencyNames,
      viteConfigs: viteConfigs.map((item) => item.path),
      pipeline: {
        kind: pipelineKind,
        geastackPluginDependency: geaPluginDependency,
        geajsPluginDependency: geajsPluginDependency,
        irEnabledInViteConfig: irEnabled,
        irOutput: irOutputMatch?.[1] ?? null,
        environmentBasedIrOutput: envIrOutput,
      },
    });
  }
  return projects;
}

async function sha256File(path) {
  const content = await readFile(path);
  return createHash("sha256").update(content).digest("hex");
}

async function getArtifact(projectDirectory, relativePath) {
  const path = resolve(projectDirectory, relativePath);
  if (!await exists(path)) return { exists: false, path: relativePath };
  const [metadata, sha256] = await Promise.all([stat(path), sha256File(path)]);
  return {
    exists: true,
    path: relativePath,
    bytes: metadata.size,
    mtimeMs: metadata.mtimeMs,
    sha256,
  };
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function loadConfig(configPath) {
  if (!await exists(configPath)) {
    throw new Error(
      `Missing config: ${configPath}. Copy benchmark.config.example.json to benchmark.config.json and configure verified IR projects.`,
    );
  }
  return JSON.parse(await readFile(configPath, "utf8"));
}

async function installSource(config) {
  const sourceDirectory = resolve(ROOT, config.source?.directory ?? ".cache/examples");
  const repository = config.source?.repository ?? DEFAULT_REPOSITORY;
  await ensureExamples(sourceDirectory, repository);
  const installCommand = config.source?.installCommand;
  if (!installCommand) {
    console.log("No source.installCommand configured; skipping dependency installation.");
    return sourceDirectory;
  }
  console.log(`Installing source workspace: ${installCommand}`);
  const result = await runCommand(installCommand, sourceDirectory);
  if (result.code !== 0) {
    throw new Error(`Install command failed:\n${result.stderr || result.stdout}`);
  }
  return sourceDirectory;
}

async function runBuild(config, options) {
  const sourceDirectory = await installSource(config);
  const configuredProjects = config.projects ?? [];
  if (configuredProjects.length === 0) {
    throw new Error("No projects configured. Add at least one verified project to benchmark.config.json.");
  }
  const runs = Number(options.runs ?? config.runs ?? 3);
  const results = [];
  for (const project of configuredProjects) {
    const directory = isAbsolute(project.directory)
      ? project.directory
      : resolve(ROOT, project.directory);
    if (!await exists(directory)) {
      console.warn(`Skipping ${project.id}: directory not found (${directory})`);
      continue;
    }
    if (!project.buildCommand || !project.irFile) {
      console.warn(`Skipping ${project.id}: buildCommand and irFile are required.`);
      continue;
    }
    const samples = [];
    for (let run = 1; run <= runs; run += 1) {
      console.log(`[${project.id}] build ${run}/${runs}: ${project.buildCommand}`);
      const result = await runCommand(project.buildCommand, directory);
      const artifact = await getArtifact(directory, project.irFile);
      samples.push({
        run,
        exitCode: result.code,
        durationMs: result.durationMs,
        ir: artifact,
        stderrTail: result.stderr.slice(-4000),
      });
      if (result.code !== 0) break;
    }
    const successful = samples.filter((sample) => sample.exitCode === 0);
    results.push({
      id: project.id,
      directory,
      build: {
        command: project.buildCommand,
        samples,
        medianDurationMs: median(successful.map((sample) => sample.durationMs)),
        allRunsProducedIr: successful.length === runs && successful.every((sample) => sample.ir.exists),
      },
    });
  }
  const report = {
    schemaVersion: 1,
    mode: "build",
    generatedAt: new Date().toISOString(),
    machine: { platform: process.platform, arch: process.arch, node: process.version },
    sourceDirectory,
    results,
  };
  return writeReport(report, options.output);
}

async function waitForArtifactChange(path, previousMtimeMs, timeoutMs, settleMs) {
  const startedAt = performance.now();
  let lastObservedMtimeMs = previousMtimeMs;
  let lastChangeAt = null;
  while (performance.now() - startedAt < timeoutMs) {
    if (await exists(path)) {
      const current = await stat(path);
      if (current.mtimeMs > previousMtimeMs && current.mtimeMs !== lastObservedMtimeMs) {
        lastObservedMtimeMs = current.mtimeMs;
        lastChangeAt = performance.now();
      }
      if (lastChangeAt !== null && performance.now() - lastChangeAt >= settleMs) {
        return { updated: true, latencyMs: lastChangeAt - startedAt };
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  return { updated: false, latencyMs: null };
}

async function runWatch(config, options) {
  const sourceDirectory = await installSource(config);
  const results = [];
  for (const project of config.projects ?? []) {
    const directory = isAbsolute(project.directory)
      ? project.directory
      : resolve(ROOT, project.directory);
    if (!project.watchCommand || !project.irFile || !project.changeFile) {
      console.warn(`Skipping ${project.id}: watchCommand, irFile and changeFile are required.`);
      continue;
    }
    const irPath = resolve(directory, project.irFile);
    const sourcePath = resolve(directory, project.changeFile);
    if (!await exists(sourcePath)) {
      console.warn(`Skipping ${project.id}: changeFile not found (${sourcePath})`);
      continue;
    }
    if (!await exists(irPath)) {
      console.warn(`Skipping ${project.id}: IR file missing before watch test. Run build mode first.`);
      continue;
    }

    const originalSource = await readFile(sourcePath);
    const initialArtifact = await getArtifact(directory, project.irFile);
    const startedAt = performance.now();
    const child = spawn(project.watchCommand, {
      cwd: directory,
      shell: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    let exitCode = null;
    child.once("close", (code) => { exitCode = code; });

    const warmupMs = Number(options.warmup ?? config.watchWarmupMs ?? 3000);
    const timeoutMs = Number(options.timeout ?? config.watchTimeoutMs ?? 30000);
    const settleMs = Number(config.settleMs ?? 500);
    let update = { updated: false, latencyMs: null };
    let editError = null;
    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, warmupMs));
      const before = await stat(irPath);
      await writeFile(sourcePath, Buffer.concat([originalSource, Buffer.from("\n")]));
      const observed = await waitForArtifactChange(
        irPath,
        before.mtimeMs,
        timeoutMs,
        settleMs,
      );
      update = observed;
    } catch (error) {
      editError = String(error);
    } finally {
      await writeFile(sourcePath, originalSource);
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        const forceTimer = setTimeout(() => {
          child.kill("SIGKILL");
          resolvePromise();
        }, 2000);
        child.once("close", () => {
          clearTimeout(forceTimer);
          resolvePromise();
        });
      });
    }

    const finalArtifact = await getArtifact(directory, project.irFile);
    results.push({
      id: project.id,
      watch: {
        command: project.watchCommand,
        status: editError ? "error" : update.updated ? "updated" : "no-update",
        updateLatencyMs: update.latencyMs,
        totalProcessDurationMs: performance.now() - startedAt,
        exitCode,
        initialIr: initialArtifact,
        finalIr: finalArtifact,
        editError,
        stdoutTail: stdout.slice(-4000),
        stderrTail: stderr.slice(-4000),
      },
    });
  }
  const report = {
    schemaVersion: 1,
    mode: "watch",
    generatedAt: new Date().toISOString(),
    machine: { platform: process.platform, arch: process.arch, node: process.version },
    sourceDirectory,
    results,
  };
  return writeReport(report, options.output);
}

async function writeReport(report, outputOption) {
  const defaultName = `${report.mode}-${new Date().toISOString().replaceAll(":", "-")}.json`;
  const outputPath = resolve(ROOT, outputOption ?? join("results", defaultName));
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nWrote ${outputPath}`);
  console.log(JSON.stringify(report.results, null, 2));
  return report;
}

async function main() {
  const { mode, options } = parseArgs(process.argv.slice(2));
  const configPath = resolve(ROOT, options.config ?? DEFAULT_CONFIG);
  if (mode === "scan" || mode === "install") {
    const config = await loadConfig(configPath).catch(async (error) => {
      if (mode === "scan" && !await exists(configPath)) {
        return {
          source: { repository: DEFAULT_REPOSITORY, directory: ".cache/examples" },
        };
      }
      throw error;
    });
    const sourceDirectory = await installSource(config);
    if (mode === "install") return;
    const projects = await discoverProjects(sourceDirectory);
    const report = {
      schemaVersion: 1,
      mode: "scan",
      generatedAt: new Date().toISOString(),
      sourceDirectory,
      projectCount: projects.length,
      projects,
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const config = await loadConfig(configPath);
  if (mode === "build") {
    await runBuild(config, options);
  } else if (mode === "watch") {
    await runWatch(config, options);
  } else {
    throw new Error(`Unknown mode "${mode}". Use scan, install, build, or watch.`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
