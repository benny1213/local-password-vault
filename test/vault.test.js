import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { PasswordVault } from '../src/vault.js';
import { startWebServer } from '../src/web-ui.js';

const tempDirs = [];

function makeTempVaultPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'vault.enc');
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('PasswordVault', () => {
  it('initializes, encrypts at rest, locks, and unlocks with correct password', () => {
    const vaultPath = makeTempVaultPath();
    const vault = new PasswordVault(vaultPath);

    assert.equal(vault.exists(), false);
    vault.initialize('super-secret-master');
    assert.equal(vault.exists(), true);
    assert.equal(vault.isUnlocked(), true);

    const added = vault.addEntry({
      name: 'GitHub',
      url: 'https://github.com/login',
      username: 'alice@example.com',
      password: 'ghp_test_password_123',
      notes: 'work account',
    });

    assert.ok(added.id);
    assert.equal('password' in added, false);

    // Ensure plaintext password is not stored in raw file
    const raw = fs.readFileSync(vaultPath, 'utf8');
    assert.equal(raw.includes('ghp_test_password_123'), false);
    assert.equal(raw.includes('alice@example.com'), false);

    vault.lock();
    assert.equal(vault.isUnlocked(), false);
    assert.throws(() => vault.search('github'), /locked/i);

    assert.throws(() => vault.unlock('wrong-password'), /Invalid master password/);
    vault.unlock('super-secret-master');
    assert.equal(vault.isUnlocked(), true);

    const results = vault.search('github');
    assert.equal(results.length, 1);
    assert.equal(results[0].name, 'GitHub');
    assert.equal('password' in results[0], false);

    const secret = vault.getSecretById(added.id);
    assert.equal(secret.password, 'ghp_test_password_123');
  });

  it('supports updating and deleting entries', () => {
    const vault = new PasswordVault(makeTempVaultPath());
    vault.initialize('master-1234');
    const entry = vault.addEntry({
      name: 'Notion',
      url: 'https://notion.so',
      username: 'bob',
      password: 'pw1',
    });

    const updated = vault.updateEntry(entry.id, { password: 'pw2', name: 'Notion Work' });
    assert.equal(updated.name, 'Notion Work');
    assert.equal(vault.getSecretById(entry.id).password, 'pw2');

    vault.deleteEntry(entry.id);
    assert.equal(vault.search('').length, 0);
  });

  it('supports 5-hour session restore across instances and changing master password', () => {
    const vaultPath = makeTempVaultPath();
    const vault1 = new PasswordVault(vaultPath, { sessionTtlMs: 5 * 60 * 60 * 1000 });
    vault1.initialize('old-master');
    vault1.addEntry({
      name: 'Admin',
      url: 'https://admin.example.com',
      username: 'root',
      password: 'admin-password',
    });

    // A fresh instance should auto-restore from .session.json without password
    const vault2 = new PasswordVault(vaultPath, { sessionTtlMs: 5 * 60 * 60 * 1000 });
    assert.equal(vault2.isUnlocked(), false);
    assert.equal(vault2.tryRestoreSession(), true);
    assert.equal(vault2.isUnlocked(), true);
    assert.equal(vault2.search('Admin').length, 1);

    // Wrong old password should fail
    assert.throws(
      () => vault2.changeMasterPassword('wrong-old', 'new-master'),
      /Current master password is incorrect/,
    );

    // Change master password
    vault2.changeMasterPassword('old-master', 'new-master');
    const vault3 = new PasswordVault(vaultPath, { sessionTtlMs: 5 * 60 * 60 * 1000 });
    assert.equal(vault3.tryRestoreSession(), true);

    // Explicit lock clears session cache
    vault3.lock();
    const vault4 = new PasswordVault(vaultPath, { sessionTtlMs: 5 * 60 * 60 * 1000 });
    assert.equal(vault4.tryRestoreSession(), false);
    assert.throws(() => vault4.unlock('old-master'), /Invalid master password/);
    vault4.unlock('new-master');
    assert.equal(vault4.search('Admin').length, 1);
  });

  it('supports token-only entries without username', () => {
    const vault = new PasswordVault(makeTempVaultPath());
    vault.initialize('master-1234');
    const tokenEntry = vault.addEntry({
      name: 'Dashboard Token',
      url: 'http://192.168.110.170:8446/',
      username: '',
      password: 'tok_live_abc123',
      notes: '仅 Token 登录，无账号',
    });
    assert.equal(tokenEntry.username, '');
    const found = vault.search('Dashboard Token');
    assert.equal(found.length, 1);
    assert.equal(vault.getSecretById(tokenEntry.id).password, 'tok_live_abc123');
  });

  it('finds duplicates by normalized origin + username', () => {
    const vault = new PasswordVault(makeTempVaultPath());
    vault.initialize('master-1234');
    const added = vault.addEntry({
      name: 'Sub2API',
      url: 'http://192.168.110.247:8080/login',
      username: 'Admin@p620-lab.local',
      password: 'pw1',
    });

    const dup = vault.findDuplicate({
      url: 'http://192.168.110.247:8080/dashboard',
      username: 'admin@p620-lab.local',
    });
    assert.ok(dup);
    assert.equal(dup.id, added.id);

    const noDup = vault.findDuplicate({
      url: 'http://192.168.110.247:8080/login',
      username: 'other@p620-lab.local',
    });
    assert.equal(noDup, null);
  });
});

describe('Web UI Server', () => {
  it('enforces CSRF token and serves full CRUD flow', async () => {
    const vault = new PasswordVault(makeTempVaultPath());
    const ui = await startWebServer(vault, { port: 0 });
    try {
      const htmlRes = await fetch(ui.url);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      const tokenMatch = html.match(/const CSRF_TOKEN = "([a-f0-9]+)"/);
      assert.ok(tokenMatch, 'CSRF token should be embedded in HTML');
      const token = tokenMatch[1];

      // Missing token should be rejected
      const unauth = await fetch(`${ui.url}/api/status`);
      assert.equal(unauth.status, 403);

      // Initialize via API
      const initRes = await fetch(`${ui.url}/api/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Token': token },
        body: JSON.stringify({ masterPassword: 'my-master-password' }),
      });
      assert.equal(initRes.status, 200);

      // Add entry via API
      const addRes = await fetch(`${ui.url}/api/entries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Token': token },
        body: JSON.stringify({
          name: 'Example',
          url: 'https://example.com/login',
          username: 'demo',
          password: 'secret-value',
        }),
      });
      assert.equal(addRes.status, 201);
      const { entry } = await addRes.json();
      assert.equal('password' in entry, false);

      // Reveal password via API
      const revealRes = await fetch(`${ui.url}/api/entries/${entry.id}/reveal`, {
        method: 'POST',
        headers: { 'X-Vault-Token': token },
      });
      assert.equal(revealRes.status, 200);
      const { password } = await revealRes.json();
      assert.equal(password, 'secret-value');
    } finally {
      await ui.close();
    }
  });
});
