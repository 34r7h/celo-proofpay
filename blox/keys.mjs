// Creates the four fresh Bloxchain keys once (owner, recovery, broadcaster, agent) under ~/.config/proofpay-ethglobal,
// 0600, and prints ADDRESSES only. An existing key file is kept, never overwritten.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

export const KEY_DIR = path.join(os.homedir(), '.config', 'proofpay-ethglobal');
export const ROLES = ['owner', 'recovery', 'broadcaster', 'agent'];
export const keyFile = (role) => path.join(KEY_DIR, `blox-${role}.key`);

export function loadAccount(role) {
  const pk = fs.readFileSync(keyFile(role), 'utf8').trim();
  return privateKeyToAccount(pk);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
  for (const role of ROLES) {
    const f = keyFile(role);
    if (!fs.existsSync(f)) fs.writeFileSync(f, generatePrivateKey() + '\n', { mode: 0o600 });
    fs.chmodSync(f, 0o600);
    console.log(role.padEnd(12), loadAccount(role).address);
  }
}
