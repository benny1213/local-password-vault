import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const binDir = path.join(rootDir, 'bin');

if (process.platform !== 'darwin') {
  console.log('Skipping macOS native helpers build on non-macOS platform.');
  process.exit(0);
}

fs.mkdirSync(binDir, { recursive: true });

const targets = [
  {
    src: path.join(rootDir, 'src', 'touchid-auth.swift'),
    out: path.join(binDir, 'touchid-auth'),
    frameworks: ['LocalAuthentication'],
  },
  {
    src: path.join(rootDir, 'src', 'clipboard-secret.swift'),
    out: path.join(binDir, 'clipboard-secret'),
    frameworks: ['AppKit'],
  },
  {
    src: path.join(rootDir, 'src', 'ax-fill.swift'),
    out: path.join(binDir, 'ax-fill'),
    frameworks: ['Cocoa', 'ApplicationServices'],
  },
];

const env = { ...process.env };
if (!env.DEVELOPER_DIR && fs.existsSync('/Library/Developer/CommandLineTools')) {
  env.DEVELOPER_DIR = '/Library/Developer/CommandLineTools';
}

for (const t of targets) {
  const args = ['-O', t.src, '-o', t.out];
  for (const fw of t.frameworks) {
    args.push('-framework', fw);
  }
  execFileSync('swiftc', args, { stdio: 'inherit', env });
  console.log(`Built native helper: ${t.out}`);
}
