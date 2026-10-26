/** Result of one spawned shell command: exit code plus captured stdout and stderr. */
type SystemCommandResult = {
  exitCode: number | null;
  output: string;
  errorOutput: string;
};

/** Outcome of the supervisor hook that restarts the process after a rebuild. */
type SystemServerRestartResult = {
  /** True when a managed launchd job accepted the restart request. */
  managed: boolean;
};

type SystemDependencies = {
  appRoot: string;
  environment: NodeJS.ProcessEnv;
  runShellCommand(
    command: string,
    workingDirectory: string,
    environment: NodeJS.ProcessEnv,
    onOutput: (output: string) => void,
    onErrorOutput: (errorOutput: string) => void,
  ): Promise<SystemCommandResult>;
  /**
   * Restarts the process serving this request after a successful rebuild.
   * Implementations must schedule the restart asynchronously so the HTTP
   * response can be flushed first, and report whether a supervisor is managing
   * the process. Injected here so the service stays testable while the module
   * owns the launchd-specific details.
   */
  restartServer(): Promise<SystemServerRestartResult>;
  logInfo(message: string, detail?: string): void;
  logError(message: string, detail?: string): void;
};

/**
 * Creates the rebuild workflow used by the system module and its focused tests.
 * Runtime-specific process spawning stays behind the injected command adapter.
 */
export function createSystemService(dependencies: SystemDependencies) {
  return {
    /**
     * Rebuilds the running application's client and server bundles from source
     * (`npm run build` in the application root), then asks the injected
     * supervisor to restart the process so the new build is served. Used by the
     * phone app, which cannot reach the Mac's filesystem directly.
     *
     * The restart is only requested after the build succeeds, so a failed build
     * leaves the currently running server untouched.
     */
    async rebuildSystem() {
      dependencies.logInfo('Starting application rebuild from directory:', dependencies.appRoot);

      try {
        const result = await dependencies.runShellCommand(
          'npm run build',
          dependencies.appRoot,
          dependencies.environment,
          (output) => dependencies.logInfo('Rebuild output:', output),
          (errorOutput) => dependencies.logError('Rebuild error:', errorOutput),
        );

        if (result.exitCode !== 0) {
          return {
            success: false as const,
            error: 'Build command failed',
            output: result.output,
            errorOutput: result.errorOutput,
          };
        }

        const restart = await dependencies.restartServer();
        return {
          success: true as const,
          output: result.output || 'Build completed successfully',
          restarting: restart.managed,
          message: restart.managed
            ? 'Rebuild completed. Restarting the server to apply changes.'
            : 'Rebuild completed. Restart the server manually to apply changes.',
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        dependencies.logError('Rebuild process error:', message);
        return {
          success: false as const,
          error: message,
        };
      }
    },
  };
}
