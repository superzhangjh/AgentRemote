import type { ChildProcess } from 'node:child_process';

import crossSpawn from 'cross-spawn';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  flattenPromptForWindowsShell,
  readObjectRecord,
} from '@/shared/utils.js';

type TrackedProcess = ChildProcess & { aborted?: boolean };

/** Live Gemini CLI processes keyed by app session id (or a timestamp fallback). */
const activeGeminiProcesses = new Map<string, TrackedProcess>();

/**
 * Maps CloudCLI's permission preset onto Gemini CLI's `--approval-mode`.
 *
 * Gemini's headless mode cannot answer confirmation prompts, so the composer's
 * default for this provider is `acceptEdits`; an explicit `default` still maps
 * through for callers that want Gemini's own prompting semantics.
 */
function resolveApprovalMode(permissionMode: unknown, skipPermissions: boolean): string {
  if (permissionMode === 'plan') {
    return 'plan';
  }
  if (skipPermissions || permissionMode === 'bypassPermissions') {
    return 'yolo';
  }
  if (permissionMode === 'acceptEdits' || permissionMode === 'auto') {
    return 'auto_edit';
  }
  return 'default';
}

/**
 * Builds the prompt Gemini receives, including any attachment paths this run
 * still carries. The websocket gateway normally performs this for path-mode
 * providers; direct callers (agent API) reach the runtime without it.
 */
function buildPrompt(command: string, options: AnyRecord): string {
  let prompt = command;
  if (Array.isArray(options.images) && options.images.length > 0) {
    prompt = appendImagesInputTag(prompt, options.images);
  }
  if (Array.isArray(options.files) && options.files.length > 0) {
    prompt = appendFilesInputTag(prompt, options.files);
  }
  return prompt;
}

/** Emits the per-run token snapshot Gemini reports on its terminal event. */
function sendTokenBudget(writer: ProviderRuntimeWriter, stats: AnyRecord, sessionId: string | null): void {
  const input = Number(stats.input_tokens) || 0;
  const output = Number(stats.output_tokens) || 0;
  const used = Number(stats.total_tokens) || input + output;
  if (!Number.isFinite(used) || used <= 0) {
    return;
  }

  writer.send(createNormalizedMessage({
    kind: 'status',
    text: 'token_budget',
    sessionId,
    provider: 'gemini',
    tokenBudget: {
      used,
      total: null,
      inputTokens: input,
      outputTokens: output,
    },
  }));
}

async function spawnGemini(
  command: string,
  options: AnyRecord,
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const appSessionId = typeof options.sessionId === 'string' ? options.sessionId : null;
  const providerSessionId = context.resolveProviderSessionId(appSessionId);
  const resolvedModel = await context.resolveResumeModel(appSessionId ?? undefined, options.model);
  const toolsSettings = readObjectRecord(options.toolsSettings) ?? {};
  const skipPermissions = Boolean(options.skipPermissions || toolsSettings.skipPermissions);
  const approvalMode = resolveApprovalMode(options.permissionMode, skipPermissions);
  const prompt = buildPrompt(command, options);
  const workingDir = typeof options.cwd === 'string' && options.cwd
    ? options.cwd
    : typeof options.projectPath === 'string' && options.projectPath
      ? options.projectPath
      : process.cwd();
  const sessionSummary = typeof options.sessionSummary === 'string' ? options.sessionSummary : undefined;

  const args: string[] = [];
  if (providerSessionId) {
    args.push('--resume', providerSessionId);
  }
  if (prompt.trim()) {
    // `gemini` is a .cmd shim on Windows, so the argument must stay newline-free.
    args.push('-p', flattenPromptForWindowsShell(prompt), '--output-format', 'stream-json');
    if (resolvedModel) {
      args.push('--model', resolvedModel);
    }
  }
  // Headless runs cannot answer the workspace-trust or tool-confirmation
  // prompts, so the workspace is trusted for this session and the selected
  // approval mode decides what may run without asking.
  args.push('--skip-trust', '--approval-mode', approvalMode);

  await new Promise<void>((resolve, reject) => {
    const processKey = appSessionId || Date.now().toString();
    let capturedSessionId = providerSessionId;
    let sessionCreatedSent = false;
    let completeSent = false;
    let settled = false;
    let stderrBuffer = '';
    let reportedError = false;

    const settleOnce = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      callback();
    };

    const emit = (fields: AnyRecord): void => {
      ws.send(createNormalizedMessage({
        provider: 'gemini',
        sessionId: capturedSessionId || appSessionId,
        ...fields,
      } as never));
    };

    const registerSession = (nextSessionId: string): void => {
      if (!nextSessionId || capturedSessionId === nextSessionId) {
        return;
      }

      capturedSessionId = nextSessionId;
      if (ws.setSessionId && typeof ws.setSessionId === 'function') {
        ws.setSessionId(nextSessionId);
      }

      if (!appSessionId && processKey !== nextSessionId) {
        const tracked = activeGeminiProcesses.get(processKey);
        if (tracked) {
          activeGeminiProcesses.delete(processKey);
          activeGeminiProcesses.set(nextSessionId, tracked);
        }
      }

      if (!providerSessionId && !sessionCreatedSent) {
        sessionCreatedSent = true;
        ws.send(createNormalizedMessage({
          kind: 'session_created',
          newSessionId: nextSessionId,
          sessionId: nextSessionId,
          provider: 'gemini',
        }));
      }
    };

    let child: TrackedProcess;
    try {
      child = crossSpawn('gemini', args, {
        cwd: workingDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      }) as TrackedProcess;
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    activeGeminiProcesses.set(processKey, child);

    const notifyTerminalState = (code: number | null, error: Error | null): void => {
      const finalSessionId = appSessionId || capturedSessionId || processKey;
      try {
        if (code === 0 && !error) {
          notifyRunStopped({
            userId: ws.userId ?? null,
            provider: 'gemini',
            sessionId: finalSessionId,
            sessionName: sessionSummary,
            stopReason: 'completed',
          } as never);
          return;
        }

        notifyRunFailed({
          userId: ws.userId ?? null,
          provider: 'gemini',
          sessionId: finalSessionId,
          sessionName: sessionSummary,
          error: error?.message || `Gemini CLI exited with code ${code}`,
        } as never);
      } catch (notificationError) {
        console.error('Gemini run notification failed:', notificationError);
      }
    };

    let stdoutLineBuffer = '';

    const handleEvent = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }

      let event: AnyRecord | null = null;
      try {
        event = readObjectRecord(JSON.parse(trimmed));
      } catch {
        event = null;
      }

      if (!event) {
        // Gemini occasionally writes setup diagnostics to stdout; keep them visible.
        for (const message of context.normalizeMessage(trimmed, capturedSessionId || appSessionId)) {
          ws.send(message);
        }
        return;
      }

      const type = typeof event.type === 'string' ? event.type : '';

      if (type === 'init') {
        if (typeof event.session_id === 'string' && event.session_id) {
          registerSession(event.session_id);
        }
        return;
      }

      if (type === 'result') {
        const stats = readObjectRecord(event.stats);
        if (stats) {
          sendTokenBudget(ws, stats, capturedSessionId || appSessionId);
        }
        if (!completeSent) {
          completeSent = true;
          ws.send(createCompleteMessage({
            provider: 'gemini',
            sessionId: capturedSessionId || appSessionId,
            exitCode: event.status === 'error' ? 1 : 0,
          }));
        }
        return;
      }

      if (type === 'error') {
        reportedError = true;
      }

      for (const message of context.normalizeMessage(event, capturedSessionId || appSessionId)) {
        ws.send(message);
      }
    };

    child.stdout?.on('data', (data: Buffer) => {
      stdoutLineBuffer += data.toString();
      const lines = stdoutLineBuffer.split(/\r?\n/);
      stdoutLineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        handleEvent(line);
      }
    });

    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      stderrBuffer = `${stderrBuffer}${text}`.slice(-8_000);
      if (text.trim()) {
        console.error('Gemini CLI stderr:', text);
      }
    });

    child.on('close', (code) => {
      const finalSessionId = appSessionId || capturedSessionId || processKey;
      activeGeminiProcesses.delete(finalSessionId);

      if (stdoutLineBuffer.trim()) {
        handleEvent(stdoutLineBuffer);
        stdoutLineBuffer = '';
      }

      if (!completeSent && !child.aborted) {
        completeSent = true;
        ws.send(createCompleteMessage({
          provider: 'gemini',
          sessionId: finalSessionId,
          exitCode: code,
        }));
      }

      // A failed run with no structured error event still needs to explain
      // itself; Gemini writes login and quota failures to stderr. Aborted runs
      // are reported by the gateway's own terminal event, not as failures.
      if (code !== 0 && !child.aborted && !reportedError && stderrBuffer.trim()) {
        emit({
          kind: 'error',
          content: stderrBuffer.trim(),
        });
      }

      if (child.aborted) {
        settleOnce(() => resolve());
        return;
      }

      notifyTerminalState(code, null);

      if (code === 0) {
        settleOnce(() => resolve());
        return;
      }

      settleOnce(() => reject(new Error(`Gemini CLI exited with code ${code}`)));
    });

    child.on('error', (error) => {
      const finalSessionId = appSessionId || capturedSessionId || processKey;
      activeGeminiProcesses.delete(finalSessionId);

      const errorContent = error.message;
      emit({ kind: 'error', content: errorContent });

      if (!completeSent && !child.aborted) {
        completeSent = true;
        ws.send(createCompleteMessage({
          provider: 'gemini',
          sessionId: finalSessionId,
          exitCode: 1,
        }));
      }

      notifyTerminalState(1, error);
      settleOnce(() => reject(error));
    });

    // Headless mode does not use stdin, but leaving it open lets the CLI wait
    // on a pipe that will never receive input.
    child.stdin?.end();
  });
}

function abortGeminiSession(sessionId: string): boolean {
  const process = activeGeminiProcesses.get(sessionId);
  if (!process) {
    return false;
  }

  console.log(`Aborting Gemini session: ${sessionId}`);
  process.aborted = true;
  process.kill('SIGTERM');
  activeGeminiProcesses.delete(sessionId);
  return true;
}

function isGeminiSessionActive(sessionId: string): boolean {
  return activeGeminiProcesses.has(sessionId);
}

function getActiveGeminiSessions(): string[] {
  return Array.from(activeGeminiProcesses.keys());
}

export const geminiRuntime = {
  run: spawnGemini,
  abort: abortGeminiSession,
};

export {
  spawnGemini,
  abortGeminiSession,
  isGeminiSessionActive,
  getActiveGeminiSessions,
};
