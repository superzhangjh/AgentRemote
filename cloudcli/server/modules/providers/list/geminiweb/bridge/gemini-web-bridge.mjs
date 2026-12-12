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
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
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
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
// Gemini 对话中需 @ 提及连接器才会挂载本地 MCP 工具;置空则不加提及。
const CONNECTOR_MENTION = process.env.GEMINI_WEB_CONNECTOR_MENTION?.trim() ?? 'Gemini Local Mcp';
// 网页对 MCP 工具调用会弹「允许」授权,无人值守场景默认自动批准。
const AUTO_ALLOW = process.env.GEMINI_WEB_AUTO_ALLOW !== '0';
// 新锚点未绑定时优先打开的默认会话(已授权本地 MCP、可读写仓库的既有会话)。
const SESSION_TITLE = process.env.GEMINI_WEB_SESSION_TITLE?.trim() ?? 'Local Mcp Stockstock';
const TOOL_HINT = process.env.GEMINI_WEB_TOOL_HINT !== '0';
// 工具指引中的默认仓库路径(告知 Gemini 常用工作区,非硬限制;根范围由 gemini-mcp 服务端控制)。
const PROJECT_ROOT = process.env.GEMINI_WEB_PROJECT_ROOT?.trim() || '/Users/zhangjianhong/project/StockStock';
const POLL_INTERVAL_MS = 600;
// 复杂任务(读多文件+分析+修复)可能远超 10 分钟,默认 30 分钟,可配置。
const TURN_TIMEOUT_MS = Number(process.env.GEMINI_WEB_TURN_TIMEOUT_MS || 30 * 60 * 1000);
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

/** 读取当前页面最后一个回复元素，从渲染后的 DOM 递归转换出 Markdown
 *  (innerText 会丢失粗体/列表/代码/标题等全部格式信息,导致 CloudCLI
 *  端排版退化为纯文本)。没有任何回复时返回空串。 */
async function readLastReplyText(page) {
  const scope = page.locator('model-response').last();
  if ((await scope.count()) === 0) return '';
  return scope
    .evaluate((el) => {
      function domToMd(node) {
        if (node.nodeType === 3) return node.textContent || '';
        if (node.nodeType !== 1) return '';
        const tag = node.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG' || tag === 'BUTTON') return '';
        const cls = String(node.className || '');
        if (/visually-hidden|sr-only/.test(cls) || node.getAttribute('aria-hidden') === 'true') return '';
        const kids = Array.from(node.childNodes).map(domToMd).join('');
        switch (tag) {
          case 'P':
            return kids + '\n\n';
          case 'BR':
            return '\n';
          case 'LI':
            return '- ' + kids.trim() + '\n';
          case 'UL':
            return '\n' + kids;
          case 'OL':
            return '\n' + kids;
          case 'STRONG':
          case 'B': {
            const t = kids.trim();
            return t ? '**' + t + '**' : kids;
          }
          case 'EM':
          case 'I': {
            const t = kids.trim();
            return t ? '*' + t + '*' : kids;
          }
          case 'CODE':
            return kids.includes('\n') ? kids : '`' + kids + '`';
          case 'PRE':
            return '\n```\n' + kids + '\n```\n';
          case 'H1':
            return '# ' + kids + '\n\n';
          case 'H2':
            return '## ' + kids + '\n\n';
          case 'H3':
            return '### ' + kids + '\n\n';
          case 'H4':
          case 'H5':
          case 'H6':
            return '#### ' + kids + '\n\n';
          case 'TR':
            return (
              '| ' +
              Array.from(node.children)
                .map((td) => (td.textContent || '').trim())
                .join(' | ') +
              ' |\n'
            );
          case 'TABLE':
            return '\n' + kids + '\n';
          case 'A': {
            const href = node.getAttribute('href');
            return href ? '[' + kids + '](' + href + ')' : kids;
          }
          default:
            return kids;
        }
      }
      return domToMd(el)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    })
    .catch(() => '');
}

/** 从回复文本解析选择题选项:连续的「A. / A) / A、」行,2-6 个视为选择题。 */
function parseChoicesFromText(text) {
  const lines = String(text).split('\n').map((line) => line.trim()).filter(Boolean);
  const optionRe = /^(?:[-*•]\s*)?(?:\(?([A-Fa-f])[).、.:：]\s*)(.+)$/;
  const choices = [];
  for (const line of lines) {
    const match = optionRe.exec(line);
    if (match) {
      choices.push({ label: `${match[1].toUpperCase()}. ${match[2]}`.trim() });
    } else if (choices.length >= 2) {
      break;
    } else if (choices.length > 0) {
      choices.length = 0;
    }
  }
  return choices.length >= 2 && choices.length <= 6 ? choices : [];
}

/** 读取当前页面最后一个回复元素文本,并尝试解析其中的选择题选项。 */
async function readChoices(page) {
  const text = await readLastReplyText(page);
  return parseChoicesFromText(text);
}

/** 把文本送进 Gemini 输入框并发送(供回合消息与选择题回答复用)。 */
async function sendIntoPage(page, text) {
  const input = await queryFirst(page, INPUT_SELECTORS, 10_000);
  if (!input) {
    throw new Error('未找到 Gemini 输入框（页面可能改版或尚未登录）。');
  }
  await input.click();
  await page.keyboard.insertText(text);
  await page.waitForTimeout(300);
  const sendButton = await queryFirst(page, SEND_BUTTON_SELECTORS, 2000);
  if (sendButton) {
    await sendButton.click().catch(() => {});
  } else {
    await page.keyboard.press('Enter');
  }
}

/** 在输入框中通过 @ 菜单提及连接器（渲染成 chip 才会挂载本地 MCP 工具）。
 *  返回 true=已成功提及；false=菜单里没找到（此时 @文本 已留在输入框作纯文本保底）。 */
async function mentionConnector(page, connectorName) {
  await page.keyboard.insertText('@');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await page.keyboard.insertText(connectorName);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const item = await queryFirst(page, [
    `[role="option"]:has-text("${connectorName}")`,
    `[role="menuitem"]:has-text("${connectorName}")`,
    `[role="button"]:has-text("${connectorName}")`,
    `text=${connectorName}`,
  ], 5000);
  if (!item) {
    await page.keyboard.press('Escape').catch(() => {});
    return false;
  }
  await item.click().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 600));
  return true;
}

/** 点击 MCP 授权卡片上的「允许」:先点文本,不生效则点可点击祖先,再不生效
 *  用坐标点击。点击后校验提示消失。返回是否成功。 */
async function tryClickAllow(page) {
  const allowText = page.getByText(/^\s*允许\s*$/).first();
  if ((await allowText.count().catch(() => 0)) === 0) return false;
  // 1) 直接点击文本元素
  await allowText.click().catch(() => {});
  await page.waitForTimeout(1500);
  if ((await allowText.count().catch(() => 0)) === 0) return true;
  // 2) 点击文本所属的可点击祖先(button / role=button)
  const ancestors = allowText.locator('xpath=ancestor::button[1] | ancestor::*[@role="button"][1] | ancestor::mat-button[1]');
  if ((await ancestors.count().catch(() => 0)) > 0) {
    await ancestors.first().click().catch(() => {});
    await page.waitForTimeout(1500);
    if ((await allowText.count().catch(() => 0)) === 0) return true;
  }
  // 3) 坐标点击文本元素中心
  try {
    const box = await allowText.boundingBox();
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(1500);
    if ((await allowText.count().catch(() => 0)) === 0) return true;
  } catch {
    // 元素可能已消失。
  }
  return false;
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
    this.turnQueue = [];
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
    // ready 之前先同步完成一次登录判定:runtime 在 ready=true 后立即读
    // /health,若此时 loggedIn 还是初始 false,首个回合会被误拒成
    // 「尚未登录」。cookie 判定不受页面渲染进度影响,一轮即可得到准确值。
    this.loggedIn = await this.detectLoggedIn(15_000);
    // 后台轮询登录态：跳到 Google 登录页或输入框消失都视为未登录;
    // 浏览器/页面被关闭时在此自动重启浏览器。
    void this.watchAuthLoop();
    // 后台自动批准 MCP/命令授权(「允许」浮层与卡片),无人值守必需。
    void this.watchApprovalsLoop();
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
    if (this.authLoopRunning) return;
    this.authLoopRunning = true;
    for (;;) {
      try {
        this.loggedIn = await this.detectLoggedIn(1500);
      } catch {
        // 页面导航中，下一轮再判。
      }
      // 浏览器/页面被手动关闭(Cookie 探测抛错即视为死亡):自动重启,
      // 保持服务可用,不用等下一次回合失败。
      // 网络断开/代理异常时页面会停在错误页(ERR_CONNECTION_CLOSED 等):
      // 定期重载,网络恢复后自动回到登录态,不需要人工干预。
      try {
        const pageTitle = await this.page.title();
        if (/无法访问此网站|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|无法访问/i.test(pageTitle)) {
          console.warn('[gemini-web-bridge] 页面网络错误（代理或网络未恢复），90 秒后重载…');
          await new Promise((resolve) => setTimeout(resolve, 90_000));
          await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
          continue;
        }
      } catch {
        // 页面可能正在导航，下一轮再判。
      }
      let browserAlive = true;
      try {
        await this.context.cookies('https://gemini.google.com');
        browserAlive = this.page && !this.page.isClosed();
      } catch {
        browserAlive = false;
      }
      if (!browserAlive) {
        console.warn('[gemini-web-bridge] 浏览器已关闭，自动重启…');
        this.ready = false;
        this.loggedIn = false;
        this.context = null;
        this.page = null;
        try {
          await this.start();
          console.warn('[gemini-web-bridge] 浏览器重启完成。');
        } catch (error) {
          console.error('[gemini-web-bridge] 浏览器重启失败:', error instanceof Error ? error.message : error);
        }
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  /** 后台授权监视:持续检测页面上的「允许」按钮/浮层并自动批准。
   *  与回合无关地独立运行——Gemini 会在任何时刻弹授权,尤其是
   *  无人值守期间(没人点就会挂起整个任务)。 */
  async watchApprovalsLoop() {
    if (this.approvalLoopRunning) return;
    this.approvalLoopRunning = true;
    for (;;) {
      try {
        if (AUTO_ALLOW && this.page && !this.page.isClosed() && this.ready) {
          const clicked = await tryClickAllow(this.page);
          if (clicked) console.log('[gemini-web-bridge] 自动批准了 MCP/命令授权');
        }
      } catch {
        // 页面导航中,下一轮再试。
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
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

  /** 把回合放进执行队列:桥只有一套浏览器页面,多会话并发在此串行化,
   *  排队中的回合对 CloudCLI 呈现为 status=queued,互不交叉。 */
  enqueueTurn(turnId, prompt, conversationId, turn) {
    turn.status = 'queued';
    this.turnQueue.push({ turnId, prompt, conversationId, turn });
    this.pumpTurns();
  }

  /** 依次执行队列中的回合;同一时间只有一个回合使用页面。 */
  pumpTurns() {
    if (this.currentTurnId || !this.page) return;
    const next = this.turnQueue.shift();
    if (!next) return;
    const turn = this.turns.get(next.turnId);
    if (!turn || turn.aborted) {
      this.pumpTurns();
      return;
    }
    this.currentTurnId = next.turnId;
    turn.status = 'running';
    turn.startedAt = Date.now();
    void this.runTurn(next.turnId, next.prompt, next.conversationId, turn, this.page)
      .catch((error) => {
        turn.status = 'error';
        turn.error = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        if (this.currentTurnId === next.turnId) this.currentTurnId = null;
        this.pumpTurns();
      });
  }

  async runTurn(turnId, prompt, conversationId, turn, page) {
    await this.ensureBrowserAlive();
    if (!(await this.detectLoggedIn(3000))) {
      await this.bringToFront();
      throw new Error('未登录 Google 账号：请在弹出的浏览器窗口完成登录后重试。');
    }

    // 会话定位:有绑定则深链进入已绑定的网页对话续接;无绑定(新锚点)
    // 优先打开默认工作会话(GEMINI_WEB_SESSION_TITLE,已授权本地 MCP、
    // 可读写仓库),侧栏找不到才回退主页发起新对话。
    const registered = conversationId ? this.getSession(conversationId) : null;
    if (registered?.webId) {
      await this.openConversation(page, registered.webId);
    } else if (await this.tryOpenByTitle(page, SESSION_TITLE, conversationId, turn)) {
      // 首次:绑定到默认工作会话(已授权本地 MCP、可读写仓库)。
    } else {
      await page.goto(GEMINI_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      if (!(await queryFirst(page, INPUT_SELECTORS, 10_000))) {
        await this.bringToFront();
        throw new Error('未找到 Gemini 输入框（页面可能改版或尚未登录）。');
      }
    }

    // 发送前的最后一个回复即"基线"：新回合的回复必须与它不同，
    // 否则会把续会话页面里的历史回复当成新回复抓回去。
    const baselineText = await readLastReplyText(page);

    const input = await queryFirst(page, INPUT_SELECTORS, 10_000);
    if (!input) {
      await this.bringToFront();
      throw new Error('未找到 Gemini 输入框（页面可能改版或尚未登录）。');
    }
    await input.click();

    // 隔离声明:Gemini 账号级记忆(Saved Info)会把之前会话的话题带进新
    // 对话,开头显式声明独立请求可以显著缓解内容漂移。
    let body = `（这是一次全新的独立提问，不要参考你记忆中的任何旧话题）\n${prompt}`;

    // @ 提及连接器:网页对话不通过菜单提及就不会挂载本地 MCP 工具。
    if (CONNECTOR_MENTION) {
      const mentioned = await mentionConnector(page, CONNECTOR_MENTION);
      // 能力指引:告知 Gemini 它拥有的本机工具与仓库范围,否则模糊指令
      // (如「改一下版本号」)会被它当成普通聊天拒绝,而不是主动调用工具。
      const toolHint = TOOL_HINT
        ? `（你已通过 @${CONNECTOR_MENTION} 连接本机工具：可用 read_file / write_file / edit_file / search_text 直接读写 ${PROJECT_ROOT} 仓库。涉及该仓库的请求请直接调用工具完成后再回复，不要询问我是否可以。）\n`
        : '';
      body = mentioned ? `${toolHint}${body}` : `@${CONNECTOR_MENTION} ${toolHint}${body}`;
      console.log(mentioned
        ? '[gemini-web-bridge] 已通过菜单提及连接器并附加工具指引'
        : '[gemini-web-bridge] 提及菜单未找到连接器，保留纯文本 @ 前缀');
    }

    await page.keyboard.insertText(body);
    await page.waitForTimeout(300);
    const sendButton = await queryFirst(page, SEND_BUTTON_SELECTORS, 2000);
    if (sendButton) {
      await sendButton.click().catch(() => {});
    } else {
      await page.keyboard.press('Enter');
    }

    if (!turn.webId) {
      try {
        await page.waitForURL(/\/app\/[0-9a-f]{8,}/i, { timeout: 15_000 });
      } catch {
        // 部分改版可能不改变 URL，继续以轮询回复为准。
      }
    }
    turn.webId = readConversationIdFromUrl(page.url()) ?? turn.webId ?? null;
    if (conversationId && turn.webId && registered?.webId !== turn.webId) {
      this.saveSession(conversationId, turn.webId);
    }

    await this.pollTurnReply(turn, page, baselineText);
    if (turn.status === 'choices') {
      // Gemini 出了选择题:保持 choices 状态等待用户点选(runtime 会把
      // 审批卡片发给前端;answerTurn 提交后恢复 running)。此刻回合尚未
      // 结束,不覆盖状态、不归档 transcript。
      return;
    }
    turn.status = turn.aborted ? 'aborted' : 'done';
    // transcript 按"网页会话 id"归档:与网页会话一一对应,续接时靠
    // sessions.json 里的锚点→网页 id 映射找回会话。
    this.appendTranscript(turn.webId, [
      { type: 'user', content: prompt, ts: new Date(turn.startedAt).toISOString() },
      { type: 'gemini', content: turn.text, model: 'web', ts: new Date().toISOString() },
    ]);
  }

  /** 在侧栏按标题前缀打开默认工作会话(已授权本地 MCP),并把锚点绑定到它。 */
  async tryOpenByTitle(page, titlePrefix, anchorId, turn) {
    const items = await this.listSidebarConversations(page);
    const match = items.find((item) => item.title && item.title.includes(titlePrefix));
    if (!match) return false;
    await page.locator(`a[href="${match.href}"]`).last().click();
    await page.waitForURL(new RegExp(`/app/${match.id}`), { timeout: 20_000 }).catch(() => {});
    // 等历史渲染完成,轮询基线才可靠。
    await queryLast(page, RESPONSE_SELECTORS, 10_000);
    await page.waitForTimeout(600);
    turn.webId = match.id;
    if (anchorId) this.saveSession(anchorId, match.id);
    return true;
  }


  /** 轮询最后一个回复元素的文本；完成判定以「停止按钮消失」为主导。
   *  回复完成后网页会弹出推荐卡片等动画元素,回复文本持续微变,按文本
   *  相等判定永远无法收敛;光标类装饰字符在 clean() 里剔除。 */
  async pollTurnReply(turn, page, baselineText) {
    const clean = (value) => String(value || '').replace(/[\u2588\u258d\u258f\u00b7\u2022\u25c6\u258c]/g, '').trim();
    const baseline = clean(baselineText);
    let stableStopRounds = 0;
    let lastText = baseline;
    while (Date.now() - turn.startedAt < TURN_TIMEOUT_MS) {
      if (turn.aborted) {
        turn.text = lastText === baseline ? '' : lastText;
        return;
      }
      if (page.url().includes('accounts.google.com')) {
        throw new Error('登录已过期：请重新打开登录窗口完成 Google 登录。');
      }
      const text = clean(await readLastReplyText(page));
      if (text && text !== baseline) {
        if (text.length > (turn.text || '').length) {
          turn.text = text;
        }
        const stopVisible = await queryFirst(page, STOP_BUTTON_SELECTORS, 300);
        if (AUTO_ALLOW) {
          // MCP 工具调用会弹「允许」授权,自动批准以支持无人值守。
          if (await tryClickAllow(this.page)) {
            console.log('[gemini-web-bridge] 检测到 MCP 授权提示，自动点击允许');
            stableStopRounds = 0;
          }
        }
        stableStopRounds = stopVisible ? 0 : stableStopRounds + 1;
        lastText = text;
        if (stableStopRounds >= STABLE_ROUNDS_FOR_DONE + 2) {
          // 回复稳定后,从文本解析 Gemini 是否出了选择题(连续 A./B./C. 行)。
          const choices = parseChoicesFromText(lastText);
          if (!turn.aborted && choices.length >= 2) {
            turn.choices = choices;
            turn.status = 'choices';
            return;
          }
          return;
        }
      } else {
        stableStopRounds = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    turn.text = lastText === baseline ? '' : lastText;
    throw new Error('回合等待超过 30 分钟，已停止。');
  }

  async abortTurn(turnId) {
    const turn = this.turns.get(turnId);
    if (!turn) return { aborted: false };
    turn.aborted = true;
    if (turn.status === 'queued') {
      // 还在队列里:直接标记结束,等 pump 跳过它。
      turn.status = 'aborted';
      this.turnQueue = this.turnQueue.filter((entry) => entry.turnId !== turnId);
      return { aborted: true };
    }
    const stop = this.page ? await queryFirst(this.page, STOP_BUTTON_SELECTORS, 500) : null;
    if (stop) await stop.click().catch(() => {});
    return { aborted: true };
  }

  /** 用户在 CloudCLI(手机/网页)点选了选择题:把所选选项作为消息发回 Gemini,并继续等待其响应。 */
  async answerTurn(turnId, indices, skip) {
    const turn = this.turns.get(turnId);
    if (!turn) return { ok: false, error: '未知 turnId' };
    if (skip) {
      turn.choices = [];
      turn.status = 'done';
      return { ok: true, skipped: true };
    }
    const index = Array.isArray(indices) && indices.length > 0 ? indices[0] : null;
    if (index === null || typeof index !== 'number' || !this.page
      || !Array.isArray(turn.choices) || !turn.choices[index]) {
      return { ok: false, error: '缺少有效的选项序号' };
    }
    const label = turn.choices[index].label;
    turn.startedAt = Date.now();
    turn.status = 'running';
    turn.choices = [];
    await sendIntoPage(this.page, label);
    const baselineText = await readLastReplyText(this.page);
    turn.status = 'running';
    void this.pollTurnReply(turn, this.page, baselineText).then(() => {
      // 选择题之后的回合完成:归档该轮(选项 + Gemini 的回应);若又出了
      // 连环选择题,状态会停在 choices,由下一次点选继续驱动。
      if (turn.status === 'done') {
        this.appendTranscript(turn.webId, [
          { type: 'user', content: label, ts: new Date().toISOString() },
          { type: 'gemini', content: turn.text, model: 'web', ts: new Date().toISOString() },
        ]);
      }
    }).catch((error) => {
      turn.status = 'error';
      turn.error = error instanceof Error ? error.message : String(error);
    });
    return { ok: true, answered: true };
  }

  /** 确认浏览器上下文存活;被关闭时重新启动并打开 Gemini 页面。 */
  async ensureBrowserAlive() {
    let alive = true;
    try {
      await this.context.cookies('https://gemini.google.com');
      alive = Boolean(this.page) && !this.page.isClosed();
    } catch {
      alive = false;
    }
    if (alive) return;
    console.warn('[gemini-web-bridge] 检测到浏览器已关闭，重启中…');
    this.ready = false;
    this.loggedIn = false;
    this.context = null;
    this.page = null;
    await this.start();
    await this.openGemini();
  }

  /** 读取锚点→网页会话 id 的持久映射。 */
  getSession(anchorId) {
    try {
      return JSON.parse(readFileSync(SESSIONS_FILE, 'utf8'))[anchorId] ?? null;
    } catch {
      return null;
    }
  }

  /** 读取锚点→网页会话 id 的持久映射。 */
  loadSessions() {
    try {
      return JSON.parse(readFileSync(SESSIONS_FILE, 'utf8'));
    } catch {
      return {};
    }
  }

  saveSession(anchorId, webId) {
    try {
      const all = (() => {
        try {
          return JSON.parse(readFileSync(SESSIONS_FILE, 'utf8'));
        } catch {
          return {};
        }
      })();
      all[anchorId] = { webId, updatedAt: new Date().toISOString() };
      writeFileSync(SESSIONS_FILE, JSON.stringify(all, null, 1), 'utf8');
    } catch (error) {
      console.warn('[gemini-web-bridge] sessions.json 写入失败:', error instanceof Error ? error.message : error);
    }
  }

  /** 解析侧栏会话列表:返回 [{id, href, title}](Playwright locator 穿透 open shadow DOM)。 */
  async listSidebarConversations(page) {
    const links = page.locator('a[href*="/app/"]');
    const count = await links.count();
    const items = [];
    for (let i = 0; i < count; i += 1) {
      const item = links.nth(i);
      const href = await item.getAttribute('href').catch(() => null);
      if (!href) continue;
      const id = readConversationIdFromUrl(href.startsWith('http') ? href : `https://gemini.google.com${href}`);
      if (!id) continue;
      const title = (await item.innerText().catch(() => '')).trim().slice(0, 80);
      items.push({ id, href, title });
    }
    return items;
  }

  /** 打开 webId 对应的会话:优先深链直达(实测可靠),异常时回退侧栏点击。 */
  async openConversation(page, webId) {
    await page.goto(`https://gemini.google.com/app/${webId}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    // 等历史渲染完成,轮询基线才可靠。
    await queryLast(page, RESPONSE_SELECTORS, 12_000);
    if (page.url().includes(webId)) {
      await page.waitForTimeout(800);
      return;
    }
    // 深链被重定向时回退:解析侧栏,点击目标会话条目(SPA 内部导航)。
    const items = await this.listSidebarConversations(page);
    const match = items.find((item) => item.id === webId);
    if (!match) {
      await this.bringToFront();
      throw new Error(`Gemini 侧栏中未找到会话 ${webId}（可见 ${items.length} 条）。它可能已被删除或超出侧栏加载范围；也可以在 Gemini 网页手动打开该会话后重试。`);
    }
    await page.locator(`a[href="${match.href}"]`).last().click();
    await page.waitForURL(new RegExp(`/app/${webId}(?:$|[/?#])`), { timeout: 20_000 }).catch(() => {});
    if (!page.url().includes(webId)) {
      throw new Error('点击侧栏会话后未能进入目标会话页。');
    }
    await queryLast(page, RESPONSE_SELECTORS, 12_000);
    await page.waitForTimeout(800);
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
      choices: turn.choices ?? [],
      conversationId: turn.webId,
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
        if (!this.ready || !this.page) {
          sendJson(503, { ok: false, error: '桥尚未完成浏览器启动，请稍后重试。' });
          return;
        }
        const turn = {
          status: 'queued',
          text: '',
          choices: [],
          conversationId,
          webId: null,
          prompt,
          error: null,
          aborted: false,
          startedAt: null,
        };
        this.turns.set(turnId, turn);
        this.enqueueTurn(turnId, prompt, conversationId, turn);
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
      const answerMatch = /^\/turn\/([^/]+)\/answer$/.exec(url.pathname);
      if (request.method === 'POST' && answerMatch) {
        const body = JSON.parse((await readBody()) || '{}');
        const indices = Array.isArray(body.indices) ? body.indices.filter((n) => Number.isInteger(n)) : [];
        sendJson(200, { ok: true, ...(await this.answerTurn(answerMatch[1], indices, Boolean(body.skip))) });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/debug/screenshot') {
        const file = '/tmp/gemini-web-debug.png';
        if (this.page) await this.page.screenshot({ path: file });
        sendJson(200, { ok: true, file: existsSync(file) ? file : null, url: this.page?.url() ?? null });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/debug/choices') {
        const choices = this.page ? await readChoices(this.page) : [];
        const domSample = this.page
          ? await this.page.evaluate(() => {
              const containers = Array.from(document.querySelectorAll('model-response'));
              const root = containers[containers.length - 1];
              if (!root) return { html: '', candidates: 0 };
              const html = root.innerHTML.slice(0, 4000);
              const candidates = {
                inputRadio: root.querySelectorAll('input[type="radio"]').length,
                roleRadio: root.querySelectorAll('[role="radio"]').length,
                matRadio: root.querySelectorAll('mat-radio-button').length,
                anyRadioWord: Array.from(root.querySelectorAll('*')).filter((el) => /radio/i.test(el.tagName) || String(el.className).toLowerCase().includes('radio')).length,
              };
              return { html, candidates };
            })
          : null;
        sendJson(200, { ok: true, choices, url: this.page?.url() ?? null, dom: domSample });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/debug/plus-menu') {
        // 点开输入框旁的「+」工具菜单并截图,用于探测连接器启用入口。
        if (!this.page) { sendJson(503, { ok: false, error: '桥未就绪' }); return; }
        const plus = await queryFirst(this.page, [
          'button[aria-label*="上传和工具"]',
          'button[aria-label*="Upload and tools"]',
          'button[aria-label*="上传"]',
          'button[aria-label*="Add"]',
        ], 3000);
        const clicked = Boolean(plus);
        if (plus) await plus.click().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const file = '/tmp/gemini-plus-menu.png';
        await this.page.screenshot({ path: file }).catch(() => {});
        sendJson(200, { ok: true, clicked, url: this.page.url(), file });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/debug/composer') {
        const buttons = this.page ? this.page.locator('button') : null;
        const count = buttons ? await buttons.count() : 0;
        const list = [];
        for (let i = 0; i < Math.min(count, 40); i += 1) {
          const b = buttons.nth(i);
          const aria = await b.getAttribute('aria-label').catch(() => null);
          const text = (await b.innerText().catch(() => '')).trim().slice(0, 24);
          if (aria || text) list.push({ i, aria, text });
        }
        sendJson(200, { ok: true, count, list });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/debug/menu-wheel') {
        // 菜单浮层内滚动到底,查看被截断的选项。
        if (!this.page) { sendJson(503, { ok: false }); return; }
        await this.page.mouse.move(556, 450);
        for (let i = 0; i < 6; i += 1) {
          await this.page.mouse.wheel(0, 400);
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        const file = '/tmp/gemini-plus-menu2.png';
        await this.page.screenshot({ path: file }).catch(() => {});
        sendJson(200, { ok: true, file });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/debug/model-dropdown') {
        // 打开会话页的模型选择下拉并截图 + 枚举菜单项。
        if (!this.page) { sendJson(503, { ok: false }); return; }
        // 模型按钮:输入框下方区域、文本形如当前模型名(Hydrogen/Neon 等)的按钮。
        const candidates = this.page.locator('button').filter({ hasText: /Hydrogen|Neon|Flash|Pro/ });
        const count = await candidates.count().catch(() => 0);
        const info = [];
        for (let i = 0; i < Math.min(count, 6); i += 1) {
          info.push({ i, text: (await candidates.nth(i).innerText().catch(() => '')).trim().slice(0, 40), aria: await candidates.nth(i).getAttribute('aria-label').catch(() => null) });
        }
        let opened = false;
        if (count > 0) {
          await candidates.last().click().catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 1500));
          opened = true;
        }
        const items = await this.page.getByRole('menuitem').allInnerTexts().catch(() => []);
        let optionTexts = [];
        if (items.length === 0) {
          optionTexts = await this.page.locator('[role="option"], [role="menuitemradio"], [role="button"]').allInnerTexts()
            .then((arr) => arr.map((t) => t.trim().replace(/\n/g, ' ')).filter((t) => t && t.length < 50 && /Neon|Hydrogen|Flash|Pro|模型/.test(t)))
            .catch(() => []);
        }
        const file = '/tmp/gemini-model-menu.png';
        await this.page.screenshot({ path: file }).catch(() => {});
        sendJson(200, { ok: true, opened, info, items, optionTexts, file });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/debug/allow') {
        if (!this.page) { sendJson(503, { ok: false }); return; }
        const clicked = await tryClickAllow(this.page);
        sendJson(200, { ok: true, clicked });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/debug/menu-items') {
        if (!this.page) { sendJson(503, { ok: false }); return; }
        const plus = await queryFirst(this.page, [
          'button[aria-label*="上传和工具"]',
          'button[aria-label*="Upload and tools"]',
        ], 3000);
        if (!plus) { sendJson(200, { ok: false, error: '未找到 + 按钮' }); return; }
        await plus.click().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1500));
        // 菜单是滚动列表:滚到底再枚举,否则底部项(连接器等)不渲染。
        await this.page.mouse.move(556, 450);
        for (let i = 0; i < 8; i += 1) {
          await this.page.mouse.wheel(0, 500);
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        const viaRole = await this.page.getByRole('menuitem').allInnerTexts().catch(() => []);
        let items = viaRole.map((t) => t.trim().replace(/\n/g, ' ')).filter(Boolean);
        if (items.length === 0) {
          items = await this.page.locator('[role="menuitem"], [role="option"], [role="button"]').allInnerTexts()
            .then((arr) => arr.map((t) => t.trim().replace(/\n/g, ' ')).filter((t) => t && t.length < 60));
        }
        sendJson(200, { ok: true, viaRoleCount: viaRole.length, items });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/debug/open-settings') {
        // 点左下角设置齿轮,打开 Gemini 设置面板并截图(查看连接器状态)。
        if (!this.page) { sendJson(503, { ok: false }); return; }
        const gear = await queryFirst(this.page, [
          'button[aria-label*="设置"]',
          'button[aria-label*="Settings"]',
          '[data-test-id="settings-button"]',
        ], 3000);
        if (!gear) { sendJson(200, { ok: false, error: '未找到设置按钮' }); return; }
        await gear.click().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const file = '/tmp/gemini-settings.png';
        await this.page.screenshot({ path: file }).catch(() => {});
        sendJson(200, { ok: true, file });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/debug/menu-full') {
        // 打开 + 菜单 → 滚动到底 → 枚举全部菜单项 → 找到 gemini-mcp/Local Mcp
        // 就点击启用;找不到则点「更多功能」展开后再枚举。全程截图。
        if (!this.page) { sendJson(503, { ok: false }); return; }
        const log = [];
        const plus = await queryFirst(this.page, [
          'button[aria-label*="上传和工具"]',
          'button[aria-label*="Upload and tools"]',
        ], 5000);
        if (!plus) { sendJson(200, { ok: false, error: '未找到 + 按钮' }); return; }
        await plus.click().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const readItems = async () => {
          const nodes = this.page.locator('[role="menuitem"], [role="option"], [role="button"], [role="link"], li');
          const count = Math.min(await nodes.count(), 60);
          const texts = [];
          for (let i = 0; i < count; i += 1) {
            const t = (await nodes.nth(i).innerText().catch(() => '')).trim().replace(/\n/g, ' ');
            if (t && t.length < 80 && !texts.includes(t)) texts.push(t);
          }
          return texts;
        };

        let items = await readItems();
        log.push({ step: 'open', items });

        // 滚动菜单(鼠标悬停在菜单中心区域)
        await this.page.mouse.move(556, 400);
        for (let i = 0; i < 5; i += 1) {
          await this.page.mouse.wheel(0, 500);
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        items = await readItems();
        log.push({ step: 'scrolled', items });

        // 找连接器项(名字含 gemini-mcp / Local Mcp)
        let clicked = null;
        const mcpLoc = this.page.locator('text=/gemini.?mcp|local.?mcp/i');
        const mcpCount = await mcpLoc.count().catch(() => 0);
        if (mcpCount > 0) {
          await mcpLoc.first().click().catch(() => {});
          clicked = 'MCP 菜单项';
          await new Promise((resolve) => setTimeout(resolve, 1500));
        } else {
          // 点「更多功能」展开
          const moreLoc = this.page.locator('text=/更多功能|More tools/i');
          if ((await moreLoc.count().catch(() => 0)) > 0) {
            await moreLoc.first().click().catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 1500));
            items = await readItems();
            log.push({ step: 'more-expanded', items });
            const mcpLoc2 = this.page.locator('text=/gemini.?mcp|local.?mcp/i');
            if ((await mcpLoc2.count().catch(() => 0)) > 0) {
              await mcpLoc2.first().click().catch(() => {});
              clicked = 'MCP 菜单项(更多功能)';
              await new Promise((resolve) => setTimeout(resolve, 1500));
            }
          }
        }
        const file = '/tmp/gemini-menu-full.png';
        await this.page.screenshot({ path: file }).catch(() => {});
        sendJson(200, { ok: true, clicked, log });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/debug/turns') {
        const turns = [];
        for (const [id, t] of this.turns.entries()) {
          turns.push({
            id,
            status: t.status,
            choices: t.choices ?? [],
            webId: t.webId ?? null,
            textLen: (t.text || '').length,
            error: t.error ?? null,
          });
        }
        sendJson(200, { ok: true, turns });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/debug/sidebar') {
        const items = this.page ? await this.listSidebarConversations(this.page) : [];
        const probe = this.page
          ? await (async () => {
              const counts = {};
              for (const selector of ['a', 'a[href]', '[role="link"]', 'nav', 'side-nav', 'mat-sidenav-container', '[href*="app"]']) {
                try {
                  counts[selector] = await this.page.locator(selector).count();
                } catch {
                  counts[selector] = -1;
                }
              }
              const samples = [];
              const anchors = this.page.locator('a');
              const anchorCount = Math.min(await anchors.count(), 20);
              for (let i = 0; i < anchorCount; i += 1) {
                const href = await anchors.nth(i).getAttribute('href').catch(() => null);
                if (href && /app|conversation/i.test(href)) {
                  samples.push({ href, text: (await anchors.nth(i).innerText().catch(() => '')).slice(0, 40) });
                }
              }
              return { counts, samples };
            })()
          : null;
        sendJson(200, { ok: true, items: items.slice(0, 15), total: items.length, probe });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/debug/goto') {
        const body = JSON.parse((await readBody()) || '{}');
        const target = typeof body.url === 'string' && body.url ? body.url : null;
        if (!target || !/^https:\/\/gemini\.google\.com\/app\/[0-9a-f]{8,}$/i.test(target)) {
          sendJson(400, { ok: false, error: 'url 必须是 gemini.google.com/app/<id> 会话链接' });
          return;
        }
        if (!this.page) {
          sendJson(503, { ok: false, error: '桥尚未就绪' });
          return;
        }
        await this.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await new Promise((resolve) => setTimeout(resolve, 4000));
        const choices = await readChoices(this.page);
        sendJson(200, { ok: true, url: this.page.url(), choices });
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
