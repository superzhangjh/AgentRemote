#!/usr/bin/env node
/**
 * Gemini 网页版浏览器桥（CloudCLI `geminiweb` provider 的执行端）。
 *
 * 长驻进程：用 Playwright 驱动本机 Chrome 加载 gemini.google.com，把对话界面
 * 包装成简单的 HTTP API，供 CloudCLI 服务端提交回合、轮询回复。它不经过
 * TypeScript 构建，直接 `node gemini-web-bridge.mjs` 运行。
 *
 * - 登录：未登录时窗口停在 Google 登录页，用户手动完成登录后自动就绪；
 *   `POST /auth/open` 把窗口前置。登录态保存在独立 profile 目录。
 * - 会话：每个网页会话有 conversationId（URL `/app/<hex>`）；新回合完成后
 *   追加写 transcript JSONL，供 CloudCLI 会话历史读取。
 * - 无壳依赖：优先复用 `playwright`，其次 `playwright-core` + 本机 Chrome。
 */

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, appendFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const require = createRequire(import.meta.url);

const PORT = Number(process.env.GEMINI_WEB_BRIDGE_PORT || 8791);
const HEADLESS = process.env.GEMINI_WEB_BRIDGE_HEADLESS === '1';
const HOST = '127.0.0.1';
const GEMINI_HOME_URL = 'https://gemini.google.com/app';
const DATA_DIR = process.env.GEMINI_WEB_BRIDGE_DATA_DIR
  || path.join(os.homedir(), '.cloudcli', 'gemini-web');
const PROFILE_DIR = path.join(DATA_DIR, 'profile');
const TRANSCRIPTS_DIR = path.join(DATA_DIR, 'transcripts');
const POLL_INTERVAL_MS = 600;
const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const STABLE_ROUNDS_FOR_DONE = 3;

const MACOS_CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

function resolvePlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return { name, pw: require(name) };
    } catch {
      // 尝试下一个包名。
    }
  }
  console.error('[gemini-web-bridge] 需要 playwright 或 playwright-core：在 cloudcli 目录执行 `npm install --no-save --no-package-lock playwright-core` 后重试。');
  process.exit(2);
}

function resolveChromeExecutable(pw) {
  const fromEnv = process.env.GEMINI_WEB_BRIDGE_CHROME?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  if (process.platform === 'darwin') {
    for (const candidate of MACOS_CHROME_CANDIDATES) {
      if (existsSync(candidate)) return candidate;
    }
  }
  try {
    return pw.chromium.executablePath();
  } catch {
    return undefined;
  }
}

/** 连续文本选择器兜底：返回最后一个可见命中的元素（对话页历史在前、新回复在后）。 */
async function queryLast(page, selectors, timeoutMs = 5000) {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).last();
      await locator.waitFor({ state: 'visible', timeout: timeoutMs });
      return locator;
    } catch {
      // 试下一个选择器。
    }
  }
  return null;
}

/** 读取当前页面最后一个回复元素的文本；没有任何回复时返回空串。 */
async function readLastReplyText(page) {
  for (const selector of RESPONSE_SELECTORS) {
    const locator = page.locator(selector).last();
    if ((await locator.count()) > 0) {
      const text = (await locator.innerText().catch(() => '')).trim();
      if (text) return text;
    }
  }
  return '';
}

/** 连续文本选择器兜底：返回第一个可见命中的元素。 */
async function queryFirst(page, selectors, timeoutMs = 5000) {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      await locator.waitFor({ state: 'visible', timeout: timeoutMs });
      return locator;
    } catch {
      // 试下一个选择器。
    }
  }
  return null;
}

const INPUT_SELECTORS = [
  'rich-textarea .ql-editor',
  'div[contenteditable="true"][role="textbox"]',
  'div[contenteditable="true"]',
];

const RESPONSE_SELECTORS = [
  'model-response message-content',
  'model-response .markdown',
  'model-response',
  'message-content',
];

const SEND_BUTTON_SELECTORS = [
  'button[aria-label*="Send"]',
  'button[aria-label*="发送"]',
  'button[mattooltip*="Send"]',
];

const STOP_BUTTON_SELECTORS = [
  'button[aria-label*="Stop"]',
  'button[aria-label*="停止"]',
];

function readConversationIdFromUrl(url) {
  const match = /gemini\.google\.com\/app\/([0-9a-f]{8,})/i.exec(url || '');
  return match ? match[1] : null;
}

class GeminiWebBridge {
  constructor() {
    this.turns = new Map();
    this.currentTurnId = null;
    this.loggedIn = false;
    this.ready = false;
    this.context = null;
    this.page = null;
  }

  async start() {
    const { pw } = resolvePlaywright();
    const executablePath = resolveChromeExecutable(pw);
    mkdirSync(PROFILE_DIR, { recursive: true });
    mkdirSync(TRANSCRIPTS_DIR, { recursive: true });
    console.log(`[gemini-web-bridge] 启动浏览器（headless=${HEADLESS}，内核=${executablePath ?? 'playwright 内置'}）`);
    this.context = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
      headless: HEADLESS,
      ...(executablePath ? { executablePath } : {}),
      viewport: HEADLESS ? { width: 1440, height: 900 } : null,
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-blink-features=AutomationControlled',
      ],
    });
    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    this.page = this.context.pages()[0] ?? await this.context.newPage();
    await this.openGemini();
    // 后台轮询登录态：跳到 Google 登录页或输入框消失都视为未登录。
    void this.watchAuthLoop();
    this.ready = true;
  }

  async openGemini() {
    try {
      await this.page.goto(GEMINI_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (error) {
      console.warn('[gemini-web-bridge] 首次打开页面超时，继续以轮询判断登录态:', error instanceof Error ? error.message : error);
    }
  }

  /** 独立的登录态看门狗：不阻塞回合，页面一旦需要登录立刻反映到 /health。 */
  async watchAuthLoop() {
    for (;;) {
      try {
        this.loggedIn = await this.detectLoggedIn(1500);
      } catch {
        // 页面导航中，下一轮再判。
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  /** 判断当前页面是否处于可用对话状态（已登录且输入框就绪）。 */
  async detectLoggedIn(waitTimeoutMs) {
    const url = this.page.url();
    if (url.includes('accounts.google.com') || url.includes('ServiceLogin')) {
      return false;
    }
    // 未登录的访客页面同样渲染输入框和疑似登录入口，文本/选择器判断都不可靠；
    // 以 Google 账号会话 cookie（__Secure-1PSID*）为准。
    const cookies = await this.context.cookies('https://gemini.google.com');
    const hasGoogleSession = cookies.some((cookie) => (
      cookie.name === '__Secure-1PSID'
      || cookie.name === '__Secure-1PSIDTS'
      || cookie.name === 'SAPISID'
    ) && cookie.value);
    if (!hasGoogleSession) {
      return false;
    }
    const input = await queryFirst(this.page, INPUT_SELECTORS, waitTimeoutMs);
    return Boolean(input);
  }

  async bringToFront() {
    try {
      if (!HEADLESS) await this.page.bringToFront();
    } catch {
      // 窗口可能被系统管理，忽略前置失败。
    }
  }

  ensureReadyForSend() {
    if (!this.ready || !this.page) throw new Error('桥尚未完成浏览器启动，请稍后重试。');
    if (this.currentTurnId) throw new Error('上一次回合仍在运行，请等待完成或先中止。');
  }

  async sendTurn(turnId, prompt, conversationId) {
    const page = this.page;
    const turn = { status: 'running', text: '', delta: '', conversationId: conversationId ?? null, error: null, aborted: false, startedAt: Date.now() };
    this.turns.set(turnId, turn);
    this.currentTurnId = turnId;
    void this.runTurn(turnId, prompt, conversationId, turn, page).catch((error) => {
      turn.status = 'error';
      turn.error = error instanceof Error ? error.message : String(error);
    }).finally(() => {
      if (this.currentTurnId === turnId) this.currentTurnId = null;
    });
  }

  async runTurn(turnId, prompt, conversationId, turn, page) {
    if (!(await this.detectLoggedIn(3000))) {
      await this.bringToFront();
      throw new Error('未登录 Google 账号：请在弹出的浏览器窗口完成登录后重试。');
    }

    // 续会话先回到原对话页，并等历史回复渲染完成——网页端在历史未加载
    // 完成时提交消息会丢失先前的上下文。
    if (conversationId) {
      await page.goto(`https://gemini.google.com/app/${conversationId}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await queryLast(page, RESPONSE_SELECTORS, 10_000);
      await page.waitForTimeout(1500);
    } else if (!page.url().startsWith('https://gemini.google.com/app')) {
      await page.goto(GEMINI_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }

    const input = await queryFirst(page, INPUT_SELECTORS, 10_000);
    if (!input) {
      await this.bringToFront();
      throw new Error('未找到 Gemini 输入框（页面可能改版或尚未登录）。');
    }

    // 发送前的最后一个回复即"基线"：新回合的回复必须与它不同，
    // 否则会把续会话页面里的历史回复当成新回复抓回去。
    const baselineText = await readLastReplyText(page);

    await input.click();
    await page.keyboard.insertText(prompt);
    await page.waitForTimeout(300);

    const sendButton = await queryFirst(page, SEND_BUTTON_SELECTORS, 2000);
    if (sendButton) {
      await sendButton.click().catch(() => {});
    } else {
      await page.keyboard.press('Enter');
    }

    // 新会话在首个回合提交后 URL 会出现 conversationId。
    if (!turn.conversationId) {
      try {
        await page.waitForURL(/\/app\/[0-9a-f]{8,}/i, { timeout: 15_000 });
      } catch {
        // 部分改版可能不改变 URL，继续以轮询回复为准。
      }
    }
    turn.conversationId = readConversationIdFromUrl(page.url()) ?? turn.conversationId ?? null;

    await this.pollTurnReply(turn, page, baselineText);
    turn.status = turn.aborted ? 'aborted' : 'done';
    this.appendTranscript(turn.conversationId, [
      { type: 'user', content: prompt, ts: new Date(turn.startedAt).toISOString() },
      { type: 'gemini', content: turn.text, model: 'web', ts: new Date().toISOString() },
    ]);
  }

  /** 轮询最后一个回复元素的文本；与发送前基线不同且稳定即视为回合完成。 */
  async pollTurnReply(turn, page, baselineText) {
    let stableRounds = 0;
    let lastText = baselineText;
    while (Date.now() - turn.startedAt < TURN_TIMEOUT_MS) {
      if (turn.aborted) {
        turn.text = lastText === baselineText ? '' : lastText;
        return;
      }
      if (page.url().includes('accounts.google.com')) {
        throw new Error('登录已过期：请重新打开登录窗口完成 Google 登录。');
      }
      const text = await readLastReplyText(page);
      if (text && text !== baselineText) {
        turn.text = text;
        const stopVisible = await queryFirst(page, STOP_BUTTON_SELECTORS, 300);
        stableRounds = text === lastText && !stopVisible ? stableRounds + 1 : 0;
        lastText = text;
        if (stableRounds >= STABLE_ROUNDS_FOR_DONE) {
          return;
        }
      } else {
        stableRounds = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    turn.text = lastText === baselineText ? '' : lastText;
    throw new Error('回合等待超过 10 分钟，已停止。');
  }

  async abortTurn(turnId) {
    const turn = this.turns.get(turnId);
    if (!turn) return { aborted: false };
    turn.aborted = true;
    const stop = this.page ? await queryFirst(this.page, STOP_BUTTON_SELECTORS, 500) : null;
    if (stop) await stop.click().catch(() => {});
    return { aborted: true };
  }

  appendTranscript(conversationId, rows) {
    const key = conversationId || 'unassigned';
    try {
      const lines = rows.map((row) => JSON.stringify({ ...row, conversationId: conversationId ?? null })).join('\n');
      appendFileSync(path.join(TRANSCRIPTS_DIR, `${key}.jsonl`), `${lines}\n`, 'utf8');
    } catch (error) {
      console.warn('[gemini-web-bridge] transcript 写入失败:', error instanceof Error ? error.message : error);
    }
  }

  snapshotTurn(turnId) {
    const turn = this.turns.get(turnId);
    if (!turn) return null;
    return {
      status: turn.status,
      text: turn.text,
      conversationId: turn.conversationId,
      error: turn.error,
      aborted: turn.aborted,
    };
  }

  async startHttpServer() {
    const server = http.createServer((request, response) => {
      void this.handleRequest(request, response);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, HOST, () => resolve());
    });
    console.log(`[gemini-web-bridge] HTTP API 已就绪：http://${HOST}:${PORT}`);
  }

  async handleRequest(request, response) {
    const sendJson = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    const readBody = async () => new Promise((resolve) => {
      let data = '';
      request.on('data', (chunk) => { data += chunk; });
      request.on('end', () => resolve(data));
    });

    try {
      const url = new URL(request.url ?? '/', `http://${HOST}:${PORT}`);
      if (request.method === 'GET' && url.pathname === '/health') {
        sendJson(200, {
          ok: true,
          ready: this.ready,
          loggedIn: this.ready ? this.loggedIn : false,
          busy: Boolean(this.currentTurnId),
          headless: HEADLESS,
          pid: process.pid,
        });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/auth/open') {
        await this.bringToFront();
        sendJson(200, { ok: true });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/send') {
        const body = JSON.parse((await readBody()) || '{}');
        const turnId = typeof body.turnId === 'string' && body.turnId ? body.turnId : `turn_${Date.now()}`;
        const prompt = typeof body.prompt === 'string' ? body.prompt : '';
        const conversationId = typeof body.conversationId === 'string' && body.conversationId ? body.conversationId : null;
        if (!prompt.trim()) {
          sendJson(400, { ok: false, error: 'prompt 不能为空' });
          return;
        }
        try {
          this.ensureReadyForSend();
        } catch (error) {
          sendJson(409, { ok: false, error: error instanceof Error ? error.message : String(error) });
          return;
        }
        void this.sendTurn(turnId, prompt, conversationId);
        sendJson(202, { ok: true, turnId });
        return;
      }
      const turnMatch = /^\/turn\/([^/]+)$/.exec(url.pathname);
      if (request.method === 'GET' && turnMatch) {
        const snapshot = this.snapshotTurn(turnMatch[1]);
        if (!snapshot) {
          sendJson(404, { ok: false, error: '未知 turnId' });
          return;
        }
        sendJson(200, { ok: true, ...snapshot });
        return;
      }
      const abortMatch = /^\/turn\/([^/]+)\/abort$/.exec(url.pathname);
      if (request.method === 'POST' && abortMatch) {
        sendJson(200, { ok: true, ...(await this.abortTurn(abortMatch[1])) });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/debug/screenshot') {
        const file = '/tmp/gemini-web-debug.png';
        if (this.page) await this.page.screenshot({ path: file });
        sendJson(200, { ok: true, file: existsSync(file) ? file : null, url: this.page?.url() ?? null });
        return;
      }
      sendJson(404, { ok: false, error: 'Not Found' });
    } catch (error) {
      sendJson(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

const bridge = new GeminiWebBridge();
await bridge.startHttpServer();
await bridge.start();
