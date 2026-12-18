import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcSwift = path.join(rootDir, 'src', 'touchid-auth.swift');
const binDir = path.join(rootDir, 'bin');
const outBin = path.join(binDir, 'touchid-auth');

if (process.platform !== 'darwin') {
  console.log('Skipping Touch ID helper build on non-macOS platform.');
  process.exit(0);
}

fs.mkdirSync(binDir, { recursive: true });
execFileSync(
  'swiftc',
  ['-O', srcSwift, '-o', outBin, '-framework', 'LocalAuthentication'],
  { stdio: 'inherit' },
);
console.log(`Built Touch ID helper: ${outBin}`);
