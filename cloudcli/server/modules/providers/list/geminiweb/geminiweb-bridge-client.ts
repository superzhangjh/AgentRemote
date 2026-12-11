import { existsSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import crossSpawn from 'cross-spawn';

export type GeminiWebBridgeHealth = {
  ok: boolean;
  ready: boolean;
  loggedIn: boolean;
  busy: boolean;
  headless: boolean;
  pid?: number;
};

const BRIDGE_PORT = Number(process.env.GEMINI_WEB_BRIDGE_PORT || 8791);
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_START_TIMEOUT_MS = 60_000;
const BRIDGE_HTTP_TIMEOUT_MS = 15_000;

const BRIDGE_SCRIPT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'bridge',
  'gemini-web-bridge.mjs',
);

export const GEMINI_WEB_DATA_DIR = process.env.GEMINI_WEB_BRIDGE_DATA_DIR
  || path.join(os.homedir(), '.cloudcli', 'gemini-web');
export const GEMINI_WEB_TRANSCRIPTS_DIR = path.join(GEMINI_WEB_DATA_DIR, 'transcripts');

let ensurePromise: Promise<GeminiWebBridgeHealth> | null = null;

const isPortOpen = (port: number, host: string, timeoutMs = 800): Promise<boolean> => new Promise((resolve) => {
  const socket = net.connect({ port, host });
  const finish = (result: boolean) => {
    socket.destroy();
    resolve(result);
  };
  socket.setTimeout(timeoutMs);
  socket.once('connect', () => finish(true));
  socket.once('timeout', () => finish(false));
  socket.once('error', () => finish(false));
});

/** 发起一次桥 HTTP 请求；桥未启动时抛错。 */
export async function bridgeRequest<T>(
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
  timeoutMs = BRIDGE_HTTP_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://${BRIDGE_HOST}:${BRIDGE_PORT}${pathname}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const record = (parsed ?? {}) as { error?: unknown };
      const message = typeof record.error === 'string' && record.error.trim()
        ? record.error
        : `桥请求失败（HTTP ${response.status}）`;
      throw new Error(message);
    }
    return (parsed ?? {}) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function probeHealth(): Promise<GeminiWebBridgeHealth | null> {
  try {
    return await bridgeRequest<GeminiWebBridgeHealth>('GET', '/health', undefined, 3000);
  } catch {
    return null;
  }
}

/**
 * 确保桥进程在运行并返回健康状态。
 *
 * 探测桥端口；未监听时 spawn 桥脚本（它自行解析 playwright 依赖与 Chrome 内核），
 * 然后轮询健康端点直到就绪或超时。
 */
export async function ensureGeminiWebBridge(): Promise<GeminiWebBridgeHealth> {
  const existing = await probeHealth();
  if (existing?.ok) {
    return existing;
  }

  if (!ensurePromise) {
    ensurePromise = startBridgeProcess().finally(() => {
      ensurePromise = null;
    });
  }
  return ensurePromise;
}

async function startBridgeProcess(): Promise<GeminiWebBridgeHealth> {
  if (!existsSync(BRIDGE_SCRIPT_PATH)) {
    throw new Error(`Gemini 网页桥脚本缺失：${BRIDGE_SCRIPT_PATH}`);
  }
  if (!existsSync(GEMINI_WEB_DATA_DIR)) {
    mkdirSync(GEMINI_WEB_DATA_DIR, { recursive: true });
  }

  const child = crossSpawn(
    process.execPath,
    [BRIDGE_SCRIPT_PATH],
    {
      env: { ...process.env },
      stdio: 'ignore',
      detached: false,
    },
  );
  child.on('error', (error) => {
    console.warn('[geminiweb] 桥进程启动失败:', error.message);
  });
  child.unref();

  const startedAt = Date.now();
  for (;;) {
    const health = await probeHealth();
    if (health?.ok) {
      return health;
    }
    if (Date.now() - startedAt > BRIDGE_START_TIMEOUT_MS) {
      throw new Error('Gemini 网页桥启动超时：请检查 Chrome 与 playwright 依赖（npm install --no-save --no-package-lock playwright-core）。');
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export const bridgePort = BRIDGE_PORT;
