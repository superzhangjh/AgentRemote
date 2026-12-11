import { existsSync } from 'node:fs';

import { AppError } from '@/shared/utils.js';

import {
  bridgeRequest,
  ensureGeminiWebBridge,
  type GeminiWebBridgeHealth,
} from './geminiweb-bridge-client.js';

/**
 * Gemini 网页版的「安装」指本机能拉起浏览器桥（Chrome + playwright 依赖），
 * 「登录」指桥里 gemini.google.com 处于已登录会话。未登录时 getStatus 不
 * 拉起浏览器（避免设置页轮询时反复弹窗），只有桥已在运行时才报告真实状态。
 */
export async function getGeminiWebBridgeStatus(): Promise<{
  installed: boolean;
  loggedIn: boolean | null;
  health: GeminiWebBridgeHealth | null;
}> {
  let health: GeminiWebBridgeHealth | null = null;
  try {
    health = await bridgeRequest<GeminiWebBridgeHealth>('GET', '/health', undefined, 1200);
  } catch {
    health = null;
  }
  const chromeCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ];
  const installed = process.platform !== 'darwin' || chromeCandidates.some((candidate) => existsSync(candidate));
  return {
    installed,
    loggedIn: health?.ready ? health.loggedIn : null,
    health,
  };
}

/** 前置浏览器窗口（登录/查看会话）。桥未运行时会先把它拉起来。 */
export async function openGeminiWebLoginWindow(): Promise<{ loggedIn: boolean }> {
  const health = await ensureGeminiWebBridge();
  await bridgeRequest('POST', '/auth/open').catch(() => {});
  return { loggedIn: health.loggedIn };
}

export function assertGeminiWebInstalled(installed: boolean): void {
  if (!installed) {
    throw new AppError('本机未找到 Chrome，无法运行 Gemini 网页桥。', {
      code: 'GEMINI_WEB_NOT_INSTALLED',
      statusCode: 400,
    });
  }
}
