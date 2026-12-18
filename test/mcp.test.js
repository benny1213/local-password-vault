import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createVaultMcpServer } from '../src/mcp-server.js';
import { PasswordVault } from '../src/vault.js';

const tempDirs = [];

function makeTempVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-mcp-test-'));
  tempDirs.push(dir);
  const vault = new PasswordVault(path.join(dir, 'vault.enc'));
  vault.initialize('master-pass');
  const entry = vault.addEntry({
    name: 'GitHub',
    url: 'https://github.com/login',
    username: 'octocat',
    password: 'real-secret-password',
  });
  return { vault, entry };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('MCP Server tools', () => {
  it('search_passwords returns metadata without password, request_password enforces human approval, and open_vault_window saves via native dialog', async () => {
    const { vault, entry } = makeTempVault();
    let approvalDecision = false;
    let capturedPrefill = null;
    let capturedFillArgs = null;

    const { server, close } = createVaultMcpServer({
      vault,
      approvalFn: async () => approvalDecision,
      addPasswordPromptFn: async (prefill) => {
        capturedPrefill = prefill;
        if (prefill.duplicateInfo) {
          return {
            cancelled: false,
            action: 'overwrite',
            name: prefill.name || prefill.duplicateInfo.name,
            url: prefill.url,
            username: prefill.username || prefill.duplicateInfo.username,
            password: 'overwritten-password',
            notes: prefill.notes || prefill.duplicateInfo.notes,
          };
        }
        return {
          cancelled: false,
          action: 'create',
          name: prefill.name || 'GitLab',
          url: prefill.url,
          username: prefill.username || 'dev@example.com',
          password: 'new-native-password',
        };
      },
      editPasswordPromptFn: async (prefill) => ({
        cancelled: false,
        name: prefill.name,
        url: prefill.url,
        username: 'updated-octocat',
        password: 'updated-secret-password',
        notes: prefill.notes,
      }),
      changePasswordPromptFn: async () => ({
        cancelled: false,
        oldMasterPassword: 'master-pass',
        newMasterPassword: 'new-master-pass',
      }),
      browserFillFn: async (args) => {
        capturedFillArgs = args;
        return {
          method: 'cdp',
          filledUsername: Boolean(args.username),
          filledPassword: Boolean(args.password),
        };
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Search by URL/name
      const searchRes = await client.callTool({
        name: 'search_passwords',
        arguments: { query: 'github.com' },
      });
      const searchData = JSON.parse(searchRes.content[0].text);
      assert.equal(searchData.count, 1);
      assert.equal(searchData.entries[0].id, entry.id);
      assert.equal('password' in searchData.entries[0], false);

      // 2. Request password when human denies
      approvalDecision = false;
      const deniedRes = await client.callTool({
        name: 'request_password',
        arguments: { id: entry.id, reason: 'Login to GitHub' },
      });
      assert.equal(deniedRes.isError, true);
      assert.equal(deniedRes.content[0].text.includes('real-secret-password'), false);

      // 3. Request password when human approves
      approvalDecision = true;
      const approvedRes = await client.callTool({
        name: 'request_password',
        arguments: { id: entry.id, reason: 'Login to GitHub' },
      });
      assert.notEqual(approvedRes.isError, true);
      const approvedData = JSON.parse(approvedRes.content[0].text);
      assert.equal(approvedData.approved, true);
      assert.equal(approvedData.username, 'octocat');
      assert.equal(approvedData.password, 'real-secret-password');

      // 4. Open native macOS dialog with pre-filled params and save
      const openRes = await client.callTool({
        name: 'open_vault_window',
        arguments: {
          url: 'https://gitlab.com/users/sign_in',
          name: 'GitLab',
          username: 'dev@example.com',
        },
      });
      const openData = JSON.parse(openRes.content[0].text);
      assert.equal(openData.saved, true);
      assert.equal('password' in openData.entry, false);
      assert.equal(capturedPrefill.url, 'https://gitlab.com/users/sign_in');
      assert.equal(vault.search('gitlab.com').length, 1);

      // 4b. Plan A deduplication: calling open_vault_window with same origin + username detects duplicate and overwrites
      const dupOpenRes = await client.callTool({
        name: 'open_vault_window',
        arguments: {
          url: 'https://gitlab.com/dashboard',
          name: 'GitLab Work',
          username: 'dev@example.com',
        },
      });
      const dupOpenData = JSON.parse(dupOpenRes.content[0].text);
      assert.equal(dupOpenData.saved, true);
      assert.equal(dupOpenData.overwritten, true);
      assert.ok(capturedPrefill.duplicateInfo);
      assert.equal(vault.search('gitlab.com').length, 1);

      // 5. Update notes + loginProfile and search by notes content
      const notesRes = await client.callTool({
        name: 'update_password_notes',
        arguments: {
          id: entry.id,
          notes: '用户称呼：公司管理后台；登录页含邮箱和密码框，点击 Sign in 登录',
          loginProfile: {
            passwordSelector: '#token',
            submitText: 'Authenticate',
          },
        },
      });
      const notesData = JSON.parse(notesRes.content[0].text);
      assert.equal(notesData.updated, true);
      assert.ok(notesData.entry.notes.includes('公司管理后台'));
      assert.equal(notesData.entry.loginProfile.submitText, 'Authenticate');

      const searchByNotes = await client.callTool({
        name: 'search_passwords',
        arguments: { query: '公司管理后台' },
      });
      const searchByNotesData = JSON.parse(searchByNotes.content[0].text);
      assert.equal(searchByNotesData.count, 1);
      assert.equal(searchByNotesData.entries[0].id, entry.id);

      // 6. Fill password in browser without leaking plaintext password to MCP response
      approvalDecision = true;
      const fillRes = await client.callTool({
        name: 'fill_password_in_browser',
        arguments: { id: entry.id, reason: 'Zero-leak login' },
      });
      assert.notEqual(fillRes.isError, true);
      const fillText = fillRes.content[0].text;
      assert.equal(fillText.includes('real-secret-password'), false);
      const fillData = JSON.parse(fillText);
      assert.equal(fillData.approved, true);
      assert.equal(fillData.filled, true);
      assert.equal(fillData.method, 'cdp');
      assert.equal(capturedFillArgs.passwordSelector, '#token');
      assert.equal(capturedFillArgs.submitText, 'Authenticate');

      // 7. Edit password entry via native dialog
      const editRes = await client.callTool({
        name: 'edit_password_entry',
        arguments: { id: entry.id },
      });
      const editData = JSON.parse(editRes.content[0].text);
      assert.equal(editData.updated, true);
      assert.equal(editData.passwordChanged, true);
      assert.equal(editData.entry.username, 'updated-octocat');
      assert.equal(editRes.content[0].text.includes('updated-secret-password'), false);
      assert.equal(vault.getSecretById(entry.id).password, 'updated-secret-password');

      // 8. Change master password via native dialog tool
      const changeRes = await client.callTool({
        name: 'change_master_password',
        arguments: {},
      });
      const changeData = JSON.parse(changeRes.content[0].text);
      assert.equal(changeData.changed, true);
      vault.lock();
      vault.unlock('new-master-pass');
    } finally {
      await client.close();
      await close();
    }
  });
});
