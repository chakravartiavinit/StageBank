import { NETWORKS } from '../../src/chain/networks.ts';
import { hex, mockRpc, uint256, type MockRpc } from './mock-rpc.ts';

const BASE = NETWORKS['base-sepolia'];
export const ADDR = '0x000000000000000000000000000000000000dEaD';
export const TX = `0x${'12'.repeat(32)}`;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** Mock Base Sepolia RPC. `usdc` and `eth` can be changed per test through the returned handlers. */
export async function baseRpc(state: { usdc: bigint; eth: bigint }): Promise<MockRpc> {
  return mockRpc({
    eth_chainId: hex(84532),
    eth_call: () => uint256(state.usdc),
    eth_getBalance: () => hex(state.eth),
    eth_estimateGas: hex(60_000),
    eth_getBlockByNumber: { number: '0x10', hash: TX, parentHash: TX, baseFeePerGas: '0x3b9aca00', timestamp: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [], miner: ADDR, nonce: '0x0', difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', logsBloom: `0x${'0'.repeat(512)}`, sha3Uncles: TX, stateRoot: TX, receiptsRoot: TX, transactionsRoot: TX, size: '0x1', uncles: [] },
    eth_maxPriorityFeePerGas: '0x3b9aca00',
    eth_getTransactionCount: '0x0',
    eth_sendRawTransaction: TX,
    eth_getTransactionReceipt: { transactionHash: TX, blockHash: TX, blockNumber: '0x11', status: '0x1', gasUsed: '0xea60', cumulativeGasUsed: '0xea60', effectiveGasPrice: '0x3b9aca00', from: ADDR, to: BASE.usdc.address, logs: [], logsBloom: `0x${'0'.repeat(512)}`, transactionIndex: '0x0', type: '0x2', contractAddress: null },
    eth_blockNumber: '0x20',
    eth_getLogs: [{ transactionHash: TX, blockNumber: '0x21', blockHash: TX, address: BASE.usdc.address, data: uint256(5_000_000n), topics: [TRANSFER_TOPIC, `0x${'0'.repeat(64)}`, `0x${'0'.repeat(24)}${ADDR.slice(2).toLowerCase()}`], logIndex: '0x0', transactionIndex: '0x0', removed: false }],
  });
}

