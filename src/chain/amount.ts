import { formatUnits, parseUnits } from 'viem';

/** USDC amount typed by the caller: "12.5" or 12.5. At most 6 decimals, more than zero. Returns base units. */
export function parseUsdc(input: string | number, decimals = 6): bigint {
  const text = String(input).trim();
  if (!new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`).test(text)) {
    throw new Error(`Invalid amount "${text}". Use a plain decimal number with at most ${decimals} decimals, for example 12.5.`);
  }
  const raw = parseUnits(text, decimals);
  if (raw <= 0n) throw new Error('Amount must be more than zero.');
  return raw;
}

/** Base units to a decimal string without float rounding: 1500000n -> "1.5". */
export const formatAmount = (raw: bigint, decimals: number) => formatUnits(raw, decimals);
