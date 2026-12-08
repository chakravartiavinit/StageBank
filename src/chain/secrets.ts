// Keys come from env only. This file reads them and scrubs them out of anything that leaves the process.
import { getBase58Decoder, getBase58Encoder } from '@solana/kit';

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

/** Every secret value StageBank was given, in each form it might show up in an error message. */
function knownSecrets(env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const name of Object.values(ENV)) {
    const v = env[name]?.trim();
    if (!v) continue;
    out.add(v);
    out.add(v.replace(/^0x/i, ''));
    if (name === ENV.solanaKey) {
      try {
        const b = parseSolanaKey(v);
        out.add(getBase58Decoder().decode(b));
        out.add(JSON.stringify(Array.from(b)));
        out.add(Array.from(b).join(','));
      } catch {
        /* not parseable: the raw value is already in the set */
      }
    }
  }
  return [...out].filter((s) => s.length >= 8);
}

/** Replace secrets in text: the exact env values, anything shaped like a private key, and the path or token part of URLs (RPC providers put API keys there). */
export function maskSecrets(text: string, extra: string[] = [], env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const s of [...knownSecrets(env), ...extra.filter((x) => x.length >= 8)].sort((a, b) => b.length - a.length)) out = out.split(s).join(MASK);
  return out
    .replace(/\b0x[0-9a-fA-F]{64}\b/g, MASK)
    .replace(/\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g, MASK)
    .replace(/\b(https?:\/\/)([^/\s"'<>)]*@)?([^/\s"'<>)?#]+)(?:[/?#][^\s"'<>)]*)?/g, (_m, scheme: string, userinfo: string | undefined, host: string) =>
      `${scheme}${userinfo ? `${MASK}@` : ''}${host}`,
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
