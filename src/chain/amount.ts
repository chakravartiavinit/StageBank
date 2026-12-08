import { formatUnits, parseUnits } from 'viem';

const DECIMALS = 6;

/** USDC amount typed by the caller: "12.5" or 12.5. At most 6 decimals, more than zero (or zero too with `allowZero`). Returns base units. */
export function parseUsdc(input: string | number, { allowZero = false } = {}): bigint {
  const text = String(input).trim();
  if (!new RegExp(`^\\d+(\\.\\d{1,${DECIMALS}})?$`).test(text)) {
    throw new Error(`Invalid amount "${text}". Use a plain decimal number with at most ${DECIMALS} decimals, for example 12.5.`);
  }
  const raw = parseUnits(text, DECIMALS);
  if (raw <= 0n && !allowZero) throw new Error('Amount must be more than zero.');
  return raw;
}

/** Base units to a decimal string without float rounding: 1500000n -> "1.5". */
export const formatAmount = (raw: bigint, decimals: number) => formatUnits(raw, decimals);
