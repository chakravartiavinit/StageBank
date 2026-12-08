// Keys come from env only. This file reads them and scrubs them out of anything that leaves the process.
import { getBase58Decoder, getBase58Encoder } from '@solana/kit';
import { NETWORKS, rpcUrl } from './networks.ts';

export const ENV = {
  evmKey: 'STAGEBANK_EVM_PRIVATE_KEY',
  solanaKey: 'STAGEBANK_SOLANA_PRIVATE_KEY',
  circleKey: 'STAGEBANK_CIRCLE_API_KEY',
} as const;

const MASK = '***';

/** EVM private key as 0x + 64 hex. Accepts it with or without the 0x prefix. */
export function parseEvmKey(raw: string): `0x${string}` {
  const hex = raw.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${ENV.evmKey} must be 32 bytes of hex (64 characters, optional 0x prefix).`);
  return `0x${hex.toLowerCase()}`;
}

/** Solana key as 32 secret bytes or a 64 byte keypair. Accepts base58 or a JSON byte array like [12,34,...]. */
export function parseSolanaKey(raw: string): Uint8Array {
  const s = raw.trim();
  let bytes: Uint8Array;
  try {
    bytes = s.startsWith('[') ? Uint8Array.from(JSON.parse(s) as number[]) : Uint8Array.from(getBase58Encoder().encode(s));
  } catch {
    throw new Error(`${ENV.solanaKey} must be a base58 string or a JSON byte array.`);
  }
  if (bytes.length !== 32 && bytes.length !== 64) {
    throw new Error(`${ENV.solanaKey} must decode to 32 or 64 bytes, got ${bytes.length}.`);
  }
  return bytes;
}

/** A secret value and each form it might show up in within an error message. */
function forms(value: string): string[] {
  const out = [value, value.replace(/^0x/i, '')];
  try {
    // A Solana key may be given as base58 or as JSON bytes; an error can print either.
    const b = parseSolanaKey(value);
    out.push(getBase58Decoder().decode(b), JSON.stringify(Array.from(b)), Array.from(b).join(','));
  } catch {
    /* not a Solana key: the raw forms above are enough */
  }
  return out;
}

/** The RPC endpoints StageBank may call (registry defaults and env overrides). Providers put API keys in their path or userinfo. */
function rpcEndpoints(env: NodeJS.ProcessEnv): URL[] {
  const out: URL[] = [];
  for (const n of Object.values(NETWORKS)) {
    for (const raw of [n.rpc.default, rpcUrl(n, env)]) {
      try {
        out.push(new URL(raw));
      } catch {
        /* an env override that is not a URL cannot appear as one in a message */
      }
    }
  }
  return out;
}

/**
 * Replace secrets in text: the exact env values (and the keys of wallets passed in `extra`) in every form they can take,
 * plus the userinfo, path and query of the configured RPC URLs. Nothing is masked by shape, so a transaction hash or an
 * explorer link survives: after a timed out or failed send it is the only way to learn whether money moved.
 */
export function maskSecrets(text: string, extra: string[] = [], env: NodeJS.ProcessEnv = process.env): string {
  const endpoints = rpcEndpoints(env);
  const secrets = new Set([...Object.values(ENV).map((name) => env[name]?.trim() ?? ''), ...extra].filter(Boolean).flatMap(forms));
  for (const u of endpoints) for (const part of [u.username, u.password, ...u.pathname.split('/')]) secrets.add(part);
  let out = text;
  for (const s of [...secrets].filter((x) => x.length >= 8).sort((a, b) => b.length - a.length)) out = out.split(s).join(MASK);
  const hosts = new Set(endpoints.map((u) => u.host.toLowerCase()));
  // Userinfo goes from every URL; the path and query only from the RPC endpoints (explorer links stay readable).
  return out.replace(/\b(https?:\/\/)([^/\s"'<>)]*@)?([^/\s"'<>)?#]+)([/?#][^\s"'<>)]*)?/g, (_m, scheme: string, userinfo: string | undefined, host: string, rest = '') =>
    `${scheme}${userinfo ? `${MASK}@` : ''}${host}${hosts.has(host.toLowerCase()) ? '' : rest}`,
  );
}

/** Readable text of a thrown value. Solana SDK errors hide the RPC's own message in `context`, so prefer that. */
export function errorText(err: unknown): string {
  const server = (err as { context?: { __serverMessage?: unknown } } | null)?.context?.__serverMessage;
  if (typeof server === 'string' && server) return server;
  const http = (err as { context?: { statusCode?: unknown; message?: unknown } } | null)?.context;
  if (typeof http?.statusCode === 'number') return `RPC answered HTTP ${http.statusCode}${typeof http.message === 'string' ? ` ${http.message}` : ''}`;
  return err instanceof Error ? err.message : String(err);
}

/** Message of any thrown value with secrets removed. */
export const safeMessage = (err: unknown, extra: string[] = [], env: NodeJS.ProcessEnv = process.env) => maskSecrets(errorText(err), extra, env);
