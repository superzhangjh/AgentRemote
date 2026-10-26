import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const installRoot = path.join(os.homedir(), '.agent-remote', 'codex-cli');
const versionsRoot = path.join(installRoot, 'versions');
const currentPath = path.join(installRoot, 'current.json');
const previousPath = path.join(installRoot, 'previous.json');
const lockPath = path.join(installRoot, '.update-lock');
const npm = process.env.AGENTREMOTE_NPM || 'npm';
const versionPattern = /^\d+\.\d+\.\d+$/;

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

function run(command, args, { timeout = 120_000, cwd = projectRoot } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeout);
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-32_000); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(command + ' timed out'));
      if (code !== 0) return reject(new Error((stderr || stdout || command + ' failed').trim()));
      resolve(stdout.trim());
    });
  });
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function validPointer(file) {
  const pointer = await readJson(file);
  if (!pointer || !versionPattern.test(pointer.version) || typeof pointer.launcher !== 'string') return null;
  const launcher = path.resolve(pointer.launcher);
  if (!launcher.startsWith(versionsRoot + path.sep)) return null;
  try {
    await access(launcher);
    return { version: pointer.version, launcher };
  } catch {
    return null;
  }
}

async function bundledVersion() {
  const manifest = await readJson(path.join(projectRoot, 'node_modules', '@openai', 'codex', 'package.json'));
  return typeof manifest?.version === 'string' && versionPattern.test(manifest.version)
    ? manifest.version
    : null;
}

async function status() {
  const current = await validPointer(currentPath);
  const bundled = await bundledVersion();
  const previous = await validPointer(previousPath);
  const legacyPrevious = previous ? null : await readJson(previousPath);
  return {
    activeVersion: current?.version || bundled,
    bundledVersion: bundled,
    source: current ? 'managed' : 'bundled',
    previousVersion: previous?.version ||
      (legacyPrevious?.launcher === null && legacyPrevious.version === bundled ? bundled : null),
  };
}

async function latestVersion() {
  const output = await run(npm, ['view', '@openai/codex', 'version', '--json'], { timeout: 30_000 });
  const version = JSON.parse(output);
  if (typeof version !== 'string' || !versionPattern.test(version)) {
    throw new Error('npm returned an invalid Codex CLI version');
  }
  return version;
}

async function check() {
  const installed = await status();
  const latest = await latestVersion();
  return {
    ...installed,
    latestVersion: latest,
    updateAvailable: !installed.activeVersion || compareVersions(latest, installed.activeVersion) > 0,
  };
}

function listModels(launcher) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher, 'app-server'], {
      cwd: projectRoot,
      env: process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const pending = new Map();
    const lines = readline.createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(new Error('Codex app-server timed out')), 30_000);
    let finished = false;
    function finish(error, models) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.kill('SIGTERM');
      if (error) reject(error);
      else resolve(models);
    }
    function request(id, method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }
    lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === 1) {
        if (message.error) return finish(new Error('Codex app-server initialization failed'));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
        request(2, 'model/list', {});
      } else if (message.id === 2) {
        if (message.error || !Array.isArray(message.result?.data) || message.result.data.length === 0) {
          return finish(new Error('Codex app-server returned no models'));
        }
        finish(null, message.result.data);
      }
    });
    child.on('error', (error) => finish(error));
    child.on('exit', (code) => {
      if (!finished) finish(new Error('Codex app-server exited with code ' + code));
    });
    request(1, 'initialize', {
      clientInfo: { name: 'agentremote-updater', title: 'AgentRemote updater', version: '1' },
      capabilities: { experimentalApi: true },
    });
  });
}

async function verifyLauncher(launcher, expectedVersion) {
  const output = await run(process.execPath, [launcher, '--version'], { timeout: 15_000 });
  if (!output.includes(expectedVersion)) throw new Error('Installed Codex CLI version does not match ' + expectedVersion);
  await listModels(launcher);
}

async function writePointer(file, pointer) {
  const temporary = file + '.' + process.pid + '.tmp';
  await writeFile(temporary, JSON.stringify(pointer) + '\n', { mode: 0o600 });
  await rename(temporary, file);
}

async function withUpdateLock(action) {
  await mkdir(installRoot, { recursive: true });
  try {
    await mkdir(lockPath);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const age = Date.now() - (await stat(lockPath)).mtimeMs;
    if (age < 10 * 60_000) throw new Error('Codex CLI update is already running');
    await rm(lockPath, { recursive: true, force: true });
    await mkdir(lockPath);
  }
  try {
    return await action();
  } finally {
    await rm(lockPath, { recursive: true, force: true });
  }
}

async function prepareVersion(version) {
  await mkdir(versionsRoot, { recursive: true });
  const destination = path.join(versionsRoot, version);
  const launcher = path.join(destination, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  try {
    await verifyLauncher(launcher, version);
    return launcher;
  } catch {
    // An incomplete earlier install can be replaced while the active pointer
    // continues to use its previous verified directory.
  }
  const staging = path.join(versionsRoot, '.staging-' + version + '-' + process.pid);
  try {
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    await run(npm, [
      'install', '--prefix', staging, '--no-save', '--ignore-scripts',
      '--no-audit', '--no-fund', '--package-lock=false', '@openai/codex@' + version,
    ], { timeout: 180_000 });
    const stagedLauncher = path.join(staging, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    await verifyLauncher(stagedLauncher, version);
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
    return launcher;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function update() {
  return withUpdateLock(async () => {
    const before = await status();
    const latest = await latestVersion();
    if (before.activeVersion && compareVersions(latest, before.activeVersion) <= 0) {
      return { ...before, latestVersion: latest, changed: false };
    }
    const launcher = await prepareVersion(latest);
    const current = await validPointer(currentPath);
    const previous = current || (before.activeVersion
      ? { version: before.activeVersion, launcher: await prepareVersion(before.activeVersion) }
      : null);
    if (!previous) throw new Error('No previous Codex CLI version is available for rollback');
    await writePointer(previousPath, previous);
    await writePointer(currentPath, { version: latest, launcher });
    return { ...(await status()), latestVersion: latest, changed: true };
  });
}

async function rollback() {
  return withUpdateLock(async () => {
    const managedPrevious = await validPointer(previousPath);
    const legacyPrevious = managedPrevious ? null : await readJson(previousPath);
    const previous = managedPrevious || (
      legacyPrevious?.launcher === null && legacyPrevious.version === await bundledVersion()
        ? legacyPrevious
        : null
    );
    if (!previous) {
      throw new Error('No verified previous Codex CLI version is available');
    }
    const current = await validPointer(currentPath);
    if (previous.launcher) await writePointer(currentPath, previous);
    else await rm(currentPath, { force: true });
    await writePointer(previousPath, current || { version: await bundledVersion(), launcher: null });
    return status();
  });
}

try {
  const command = process.argv[2];
  const result = command === 'status' ? await status()
    : command === 'check' ? await check()
      : command === 'update' ? await update()
        : command === 'rollback' ? await rollback()
          : null;
  if (!result) throw new Error('Usage: codex-cli-manager.mjs status|check|update|rollback');
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
}
