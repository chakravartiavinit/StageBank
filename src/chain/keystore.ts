// Private keys of wallets StageBank created live here and nowhere else: not in SQLite, events, entities or the dashboard.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface StoredKey {
  network: string;
  chain: 'evm' | 'solana';
  address: string;
  label?: string;
  /** EVM: 0x + 64 hex. Solana: base58 of the 64 byte keypair (what Phantom and the Solana CLI import). */
  private_key: string;
  created: string;
}

interface KeyFile {
  version: 1;
  keys: StoredKey[];
}

export const keyFilePath = (dataDir: string) => join(dataDir, 'keys.json');

function read(file: string): KeyFile {
  if (!existsSync(file)) return { version: 1, keys: [] };
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as KeyFile;
  if (parsed.version !== 1 || !Array.isArray(parsed.keys)) throw new Error(`${file} is not a StageBank key file.`);
  return parsed;
}

/** Append a key. The file is written with mode 0600 inside a 0700 folder, via a temp file so a crash cannot truncate it. */
export function saveKey(dataDir: string, key: StoredKey): void {
  const file = keyFilePath(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const data = read(file);
  data.keys.push(key);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function findKey(dataDir: string, network: string, address: string): StoredKey | undefined {
  return read(keyFilePath(dataDir)).keys.find((k) => k.network === network && k.address === address);
}
