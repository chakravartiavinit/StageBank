import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertTestnet } from '../src/chain/guard.ts';
import { getNetwork, NETWORKS, RefusedError } from '../src/chain/networks.ts';
import * as evm from '../src/chain/evm.ts';
import * as solana from '../src/chain/solana.ts';
import { ENV } from '../src/chain/secrets.ts';
import { hex, mockRpc } from './helpers/mock-rpc.ts';

test('registry only holds the three testnets and each entry cites a source', () => {
  assert.deepEqual(Object.keys(NETWORKS), ['base-sepolia', 'ethereum-sepolia', 'solana-devnet']);
  for (const n of Object.values(NETWORKS)) {
    assert.ok(n.sources.length > 0 && n.sources.every((s) => s.url.startsWith('https://') && /^\d{4}-\d\d-\d\d$/.test(s.checked)));
    assert.equal(n.usdc.decimals, 6);
    assert.match(n.rpc.env, /^STAGEBANK_RPC_/);
  }
  assert.throws(() => getNetwork('base'), RefusedError);
  assert.throws(() => getNetwork('ethereum'), /Unknown network "ethereum"/);
  assert.throws(() => getNetwork('solana-mainnet'), RefusedError);
});

test('an RPC that reports the expected testnet passes', async (t) => {
  const evmRpc = await mockRpc({ eth_chainId: hex(84532) });
  const solRpc = await mockRpc({ getGenesisHash: NETWORKS['solana-devnet'].genesisHash });
  t.after(() => Promise.all([evmRpc.close(), solRpc.close()]));
  await assertTestnet('base-sepolia', evmRpc.url);
  await assertTestnet('solana-devnet', solRpc.url);
});

test('mainnet and mismatched RPCs are refused', async (t) => {
  const ethMain = await mockRpc({ eth_chainId: '0x1' });
  const baseMain = await mockRpc({ eth_chainId: hex(8453) });
  const solMain = await mockRpc({ getGenesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' });
  t.after(() => Promise.all([ethMain.close(), baseMain.close(), solMain.close()]));
  await assert.rejects(assertTestnet('ethereum-sepolia', ethMain.url), /Refused: .*chain id 1, but ethereum-sepolia is chain id 11155111/);
  await assert.rejects(assertTestnet('base-sepolia', ethMain.url), RefusedError);
  await assert.rejects(assertTestnet('base-sepolia', baseMain.url), /chain id 8453/);
  await assert.rejects(assertTestnet('solana-devnet', solMain.url), /Refused: .*genesis hash 5eykt4/);
  await assert.rejects(assertTestnet('solana-mainnet', solMain.url), /Unknown network/);
});

test('an unreachable RPC is an error that names the env override', async () => {
  await assert.rejects(assertTestnet('base-sepolia', 'http://127.0.0.1:1'), /Cannot reach the Base Sepolia RPC \(set STAGEBANK_RPC_BASE_SEPOLIA/);
});

test('reads and sends against a mainnet RPC are refused before anything else is called', async (t) => {
  const main = await mockRpc({ eth_chainId: '0x1', eth_call: '0x0', eth_sendRawTransaction: '0x00' });
  const solMain = await mockRpc({ getGenesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', sendTransaction: 'x' });
  t.after(() => Promise.all([main.close(), solMain.close()]));
  const BASE = NETWORKS['base-sepolia'];
  const SOL = NETWORKS['solana-devnet'];
  const key = `0x${'11'.repeat(32)}`;
  const addr = '0x000000000000000000000000000000000000dEaD';
  const env = { STAGEBANK_RPC_BASE_SEPOLIA: main.url, STAGEBANK_RPC_SOLANA_DEVNET: solMain.url, [ENV.evmKey]: key, [ENV.solanaKey]: '11'.repeat(32) };
  await assert.rejects(evm.balance(BASE, addr, env), RefusedError);
  await assert.rejects(evm.fund(BASE, addr, 1n, env), RefusedError);
  await assert.rejects(solana.balance(SOL, '11111111111111111111111111111112', env), RefusedError);
  assert.deepEqual([...new Set(main.calls)], ['eth_chainId']);
  assert.deepEqual([...new Set(solMain.calls)], ['getGenesisHash']);
});
