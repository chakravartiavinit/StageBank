import {
  address as toAddress,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase58Decoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Signature,
} from '@solana/kit';
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction, getTransferCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { formatAmount } from './amount.ts';
import { assertTestnet, jsonRpc } from './guard.ts';
import { rpcUrl, txUrl, type SolanaNetwork } from './networks.ts';
import { ENV, parseSolanaKey } from './secrets.ts';

const rpcFor = (n: SolanaNetwork, env: NodeJS.ProcessEnv) => createSolanaRpc(rpcUrl(n, env));
/** Size of a token account, for the rent it must hold. */
const TOKEN_ACCOUNT_BYTES = 165n;
const TX_FEE_LAMPORTS = 5_000n;

export function checkAddress(value: string): Address {
  if (!isAddress(value)) throw new Error(`"${value}" is not a Solana address (expected a base58 public key).`);
  return toAddress(value);
}

/** New keypair. The private key comes back as base58 of the 64 byte keypair, the format Phantom and the Solana CLI import. */
export async function createWallet() {
  const seed = randomBytes(32);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const keypair = new Uint8Array(64);
  keypair.set(seed, 0);
  keypair.set(getBase58Encoder().encode(signer.address), 32);
  return { address: signer.address as string, privateKey: getBase58Decoder().decode(keypair) };
}

const ata = async (n: SolanaNetwork, owner: Address) =>
  (await findAssociatedTokenPda({ owner, mint: toAddress(n.usdc.address), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];

async function usdcOf(n: SolanaNetwork, owner: Address, env: NodeJS.ProcessEnv): Promise<bigint> {
  const res = await rpcFor(n, env).getTokenAccountsByOwner(owner, { mint: toAddress(n.usdc.address) }, { encoding: 'jsonParsed' }).send();
  let total = 0n;
  for (const a of res.value) {
    const parsed = a.account.data as unknown as { parsed?: { info?: { tokenAmount?: { amount?: string } } } };
    total += BigInt(parsed.parsed?.info?.tokenAmount?.amount ?? '0');
  }
  return total;
}

export async function balance(n: SolanaNetwork, owner: string, env: NodeJS.ProcessEnv = process.env) {
  const who = checkAddress(owner);
  await assertTestnet(n, rpcUrl(n, env));
  const [usdc, native] = await Promise.all([usdcOf(n, who, env), rpcFor(n, env).getBalance(who).send().then((r) => r.value)]);
  return { usdcRaw: usdc, nativeRaw: native, usdc: formatAmount(usdc, n.usdc.decimals), native: formatAmount(native, n.native.decimals) };
}

/** True once the transaction is confirmed, false when it is still unconfirmed after `timeoutMs`. Throws when it failed on chain. */
async function confirm(n: SolanaNetwork, signature: Signature, env: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<boolean> {
  const rpc = rpcFor(n, env);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    // A failed status lookup says nothing about the transaction: keep polling until the deadline.
    const status = await rpc
      .getSignatureStatuses([signature])
      .send()
      .then((r) => r.value[0])
      .catch(() => undefined);
    if (status?.err) throw new Error(`Transaction ${signature} failed on chain: ${JSON.stringify(status.err)}. See ${txUrl(n, signature)}`);
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) return true;
    await setTimeout(1_000);
  }
  return false;
}

/**
 * Send USDC from the funding wallet in the environment, or from `opts.fromKey` (the key of a wallet created by wallet_create).
 * A transaction that is not confirmed within the wait comes back as `pending` with its signature, never as an error.
 */
export async function fund(n: SolanaNetwork, to: string, amount: bigint, env: NodeJS.ProcessEnv = process.env, opts: { fromKey?: string; confirmTimeoutMs?: number } = {}) {
  const recipient = checkAddress(to);
  const raw = opts.fromKey ?? env[ENV.solanaKey]?.trim();
  if (!raw) {
    throw new Error(
      `${ENV.solanaKey} is not set. Fund works from your own test wallet: export ${ENV.solanaKey}=<base58 key or JSON byte array of a funded devnet wallet> before starting StageBank. Use a throwaway devnet key, never one that holds real funds.`,
    );
  }
  const bytes = parseSolanaKey(raw);
  const signer = bytes.length === 64 ? await createKeyPairSignerFromBytes(bytes) : await createKeyPairSignerFromPrivateKeyBytes(bytes);
  await assertTestnet(n, rpcUrl(n, env));
  const rpc = rpcFor(n, env);
  const mint = toAddress(n.usdc.address);
  const [source, destination] = await Promise.all([ata(n, signer.address), ata(n, recipient)]);

  const sourceBalance = await rpc
    .getTokenAccountBalance(source)
    .send()
    .then((r) => BigInt(r.value.amount))
    .catch(() => 0n); // no token account yet
  if (sourceBalance < amount) {
    throw new Error(
      `The funder wallet ${signer.address} has ${formatAmount(sourceBalance, n.usdc.decimals)} USDC on ${n.id} but ${formatAmount(amount, n.usdc.decimals)} is needed. Get test USDC for it at https://faucet.circle.com (pick Solana Devnet).`,
    );
  }
  const [lamportBalance, destinationInfo, rent] = await Promise.all([
    rpc.getBalance(signer.address).send().then((r) => r.value),
    rpc.getAccountInfo(destination, { encoding: 'base64' }).send().then((r) => r.value),
    rpc.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_BYTES).send(),
  ]);
  // The funder pays the fee and, when the recipient has no USDC account yet, the rent for creating it.
  const needed = TX_FEE_LAMPORTS + (destinationInfo ? 0n : rent);
  if (lamportBalance < needed) {
    throw new Error(
      `The funder wallet ${signer.address} has ${formatAmount(lamportBalance, n.native.decimals)} SOL on ${n.id} but needs about ${formatAmount(needed, n.native.decimals)} SOL${destinationInfo ? ' for the fee' : ' for the fee and to create the recipient USDC account'}. Airdrop some with the faucet tool.`,
    );
  }

  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          // Idempotent: creates the recipient's associated token account when missing, does nothing when it exists.
          getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata: destination, owner: recipient, mint }),
          getTransferCheckedInstruction({ source, mint, destination, authority: signer, amount, decimals: n.usdc.decimals }),
        ],
        m,
      ),
  );
  const signed = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(signed);
  try {
    await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
  } catch (err) {
    // The RPC may have broadcast it before failing; the signature lets the caller check instead of sending again.
    throw new Error(`Sending transaction ${signature} failed: ${(err as Error).message}. Check ${txUrl(n, signature)} before you send again.`);
  }
  const confirmed = await confirm(n, signature, env, opts.confirmTimeoutMs);
  return {
    status: confirmed ? ('confirmed' as const) : ('pending' as const),
    tx_hash: signature as string,
    explorer_url: txUrl(n, signature),
    from: signer.address as string,
    created_token_account: !destinationInfo,
  };
}

/** Ask the cluster for a SOL airdrop. The public devnet RPC faucet is often closed or rate limited, so failures are expected. */
export async function airdrop(n: SolanaNetwork, to: string, sol: number, env: NodeJS.ProcessEnv = process.env) {
  const who = checkAddress(to);
  await assertTestnet(n, rpcUrl(n, env));
  // Plain JSON-RPC so the faucet's own explanation reaches the caller (the public devnet faucet answers HTTP 410 when closed).
  const signature = await jsonRpc<Signature>(rpcUrl(n, env), 'requestAirdrop', [who, Math.round(sol * 1e9)]);
  if (!(await confirm(n, signature, env))) throw new Error(`Airdrop ${signature} was requested but not confirmed within 60s. Check ${txUrl(n, signature)}`);
  return { tx_hash: signature as string, explorer_url: txUrl(n, signature) };
}

/** Latest signature touching the owner's USDC account, used as a marker so later calls only see newer ones. */
export async function latestSignature(n: SolanaNetwork, owner: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const list = await rpcFor(n, env).getSignaturesForAddress(await ata(n, checkAddress(owner)), { limit: 1 }).send();
  return list[0]?.signature;
}

export async function signaturesSince(n: SolanaNetwork, owner: string, marker: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  const list = await rpcFor(n, env)
    .getSignaturesForAddress(await ata(n, checkAddress(owner)), { limit: 10, ...(marker ? { until: marker as Signature } : {}) })
    .send();
  return list.filter((s) => !s.err).map((s) => s.signature as string);
}
