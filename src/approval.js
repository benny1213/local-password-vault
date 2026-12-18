import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOUCH_ID_BIN = path.resolve(__dirname, '..', 'bin', 'touchid-auth');

function escapeAppleScript(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, '\\n');
}

/**
 * Prompt the user on macOS via Touch ID (LAContext) first, falling back to
 * native NSAlert dialog if biometric/device authentication is unavailable.
 * Returns true if approved, false if denied/cancelled/timed out.
 */
export async function promptHumanApproval({ name, url, username, reason }) {
  if (process.platform !== 'darwin') {
    throw new Error('Native approval dialog currently supports macOS (darwin) only.');
  }

  if (fs.existsSync(TOUCH_ID_BIN)) {
    const accountPart = username ? `账号: ${username}` : '仅密码/Token（无账号）';
    const touchReasonParts = [
      `批准 Agent 读取「${name || '(未命名)'}」的凭据`,
      `${accountPart}${url ? ' · ' + url : ''}`,
    ];
    if (reason) {
      touchReasonParts.push(`用途: ${reason}`);
    }
    try {
      const { stdout } = await execFileAsync(TOUCH_ID_BIN, [touchReasonParts.join(' | ')]);
      if (stdout.trim() === 'APPROVED') {
        return true;
      }
      return false;
    } catch (err) {
      // Exit code 2 means UNAVAILABLE -> fall back to NSAlert dialog; exit code 1 means DENIED
      if (err?.code === 1) {
        return false;
      }
    }
  }

  const infoLines = [
    `名称: ${name || '(未命名)'}`,
    `登录网址: ${url || '(无)'}`,
    `账号: ${username || '(无)'}`,
  ];
  if (reason) {
    infoLines.push(`用途说明: ${reason}`);
  }
  infoLines.push('', '是否批准将此密码提供给 Agent？');

  const payload = JSON.stringify({
    title: 'Agent 请求读取密码',
    info: infoLines.join('\n'),
  });

  const jxa = `
    ObjC.import("AppKit");
    var data = ${payload};
    var app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
    app.activateIgnoringOtherApps(true);

    var alert = $.NSAlert.alloc.init;
    alert.alertStyle = $.NSAlertStyleWarning;
    alert.setMessageText(data.title);
    alert.setInformativeText(data.info);

    alert.addButtonWithTitle("批准");
    var denyBtn = alert.addButtonWithTitle("拒绝");
    denyBtn.hasDestructiveAction = true;
    denyBtn.contentTintColor = $.NSColor.systemRedColor;
    denyBtn.setKeyEquivalent("\\x1b");

    var resp = alert.runModal;
    resp === $.NSAlertFirstButtonReturn ? "APPROVED" : "DENIED";
  `;

  try {
    const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxa]);
    return stdout.trim() === 'APPROVED';
  } catch {
    return false;
  }
}

/**
 * Prompt the user on macOS via native hidden-answer dialog to enter the master password.
 * Returns { cancelled: false, masterPassword } or { cancelled: true }.
 */
export async function promptMasterPassword(messageText = '密码箱已锁定，请输入主密码以解锁：') {
  if (process.platform !== 'darwin') {
    throw new Error('Native unlock dialog currently supports macOS (darwin) only.');
  }

  const message = escapeAppleScript(messageText);
  const script = `
    tell application "System Events"
      activate
      set dialogResult to display dialog "${message}" with title "本地密码箱 - 解锁" default answer "" with hidden answer buttons {"取消", "解锁"} default button "解锁" cancel button "取消" giving up after 120
      if gave up of dialogResult then
        return "__CANCELLED__"
      end if
      return text returned of dialogResult
    end tell
  `;

  try {
    const { stdout } = await execFileAsync('osascript', ['-e', script]);
    const val = stdout.replace(/\r?\n$/, '');
    if (val === '__CANCELLED__') {
      return { cancelled: true, masterPassword: '' };
    }
    return { cancelled: false, masterPassword: val };
  } catch {
    return { cancelled: true, masterPassword: '' };
  }
}

/**
 * Prompt the user on macOS via a native NSAlert dialog to initialize a master password.
 * Returns { cancelled: false, masterPassword } or { cancelled: true }.
 */
export async function promptInitializeVault() {
  if (process.platform !== 'darwin') {
    throw new Error('Native dialog currently supports macOS (darwin) only.');
  }

  const jxa = `
    ObjC.import("AppKit");
    var app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
    app.activateIgnoringOtherApps(true);

    var alert = $.NSAlert.alloc.init;
    alert.setMessageText("初始化本地密码箱");
    alert.setInformativeText("首次使用，请设置主密码（至少 4 位）来加密本地密码库：");
    alert.addButtonWithTitle("创建");
    alert.addButtonWithTitle("取消");

    var view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 320, 74));

    function makeLabel(text, y) {
      var lbl = $.NSTextField.labelWithString(text);
      lbl.setFrame($.NSMakeRect(0, y + 4, 80, 20));
      return lbl;
    }

    var pw1 = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(86, 44, 230, 24));
    pw1.setPlaceholderString("输入主密码");
    var pw2 = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(86, 10, 230, 24));
    pw2.setPlaceholderString("再次确认主密码");
    pw1.setNextKeyView(pw2);

    view.addSubview(makeLabel("主密码:", 44));
    view.addSubview(pw1);
    view.addSubview(makeLabel("确认密码:", 10));
    view.addSubview(pw2);

    alert.setAccessoryView(view);
    alert.window.setInitialFirstResponder(pw1);

    var resp = alert.runModal;
    if (resp !== $.NSAlertFirstButtonReturn) {
      JSON.stringify({ cancelled: true });
    } else {
      JSON.stringify({
        cancelled: false,
        masterPassword: ObjC.unwrap(pw1.stringValue),
        confirmPassword: ObjC.unwrap(pw2.stringValue)
      });
    }
  `;

  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxa]);
  const res = JSON.parse(stdout.trim());
  if (res.cancelled) {
    return { cancelled: true, masterPassword: '' };
  }
  if (res.masterPassword !== res.confirmPassword) {
    throw new Error('两次输入的主密码不一致。');
  }
  if (!res.masterPassword || res.masterPassword.length < 4) {
    throw new Error('主密码长度至少需要 4 位。');
  }
  return { cancelled: false, masterPassword: res.masterPassword };
}

/**
 * Open a native macOS system input dialog (NSAlert) with 5 fields:
 * 名称 (name), 登录 URL (url), 账号 (username), 密码 (password - masked), 备注 (notes).
 */
export async function promptAddPassword({ url = '', name = '', username = '', notes = '' } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('Native dialog currently supports macOS (darwin) only.');
  }

  const prefillJson = JSON.stringify({
    name: String(name || ''),
    url: String(url || ''),
    username: String(username || ''),
    notes: String(notes || ''),
  });

  const jxa = `
    ObjC.import("AppKit");
    var prefill = ${prefillJson};

    var app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
    app.activateIgnoringOtherApps(true);

    var alert = $.NSAlert.alloc.init;
    alert.setMessageText("保存密码到本地密码箱");
    alert.setInformativeText("请填写或确认以下账号密码信息（将使用 AES-256-GCM 加密存储于本地）：");
    alert.addButtonWithTitle("保存");
    alert.addButtonWithTitle("取消");

    var view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 390, 194));

    function makeLabel(text, y) {
      var lbl = $.NSTextField.labelWithString(text);
      lbl.setFrame($.NSMakeRect(0, y + 3, 76, 20));
      return lbl;
    }

    var nameField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 162, 304, 24));
    nameField.setStringValue(prefill.name);
    nameField.setPlaceholderString("例如：GitHub、管理后台");

    var urlField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 128, 304, 24));
    urlField.setStringValue(prefill.url);
    urlField.setPlaceholderString("https://...");

    var userField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 94, 304, 24));
    userField.setStringValue(prefill.username);
    userField.setPlaceholderString("可选：账号/邮箱（仅 Token 登录可留空）");

    var passField = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(82, 60, 304, 24));
    passField.setPlaceholderString("输入密码或 Token");

    var notesField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 6, 304, 44));
    notesField.setStringValue(prefill.notes);
    notesField.setPlaceholderString("可选：网站别名、登录页说明或备注");

    nameField.setNextKeyView(urlField);
    urlField.setNextKeyView(userField);
    userField.setNextKeyView(passField);
    passField.setNextKeyView(notesField);

    view.addSubview(makeLabel("名称:", 162));
    view.addSubview(nameField);
    view.addSubview(makeLabel("登录 URL:", 128));
    view.addSubview(urlField);
    view.addSubview(makeLabel("账号:", 94));
    view.addSubview(userField);
    view.addSubview(makeLabel("密码/Token:", 60));
    view.addSubview(passField);
    view.addSubview(makeLabel("备注:", 26));
    view.addSubview(notesField);

    alert.setAccessoryView(view);
    if (prefill.name && prefill.url && !prefill.username) {
      alert.window.setInitialFirstResponder(userField);
    } else if (prefill.name && prefill.url && prefill.username) {
      alert.window.setInitialFirstResponder(passField);
    } else {
      alert.window.setInitialFirstResponder(nameField);
    }

    var resp = alert.runModal;
    if (resp !== $.NSAlertFirstButtonReturn) {
      JSON.stringify({ cancelled: true });
    } else {
      JSON.stringify({
        cancelled: false,
        name: ObjC.unwrap(nameField.stringValue),
        url: ObjC.unwrap(urlField.stringValue),
        username: ObjC.unwrap(userField.stringValue),
        password: ObjC.unwrap(passField.stringValue),
        notes: ObjC.unwrap(notesField.stringValue)
      });
    }
  `;

  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxa]);
  return JSON.parse(stdout.trim());
}

/**
 * Open a native macOS system input dialog (NSAlert) to edit an existing entry:
 * 名称 (name), 登录 URL (url), 账号 (username), 新密码/Token (optional), 备注 (notes).
 */
export async function promptEditPassword({ url = '', name = '', username = '', notes = '' } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('Native dialog currently supports macOS (darwin) only.');
  }

  const prefillJson = JSON.stringify({
    name: String(name || ''),
    url: String(url || ''),
    username: String(username || ''),
    notes: String(notes || ''),
  });

  const jxa = `
    ObjC.import("AppKit");
    var prefill = ${prefillJson};

    var app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
    app.activateIgnoringOtherApps(true);

    var alert = $.NSAlert.alloc.init;
    alert.setMessageText("修改已保存的密码条目");
    alert.setInformativeText("可直接修改以下信息；「新密码/Token」留空则保持原密码不变：");
    alert.addButtonWithTitle("保存修改");
    alert.addButtonWithTitle("取消");

    var view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 390, 194));

    function makeLabel(text, y) {
      var lbl = $.NSTextField.labelWithString(text);
      lbl.setFrame($.NSMakeRect(0, y + 3, 76, 20));
      return lbl;
    }

    var nameField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 162, 304, 24));
    nameField.setStringValue(prefill.name);

    var urlField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 128, 304, 24));
    urlField.setStringValue(prefill.url);

    var userField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 94, 304, 24));
    userField.setStringValue(prefill.username);

    var passField = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(82, 60, 304, 24));
    passField.setPlaceholderString("留空则保持原密码不变");

    var notesField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(82, 6, 304, 44));
    notesField.setStringValue(prefill.notes);

    nameField.setNextKeyView(urlField);
    urlField.setNextKeyView(userField);
    userField.setNextKeyView(passField);
    passField.setNextKeyView(notesField);

    view.addSubview(makeLabel("名称:", 162));
    view.addSubview(nameField);
    view.addSubview(makeLabel("登录 URL:", 128));
    view.addSubview(urlField);
    view.addSubview(makeLabel("账号:", 94));
    view.addSubview(userField);
    view.addSubview(makeLabel("新密码/Token:", 60));
    view.addSubview(passField);
    view.addSubview(makeLabel("备注:", 26));
    view.addSubview(notesField);

    alert.setAccessoryView(view);
    alert.window.setInitialFirstResponder(passField);

    var resp = alert.runModal;
    if (resp !== $.NSAlertFirstButtonReturn) {
      JSON.stringify({ cancelled: true });
    } else {
      JSON.stringify({
        cancelled: false,
        name: ObjC.unwrap(nameField.stringValue),
        url: ObjC.unwrap(urlField.stringValue),
        username: ObjC.unwrap(userField.stringValue),
        password: ObjC.unwrap(passField.stringValue),
        notes: ObjC.unwrap(notesField.stringValue)
      });
    }
  `;

  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxa]);
  return JSON.parse(stdout.trim());
}

/**
 * Prompt the user on macOS via a native NSAlert dialog to change the master password.
 * Returns { cancelled: false, oldMasterPassword, newMasterPassword } or { cancelled: true }.
 */
export async function promptChangeMasterPassword() {
  if (process.platform !== 'darwin') {
    throw new Error('Native dialog currently supports macOS (darwin) only.');
  }

  const jxa = `
    ObjC.import("AppKit");
    var app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
    app.activateIgnoringOtherApps(true);

    var alert = $.NSAlert.alloc.init;
    alert.setMessageText("修改本地密码箱主密码");
    alert.setInformativeText("请输入当前主密码并设置新的主密码（至少 4 位）：");
    alert.addButtonWithTitle("确认修改");
    alert.addButtonWithTitle("取消");

    var view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 340, 108));

    function makeLabel(text, y) {
      var lbl = $.NSTextField.labelWithString(text);
      lbl.setFrame($.NSMakeRect(0, y + 4, 92, 20));
      return lbl;
    }

    var oldPw = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(98, 78, 238, 24));
    oldPw.setPlaceholderString("当前主密码");
    var newPw = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(98, 44, 238, 24));
    newPw.setPlaceholderString("新主密码");
    var confirmPw = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(98, 10, 238, 24));
    confirmPw.setPlaceholderString("确认新主密码");

    oldPw.setNextKeyView(newPw);
    newPw.setNextKeyView(confirmPw);

    view.addSubview(makeLabel("当前主密码:", 78));
    view.addSubview(oldPw);
    view.addSubview(makeLabel("新主密码:", 44));
    view.addSubview(newPw);
    view.addSubview(makeLabel("确认新密码:", 10));
    view.addSubview(confirmPw);

    alert.setAccessoryView(view);
    alert.window.setInitialFirstResponder(oldPw);

    var resp = alert.runModal;
    if (resp !== $.NSAlertFirstButtonReturn) {
      JSON.stringify({ cancelled: true });
    } else {
      JSON.stringify({
        cancelled: false,
        oldMasterPassword: ObjC.unwrap(oldPw.stringValue),
        newMasterPassword: ObjC.unwrap(newPw.stringValue),
        confirmPassword: ObjC.unwrap(confirmPw.stringValue)
      });
    }
  `;

  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxa]);
  const res = JSON.parse(stdout.trim());
  if (res.cancelled) {
    return { cancelled: true, oldMasterPassword: '', newMasterPassword: '' };
  }
  if (res.newMasterPassword !== res.confirmPassword) {
    throw new Error('两次输入的新主密码不一致。');
  }
  if (!res.newMasterPassword || res.newMasterPassword.length < 4) {
    throw new Error('新主密码长度至少需要 4 位。');
  }
  return {
    cancelled: false,
    oldMasterPassword: res.oldMasterPassword,
    newMasterPassword: res.newMasterPassword,
  };
}
