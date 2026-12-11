#!/usr/bin/env node
// tsc 只编译 .ts:geminiweb 的浏览器桥(gemini-web-bridge.mjs)是运行时
// 加载的独立脚本,构建后必须手动带进 dist-server,否则运行中的服务找不到
// 桥脚本,geminiweb 回合会直接报"脚本缺失"。
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const source = path.join(
  root,
  'server/modules/providers/list/geminiweb/bridge/gemini-web-bridge.mjs',
);
const targetDir = path.join(
  root,
  'dist-server/server/modules/providers/list/geminiweb/bridge',
);

mkdirSync(targetDir, { recursive: true });
copyFileSync(source, path.join(targetDir, 'gemini-web-bridge.mjs'));
console.log('Copied gemini-web-bridge.mjs into dist-server.');
