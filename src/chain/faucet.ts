import { addressUrl, RefusedError, type Network } from './networks.ts';
import * as solana from './solana.ts';
import { ENV, maskSecrets, safeMessage } from './secrets.ts';

const CIRCLE_FAUCET_API = 'https://api.circle.com/v1/faucet/drips';
const BLOCKCHAIN: Record<string, string> = { 'base-sepolia': 'BASE-SEPOLIA', 'ethereum-sepolia': 'ETH-SEPOLIA', 'solana-devnet': 'SOL-DEVNET' };

interface Link {
  name: string;
  url: string;
  gives: string;
}

const CIRCLE: Link = { name: 'Circle faucet', url: 'https://faucet.circle.com', gives: 'testnet USDC' };
const NATIVE_LINKS: Record<string, Link[]> = {
  'base-sepolia': [
    { name: 'Coinbase Developer Platform faucet', url: 'https://portal.cdp.coinbase.com/products/faucet', gives: 'Base Sepolia ETH for gas' },
    { name: 'Alchemy Base Sepolia faucet', url: 'https://www.alchemy.com/faucets/base-sepolia', gives: 'Base Sepolia ETH for gas' },
  ],
  'ethereum-sepolia': [
    { name: 'Google Cloud Sepolia faucet', url: 'https://cloud.google.com/application/web3/faucet/ethereum/sepolia', gives: 'Sepolia ETH for gas' },
    { name: 'PoW Sepolia faucet', url: 'https://sepolia-faucet.pk910.de', gives: 'Sepolia ETH for gas (mined in the browser, no login)' },
  ],
  'solana-devnet': [{ name: 'Solana faucet', url: 'https://faucet.solana.com', gives: 'devnet SOL for fees' }],
};

/** Links and steps to do by hand what the tool could not do itself. */
export function manualSteps(n: Network, address: string) {
  const web = n.chain === 'evm' ? 'Sepolia ETH' : 'devnet SOL';
  return {
    links: [CIRCLE, ...NATIVE_LINKS[n.id]],
    steps: [
      `Open ${CIRCLE.url}, choose "${n.name}" as the network, paste ${address}, solve the captcha and request USDC (the faucet limits how often an address can ask).`,
      `For gas, open one of the ${web} faucets listed and request a drip to the same address.`,
      `Check the arrival with the balance tool, or call wait_for_deposit, or open ${addressUrl(n, address)}.`,
    ],
  };
}

export interface FaucetStep {
  what: string;
  ok: boolean;
  detail: string;
  tx_hash?: string;
  explorer_url?: string;
}

/** Circle's programmatic faucet. It needs a Circle developer API key; Circle documents the endpoint as available to upgraded accounts. */
async function circleDrip(n: Network, address: string, env: NodeJS.ProcessEnv, fetchFn: typeof fetch): Promise<FaucetStep> {
  const key = env[ENV.circleKey]!.trim();
  const body = { address, blockchain: BLOCKCHAIN[n.id], usdc: true, native: n.chain === 'evm' };
  try {
    const res = await fetchFn(CIRCLE_FAUCET_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 204 || res.ok) return { what: 'Circle faucet API', ok: true, detail: `Requested ${body.native ? 'USDC and native tokens' : 'USDC'}. They arrive within a minute.` };
    const text = maskSecrets(await res.text().catch(() => ''), [key], env).slice(0, 300);
    return { what: 'Circle faucet API', ok: false, detail: `Circle answered HTTP ${res.status}${text ? `: ${text}` : ''}. Check ${ENV.circleKey} and that your Circle account may call /v1/faucet/drips.` };
  } catch (err) {
    return { what: 'Circle faucet API', ok: false, detail: safeMessage(err, [key], env) };
  }
}

export async function faucet(n: Network, address: string, env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch) {
  const done: FaucetStep[] = [];
  if (n.chain === 'solana') {
    try {
      const r = await solana.airdrop(n, address, 1, env);
      done.push({ what: 'Solana devnet airdrop', ok: true, detail: 'Airdropped 1 SOL.', ...r });
    } catch (err) {
      if (err instanceof RefusedError) throw err;
      done.push({ what: 'Solana devnet airdrop', ok: false, detail: `${safeMessage(err, [], env)} The RPC airdrop often fails on public devnet (closed or rate limited); use the faucet links instead.` });
    }
  }
  if (env[ENV.circleKey]?.trim()) done.push(await circleDrip(n, address, env, fetchFn));
  const needManual = n.chain === 'evm' ? !done.some((d) => d.ok) : !done.some((d) => d.what.startsWith('Circle') && d.ok);
  return {
    network: n.id,
    address,
    done,
    ...(needManual ? { manual: manualSteps(n, address) } : {}),
  };
}
