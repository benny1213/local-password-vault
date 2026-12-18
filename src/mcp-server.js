#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  promptAddPassword,
  promptChangeMasterPassword,
  promptEditPassword,
  promptHumanApproval,
  promptInitializeVault,
  promptMasterPassword,
} from './approval.js';
import { fillCredentialsInBrowser, getFrontmostAppName } from './browser-fill.js';
import { PasswordVault } from './vault.js';

export function createVaultMcpServer({
  vault = new PasswordVault(),
  approvalFn = promptHumanApproval,
  unlockPromptFn = promptMasterPassword,
  initPromptFn = promptInitializeVault,
  addPasswordPromptFn = promptAddPassword,
  editPasswordPromptFn = promptEditPassword,
  changePasswordPromptFn = promptChangeMasterPassword,
  browserFillFn = fillCredentialsInBrowser,
} = {}) {
  const server = new McpServer({
    name: 'local-password-vault',
    version: '1.0.0',
  });

  async function ensureUnlocked({ allowInit = false } = {}) {
    if (!vault.exists()) {
      if (!allowInit) {
        return {
          ok: false,
          message:
            'Password vault has not been initialized yet. Call open_vault_window first to initialize and add a password.',
        };
      }
      const { cancelled, masterPassword } = await initPromptFn();
      if (cancelled) {
        return { ok: false, message: 'User cancelled vault initialization.' };
      }
      try {
        vault.initialize(masterPassword);
        return { ok: true };
      } catch (err) {
        return { ok: false, message: err?.message || 'Failed to initialize vault.' };
      }
    }

    if (vault.isUnlocked() || vault.tryRestoreSession()) {
      return { ok: true };
    }
    const { cancelled, masterPassword } = await unlockPromptFn(
      'Agent 请求访问本地密码箱，请输入主密码以解锁：',
    );
    if (cancelled) {
      return { ok: false, message: 'User cancelled vault unlock.' };
    }
    try {
      vault.unlock(masterPassword);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err?.message || 'Failed to unlock vault.' };
    }
  }

  server.tool(
    'search_passwords',
    'Search saved password entries by login URL, name, username, or notes. Returns metadata only (id, name, url, username, notes) without plaintext passwords.',
    {
      query: z
        .string()
        .optional()
        .describe(
          'Search keyword matching login URL, name, username, or notes. Omit to list all entries.',
        ),
    },
    async ({ query }) => {
      const unlockState = await ensureUnlocked();
      if (!unlockState.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: unlockState.message }],
        };
      }
      const entries = vault.search(query || '');
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: entries.length, entries }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'request_password',
    'Request the plaintext password for a specific entry ID (from search_passwords). Always requires explicit human approval via a native macOS confirmation dialog.',
    {
      id: z.string().describe('Entry ID returned by search_passwords'),
      reason: z
        .string()
        .optional()
        .describe('Short explanation of why the password is needed (displayed to the user)'),
    },
    async ({ id, reason }) => {
      const unlockState = await ensureUnlocked();
      if (!unlockState.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: unlockState.message }],
        };
      }

      const entry = vault.getSecretById(id);
      if (!entry) {
        return {
          isError: true,
          content: [{ type: 'text', text: `No password entry found for id: ${id}` }],
        };
      }

      const approved = await approvalFn({
        name: entry.name,
        url: entry.url,
        username: entry.username,
        reason,
      });

      if (!approved) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  approved: false,
                  id: entry.id,
                  message: 'User denied the password request.',
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                approved: true,
                id: entry.id,
                name: entry.name,
                url: entry.url,
                username: entry.username,
                password: entry.password,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'open_vault_window',
    'Open a native macOS system input dialog so the user can save a new password (URL, name, username, password, notes) directly into the local encrypted vault. Automatically checks for existing entries with the same origin + username and offers Overwrite or Save as New.',
    {
      url: z.string().optional().describe('Optional login URL to pre-fill'),
      name: z.string().optional().describe('Optional entry name to pre-fill'),
      username: z.string().optional().describe('Optional account/username to pre-fill'),
      notes: z.string().optional().describe('Optional notes to pre-fill'),
    },
    async ({ url, name, username, notes }) => {
      const unlockState = await ensureUnlocked({ allowInit: true });
      if (!unlockState.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: unlockState.message }],
        };
      }

      const duplicateInfo = url ? vault.findDuplicate({ url, username }) : null;
      const input = await addPasswordPromptFn({ url, name, username, notes, duplicateInfo });
      if (input.cancelled) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ saved: false, cancelled: true, message: 'User cancelled.' }, null, 2),
            },
          ],
        };
      }

      try {
        if (duplicateInfo && input.action === 'overwrite') {
          const updates = {
            name: input.name,
            url: input.url,
            username: input.username,
            notes: input.notes ?? duplicateInfo.notes,
          };
          if (input.password) {
            updates.password = input.password;
          }
          const updated = vault.updateEntry(duplicateInfo.id, updates);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    saved: true,
                    overwritten: true,
                    entry: updated,
                    message: 'Existing duplicate entry overwritten.',
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const saved = vault.addEntry({
          name: input.name,
          url: input.url,
          username: input.username,
          password: input.password,
          notes: input.notes || '',
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  saved: true,
                  overwritten: false,
                  entry: saved,
                  message: 'Password saved to encrypted local vault.',
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || 'Failed to save password entry.' }],
        };
      }
    },
  );

  server.tool(
    'edit_password_entry',
    'Open a native macOS dialog pre-filled with an existing password entry so the user can update its name, URL, username, password/token, or notes without exposing the password to the agent.',
    {
      id: z.string().describe('Entry ID returned by search_passwords'),
      name: z.string().optional().describe('Optional new name to pre-fill'),
      url: z.string().optional().describe('Optional new URL to pre-fill'),
      username: z.string().optional().describe('Optional new username to pre-fill'),
      notes: z.string().optional().describe('Optional new notes to pre-fill'),
    },
    async ({ id, name, url, username, notes }) => {
      const unlockState = await ensureUnlocked();
      if (!unlockState.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: unlockState.message }],
        };
      }

      const existing = vault.getMetadataById(id);
      if (!existing) {
        return {
          isError: true,
          content: [{ type: 'text', text: `No password entry found for id: ${id}` }],
        };
      }

      const input = await editPasswordPromptFn({
        name: name ?? existing.name,
        url: url ?? existing.url,
        username: username ?? existing.username,
        notes: notes ?? existing.notes,
      });

      if (input.cancelled) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ updated: false, cancelled: true, message: 'User cancelled.' }, null, 2),
            },
          ],
        };
      }

      const updates = {
        name: input.name,
        url: input.url,
        username: input.username,
        notes: input.notes,
      };
      if (input.password) {
        updates.password = input.password;
      }

      const updated = vault.updateEntry(id, updates);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                updated: true,
                entry: updated,
                passwordChanged: Boolean(input.password),
                message: 'Password entry updated.',
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'update_password_notes',
    'Update or append notes and optional structured loginProfile for an existing password entry (without exposing the plaintext password).',
    {
      id: z.string().describe('Entry ID returned by search_passwords'),
      notes: z
        .string()
        .optional()
        .describe(
          'Notes content: e.g. login page URL, basic page elements/login steps, and user aliases/keywords for this site',
        ),
      append: z
        .boolean()
        .optional()
        .default(false)
        .describe('If true, append to existing notes instead of replacing them'),
      loginProfile: z
        .object({
          loginUrl: z.string().optional(),
          usernameSelector: z.string().optional(),
          passwordSelector: z.string().optional(),
          submitSelector: z.string().optional(),
          submitText: z.string().optional(),
        })
        .optional()
        .describe('Optional structured login selectors/button text for one-shot autofill'),
    },
    async ({ id, notes, append, loginProfile }) => {
      const unlockState = await ensureUnlocked();
      if (!unlockState.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: unlockState.message }],
        };
      }
      const existing = vault.getMetadataById(id);
      if (!existing) {
        return {
          isError: true,
          content: [{ type: 'text', text: `No password entry found for id: ${id}` }],
        };
      }
      const updates = {};
      if (notes !== undefined) {
        updates.notes =
          append && existing.notes ? `${existing.notes}\n${notes}` : String(notes ?? '');
      }
      if (loginProfile !== undefined) {
        updates.loginProfile = {
          ...(existing.loginProfile || {}),
          ...loginProfile,
        };
      }
      const updated = vault.updateEntry(id, updates);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                updated: true,
                entry: updated,
                message: 'Entry notes/loginProfile updated.',
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'change_master_password',
    'Open a native macOS dialog to verify the current master password and change it to a new master password, re-encrypting the local vault.',
    {},
    async () => {
      if (!vault.exists()) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Password vault has not been initialized yet. Call open_vault_window first.',
            },
          ],
        };
      }
      try {
        const res = await changePasswordPromptFn();
        if (res.cancelled) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ changed: false, cancelled: true, message: 'User cancelled.' }, null, 2),
              },
            ],
          };
        }
        vault.changeMasterPassword(res.oldMasterPassword, res.newMasterPassword);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { changed: true, message: 'Master password updated and vault re-encrypted.' },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || 'Failed to change master password.' }],
        };
      }
    },
  );

  server.tool(
    'fill_password_in_browser',
    'Approve via Touch ID/dialog and fill the password/token directly into the browser (CDP, Chrome AppleScript, macOS AXUIElement, or Transient NSPasteboard paste) WITHOUT returning the plaintext password into the conversation context.',
    {
      id: z.string().describe('Entry ID returned by search_passwords'),
      reason: z
        .string()
        .optional()
        .describe('Short explanation of why the password is needed (displayed to the user)'),
      urlMatch: z
        .string()
        .optional()
        .describe('Optional URL substring to match the target Chrome tab'),
      usernameSelector: z.string().optional().describe('Optional CSS selector for username field'),
      passwordSelector: z
        .string()
        .optional()
        .describe('Optional CSS selector for password or token field'),
      submitSelector: z.string().optional().describe('Optional CSS selector for login/submit button'),
      submitText: z
        .string()
        .optional()
        .describe('Optional visible button text to click after filling (e.g. "Sign In", "Authenticate")'),
      mode: z
        .enum(['auto', 'cdp', 'ax', 'paste'])
        .optional()
        .default('auto')
        .describe('"auto" tries CDP -> Chrome AppleScript -> AXUIElement -> Transient paste.'),
    },
    async ({
      id,
      reason,
      urlMatch,
      usernameSelector,
      passwordSelector,
      submitSelector,
      submitText,
      mode,
    }) => {
      const unlockState = await ensureUnlocked();
      if (!unlockState.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: unlockState.message }],
        };
      }

      const entry = vault.getSecretById(id);
      if (!entry) {
        return {
          isError: true,
          content: [{ type: 'text', text: `No password entry found for id: ${id}` }],
        };
      }

      const targetApp = await getFrontmostAppName().catch(() => null);

      const approved = await approvalFn({
        name: entry.name,
        url: entry.url,
        username: entry.username,
        reason: reason || '自动填入浏览器（密码不会进入对话上下文）',
      });

      if (!approved) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  approved: false,
                  filled: false,
                  id: entry.id,
                  message: 'User denied the password autofill request.',
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const profile = entry.loginProfile || {};
      try {
        const result = await browserFillFn({
          urlMatch: urlMatch || profile.loginUrl || entry.url,
          username: entry.username,
          password: entry.password,
          usernameSelector: usernameSelector || profile.usernameSelector,
          passwordSelector: passwordSelector || profile.passwordSelector,
          submitSelector: submitSelector || profile.submitSelector,
          submitText: submitText || profile.submitText,
          mode,
          targetApp,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  approved: true,
                  filled: true,
                  id: entry.id,
                  name: entry.name,
                  username: entry.username,
                  ...result,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || 'Failed to fill credentials in browser.' }],
        };
      }
    },
  );

  return {
    server,
    close: async () => {},
  };
}

// Run as stdio MCP server when executed directly
const isMain =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  const { server, close } = createVaultMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.on('SIGINT', async () => {
    await close();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await close();
    process.exit(0);
  });
}
