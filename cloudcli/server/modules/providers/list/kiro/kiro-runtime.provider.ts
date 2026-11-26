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
import { readKiroStreamEnvelope } from '@/modules/providers/list/kiro/kiro-sessions.provider.js';
import { KIRO_CLI_BIN } from '@/modules/providers/list/kiro/kiro-session-files.js';

type TrackedProcess = ChildProcess & { aborted?: boolean };

/** Live Kiro CLI processes keyed by app session id (or a timestamp fallback). */
const activeKiroProcesses = new Map<string, TrackedProcess>();

/**
 * Maps CloudCLI's permission preset onto Kiro's trust flags.
 *
 * The Kiro CLI has no per-run approval mode: headless runs either trust tools
 * up front or wait on a prompt nobody can answer. `bypassPermissions` trusts
 * everything, `acceptEdits` trusts file reads/edits but leaves shell commands
 * untrusted, and `plan` trusts nothing.
 */
function resolveTrustArgs(permissionMode: unknown, skipPermissions: boolean): string[] {
  if (skipPermissions || permissionMode === 'bypassPermissions' || permissionMode === 'auto') {
    return ['--trust-all-tools'];
  }
  if (permissionMode === 'plan') {
    return ['--trust-tools='];
  }
  if (permissionMode === 'acceptEdits') {
    return ['--trust-tools=fs_read,fs_write,grep,glob'];
  }
  return [];
}

/**
 * Builds the prompt Kiro receives, including attachment paths this run still
 * carries. Kiro reads those paths with its own file tools.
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

/** Reads a provider session id out of any Kiro envelope shape. */
function readSessionIdFromEvent(event: AnyRecord): string | null {
  const data = readObjectRecord(event.data);
  const candidates: unknown[] = [event.sessionId, event.session_id, data?.sessionId, data?.session_id];
  const params = readObjectRecord(event.params);
  if (params) {
    candidates.push(params.sessionId, params.session_id);
  }
  const update = readObjectRecord(params?.update)
    ?? readObjectRecord(data?.update)
    ?? readObjectRecord(event.update);
  if (update) {
    candidates.push(update.sessionId, update.session_id);
  }

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

/** Lifecycle event name for Kiro's own run envelope, if this line is one. */
function readLifecycleType(event: AnyRecord): string {
  for (const key of ['type', 'event', 'kind']) {
    const value = event[key];
    if (typeof value === 'string' && ['runStarted', 'runFinished', 'runError'].includes(value)) {
      return value;
    }
  }

  for (const key of ['runStarted', 'runFinished', 'runError']) {
    if (Object.prototype.hasOwnProperty.call(event, key)) {
      return key;
    }
  }

  return '';
}

async function spawnKiro(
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
  const prompt = buildPrompt(command, options);
  const workingDir = typeof options.cwd === 'string' && options.cwd
    ? options.cwd
    : typeof options.projectPath === 'string' && options.projectPath
      ? options.projectPath
      : process.cwd();
  const sessionSummary = typeof options.sessionSummary === 'string' ? options.sessionSummary : undefined;

  const args: string[] = ['chat', '--no-interactive', '--output-format', 'stream-json'];
  if (providerSessionId) {
    args.push('--resume-id', providerSessionId);
  }
  if (resolvedModel && resolvedModel !== 'auto') {
    args.push('--model', resolvedModel);
  }
  if (typeof options.effort === 'string' && options.effort.trim()) {
    args.push('--effort', options.effort.trim());
  }
  args.push(...resolveTrustArgs(options.permissionMode, skipPermissions));
  // Kiro takes the prompt as a positional argument. `--` keeps a prompt that
  // starts with a dash from being parsed as a flag, and flattening keeps the
  // single argument newline-free for Windows, where `kiro-cli` is a .cmd shim.
  if (prompt.trim()) {
    args.push('--', flattenPromptForWindowsShell(prompt));
  }

  await new Promise<void>((resolve, reject) => {
    const processKey = appSessionId || Date.now().toString();
    let capturedSessionId = providerSessionId;
    let sessionCreatedSent = false;
    let completeSent = false;
    let settled = false;
    let stderrBuffer = '';
    let reportedError = false;
    let runFailed = false;
    let sawAssistantText = false;
    const emittedToolUses = new Set<string>();

    const settleOnce = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      callback();
    };

    const emit = (fields: AnyRecord): void => {
      ws.send(createNormalizedMessage({
        provider: 'kiro',
        sessionId: capturedSessionId || appSessionId,
        ...fields,
      } as never));
    };

    const registerSession = (nextSessionId: string | null): void => {
      if (!nextSessionId || capturedSessionId === nextSessionId) {
        return;
      }

      capturedSessionId = nextSessionId;
      if (ws.setSessionId && typeof ws.setSessionId === 'function') {
        ws.setSessionId(nextSessionId);
      }

      if (!appSessionId && processKey !== nextSessionId) {
        const tracked = activeKiroProcesses.get(processKey);
        if (tracked) {
          activeKiroProcesses.delete(processKey);
          activeKiroProcesses.set(nextSessionId, tracked);
        }
      }

      if (!providerSessionId && !sessionCreatedSent) {
        sessionCreatedSent = true;
        ws.send(createNormalizedMessage({
          kind: 'session_created',
          newSessionId: nextSessionId,
          sessionId: nextSessionId,
          provider: 'kiro',
        }));
      }
    };

    let child: TrackedProcess;
    try {
      child = crossSpawn(KIRO_CLI_BIN, args, {
        cwd: workingDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          KIRO_NO_AUTO_UPDATE: process.env.KIRO_NO_AUTO_UPDATE ?? '1',
        },
      }) as TrackedProcess;
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    activeKiroProcesses.set(processKey, child);

    const notifyTerminalState = (code: number | null, error: Error | null): void => {
      const finalSessionId = appSessionId || capturedSessionId || processKey;
      try {
        if (code === 0 && !error) {
          notifyRunStopped({
            userId: ws.userId ?? null,
            provider: 'kiro',
            sessionId: finalSessionId,
            sessionName: sessionSummary,
            stopReason: 'completed',
          } as never);
          return;
        }

        notifyRunFailed({
          userId: ws.userId ?? null,
          provider: 'kiro',
          sessionId: finalSessionId,
          sessionName: sessionSummary,
          error: error?.message || `Kiro CLI exited with code ${code}`,
        } as never);
      } catch (notificationError) {
        console.error('Kiro run notification failed:', notificationError);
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
        // Kiro occasionally writes setup diagnostics to stdout; keep them
        // visible but out of the transcript's text stream.
        console.log('Kiro CLI stdout:', trimmed);
        return;
      }

      registerSession(readSessionIdFromEvent(event));

      const lifecycle = readLifecycleType(event);
      const lifecyclePayload = readObjectRecord(event.data) ?? event;
      if (lifecycle === 'runStarted') {
        return;
      }

      if (lifecycle === 'runFinished') {
        const finalText = typeof lifecyclePayload.finalText === 'string' ? lifecyclePayload.finalText : '';
        const runStatus = typeof lifecyclePayload.status === 'string' ? lifecyclePayload.status : 'success';
        const finishedCleanly = runStatus === 'success';
        if (!finishedCleanly) {
          runFailed = true;
        }
        if (!sawAssistantText && finalText.trim()) {
          emit({ kind: 'text', role: 'assistant', content: finalText });
        }
        if (!completeSent) {
          completeSent = true;
          ws.send(createCompleteMessage({
            provider: 'kiro',
            sessionId: capturedSessionId || appSessionId,
            exitCode: finishedCleanly ? 0 : 1,
          }));
        }
        return;
      }

      if (lifecycle === 'runError') {
        reportedError = true;
        runFailed = true;
        const message = typeof lifecyclePayload.message === 'string'
          ? lifecyclePayload.message
          : typeof lifecyclePayload.errorType === 'string'
            ? `Kiro run failed (${lifecyclePayload.errorType})`
            : typeof lifecyclePayload.stage === 'string'
              ? `Kiro run failed (${lifecyclePayload.stage})`
              : 'Kiro run failed';
        emit({ kind: 'error', content: message });
        if (!completeSent) {
          completeSent = true;
          ws.send(createCompleteMessage({
            provider: 'kiro',
            sessionId: capturedSessionId || appSessionId,
            exitCode: 1,
          }));
        }
        return;
      }

      const envelope = readKiroStreamEnvelope(event);
      if (envelope) {
        const update = envelope.update;
        const updateType = update.sessionUpdate as string;

        // Kiro streams one update per tool status change; the transcript only
        // needs the first `tool_use` plus the terminal `tool_result`.
        if (updateType === 'tool_call') {
          const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
          const status = typeof update.status === 'string' ? update.status : '';
          if (toolId && status !== 'completed' && status !== 'failed') {
            if (emittedToolUses.has(toolId)) {
              return;
            }
            emittedToolUses.add(toolId);
          }
        }

        if (updateType === 'agent_message_chunk') {
          sawAssistantText = true;
        }

        for (const message of context.normalizeMessage(event, capturedSessionId || appSessionId)) {
          ws.send(message);
        }
        return;
      }

      // `type:'error'` envelopes from the CLI itself.
      if (event.type === 'error') {
        reportedError = true;
        runFailed = true;
        const payload = readObjectRecord(event.data) ?? event;
        const message = typeof payload.message === 'string'
          ? payload.message
          : typeof payload.content === 'string'
            ? payload.content
            : '';
        if (message.trim()) {
          emit({ kind: 'error', content: message });
        }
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
        console.error('Kiro CLI stderr:', text);
      }
    });

    child.on('close', (code) => {
      const finalSessionId = appSessionId || capturedSessionId || processKey;
      activeKiroProcesses.delete(finalSessionId);

      if (stdoutLineBuffer.trim()) {
        handleEvent(stdoutLineBuffer);
        stdoutLineBuffer = '';
      }

      if (!completeSent && !child.aborted) {
        completeSent = true;
        ws.send(createCompleteMessage({
          provider: 'kiro',
          sessionId: finalSessionId,
          exitCode: code,
        }));
      }

      // A failed run with no structured error event still needs to explain
      // itself; Kiro writes login and quota failures to stderr.
      if (code !== 0 && !child.aborted && !reportedError && stderrBuffer.trim()) {
        emit({
          kind: 'error',
          content: stderrBuffer.trim(),
        });
      }

      // `runError` arrives with a zero process exit on the CLI, so the
      // structured failure flag decides both the notification and rejection.
      const terminalCode = runFailed ? 1 : code;
      const terminalError = runFailed
        ? new Error('Kiro run failed')
        : null;

      if (child.aborted) {
        settleOnce(() => resolve());
        return;
      }

      notifyTerminalState(terminalCode, terminalError);

      if (terminalCode === 0) {
        settleOnce(() => resolve());
        return;
      }

      settleOnce(() => reject(terminalError ?? new Error(`Kiro CLI exited with code ${code}`)));
    });

    child.on('error', (error) => {
      const finalSessionId = appSessionId || capturedSessionId || processKey;
      activeKiroProcesses.delete(finalSessionId);

      const errorContent = error.message.includes('ENOENT')
        ? 'Kiro CLI is not installed. Install it from https://kiro.dev/docs/cli/'
        : error.message;
      emit({ kind: 'error', content: errorContent });

      if (!completeSent && !child.aborted) {
        completeSent = true;
        ws.send(createCompleteMessage({
          provider: 'kiro',
          sessionId: finalSessionId,
          exitCode: 1,
        }));
      }

      notifyTerminalState(1, error);
      settleOnce(() => reject(error));
    });

    child.stdin?.end();
  });
}

function abortKiroSession(sessionId: string): boolean {
  const process = activeKiroProcesses.get(sessionId);
  if (!process) {
    return false;
  }

  console.log(`Aborting Kiro session: ${sessionId}`);
  process.aborted = true;
  process.kill('SIGTERM');
  activeKiroProcesses.delete(sessionId);
  return true;
}

function isKiroSessionActive(sessionId: string): boolean {
  return activeKiroProcesses.has(sessionId);
}

function getActiveKiroSessions(): string[] {
  return Array.from(activeKiroProcesses.keys());
}

export const kiroRuntime = {
  run: spawnKiro,
  abort: abortKiroSession,
};

export {
  spawnKiro,
  abortKiroSession,
  isKiroSessionActive,
  getActiveKiroSessions,
};
