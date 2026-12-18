import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Try finding an open Chrome DevTools Protocol page target on 127.0.0.1:9222.
 */
async function findCdpPage(urlMatch) {
  const port = Number(process.env.CDP_PORT || 9222);
  let pages;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return null;
    pages = await res.json();
  } catch {
    return null;
  }

  const candidates = (pages || []).filter((p) => p.type === 'page' && p.webSocketDebuggerUrl);
  if (!candidates.length) return null;
  if (urlMatch) {
    const matched = candidates.find((p) => p.url && p.url.includes(urlMatch));
    if (matched) return matched;
  }
  return candidates[0];
}

/**
 * Evaluate a function in a CDP page via Node's built-in WebSocket.
 */
async function cdpEvaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('CDP evaluation timed out'));
    }, 5000);

    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: true },
        }),
      );
    });

    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id === id) {
          clearTimeout(timer);
          ws.close();
          if (msg.error) {
            reject(new Error(msg.error.message || 'CDP error'));
          } else if (msg.result?.exceptionDetails) {
            reject(
              new Error(
                msg.result.exceptionDetails.text || 'Page script exception during autofill',
              ),
            );
          } else {
            resolve(msg.result?.result?.value);
          }
        }
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        reject(err);
      }
    });

    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
    });
  });
}

function buildDomFillScript({
  username,
  password,
  usernameSelector,
  passwordSelector,
  submitSelector,
}) {
  const payload = JSON.stringify({
    username,
    password,
    usernameSelector,
    passwordSelector,
    submitSelector,
  });
  return `(() => {
    const cfg = ${payload};
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const textareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    function findVisible(selector) {
      const list = Array.from(document.querySelectorAll(selector));
      return list.find((el) => el.offsetParent !== null || el.getClientRects().length > 0) || list[0] || null;
    }
    function setVal(el, val) {
      el.focus();
      const setter = el.tagName === 'TEXTAREA' ? textareaSetter : nativeSetter;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    let filledUsername = false;
    let filledPassword = false;
    if (cfg.username && cfg.usernameSelector) {
      const u = findVisible(cfg.usernameSelector);
      if (u) { setVal(u, cfg.username); filledUsername = true; }
    }
    const p = findVisible(cfg.passwordSelector);
    if (p) { setVal(p, cfg.password); filledPassword = true; }
    let clickedSubmit = false;
    if (filledPassword && cfg.submitSelector) {
      const btn = findVisible(cfg.submitSelector);
      if (btn) { btn.click(); clickedSubmit = true; }
    }
    return JSON.stringify({ filledUsername, filledPassword, clickedSubmit, pageUrl: location.href });
  })()`;
}

/**
 * Try filling a matching Google Chrome tab using AppleScript `execute javascript`.
 */
async function tryFillViaChromeAppleScript(urlMatch, fillParams) {
  if (process.platform !== 'darwin') return null;

  const jsExpr = buildDomFillScript(fillParams);
  const escapedJs = jsExpr
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
  const escapedMatch = String(urlMatch || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');

  const script = `
    tell application "Google Chrome"
      if (count of windows) is 0 then return "NO_WINDOW"
      set targetWin to missing value
      set targetTabIdx to 0
      set matchStr to "${escapedMatch}"
      if matchStr is not "" then
        repeat with w in windows
          set idx to 1
          repeat with t in tabs of w
            if (URL of t) contains matchStr then
              set targetWin to w
              set targetTabIdx to idx
              exit repeat
            end if
            set idx to idx + 1
          end repeat
          if targetWin is not missing value then exit repeat
        end repeat
      end if
      if targetWin is missing value then
        set targetWin to front window
        set targetTabIdx to active tab index of targetWin
      end if
      set active tab index of targetWin to targetTabIdx
      set index of targetWin to 1
      activate
      set targetTab to tab targetTabIdx of targetWin
      return execute targetTab javascript "${escapedJs}"
    end tell
  `;

  try {
    const { stdout } = await execFileAsync('osascript', ['-e', script]);
    const trimmed = stdout.trim();
    if (trimmed === 'NO_WINDOW' || !trimmed) return null;
    const parsed = JSON.parse(trimmed);
    return { method: 'chrome_applescript', ...parsed };
  } catch (err) {
    const msg = err?.stderr || err?.message || '';
    if (msg.includes('Apple Events') || msg.includes('Allow JavaScript')) {
      return {
        method: 'chrome_applescript_disabled',
        error:
          'Google Chrome 未开启「允许 Apple 事件中的 JavaScript」（菜单栏：显示 -> 开发者 -> 允许 Apple 事件中的 JavaScript）。',
      };
    }
    return null;
  }
}

export async function getFrontmostAppName() {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync('osascript', [
      '-e',
      'tell application "System Events" to get name of first application process whose frontmost is true',
    ]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function isAccessibilityEnabled() {
  if (process.platform !== 'darwin') return false;
  try {
    const { stdout } = await execFileAsync('osascript', [
      '-e',
      'tell application "System Events" to get UI elements enabled',
    ]);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

function setClipboard(text) {
  return new Promise((resolve, reject) => {
    const child = spawn('pbcopy');
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`pbcopy exited with code ${code}`));
    });
    child.stdin.end(String(text ?? ''), 'utf8');
  });
}

async function pasteToFocusedField(text, { targetApp, urlMatch } = {}) {
  let expectedApp = targetApp || null;

  if (urlMatch) {
    const escapedMatch = String(urlMatch).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const { stdout: foundChrome } = await execFileAsync('osascript', [
      '-e',
      `tell application "Google Chrome"
        repeat with w in windows
          set idx to 1
          repeat with t in tabs of w
            if (URL of t) contains "${escapedMatch}" then
              set active tab index of w to idx
              set index of w to 1
              return "FOUND"
            end if
            set idx to idx + 1
          end repeat
        end repeat
        return "NOT_FOUND"
      end tell`,
    ]).catch(() => ({ stdout: 'NOT_FOUND' }));

    if (foundChrome.trim() === 'FOUND') {
      expectedApp = 'Google Chrome';
    }
  }

  if (expectedApp) {
    const escapedApp = String(expectedApp).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await execFileAsync('osascript', [
      '-e',
      `tell application "System Events" to set frontmost of process "${escapedApp}" to true`,
    ]).catch(() => {});

    // Wait up to 1.5s for target app to actually become frontmost so we never paste into the wrong window
    let becameFrontmost = false;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const current = await getFrontmostAppName();
      if (current === expectedApp) {
        becameFrontmost = true;
        break;
      }
    }
    if (!becameFrontmost) {
      throw new Error(`未能将目标窗口「${expectedApp}」切到前台，已取消粘贴以防误输入到其他应用。`);
    }
  } else {
    await new Promise((r) => setTimeout(r, 300));
  }

  await setClipboard(text);
  try {
    await execFileAsync('osascript', [
      '-e',
      'tell application "System Events" to keystroke "v" using command down',
    ]);
    await new Promise((r) => setTimeout(r, 350));
  } finally {
    await setClipboard('').catch(() => {});
  }
}

/**
 * Fill credentials directly into the browser without returning the plaintext secret
 * to the caller/agent context.
 */
export async function fillCredentialsInBrowser({
  urlMatch = '',
  username = '',
  password,
  usernameSelector = 'input[type="email"], input[name*="user" i], input[name*="email" i], input[type="text"]',
  passwordSelector = 'input[type="password"], input[name*="token" i], input[id*="token" i], input[placeholder*="token" i], input[aria-label*="token" i], textarea',
  submitSelector = '',
  mode = 'auto',
  targetApp = null,
}) {
  const fillParams = {
    username,
    password,
    usernameSelector,
    passwordSelector,
    submitSelector,
  };

  // 1. Try Chrome DevTools Protocol (CDP)
  if (mode === 'auto' || mode === 'cdp') {
    const page = await findCdpPage(urlMatch);
    if (page) {
      const expr = buildDomFillScript(fillParams);
      const rawResult = await cdpEvaluate(page.webSocketDebuggerUrl, expr);
      const result = typeof rawResult === 'string' ? JSON.parse(rawResult) : rawResult;
      if (result?.filledPassword) {
        return { method: 'cdp', ...result };
      }
      if (mode === 'cdp') {
        throw new Error(
          `在页面 (${page.url}) 中未找到匹配的密码/Token 输入框（选择器: ${passwordSelector}）。请在页面确认输入框位置或传入正确的 passwordSelector。`,
        );
      }
    } else if (mode === 'cdp') {
      throw new Error(
        '需要用户操作：Chrome 远程调试 (127.0.0.1:9222) 未开启。请在 Chrome 地址栏打开 chrome://inspect/#remote-debugging 开启远程调试，或使用 --remote-debugging-port=9222 启动 Chrome。',
      );
    }
  }

  // 2. Try Google Chrome AppleScript JS execution (no Accessibility permission required)
  let chromeDisabledHint = '';
  if (mode === 'auto') {
    const chromeRes = await tryFillViaChromeAppleScript(urlMatch, fillParams);
    if (chromeRes?.filledPassword) {
      return chromeRes;
    }
    if (chromeRes?.method === 'chrome_applescript_disabled') {
      chromeDisabledHint =
        'Chrome 当前未开启「允许 Apple 事件中的 JavaScript」（位置：Google Chrome 顶部菜单栏 → 显示 → 开发者 → 允许 Apple 事件中的 JavaScript）。';
    }
  }

  // 3. Fallback: System Events Cmd+V paste (requires macOS Accessibility permission)
  if (process.platform !== 'darwin') {
    throw new Error('Clipboard paste fallback is only supported on macOS.');
  }

  const hasA11y = await isAccessibilityEnabled();
  if (!hasA11y) {
    throw new Error(
      [
        '需要用户开启权限后才能自动填入密码（请选择以下任一位置操作）：',
        '1. 【推荐，无需手动聚焦输入框】打开 Google Chrome → 顶部菜单栏「显示」→「开发者」→ 勾选「允许 Apple 事件中的 JavaScript」。',
        '2. 【剪贴板粘贴模式】打开 macOS「系统设置」→「隐私与安全性」→「辅助功能」，开启 Antigravity（以及 node / Terminal），并在网页中先点击目标输入框。',
        '3. 【CDP 调试模式】在 Chrome 地址栏打开 chrome://inspect/#remote-debugging 开启远程调试（或以 --remote-debugging-port=9222 启动 Chrome）。',
      ].join('\n'),
    );
  }

  await pasteToFocusedField(password, { targetApp, urlMatch });
  return {
    method: 'clipboard_paste',
    filledUsername: false,
    filledPassword: true,
    note: 'Re-activated target browser, pasted secret into focused field, and cleared clipboard.',
    ...(chromeDisabledHint
      ? {
          userActionTip: `${chromeDisabledHint} 若刚才未填入，请在页面点击目标输入框后重试，或按上述路径开启该选项以彻底免聚焦精准注入。`,
        }
      : {}),
  };
}
