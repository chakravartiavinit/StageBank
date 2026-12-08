// Network registry: the only chains StageBank will talk to. USDC on testnets, nothing else.
// Every entry names where its numbers come from. Mainnet is not listed on purpose; see guard.ts.

export type NetworkId = 'base-sepolia' | 'ethereum-sepolia' | 'solana-devnet';

interface Common {
  id: NetworkId;
  name: string;
  usdc: { address: string; decimals: number };
  native: { symbol: string; decimals: number };
  explorer: { tx: string; address: string };
  rpc: { default: string; env: string };
  /** Where each number above was checked. */
  sources: { what: string; url: string; checked: string }[];
}

export interface EvmNetwork extends Common {
  chain: 'evm';
  chainId: number;
}

export interface SolanaNetwork extends Common {
  chain: 'solana';
  /** Genesis hash of the cluster. The RPC must report this value, or StageBank refuses it. */
  genesisHash: string;
}

export type Network = EvmNetwork | SolanaNetwork;

const CIRCLE_ADDRESSES = 'https://developers.circle.com/stablecoins/usdc-contract-addresses';
const CIRCLE_CHAIN_IDS = 'https://developers.circle.com/wallets/sign-tx-chain-id';

export const NETWORKS = {
  'base-sepolia': {
    id: 'base-sepolia',
    name: 'Base Sepolia',
    chain: 'evm',
    chainId: 84532,
    usdc: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', decimals: 6 },
    native: { symbol: 'ETH', decimals: 18 },
    explorer: { tx: 'https://sepolia.basescan.org/tx/{tx}', address: 'https://sepolia.basescan.org/address/{address}' },
    rpc: { default: 'https://sepolia.base.org', env: 'STAGEBANK_RPC_BASE_SEPOLIA' },
    sources: [
      { what: 'USDC contract address', url: CIRCLE_ADDRESSES, checked: '2026-12-09' },
      { what: 'chain id 84532, public RPC, explorer', url: 'https://docs.base.org/base-chain/quickstart/connecting-to-base', checked: '2026-12-09' },
    ],
  },
  'ethereum-sepolia': {
    id: 'ethereum-sepolia',
    name: 'Ethereum Sepolia',
    chain: 'evm',
    chainId: 11155111,
    usdc: { address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: 6 },
    native: { symbol: 'ETH', decimals: 18 },
    explorer: { tx: 'https://sepolia.etherscan.io/tx/{tx}', address: 'https://sepolia.etherscan.io/address/{address}' },
    rpc: { default: 'https://ethereum-sepolia-rpc.publicnode.com', env: 'STAGEBANK_RPC_ETHEREUM_SEPOLIA' },
    sources: [
      { what: 'USDC contract address', url: CIRCLE_ADDRESSES, checked: '2026-12-09' },
      { what: 'chain id 11155111', url: CIRCLE_CHAIN_IDS, checked: '2026-12-09' },
      { what: 'public RPC (answers eth_chainId 0xaa36a7)', url: 'https://ethereum-sepolia-rpc.publicnode.com', checked: '2026-12-09' },
    ],
  },
  'solana-devnet': {
    id: 'solana-devnet',
    name: 'Solana Devnet',
    chain: 'solana',
    genesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    usdc: { address: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', decimals: 6 },
    native: { symbol: 'SOL', decimals: 9 },
    explorer: {
      tx: 'https://explorer.solana.com/tx/{tx}?cluster=devnet',
      address: 'https://explorer.solana.com/address/{address}?cluster=devnet',
    },
    rpc: { default: 'https://api.devnet.solana.com', env: 'STAGEBANK_RPC_SOLANA_DEVNET' },
    sources: [
      { what: 'USDC mint address', url: CIRCLE_ADDRESSES, checked: '2026-12-09' },
      { what: 'genesis hash, read from getGenesisHash on the public devnet RPC', url: 'https://api.devnet.solana.com', checked: '2026-12-09' },
      { what: 'public RPC and cluster', url: 'https://solana.com/docs/references/clusters', checked: '2026-12-09' },
    ],
  },
} satisfies Record<NetworkId, Network>;

export const NETWORK_IDS = Object.keys(NETWORKS) as [NetworkId, ...NetworkId[]];

/** Look a network up by id. Anything not in the registry (mainnet included) is refused. */
export function getNetwork(id: string): Network {
  const n = (NETWORKS as Record<string, Network | undefined>)[id];
  if (!n) throw new RefusedError(`Unknown network "${id}". StageBank only works on testnets: ${NETWORK_IDS.join(', ')}.`);
  return n;
}

/** A request StageBank will not carry out because it could touch real money or an unknown chain. */
export class RefusedError extends Error {}

export const rpcUrl = (n: Network, env: NodeJS.ProcessEnv = process.env) => env[n.rpc.env]?.trim() || n.rpc.default;
export const txUrl = (n: Network, tx: string) => n.explorer.tx.replace('{tx}', tx);
export const addressUrl = (n: Network, address: string) => n.explorer.address.replace('{address}', address);
