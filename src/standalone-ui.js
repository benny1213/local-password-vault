#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { PasswordVault } from './vault.js';
import { startWebServer } from './web-ui.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--') && i + 1 < argv.length) {
      out[arg.slice(2)] = argv[++i];
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const vault = new PasswordVault();
const port = Number(process.env.VAULT_PORT || args.port || 19527);
const ui = await startWebServer(vault, { port });

const target = new URL(ui.url);
const mode = args.mode || (args.url || args.name || args.username ? 'add' : 'list');
target.searchParams.set('mode', mode);
if (args.url) target.searchParams.set('url', args.url);
if (args.name) target.searchParams.set('name', args.name);
if (args.username) target.searchParams.set('username', args.username);

const targetUrl = target.toString();
console.log(`本地密码箱已启动: ${targetUrl}`);
console.log(`密码库文件: ${vault.vaultPath}`);
console.log('按 Ctrl+C 退出');

const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
execFile(cmd, [targetUrl], () => {});
