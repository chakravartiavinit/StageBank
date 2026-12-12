// Exact decimal math for money: a value is n / 10^s with a BigInt n, so 0.1 + 0.2 is exactly 0.3.
export type Dec = { n: bigint; s: number };

const DECIMAL = /^-?\d+(\.\d+)?$/;
const EXPONENT = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/; // how String() writes very large and very small numbers

/** A decimal string ("10.10", "-0.5") or a finite number as an exact decimal. Anything else is undefined. */
export function parseDec(v: unknown): Dec | undefined {
  let str: string;
  if (typeof v === 'number' && Number.isFinite(v)) {
    str = String(v);
    const e = EXPONENT.exec(str);
    if (e) {
      const frac = e[3] ?? '';
      const s = frac.length - Number(e[4]);
      const n = BigInt(e[1] + e[2] + frac);
      return s < 0 ? { n: n * 10n ** BigInt(-s), s: 0 } : { n, s };
    }
  } else if (typeof v === 'string' && DECIMAL.test(v)) str = v;
  else return undefined;
  const [int, frac = ''] = str.replace('-', '').split('.');
  return { n: BigInt((str.startsWith('-') ? '-' : '') + int + frac), s: frac.length };
}

const scaled = (a: Dec, b: Dec) => {
  const s = Math.max(a.s, b.s);
  return { s, a: a.n * 10n ** BigInt(s - a.s), b: b.n * 10n ** BigInt(s - b.s) };
};

/** Negative, zero or positive, like a - b. */
export function cmpDec(a: Dec, b: Dec): number {
  const x = scaled(a, b);
  return x.a < x.b ? -1 : x.a > x.b ? 1 : 0;
}

export function addDec(a: Dec, b: Dec): Dec {
  const x = scaled(a, b);
  return { n: x.a + x.b, s: x.s };
}

/** Plain decimal text without trailing zeros: 10.10 becomes "10.1". */
export function fmtDec({ n, s }: Dec): string {
  const digits = (n < 0n ? -n : n).toString().padStart(s + 1, '0');
  const int = digits.slice(0, digits.length - s);
  const frac = digits.slice(digits.length - s).replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${int}${frac && `.${frac}`}`;
}
