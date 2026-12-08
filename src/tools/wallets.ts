import { z } from 'zod';
import { ToolError, defineTool, type ToolContext } from './tool.ts';
import { formatAmount, parseUsdc } from '../chain/amount.ts';
import { balanceOf, DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS, waitForDeposit } from '../chain/deposit.ts';
import * as evm from '../chain/evm.ts';
import { faucet } from '../chain/faucet.ts';
import { findKey, keyFilePath, saveKey } from '../chain/keystore.ts';
import { addressUrl, getNetwork, NETWORK_IDS, type Network } from '../chain/networks.ts';
import { safeMessage } from '../chain/secrets.ts';
import * as solana from '../chain/solana.ts';

const network = z.enum(NETWORK_IDS).describe('Testnet to use. Mainnet is not supported and is refused.');
const amount = z.union([z.string(), z.number()]).describe('USDC amount as a decimal, at most 6 decimals, for example 25 or "12.5".');

/** Run chain code; every failure becomes a ToolError with secrets masked. */
async function guarded<T>(fn: () => Promise<T> | T, secrets: string[] = []): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new ToolError(safeMessage(err, secrets));
  }
}

function usdcAmount(value: string | number, allowZero = false): bigint {
  try {
    return parseUsdc(value, { allowZero });
  } catch (err) {
    throw new ToolError((err as Error).message);
  }
}

const net = (id: string): Network => {
  try {
    return getNetwork(id);
  } catch (err) {
    throw new ToolError((err as Error).message);
  }
};

/** Private key of a wallet made by wallet_create, looked up by address. */
function walletKey(dataDir: string, n: Network, address: string): string {
  const key = findKey(dataDir, n.id, n.chain === 'evm' ? evm.checkAddress(address) : solana.checkAddress(address));
  if (!key) throw new Error(`No wallet ${address} on ${n.id} was created by wallet_create, so StageBank has no key for it. Leave \`from\` out to send from the funding wallet.`);
  return key.private_key;
}

const chainEvent = (ctx: ToolContext, name: string, input: unknown, output: unknown) => ctx.record({ kind: 'chain', name, input, output });

export default [
  defineTool({
    name: 'wallet_create',
    title: 'Create a test wallet',
    description:
      'Create a new wallet on a testnet (base-sepolia, ethereum-sepolia or solana-devnet) and record its address. ' +
      'Use it for a customer deposit address or a payout recipient. ' +
      'StageBank keeps the private key in a local key file (mode 0600, in the data folder) and never stores it in the database, events or dashboard, so it can send from the wallet later with fund (`from`). ' +
      'By default the key is NOT returned. Set `return_private_key` to true only when you need to sign with the wallet yourself; the key is then in this answer only and is not recorded. ' +
      'Testnet only: never import a key from here into a real wallet.',
    input: {
      network,
      label: z.string().max(80).optional().describe('Name to tell wallets apart, for example "customer-1 deposit".'),
      return_private_key: z.boolean().default(false).describe('Return the private key in the answer. Off by default.'),
    },
    async run(args, ctx) {
      const n = net(args.network);
      const w = await guarded(() => (n.chain === 'evm' ? evm.createWallet() : solana.createWallet()));
      await guarded(() =>
        saveKey(ctx.dataDir, {
          network: n.id,
          chain: n.chain,
          address: w.address,
          label: args.label,
          private_key: w.privateKey,
          created: new Date().toISOString(),
        }),
      );
      const wallet = { test: true, network: n.id, chain: n.chain, address: w.address, explorer_url: addressUrl(n, w.address) };
      ctx.entity('wallet', args.label ?? w.address, { ...wallet, label: args.label ?? null });
      return {
        ...wallet,
        ...(args.label ? { label: args.label } : {}),
        key_file: keyFilePath(ctx.dataDir),
        ...(args.return_private_key
          ? {
              private_key: w.privateKey,
              private_key_format: n.chain === 'evm' ? 'hex (0x + 64 characters)' : 'base58 of the 64 byte keypair',
              warning: 'Testnet key. Shown once here; not recorded by StageBank. Do not reuse it on mainnet.',
            }
          : {}),
      };
    },
    // The dashboard and database get the wallet without its key, even when the caller asked for it.
    redactOutput: (out: Record<string, unknown>) => {
      const { private_key, ...rest } = out;
      return private_key === undefined ? rest : { ...rest, private_key: '[not recorded]' };
    },
  }),

  defineTool({
    name: 'balance',
    title: 'Check USDC and native balance',
    description: 'Read the USDC balance and the native (gas) balance of an address on a testnet. Amounts are decimal strings. Use it before and after fund or a payout.',
    input: { network, address: z.string().describe('EVM address (0x...) or Solana address, matching the network.') },
    async run(args) {
      const n = net(args.network);
      const b = await guarded(() => balanceOf(n, args.address));
      return { network: n.id, address: args.address, usdc: b.usdc, native: b.native, native_symbol: n.native.symbol };
    },
  }),

  defineTool({
    name: 'fund',
    title: 'Send test USDC from your funding wallet',
    description:
      'Send testnet USDC to an address. By default it sends from the team\'s own test wallet, whose key comes from the environment only: STAGEBANK_EVM_PRIVATE_KEY (base-sepolia, ethereum-sepolia) or STAGEBANK_SOLANA_PRIVATE_KEY (solana-devnet, base58 or JSON byte array). ' +
      'Set `from` to the address of a wallet made by wallet_create to send from that wallet instead, for example to test a payout from a customer wallet. ' +
      'On Solana the recipient USDC account is created when missing (the sender pays the rent). Refuses any RPC that is not the expected testnet. ' +
      'If the sending wallet lacks USDC or gas the error says what to top up; the faucet tool can help. For a customer-facing deposit address create a wallet with wallet_create and fund it here. ' +
      'Sends from one wallet run one at a time. If the transaction is not confirmed in time the answer has status "pending" with the tx_hash: check that hash (balance or the explorer link) before sending again, because the transfer may still go through.',
    input: {
      network,
      to: z.string().describe('Recipient address: 0x... on EVM networks, the wallet (owner) address on Solana, not its token account.'),
      amount,
      from: z.string().optional().describe('Address of a wallet created by wallet_create to send from. Default: the funding wallet from the environment.'),
    },
    async run(args, ctx) {
      const n = net(args.network);
      const raw = usdcAmount(args.amount);
      const key = args.from ? await guarded(() => walletKey(ctx.dataDir, n, args.from!)) : undefined;
      const sent = await guarded(
        () => (n.chain === 'evm' ? evm.fund(n, args.to, raw, process.env, { fromKey: key }) : solana.fund(n, args.to, raw, process.env, { fromKey: key })),
        key ? [key] : [],
      );
      const out = { network: n.id, ...sent, amount: formatAmount(raw, n.usdc.decimals), to: args.to };
      chainEvent(ctx, 'fund', { network: n.id, to: args.to, amount: out.amount, ...(args.from ? { from: args.from } : {}) }, { status: out.status, tx_hash: out.tx_hash, explorer_url: out.explorer_url, from: out.from });
      return out;
    },
  }),

  defineTool({
    name: 'faucet',
    title: 'Get testnet tokens',
    description:
      'Ask for testnet tokens for an address. On solana-devnet it tries a 1 SOL airdrop through the RPC (the public devnet RPC faucet is often closed or rate limited). If STAGEBANK_CIRCLE_API_KEY is set it also asks Circle\'s faucet API for USDC (and native tokens on EVM). ' +
      'Whatever it cannot do itself comes back as `manual`: official faucet links (faucet.circle.com for USDC) with exact steps for you or the user to follow. Public faucets are rate limited, so a failed step is normal.',
    input: { network, address: z.string().describe('Address to receive the tokens.') },
    async run(args, ctx) {
      const n = net(args.network);
      const address = await guarded(() => (n.chain === 'evm' ? evm.checkAddress(args.address) : solana.checkAddress(args.address)));
      const out = await guarded(() => faucet(n, address));
      for (const step of out.done) if (step.ok) chainEvent(ctx, 'faucet', { network: n.id, address }, step);
      return out;
    },
  }),

  defineTool({
    name: 'wait_for_deposit',
    title: 'Wait for a USDC deposit',
    description:
      'Wait until the USDC balance of an address goes up by `amount` or the timeout passes. It counts from the balance when this call starts; pass `since_balance` (a balance you read earlier) to count from that instead, so a deposit that landed just before this call is not missed. ' +
      `Default timeout ${DEFAULT_TIMEOUT_SECONDS}s, maximum ${MAX_TIMEOUT_SECONDS}s; the call blocks meanwhile, so make sure your client allows long tool calls. ` +
      'Returns received true/false, the balance and, when found, the transaction hashes. Use it after asking a user or fund to pay into an address.',
    input: {
      network,
      address: z.string().describe('Address expected to receive the deposit.'),
      amount,
      since_balance: z.string().optional().describe('Balance (decimal, as returned by balance) to count the increase from. Default: the balance when this call starts.'),
      timeout_seconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).default(DEFAULT_TIMEOUT_SECONDS).describe(`Give up after this many seconds (max ${MAX_TIMEOUT_SECONDS}).`),
    },
    async run(args, ctx) {
      const n = net(args.network);
      const raw = usdcAmount(args.amount);
      const since = args.since_balance === undefined ? undefined : usdcAmount(args.since_balance, true);
      const out = await guarded(() => waitForDeposit(n, args.address, raw, args.timeout_seconds, process.env, undefined, since));
      if (out.received) {
        const hashes = 'tx_hashes' in out ? out.tx_hashes : undefined;
        chainEvent(ctx, 'deposit', { network: n.id, address: args.address, amount: formatAmount(raw, n.usdc.decimals) }, { ...out, explorer_urls: hashes?.map((h) => n.explorer.tx.replace('{tx}', h)) });
      }
      return { network: n.id, address: args.address, ...out };
    },
  }),
];
