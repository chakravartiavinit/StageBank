import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.ts';
import { ENV, maskSecrets, parseEvmKey, parseSolanaKey } from '../src/chain/secrets.ts';
import { NETWORKS } from '../src/chain/networks.ts';
import { keyFilePath } from '../src/chain/keystore.ts';
import { baseRpc, TX } from './helpers/base-rpc.ts';
import { hex, mockRpc, uint256, type MockRpc } from './helpers/mock-rpc.ts';

const BASE_ID = hex(84532);
const ADDR = '0x000000000000000000000000000000000000dEaD';
const SOL_ADDR = '11111111111111111111111111111112';
const EVM_KEY = `0x${'ab'.repeat(32)}`;

/** Server on a temp data dir with the three RPC env overrides pointed at mocks. Env is restored afterwards. */
async function setup(t: TestContext, rpcs: { base?: MockRpc; sol?: MockRpc } = {}, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-wallet-'));
  const env: Record<string, string | undefined> = {
    STAGEBANK_RPC_BASE_SEPOLIA: rpcs.base?.url,
    STAGEBANK_RPC_SOLANA_DEVNET: rpcs.sol?.url,
    [ENV.evmKey]: undefined,
    [ENV.solanaKey]: undefined,
    [ENV.circleKey]: undefined,
    ...extraEnv,
  };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  const app = await startServer({ port: 0, dataDir: dir });
  t.after(async () => {
    await app.close();
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (tool: string, args: Record<string, unknown>) => {
    const res = await fetch(`${app.url}/api/tools/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const events = async () => (await (await fetch(`${app.url}/api/events`)).text());
  return { app, dir, call, events };
}

test('wallet_create stores the key in a 0600 file and keeps it out of the database, events and entities', async (t) => {
  const { dir, call, events, app } = await setup(t);
  for (const network of ['base-sepolia', 'solana-devnet']) {
    const { status, body } = await call('wallet_create', { network, label: 'customer 1' });
    assert.equal(status, 200);
    assert.equal(body.test, true);
    assert.equal(body.private_key, undefined, 'the key is not returned unless asked for');
    assert.match(body.explorer_url, new RegExp(body.address));
  }
  const file = keyFilePath(dir);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const keys = JSON.parse(readFileSync(file, 'utf8')).keys as { network: string; address: string; private_key: string }[];
  assert.equal(keys.length, 2);
  assert.match(keys[0].private_key, /^0x[0-9a-f]{64}$/);
  assert.equal(parseSolanaKey(keys[1].private_key).length, 64);
  // Nothing outside keys.json (SQLite files included) contains either key, and neither does the events API.
  const feed = await events();
  for (const f of readdirSync(dir).filter((f) => f !== 'keys.json')) {
    const bytes = readFileSync(join(dir, f)).toString('latin1');
    for (const k of keys) assert.ok(!bytes.includes(k.private_key), `${f} must not hold a private key`);
  }
  for (const k of keys) assert.ok(!feed.includes(k.private_key));
  assert.ok(feed.includes(keys[0].address), 'the address is recorded');
  void app;
});

test('opting in returns the key to the caller but never records it', async (t) => {
  const { dir, call, events } = await setup(t);
  const { body } = await call('wallet_create', { network: 'ethereum-sepolia', return_private_key: true });
  assert.match(body.private_key, /^0x[0-9a-f]{64}$/);
  const solana = await call('wallet_create', { network: 'solana-devnet', return_private_key: true });
  assert.equal(parseSolanaKey(solana.body.private_key).length, 64);
  const feed = await events();
  assert.ok(!feed.includes(body.private_key), 'event output is redacted');
  assert.ok(!feed.includes(solana.body.private_key));
  assert.match(feed, /not recorded/);
  for (const f of readdirSync(dir).filter((f) => f !== 'keys.json')) {
    const bytes = readFileSync(join(dir, f)).toString('latin1');
    assert.ok(!bytes.includes(body.private_key) && !bytes.includes(solana.body.private_key), `${f} must not hold a private key`);
  }
  const stored = JSON.parse(readFileSync(keyFilePath(dir), 'utf8')).keys;
  assert.equal(stored[0].private_key, body.private_key, 'the key file keeps it so StageBank can send later');
});

test('unknown and mainnet network names are refused by the tools', async (t) => {
  const { call } = await setup(t);
  for (const network of ['ethereum', 'base', 'solana-mainnet']) {
    const r = await call('balance', { network, address: ADDR });
    assert.equal(r.status, 400, network);
  }
});

test('fund sends from a wallet made by wallet_create when `from` is given, and from the env wallet otherwise', async (t) => {
  const rpc = await baseRpc({ usdc: 5_000_000n, eth: 10n ** 18n });
  t.after(() => rpc.close());
  const { dir, call, events } = await setup(t, { base: rpc }, { [ENV.evmKey]: EVM_KEY });
  const created = await call('wallet_create', { network: 'base-sepolia', label: 'customer 1' });
  const key = (JSON.parse(readFileSync(keyFilePath(dir), 'utf8')).keys as { private_key: string }[])[0].private_key;

  const fromWallet = await call('fund', { network: 'base-sepolia', to: ADDR, amount: '1.5', from: created.body.address.toLowerCase() });
  assert.equal(fromWallet.status, 200, JSON.stringify(fromWallet.body));
  assert.equal(fromWallet.body.from, created.body.address);
  assert.equal(fromWallet.body.status, 'confirmed');
  const fromEnv = await call('fund', { network: 'base-sepolia', to: ADDR, amount: '1.5' });
  assert.notEqual(fromEnv.body.from, created.body.address, 'the env funding wallet stays the default');
  assert.ok(!JSON.stringify([fromWallet.body, fromEnv.body]).includes(key.slice(2)) && !(await events()).includes(key.slice(2)), 'the wallet key is not echoed or recorded');

  const unknown = await call('fund', { network: 'base-sepolia', to: ADDR, amount: '1', from: ADDR });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error ?? JSON.stringify(unknown.body), /was created by wallet_create/);
  const wrongNetwork = await call('fund', { network: 'solana-devnet', to: SOL_ADDR, amount: '1', from: created.body.address });
  assert.equal(wrongNetwork.status, 400);
});

test('a reverted fund keeps its transaction hash in the error the caller sees', async (t) => {
  const rpc = await baseRpc({ usdc: 5_000_000n, eth: 10n ** 18n });
  t.after(() => rpc.close());
  const { call } = await setup(t, { base: rpc }, { [ENV.evmKey]: EVM_KEY });
  rpc.set('eth_getTransactionReceipt', { transactionHash: TX, blockHash: TX, blockNumber: '0x11', status: '0x0', gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', from: ADDR, to: ADDR, logs: [], logsBloom: `0x${'0'.repeat(512)}`, transactionIndex: '0x0', type: '0x2', contractAddress: null });
  const reverted = await call('fund', { network: 'base-sepolia', to: ADDR, amount: '1' });
  assert.equal(reverted.status, 400);
  assert.ok(JSON.stringify(reverted.body).includes(TX), 'the reverted transfer hash is in the error');
});

test('wait_for_deposit accepts since_balance as the baseline', async (t) => {
  const rpc = await baseRpc({ usdc: 4_000_000n, eth: 0n });
  t.after(() => rpc.close());
  const { call } = await setup(t, { base: rpc });
  const found = await call('wait_for_deposit', { network: 'base-sepolia', address: ADDR, amount: '3', since_balance: '1', timeout_seconds: 1 });
  assert.equal(found.body.received, true);
  assert.equal(found.body.increase, '3');
  assert.equal((await call('wait_for_deposit', { network: 'base-sepolia', address: ADDR, amount: '3', since_balance: '-1', timeout_seconds: 1 })).status, 400);
});

test('secrets are parsed from every accepted form and masked in messages', () => {
  assert.equal(parseEvmKey('AB'.repeat(32)), EVM_KEY);
  assert.throws(() => parseEvmKey('nope'), /32 bytes of hex/);
  const seed = Array.from({ length: 32 }, (_, i) => i + 1);
  assert.equal(parseSolanaKey(JSON.stringify(seed)).length, 32);
  assert.throws(() => parseSolanaKey('[1,2,3]'), /32 or 64 bytes/);
  const env = { STAGEBANK_RPC_BASE_SEPOLIA: 'https://user:pw@node.example/v2/SECRETTOKEN?x=1', [ENV.evmKey]: EVM_KEY, [ENV.solanaKey]: JSON.stringify(seed), [ENV.circleKey]: 'TEST_API_KEY:abcdef0123456789' };
  const masked = maskSecrets(
    `bad key ${EVM_KEY.slice(2)} and ${EVM_KEY}, array ${JSON.stringify(seed)}, circle TEST_API_KEY:abcdef0123456789, rpc https://user:pw@node.example/v2/SECRETTOKEN?x=1 and tx ${'0x' + 'cd'.repeat(32)}`,
    [],
    env,
  );
  for (const leak of [EVM_KEY.slice(2), '[1,2,3,4', 'abcdef0123456789', 'SECRETTOKEN', 'user:pw']) assert.ok(!masked.includes(leak), `${leak} leaked: ${masked}`);
  assert.match(masked, /https:\/\/\*\*\*@node\.example/);
  assert.ok(masked.includes('0x' + 'cd'.repeat(32)), 'a transaction hash is not a secret');
});
