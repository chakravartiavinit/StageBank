import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getBase58Encoder, getBase58Decoder } from '@solana/kit';
import * as evm from '../src/chain/evm.ts';
import * as solana from '../src/chain/solana.ts';
import { waitForDeposit } from '../src/chain/deposit.ts';
import { faucet } from '../src/chain/faucet.ts';
import { NETWORKS } from '../src/chain/networks.ts';
import { ENV, maskSecrets, safeMessage } from '../src/chain/secrets.ts';
import { ADDR, baseRpc, TX } from './helpers/base-rpc.ts';
import { mockRpc, type MockRpc } from './helpers/mock-rpc.ts';

const BASE = NETWORKS['base-sepolia'];
const SOL = NETWORKS['solana-devnet'];
const EVM_KEY = `0x${'ab'.repeat(32)}`;
const GENESIS = SOL.genesisHash;
const FUNDER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 7);

test('EVM balance parses USDC (6 decimals) and ETH (18 decimals) without rounding', async (t) => {
  const rpc = await baseRpc({ usdc: 12_345_678n, eth: 1_500_000_000_000_000_000n });
  t.after(() => rpc.close());
  const b = await evm.balance(BASE, ADDR, { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url });
  assert.equal(b.usdc, '12.345678');
  assert.equal(b.native, '1.5');
  await assert.rejects(evm.balance(BASE, 'not-an-address', { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url }), /not an EVM address/);
});

test('EVM fund explains missing env key, missing USDC and missing gas, and never prints the key', async (t) => {
  const state = { usdc: 0n, eth: 10n ** 18n };
  const rpc = await baseRpc(state);
  t.after(() => rpc.close());
  const env: NodeJS.ProcessEnv = { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url };
  await assert.rejects(evm.fund(BASE, ADDR, 1_000_000n, env), /STAGEBANK_EVM_PRIVATE_KEY is not set/);
  env[ENV.evmKey] = EVM_KEY;
  await assert.rejects(evm.fund(BASE, ADDR, 1_000_000n, env), (e: Error) => /has 0 USDC on base-sepolia but 1 is needed.*faucet\.circle\.com/.test(e.message) && !e.message.includes(EVM_KEY));
  state.usdc = 5_000_000n;
  state.eth = 0n;
  await assert.rejects(evm.fund(BASE, ADDR, 1_000_000n, env), /needs about .* ETH for gas/);
  assert.ok(!rpc.calls.includes('eth_sendRawTransaction'), 'nothing was sent');
  env[ENV.evmKey] = 'garbage';
  await assert.rejects(evm.fund(BASE, ADDR, 1n, env), /must be 32 bytes of hex/);
});

test('EVM fund sends a USDC transfer and reports hash and explorer link', async (t) => {
  const rpc = await baseRpc({ usdc: 5_000_000n, eth: 10n ** 18n });
  t.after(() => rpc.close());
  const out = await evm.fund(BASE, ADDR, 2_500_000n, { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url, [ENV.evmKey]: EVM_KEY });
  assert.equal(out.status, 'confirmed');
  assert.equal(out.tx_hash, TX);
  assert.equal(out.explorer_url, `https://sepolia.basescan.org/tx/${TX}`);
  assert.match(out.from, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(rpc.calls.filter((c) => c === 'eth_sendRawTransaction').length, 1);
  assert.ok(rpc.calls.indexOf('eth_chainId') < rpc.calls.indexOf('eth_sendRawTransaction'), 'chain id checked before the send');
});

/** Mock Solana devnet RPC for fund/balance. */
async function solRpc(opts: { funderUsdc: bigint | null; lamports: bigint; destinationExists: boolean }) {
  const signature = getBase58Decoder().decode(new Uint8Array(64).fill(9));
  return mockRpc({
    getGenesisHash: GENESIS,
    getTokenAccountBalance: () => {
      if (opts.funderUsdc === null) throw new Error('could not find account');
      return { context: { slot: 1 }, value: { amount: String(opts.funderUsdc), decimals: 6, uiAmount: 0, uiAmountString: '0' } };
    },
    getBalance: { context: { slot: 1 }, value: Number(opts.lamports) },
    getAccountInfo: { context: { slot: 1 }, value: opts.destinationExists ? { data: ['', 'base64'], executable: false, lamports: 2039280, owner: 'x', rentEpoch: 0, space: 165 } : null },
    getMinimumBalanceForRentExemption: 2_039_280,
    getLatestBlockhash: { context: { slot: 1 }, value: { blockhash: getBase58Decoder().decode(new Uint8Array(32).fill(3)), lastValidBlockHeight: 100 } },
    sendTransaction: signature,
    getSignatureStatuses: { context: { slot: 1 }, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] },
    getTokenAccountsByOwner: { context: { slot: 1 }, value: [{ pubkey: 'x', account: { data: { parsed: { info: { tokenAmount: { amount: '7500000' } } } } } }, { pubkey: 'y', account: { data: { parsed: { info: { tokenAmount: { amount: '250000' } } } } } }] },
    requestAirdrop: signature,
  });
}
const solEnv = (rpc: MockRpc): NodeJS.ProcessEnv => ({ STAGEBANK_RPC_SOLANA_DEVNET: rpc.url, [ENV.solanaKey]: JSON.stringify(Array.from(FUNDER_SEED)) });
const RECIPIENT = '11111111111111111111111111111112';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

test('Solana balance sums token accounts and converts lamports', async (t) => {
  const rpc = await solRpc({ funderUsdc: 0n, lamports: 2_500_000_000n, destinationExists: true });
  t.after(() => rpc.close());
  const b = await solana.balance(SOL, RECIPIENT, { STAGEBANK_RPC_SOLANA_DEVNET: rpc.url });
  assert.equal(b.usdc, '7.75');
  assert.equal(b.native, '2.5');
  await assert.rejects(solana.balance(SOL, 'nope', {}), /not a Solana address/);
});

test('Solana fund errors say what is missing', async (t) => {
  const rpc = await solRpc({ funderUsdc: null, lamports: 1_000_000_000n, destinationExists: false });
  t.after(() => rpc.close());
  const env = solEnv(rpc);
  await assert.rejects(solana.fund(SOL, RECIPIENT, 1_000_000n, { STAGEBANK_RPC_SOLANA_DEVNET: rpc.url }), /STAGEBANK_SOLANA_PRIVATE_KEY is not set/);
  await assert.rejects(solana.fund(SOL, RECIPIENT, 1_000_000n, env), /has 0 USDC on solana-devnet but 1 is needed.*faucet\.circle\.com/);
  rpc.set('getTokenAccountBalance', { context: { slot: 1 }, value: { amount: '9000000', decimals: 6, uiAmount: 9, uiAmountString: '9' } });
  rpc.set('getBalance', { context: { slot: 1 }, value: 1000 });
  await assert.rejects(solana.fund(SOL, RECIPIENT, 1_000_000n, env), /needs about .* SOL for the fee and to create the recipient USDC account.*faucet tool/);
  assert.ok(!rpc.calls.includes('sendTransaction'));
});

test('Solana fund creates the recipient token account when missing, and skips the rent check when it exists', async (t) => {
  const rpc = await solRpc({ funderUsdc: 9_000_000n, lamports: 1_000_000_000n, destinationExists: false });
  t.after(() => rpc.close());
  const out = await solana.fund(SOL, RECIPIENT, 1_000_000n, solEnv(rpc));
  assert.equal(out.created_token_account, true);
  assert.match(out.explorer_url, /^https:\/\/explorer\.solana\.com\/tx\/.+\?cluster=devnet$/);
  const wire = Buffer.from((rpc.params.sendTransaction[0][0] as string), 'base64');
  const program = Buffer.from(getBase58Encoder().encode(ATA_PROGRAM));
  assert.ok(wire.includes(program), 'the transaction includes the associated token program (create account)');
  assert.ok(rpc.calls.indexOf('getGenesisHash') < rpc.calls.indexOf('sendTransaction'), 'genesis hash checked before the send');

  rpc.set('getAccountInfo', { context: { slot: 1 }, value: { data: ['', 'base64'], executable: false, lamports: 1, owner: 'x', rentEpoch: 0, space: 165 } });
  rpc.set('getBalance', { context: { slot: 1 }, value: 10_000 });
  assert.equal((await solana.fund(SOL, RECIPIENT, 1_000_000n, solEnv(rpc))).created_token_account, false);
});

test('wait_for_deposit returns when the balance rises by the amount and lists the transfers', async (t) => {
  const state = { usdc: 1_000_000n, eth: 0n };
  const rpc = await baseRpc(state);
  t.after(() => rpc.close());
  setTimeout(() => (state.usdc = 4_000_000n), 60);
  const out = await waitForDeposit(BASE, ADDR, 3_000_000n, 5, { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url }, 20);
  assert.equal(out.received, true);
  assert.equal(out.balance, '4');
  assert.equal(out.increase, '3');
  assert.deepEqual('tx_hashes' in out && out.tx_hashes, [TX]);
});

test('wait_for_deposit counts from since_balance, so a deposit made just before the call is found', async (t) => {
  const rpc = await baseRpc({ usdc: 4_000_000n, eth: 0n });
  t.after(() => rpc.close());
  const out = await waitForDeposit(BASE, ADDR, 3_000_000n, 1, { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url }, 20, 1_000_000n);
  assert.equal(out.received, true);
  assert.equal(out.increase, '3');
  const without = await waitForDeposit(BASE, ADDR, 3_000_000n, 1, { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url }, 20);
  assert.equal(without.received, false, 'without a baseline the earlier deposit is not counted');
});

test('wait_for_deposit stops at the timeout and ignores smaller deposits', async (t) => {
  const state = { usdc: 1_000_000n, eth: 0n };
  const rpc = await baseRpc(state);
  t.after(() => rpc.close());
  setTimeout(() => (state.usdc = 1_500_000n), 30);
  const started = Date.now();
  const out = await waitForDeposit(BASE, ADDR, 3_000_000n, 1, { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url }, 50);
  assert.equal(out.received, false);
  assert.equal(out.balance, '1.5');
  assert.ok(Date.now() - started < 3000);
});

test('wait_for_deposit also works on Solana', async (t) => {
  const rpc = await solRpc({ funderUsdc: 0n, lamports: 0n, destinationExists: true });
  t.after(() => rpc.close());
  rpc.set('getSignaturesForAddress', [{ signature: 'sigA', err: null }]);
  let amount = '1000000';
  rpc.set('getTokenAccountsByOwner', () => ({ context: { slot: 1 }, value: [{ pubkey: 'x', account: { data: { parsed: { info: { tokenAmount: { amount } } } } } }] }));
  setTimeout(() => (amount = '3000000'), 50);
  const out = await waitForDeposit(SOL, RECIPIENT, 2_000_000n, 5, { STAGEBANK_RPC_SOLANA_DEVNET: rpc.url }, 20);
  assert.equal(out.received, true);
  assert.equal(out.balance, '3');
});

test('faucet without keys returns the official links and exact steps; Circle API is used when a key is set', async (t) => {
  const rpc = await baseRpc({ usdc: 0n, eth: 0n });
  t.after(() => rpc.close());
  const env = { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url };
  const manual = await faucet(BASE, ADDR, env, (() => assert.fail('no network without a key')) as never);
  assert.deepEqual(manual.done, []);
  assert.ok(manual.manual?.links.some((l) => l.url === 'https://faucet.circle.com'));
  assert.ok(manual.manual?.steps.some((s) => s.includes(ADDR) && s.includes('Base Sepolia')));

  let seen: { url: string; auth: string; body: any } | undefined;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen = { url, auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(init.body as string) };
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const ok = await faucet(BASE, ADDR, { ...env, [ENV.circleKey]: 'TEST_KEY:secret0123456789' }, fakeFetch);
  assert.equal(seen?.url, 'https://api.circle.com/v1/faucet/drips');
  assert.deepEqual(seen?.body, { address: ADDR, blockchain: 'BASE-SEPOLIA', usdc: true, native: true });
  assert.equal(ok.done[0].ok, true);
  assert.equal(ok.manual, undefined);

  const denied = (async () => new Response('bad key TEST_KEY:secret0123456789', { status: 403 })) as unknown as typeof fetch;
  const failed = await faucet(BASE, ADDR, { ...env, [ENV.circleKey]: 'TEST_KEY:secret0123456789' }, denied);
  assert.equal(failed.done[0].ok, false);
  assert.ok(!JSON.stringify(failed).includes('secret0123456789'), 'API key masked');
  assert.ok(failed.manual, 'falls back to manual steps');
});

test('Solana faucet requests an airdrop from the RPC', async (t) => {
  const rpc = await solRpc({ funderUsdc: 0n, lamports: 0n, destinationExists: true });
  t.after(() => rpc.close());
  const out = await faucet(SOL, RECIPIENT, { STAGEBANK_RPC_SOLANA_DEVNET: rpc.url });
  assert.equal(out.done[0].ok, true);
  assert.equal(rpc.params.requestAirdrop[0][1], 1_000_000_000);
  assert.ok(out.manual, 'USDC still needs the Circle faucet');
  rpc.set('requestAirdrop', () => {
    throw new Error('airdrop limit reached');
  });
  const limited = await faucet(SOL, RECIPIENT, { STAGEBANK_RPC_SOLANA_DEVNET: rpc.url });
  assert.equal(limited.done[0].ok, false);
  assert.match(limited.done[0].detail, /airdrop limit reached.*faucet links/);
});

test('RPC URLs with embedded tokens are masked in errors, tx hashes and explorer links are not', () => {
  assert.equal(maskSecrets('failed https://sepolia.base.org/v2/TOKEN123 now', [], {}), 'failed https://sepolia.base.org now');
  const env = { STAGEBANK_RPC_BASE_SEPOLIA: 'https://user:pw@node.example/v2/SECRETTOKEN?x=1', [ENV.evmKey]: EVM_KEY };
  const text = `timeout at https://user:pw@node.example/v2/SECRETTOKEN?x=1 key ${EVM_KEY.slice(2)}, tx ${TX}, see https://sepolia.basescan.org/tx/${TX}`;
  const masked = maskSecrets(text, [], env);
  assert.equal(masked, `timeout at https://***@node.example key ***, tx ${TX}, see https://sepolia.basescan.org/tx/${TX}`);
  assert.equal(maskSecrets(`wallet key ${'ef'.repeat(32)}`, [`0x${'ef'.repeat(32)}`], {}), 'wallet key ***', 'keys of created wallets passed as extra are masked without the 0x too');
});

test('EVM fund that is not mined in time answers pending with the hash instead of failing', async (t) => {
  const rpc = await baseRpc({ usdc: 5_000_000n, eth: 10n ** 18n });
  t.after(() => rpc.close());
  rpc.set('eth_getTransactionReceipt', null);
  const out = await evm.fund(BASE, ADDR, 1_000_000n, { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url, [ENV.evmKey]: EVM_KEY }, { receiptTimeoutMs: 300 });
  assert.equal(out.status, 'pending');
  assert.equal(out.tx_hash, TX);
  assert.equal(out.explorer_url, `https://sepolia.basescan.org/tx/${TX}`);
  assert.equal(rpc.calls.filter((c) => c === 'eth_sendRawTransaction').length, 1);
});

test('EVM fund that reverts throws with the hash, and the hash survives masking', async (t) => {
  const rpc = await baseRpc({ usdc: 5_000_000n, eth: 10n ** 18n });
  t.after(() => rpc.close());
  rpc.set('eth_getTransactionReceipt', (): unknown => ({ transactionHash: TX, blockHash: TX, blockNumber: '0x11', status: '0x0', gasUsed: '0xea60', cumulativeGasUsed: '0xea60', effectiveGasPrice: '0x3b9aca00', from: ADDR, to: BASE.usdc.address, logs: [], logsBloom: `0x${'0'.repeat(512)}`, transactionIndex: '0x0', type: '0x2', contractAddress: null }));
  const env = { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url, [ENV.evmKey]: EVM_KEY };
  await assert.rejects(evm.fund(BASE, ADDR, 1_000_000n, env), (e: Error) => e.message.includes(TX) && safeMessage(e, [], env).includes(`https://sepolia.basescan.org/tx/${TX}`));
});

test('EVM funds from one funder are sent one at a time, so parallel calls cannot share a nonce', async (t) => {
  const rpc = await baseRpc({ usdc: 5_000_000n, eth: 10n ** 18n });
  t.after(() => rpc.close());
  // A slow send makes overlapping calls collide.
  let inFlight = 0;
  let worst = 0;
  rpc.set('eth_sendRawTransaction', async () => {
    worst = Math.max(worst, ++inFlight);
    await new Promise((r) => setTimeout(r, 40));
    inFlight--;
    return TX;
  });
  const env = { STAGEBANK_RPC_BASE_SEPOLIA: rpc.url, [ENV.evmKey]: EVM_KEY };
  await Promise.all([evm.fund(BASE, ADDR, 1_000_000n, env), evm.fund(BASE, ADDR, 1_000_000n, env), evm.fund(BASE, ADDR, 1_000_000n, env)]);
  assert.equal(rpc.calls.filter((c) => c === 'eth_sendRawTransaction').length, 3);
  assert.equal(worst, 1, 'never two sends in flight at once');
});

test('Solana fund that is not confirmed in time answers pending with the signature', async (t) => {
  const rpc = await solRpc({ funderUsdc: 9_000_000n, lamports: 1_000_000_000n, destinationExists: true });
  t.after(() => rpc.close());
  rpc.set('getSignatureStatuses', { context: { slot: 1 }, value: [null] });
  const out = await solana.fund(SOL, RECIPIENT, 1_000_000n, solEnv(rpc), { confirmTimeoutMs: 50 });
  assert.equal(out.status, 'pending');
  assert.match(out.explorer_url, /explorer\.solana\.com\/tx\//);
});

test('Solana fund keeps the signature when the RPC fails during or after the send', async (t) => {
  const rpc = await solRpc({ funderUsdc: 9_000_000n, lamports: 1_000_000_000n, destinationExists: true });
  t.after(() => rpc.close());
  rpc.set('getSignatureStatuses', () => {
    throw new Error('node is behind');
  });
  const out = await solana.fund(SOL, RECIPIENT, 1_000_000n, solEnv(rpc), { confirmTimeoutMs: 50 });
  assert.equal(out.status, 'pending', 'a failed status lookup is not a failed transfer');
  assert.ok(out.tx_hash);

  rpc.set('sendTransaction', () => {
    throw new Error('gateway timeout');
  });
  await assert.rejects(solana.fund(SOL, RECIPIENT, 1_000_000n, solEnv(rpc)), /Sending transaction \w{40,} failed.*before you send again/);
});
