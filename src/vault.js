import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_VAULT_DIR = path.join(os.homedir(), '.local-password-vault');
const DEFAULT_VAULT_PATH = path.join(DEFAULT_VAULT_DIR, 'vault.enc');
const DEFAULT_SESSION_TTL_MS = 5 * 60 * 60 * 1000; // 5 hours

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 32;

/**
 * Derive an AES-256 key from a master password and hex salt using scrypt.
 */
function deriveKey(masterPassword, saltHex) {
  const salt = Buffer.from(saltHex, 'hex');
  return crypto.scryptSync(masterPassword, salt, KEY_LENGTH, SCRYPT_PARAMS);
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 */
function encryptPayload(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('hex'),
  };
}

/**
 * Decrypt an AES-256-GCM payload back to a UTF-8 string.
 */
function decryptPayload({ iv, tag, data }, key) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(iv, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(data, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Extract normalized origin (scheme + host + port) from a URL for deduplication.
 */
export function normalizeOrigin(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/**
 * Strip the plaintext password from an entry for safe metadata listing/search.
 */
function toMetadata(entry) {
  return {
    id: entry.id,
    name: entry.name,
    url: entry.url,
    username: entry.username,
    notes: entry.notes || '',
    loginProfile: entry.loginProfile || null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

export class PasswordVault {
  constructor(
    vaultPath = process.env.VAULT_PATH || DEFAULT_VAULT_PATH,
    { sessionTtlMs = Number(process.env.VAULT_SESSION_TTL_MS || DEFAULT_SESSION_TTL_MS) } = {},
  ) {
    this.vaultPath = vaultPath;
    this.sessionPath = path.join(path.dirname(vaultPath), '.session.json');
    this.sessionTtlMs = sessionTtlMs;
    this._key = null;
    this._saltHex = null;
    this._entries = null;
  }

  exists() {
    return fs.existsSync(this.vaultPath);
  }

  isUnlocked() {
    return this._key !== null && this._entries !== null;
  }

  /**
   * Create a brand-new encrypted vault protected by masterPassword.
   */
  initialize(masterPassword) {
    if (!masterPassword || masterPassword.length < 4) {
      throw new Error('Master password must be at least 4 characters.');
    }
    if (this.exists()) {
      throw new Error('Vault already exists.');
    }
    const saltHex = crypto.randomBytes(16).toString('hex');
    const key = deriveKey(masterPassword, saltHex);
    this._saltHex = saltHex;
    this._key = key;
    this._entries = [];
    this._save();
    this._saveSession();
  }

  /**
   * Unlock an existing vault using masterPassword.
   */
  unlock(masterPassword) {
    if (!this.exists()) {
      throw new Error('Vault does not exist yet. Please initialize it first.');
    }
    const raw = fs.readFileSync(this.vaultPath, 'utf8');
    const envelope = JSON.parse(raw);
    if (envelope.version !== 1) {
      throw new Error(`Unsupported vault version: ${envelope.version}`);
    }
    const key = deriveKey(masterPassword, envelope.salt);
    let parsed;
    try {
      const plaintext = decryptPayload(envelope, key);
      parsed = JSON.parse(plaintext);
    } catch {
      throw new Error('Invalid master password or corrupted vault.');
    }
    this._saltHex = envelope.salt;
    this._key = key;
    this._entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    this._saveSession();
  }

  /**
   * Try restoring an unlocked session from the 5-hour local session cache.
   * Returns true if restored, false otherwise.
   */
  tryRestoreSession() {
    if (this.isUnlocked()) return true;
    if (!this.exists() || !fs.existsSync(this.sessionPath)) return false;
    try {
      const session = JSON.parse(fs.readFileSync(this.sessionPath, 'utf8'));
      if (!session || typeof session.expiresAt !== 'number' || Date.now() >= session.expiresAt) {
        this._clearSession();
        return false;
      }
      const envelope = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8'));
      if (envelope.version !== 1 || session.saltHex !== envelope.salt) {
        this._clearSession();
        return false;
      }
      const key = Buffer.from(session.keyHex, 'hex');
      if (key.length !== KEY_LENGTH) {
        this._clearSession();
        return false;
      }
      const plaintext = decryptPayload(envelope, key);
      const parsed = JSON.parse(plaintext);
      this._saltHex = envelope.salt;
      this._key = key;
      this._entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      return true;
    } catch {
      this._clearSession();
      return false;
    }
  }

  /**
   * Verify oldMasterPassword and re-encrypt the vault with newMasterPassword.
   */
  changeMasterPassword(oldMasterPassword, newMasterPassword) {
    if (!this.exists()) {
      throw new Error('Vault does not exist yet.');
    }
    if (!newMasterPassword || newMasterPassword.length < 4) {
      throw new Error('New master password must be at least 4 characters.');
    }
    const raw = fs.readFileSync(this.vaultPath, 'utf8');
    const envelope = JSON.parse(raw);
    if (envelope.version !== 1) {
      throw new Error(`Unsupported vault version: ${envelope.version}`);
    }
    const oldKey = deriveKey(oldMasterPassword, envelope.salt);
    let parsed;
    try {
      const plaintext = decryptPayload(envelope, oldKey);
      parsed = JSON.parse(plaintext);
    } catch {
      throw new Error('Current master password is incorrect.');
    }

    const newSaltHex = crypto.randomBytes(16).toString('hex');
    const newKey = deriveKey(newMasterPassword, newSaltHex);
    this._saltHex = newSaltHex;
    this._key = newKey;
    this._entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    this._save();
    this._saveSession();
  }

  _saveSession() {
    if (!this._key || !this._saltHex || this.sessionTtlMs <= 0) return;
    const dir = path.dirname(this.sessionPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sessionData = {
      version: 1,
      saltHex: this._saltHex,
      keyHex: this._key.toString('hex'),
      expiresAt: Date.now() + this.sessionTtlMs,
    };
    const tmpPath = `${this.sessionPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(sessionData), { mode: 0o600 });
    fs.renameSync(tmpPath, this.sessionPath);
  }

  _clearSession() {
    try {
      if (fs.existsSync(this.sessionPath)) {
        fs.unlinkSync(this.sessionPath);
      }
    } catch {
      // ignore cleanup errors
    }
  }

  /**
   * Reload entries from disk if already unlocked (keeps in-memory state synced).
   */
  reload() {
    if (!this._key || !this.exists()) return;
    const raw = fs.readFileSync(this.vaultPath, 'utf8');
    const envelope = JSON.parse(raw);
    const plaintext = decryptPayload(envelope, this._key);
    const parsed = JSON.parse(plaintext);
    this._entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  }

  /**
   * Lock the vault and clear key material from memory and session cache.
   */
  lock() {
    if (this._key) {
      this._key.fill(0);
    }
    this._key = null;
    this._saltHex = null;
    this._entries = null;
    this._clearSession();
  }

  _requireUnlocked() {
    if (!this.isUnlocked()) {
      throw new Error('Vault is locked.');
    }
  }

  _save() {
    this._requireUnlocked();
    const dir = path.dirname(this.vaultPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const plaintext = JSON.stringify({ entries: this._entries });
    const encrypted = encryptPayload(plaintext, this._key);
    const envelope = {
      version: 1,
      salt: this._saltHex,
      ...encrypted,
    };
    const tmpPath = `${this.vaultPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, this.vaultPath);
  }

  listMetadata() {
    this._requireUnlocked();
    this.reload();
    return this._entries.map(toMetadata);
  }

  /**
   * Search entries by name, URL, username, or notes (case-insensitive). Returns metadata only.
   */
  search(query = '') {
    this._requireUnlocked();
    this.reload();
    const q = query.trim().toLowerCase();
    const matched = q
      ? this._entries.filter((e) => {
          const haystack = `${e.name}\n${e.url}\n${e.username}\n${e.notes || ''}`.toLowerCase();
          return haystack.includes(q);
        })
      : this._entries;
    return matched.map(toMetadata);
  }

  getMetadataById(id) {
    this._requireUnlocked();
    this.reload();
    const entry = this._entries.find((e) => e.id === id);
    return entry ? toMetadata(entry) : null;
  }

  /**
   * Return full entry including plaintext password. Caller must enforce human approval.
   */
  getSecretById(id) {
    this._requireUnlocked();
    this.reload();
    const entry = this._entries.find((e) => e.id === id);
    return entry ? { ...entry } : null;
  }

  /**
   * Find an existing entry matching the same URL origin and username (case-insensitive).
   */
  findDuplicate({ url = '', username = '' } = {}) {
    this._requireUnlocked();
    this.reload();
    const targetOrigin = normalizeOrigin(url);
    if (!targetOrigin) return null;
    const targetUser = String(username || '').trim().toLowerCase();
    const match = this._entries.find((e) => {
      const entryOrigin = normalizeOrigin(e.url);
      const entryUser = String(e.username || '').trim().toLowerCase();
      return entryOrigin === targetOrigin && entryUser === targetUser;
    });
    return match ? toMetadata(match) : null;
  }

  addEntry({ name, url, username = '', password, notes = '', loginProfile = null }) {
    this._requireUnlocked();
    this.reload();
    if (!name || !password) {
      throw new Error('name and password/token are required.');
    }
    const now = new Date().toISOString();
    const entry = {
      id: crypto.randomUUID(),
      name: String(name).trim(),
      url: String(url || '').trim(),
      username: String(username || '').trim(),
      password: String(password),
      notes: String(notes || '').trim(),
      loginProfile: loginProfile || null,
      createdAt: now,
      updatedAt: now,
    };
    this._entries.push(entry);
    this._save();
    return toMetadata(entry);
  }

  updateEntry(id, updates) {
    this._requireUnlocked();
    this.reload();
    const idx = this._entries.findIndex((e) => e.id === id);
    if (idx === -1) {
      throw new Error(`Entry not found: ${id}`);
    }
    const current = this._entries[idx];
    const next = {
      ...current,
      name: updates.name !== undefined ? String(updates.name).trim() : current.name,
      url: updates.url !== undefined ? String(updates.url).trim() : current.url,
      username:
        updates.username !== undefined ? String(updates.username).trim() : current.username,
      password: updates.password !== undefined ? String(updates.password) : current.password,
      notes: updates.notes !== undefined ? String(updates.notes).trim() : current.notes,
      loginProfile:
        updates.loginProfile !== undefined ? updates.loginProfile : (current.loginProfile || null),
      updatedAt: new Date().toISOString(),
    };
    this._entries[idx] = next;
    this._save();
    return toMetadata(next);
  }

  deleteEntry(id) {
    this._requireUnlocked();
    this.reload();
    const idx = this._entries.findIndex((e) => e.id === id);
    if (idx === -1) {
      throw new Error(`Entry not found: ${id}`);
    }
    this._entries.splice(idx, 1);
    this._save();
    return true;
  }
}
