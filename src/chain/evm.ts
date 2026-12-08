import { createPublicClient, createWalletClient, defineChain, erc20Abi, getAddress, http, isAddress, parseAbiItem } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { assertTestnet } from './guard.ts';
import { addressUrl, rpcUrl, txUrl, type EvmNetwork } from './networks.ts';
import { formatAmount } from './amount.ts';
import { ENV, parseEvmKey } from './secrets.ts';

const clientFor = (n: EvmNetwork, env: NodeJS.ProcessEnv) => {
  const url = rpcUrl(n, env);
  const chain = defineChain({
    id: n.chainId,
    name: n.name,
    nativeCurrency: { name: n.native.symbol, symbol: n.native.symbol, decimals: n.native.decimals },
    rpcUrls: { default: { http: [url] } },
  });
  return { url, chain, transport: http(url, { retryCount: 1, timeout: 20_000 }) };
};

export function checkAddress(address: string): `0x${string}` {
  if (!isAddress(address, { strict: false })) throw new Error(`"${address}" is not an EVM address (expected 0x followed by 40 hex characters).`);
  return getAddress(address.toLowerCase());
}

export function createWallet() {
  const key = generatePrivateKey();
  return { address: privateKeyToAccount(key).address as string, privateKey: key as string };
}

export async function balance(n: EvmNetwork, address: string, env: NodeJS.ProcessEnv = process.env) {
  const owner = checkAddress(address);
  await assertTestnet(n, rpcUrl(n, env));
  const { chain, transport } = clientFor(n, env);
  const client = createPublicClient({ chain, transport });
  const [usdc, native] = await Promise.all([
    client.readContract({ address: n.usdc.address as `0x${string}`, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    client.getBalance({ address: owner }),
  ]);
  return { usdcRaw: usdc, nativeRaw: native, usdc: formatAmount(usdc, n.usdc.decimals), native: formatAmount(native, n.native.decimals) };
}

/** Sends from one funder address run one after the other, so two parallel calls never pick the same nonce. */
const sends = new Map<string, Promise<unknown>>();
function serialized<T>(funder: string, job: () => Promise<T>): Promise<T> {
  const run = (sends.get(funder) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => undefined);
  sends.set(funder, tail);
  void tail.then(() => sends.get(funder) === tail && sends.delete(funder));
  return run;
}

/**
 * Send USDC from the funding wallet in the environment, or from `opts.fromKey` (the key of a wallet created by wallet_create).
 * A transfer that is not mined within the wait comes back as `pending` with its hash, never as an error: the caller must
 * not send again before checking that hash. A transfer that reverted throws with the hash.
 */
export async function fund(n: EvmNetwork, to: string, amount: bigint, env: NodeJS.ProcessEnv = process.env, opts: { fromKey?: string; receiptTimeoutMs?: number } = {}) {
  const recipient = checkAddress(to);
  const raw = opts.fromKey ?? env[ENV.evmKey]?.trim();
  if (!raw) {
    throw new Error(
      `${ENV.evmKey} is not set. Fund works from your own test wallet: export ${ENV.evmKey}=<private key of a funded ${n.name} wallet> before starting StageBank. Use a throwaway testnet key, never one that holds real funds.`,
    );
  }
  const account = privateKeyToAccount(parseEvmKey(raw));
  return serialized(account.address, async () => {
    await assertTestnet(n, rpcUrl(n, env));
    const { chain, transport } = clientFor(n, env);
    const pub = createPublicClient({ chain, transport });
    const wallet = createWalletClient({ account, chain, transport });
    const usdc = n.usdc.address as `0x${string}`;

    const have = await pub.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
    if (have < amount) {
      throw new Error(
        `The funder wallet ${account.address} has ${formatAmount(have, n.usdc.decimals)} USDC on ${n.id} but ${formatAmount(amount, n.usdc.decimals)} is needed. Get test USDC for it at https://faucet.circle.com (pick ${n.name}).`,
      );
    }
    const request = { address: usdc, abi: erc20Abi, functionName: 'transfer', args: [recipient, amount], account } as const;
    const [gas, fees, gasBalance] = await Promise.all([
      pub.estimateContractGas(request).catch((e: Error) => {
        throw new Error(`The USDC transfer would fail on ${n.id}: ${e.message.split('\n')[0]}`);
      }),
      pub.estimateFeesPerGas(),
      pub.getBalance({ address: account.address }),
    ]);
    const cost = gas * (fees.maxFeePerGas ?? fees.gasPrice ?? 0n);
    if (gasBalance < cost) {
      throw new Error(
        `The funder wallet ${account.address} has ${formatAmount(gasBalance, n.native.decimals)} ${n.native.symbol} on ${n.id} but needs about ${formatAmount(cost, n.native.decimals)} ${n.native.symbol} for gas. Send it some test ${n.native.symbol} from a faucet (see the faucet tool).`,
      );
    }
    const hash = await wallet.writeContract({ ...request, gas });
    const sent = { tx_hash: hash as string, explorer_url: txUrl(n, hash), from: account.address as string };
    // A timeout and an RPC blip after the send leave the same doubt: report the hash instead of failing.
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: opts.receiptTimeoutMs ?? 90_000 }).catch(() => undefined);
    if (!receipt) return { status: 'pending' as const, ...sent };
    if (receipt.status !== 'success') throw new Error(`The transfer ${hash} was mined but reverted. See ${sent.explorer_url}`);
    return { status: 'confirmed' as const, ...sent };
  });
}

const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

export async function currentPosition(n: EvmNetwork, env: NodeJS.ProcessEnv = process.env) {
  const { chain, transport } = clientFor(n, env);
  return createPublicClient({ chain, transport }).getBlockNumber();
}

/** Hashes of USDC transfers into `address` since `fromBlock`. Best effort: public RPCs may refuse log queries. */
export async function incomingTransfers(n: EvmNetwork, address: string, fromBlock: bigint, env: NodeJS.ProcessEnv = process.env) {
  const { chain, transport } = clientFor(n, env);
  const logs = await createPublicClient({ chain, transport }).getLogs({
    address: n.usdc.address as `0x${string}`,
    event: transferEvent,
    args: { to: checkAddress(address) },
    fromBlock,
  });
  return logs.map((l) => l.transactionHash as string);
}

export { addressUrl };
