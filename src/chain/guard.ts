// The mainnet refusal. Before StageBank reads or sends anything it asks the RPC which chain it is
// (eth_chainId, or getGenesisHash on Solana) and compares that with the registry. Anything else is refused,
// so a mainnet URL in an env override cannot move real money.
import { getNetwork, rpcUrl, RefusedError, type Network } from './networks.ts';

const TIMEOUT_MS = 15_000;

/** Plain JSON-RPC 2.0 call. `fetchFn` is injectable for tests. */
export async function jsonRpc<T>(url: string, method: string, params: unknown[] = [], fetchFn: typeof fetch = fetch): Promise<T> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // Some RPCs answer errors with a non-200 status and still explain themselves in the JSON body, so read it first.
  const body = (await res.json().catch(() => ({}))) as { result?: T; error?: { message?: string } };
  if (body.error) throw new Error(`RPC ${method} failed: ${body.error.message ?? 'unknown error'}`);
  if (!res.ok) throw new Error(`RPC ${method} answered HTTP ${res.status}.`);
  return body.result as T;
}

/** Throws RefusedError unless the RPC behind `url` is the testnet the registry expects for `network`. */
export async function assertTestnet(network: Network | string, url?: string, fetchFn: typeof fetch = fetch): Promise<void> {
  const n = typeof network === 'string' ? getNetwork(network) : network;
  const endpoint = url ?? rpcUrl(n);
  if (n.chain === 'evm') {
    const hex = await jsonRpc<string>(endpoint, 'eth_chainId', [], fetchFn).catch(rethrowUnreachable(n));
    const got = Number.parseInt(hex, 16);
    if (got !== n.chainId) {
      throw new RefusedError(
        `Refused: the ${n.rpc.env} RPC reports chain id ${got}, but ${n.id} is chain id ${n.chainId}. StageBank only works on testnets; point the variable at a ${n.name} RPC.`,
      );
    }
  } else {
    const hash = await jsonRpc<string>(endpoint, 'getGenesisHash', [], fetchFn).catch(rethrowUnreachable(n));
    if (hash !== n.genesisHash) {
      throw new RefusedError(
        `Refused: the ${n.rpc.env} RPC reports genesis hash ${hash}, but ${n.id} is ${n.genesisHash}. StageBank only works on devnet; point the variable at a Solana devnet RPC.`,
      );
    }
  }
}

const rethrowUnreachable = (n: Network) => (err: unknown): never => {
  throw new Error(`Cannot reach the ${n.name} RPC (set ${n.rpc.env} to use another one): ${(err as Error).message}`);
};
