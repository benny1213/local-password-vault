import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, 'public', 'index.html');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

/**
 * Start the local HTTP server bound strictly to 127.0.0.1.
 */
export function startWebServer(vault, { port = 0 } = {}) {
  const csrfToken = crypto.randomBytes(24).toString('hex');

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && pathname === '/') {
        const htmlTemplate = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
        const html = htmlTemplate.replace(
          '__VAULT_CSRF_TOKEN__',
          JSON.stringify(csrfToken),
        );
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/api/')) {
        const tokenHeader = req.headers['x-vault-token'];
        if (tokenHeader !== csrfToken) {
          sendJson(res, 403, { error: 'Forbidden: invalid session token.' });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        vault.tryRestoreSession();
        const unlocked = vault.isUnlocked();
        sendJson(res, 200, {
          exists: vault.exists(),
          unlocked,
          entryCount: unlocked ? vault.listMetadata().length : 0,
          vaultPath: vault.vaultPath,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/init') {
        const { masterPassword } = await readJsonBody(req);
        vault.initialize(masterPassword);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/unlock') {
        const { masterPassword } = await readJsonBody(req);
        vault.unlock(masterPassword);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/lock') {
        vault.lock();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/entries') {
        const q = reqUrl.searchParams.get('q') || '';
        const entries = vault.search(q);
        sendJson(res, 200, { entries });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/entries') {
        const body = await readJsonBody(req);
        const entry = vault.addEntry(body);
        sendJson(res, 201, { entry });
        return;
      }

      const entryMatch = pathname.match(/^\/api\/entries\/([^/]+)$/);
      if (entryMatch) {
        const id = decodeURIComponent(entryMatch[1]);
        if (req.method === 'PUT') {
          const body = await readJsonBody(req);
          const entry = vault.updateEntry(id, body);
          sendJson(res, 200, { entry });
          return;
        }
        if (req.method === 'DELETE') {
          vault.deleteEntry(id);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      const revealMatch = pathname.match(/^\/api\/entries\/([^/]+)\/reveal$/);
      if (revealMatch && req.method === 'POST') {
        const id = decodeURIComponent(revealMatch[1]);
        const entry = vault.getSecretById(id);
        if (!entry) {
          sendJson(res, 404, { error: 'Entry not found' });
          return;
        }
        sendJson(res, 200, { password: entry.password });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 400, { error: err?.message || 'Bad request' });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        port: boundPort,
        url: `http://127.0.0.1:${boundPort}`,
        close: () => new Promise((resClose) => server.close(() => resClose())),
      });
    });
  });
}
