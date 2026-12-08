import * as evm from './evm.ts';
import * as solana from './solana.ts';
import { formatAmount } from './amount.ts';
import { RefusedError, type Network } from './networks.ts';

export const DEFAULT_TIMEOUT_SECONDS = 120;
export const MAX_TIMEOUT_SECONDS = 600;
const POLL_MS = 4_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const balanceOf = (n: Network, address: string, env: NodeJS.ProcessEnv = process.env) =>
  n.chain === 'evm' ? evm.balance(n, address, env) : solana.balance(n, address, env);

/**
 * Poll until the address holds at least `amount` more USDC (base units) than the baseline, or the timeout passes.
 * The baseline is the balance when the call began, or `sinceBalance` when the deposit may already be on its way.
 * Short blips from a public RPC are retried; a mainnet refusal is not.
 */
export async function waitForDeposit(
  n: Network,
  address: string,
  amount: bigint,
  timeoutSeconds: number,
  env: NodeJS.ProcessEnv = process.env,
  intervalMs = POLL_MS,
  sinceBalance?: bigint,
) {
  const seconds = Math.min(Math.max(timeoutSeconds, 1), MAX_TIMEOUT_SECONDS);
  const first = await balanceOf(n, address, env);
  const start = sinceBalance === undefined ? first : { ...first, usdcRaw: sinceBalance };
  // Marker so we can list the transfers that arrived afterwards (best effort).
  const marker = await (n.chain === 'evm' ? evm.currentPosition(n, env) : solana.latestSignature(n, address, env)).catch(() => undefined);
  const deadline = Date.now() + seconds * 1000;
  let now = first;
  for (;;) {
    if (now.usdcRaw - start.usdcRaw >= amount) {
      const tx_hashes = await (n.chain === 'evm'
        ? evm.incomingTransfers(n, address, marker as bigint, env)
        : solana.signaturesSince(n, address, marker as string | undefined, env)
      ).catch(() => undefined);
      return {
        received: true,
        balance: now.usdc,
        increase: formatAmount(now.usdcRaw - start.usdcRaw, n.usdc.decimals),
        ...(tx_hashes?.length ? { tx_hashes } : {}),
      };
    }
    if (Date.now() + intervalMs > deadline) break;
    await sleep(intervalMs);
    try {
      now = await balanceOf(n, address, env);
    } catch (err) {
      if (err instanceof RefusedError) throw err;
    }
  }
  return {
    received: false,
    balance: now.usdc,
    increase: formatAmount(now.usdcRaw - start.usdcRaw, n.usdc.decimals),
    waited_seconds: seconds,
  };
}
