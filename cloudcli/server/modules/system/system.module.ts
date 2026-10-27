import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';
import type { Router } from 'express';

import { createSystemRouter } from './system.routes.js';
import { createSystemService } from './system.service.js';

type SystemModuleOptions = {
  appRoot: string;
};

/**
 * Label of the per-user launchd job the Agent console installs for CloudCLI.
 * A rebuild restarts through it when present; without this job the process is
 * not supervised, so the service reports that a manual restart is required.
 */
const MANAGED_SERVICE_LABEL = 'dev.agentremote.cloudcli';

function runShellCommand(
  command: string,
  workingDirectory: string,
  environment: NodeJS.ProcessEnv,
  onOutput: (output: string) => void,
  onErrorOutput: (errorOutput: string) => void,
): Promise<{ exitCode: number | null; output: string; errorOutput: string }> {
  return new Promise((resolve, reject) => {
    const childProcess = spawn('sh', ['-c', command], {
      cwd: workingDirectory,
      env: environment,
    });
    let output = '';
    let errorOutput = '';

    childProcess.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      output += text;
      onOutput(text);
    });
    childProcess.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      errorOutput += text;
      onErrorOutput(text);
    });
    childProcess.once('error', reject);
    childProcess.once('close', (exitCode) => {
      resolve({ exitCode, output, errorOutput });
    });
  });
}

/**
 * Schedules a restart of the CloudCLI launchd job after a rebuild. The restart
 * runs detached and sleeps briefly so the rebuild HTTP response is flushed
 * before `launchctl kickstart -k` stops this very process. Resolves with
 * `managed: false` when the Agent console never installed the job, leaving the
 * running server untouched and deferring the restart to the user.
 */
function scheduleServerRestart(
  homeDirectory: string,
  logError: (message: string, detail?: string) => void,
): Promise<{ managed: boolean }> {
  const plistPath = path.join(homeDirectory, 'Library', 'LaunchAgents', `${MANAGED_SERVICE_LABEL}.plist`);
  if (!fs.existsSync(plistPath)) {
    return Promise.resolve({ managed: false });
  }

  try {
    const child = spawn(
      '/bin/sh',
      ['-c', `sleep 1; /bin/launchctl kickstart -k "gui/$(id -u)/${MANAGED_SERVICE_LABEL}"`],
      { detached: true, stdio: 'ignore' },
    );
    child.once('error', (error: Error) => {
      logError('Failed to schedule server restart:', error.message);
    });
    child.unref();
    return Promise.resolve({ managed: true });
  } catch (error) {
    logError('Failed to schedule server restart:', error instanceof Error ? error.message : String(error));
    return Promise.resolve({ managed: false });
  }
}

/**
 * Builds the authenticated system router for the server entrypoint using the
 * application root it already resolves for health and startup metadata.
 */
export function createSystemModule(options: SystemModuleOptions): Router {
  const systemService = createSystemService({
    appRoot: options.appRoot,
    environment: process.env,
    runShellCommand,
    restartServer: () => scheduleServerRestart(os.homedir(), (message, detail) => console.error(message, detail ?? '')),
    logInfo: (message, detail) => console.log(message, detail ?? ''),
    logError: (message, detail) => console.error(message, detail ?? ''),
  });

  return createSystemRouter(systemService);
}
