import assert from 'node:assert/strict';
import test from 'node:test';

import { createSystemService } from '../system.service.js';

type SystemDependencies = Parameters<typeof createSystemService>[0];

function createDependencies(
  overrides: Partial<SystemDependencies> = {},
): SystemDependencies {
  return {
    appRoot: '/app/cloudcli',
    environment: { TEST_ENVIRONMENT: 'true' },
    runShellCommand: async () => ({ exitCode: 0, output: 'updated', errorOutput: '' }),
    restartServer: async () => ({ managed: true }),
    logInfo: () => undefined,
    logError: () => undefined,
    ...overrides,
  };
}

test('rebuild runs the build in the application root and restarts the managed server', async () => {
  const calls: unknown[][] = [];
  let restarts = 0;
  const dependencies = createDependencies({
    runShellCommand: async (command, workingDirectory, environment) => {
      calls.push([command, workingDirectory, environment]);
      return { exitCode: 0, output: 'build complete', errorOutput: '' };
    },
    restartServer: async () => {
      restarts += 1;
      return { managed: true };
    },
  });
  const service = createSystemService(dependencies);

  const result = await service.rebuildSystem();

  assert.deepEqual(calls, [[
    'npm run build',
    '/app/cloudcli',
    dependencies.environment,
  ]]);
  assert.equal(restarts, 1);
  assert.deepEqual(result, {
    success: true,
    output: 'build complete',
    restarting: true,
    message: 'Rebuild completed. Restarting the server to apply changes.',
  });
});

test('a failed rebuild keeps the running server untouched', async () => {
  let restarts = 0;
  const service = createSystemService(createDependencies({
    runShellCommand: async () => ({ exitCode: 1, output: '', errorOutput: 'tsc failed' }),
    restartServer: async () => {
      restarts += 1;
      return { managed: true };
    },
  }));

  assert.deepEqual(await service.rebuildSystem(), {
    success: false,
    error: 'Build command failed',
    output: '',
    errorOutput: 'tsc failed',
  });
  assert.equal(restarts, 0);
});

test('an unsupervised rebuild asks the caller to restart manually', async () => {
  const service = createSystemService(createDependencies({
    restartServer: async () => ({ managed: false }),
  }));

  const result = await service.rebuildSystem();

  assert.equal(result.success, true);
  assert.equal(result.restarting, false);
  assert.equal(result.message, 'Rebuild completed. Restart the server manually to apply changes.');
});

test('process startup errors retain their message for the existing API contract', async () => {
  const service = createSystemService(createDependencies({
    runShellCommand: async () => {
      throw new Error('spawn sh failed');
    },
  }));

  assert.deepEqual(await service.rebuildSystem(), {
    success: false,
    error: 'spawn sh failed',
  });
});
