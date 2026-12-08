// The checksums StageBank implements as code. Everything else (ranges, prefixes, lists) lives in packs/.

// Verhoeff, used for the last digit of an Aadhaar number. Tables from Verhoeff (1969).
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1], [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1], [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
const INV = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

/** Check digit to append to a digit string. */
export function verhoeffCheckDigit(payload: string): number {
  let c = 0;
  [...payload].reverse().forEach((ch, i) => {
    c = D[c][P[(i + 1) % 8][+ch]];
  });
  return INV[c];
}

/** True when the last digit is the right Verhoeff check digit for the rest. */
export function verhoeffValid(digits: string): boolean {
  let c = 0;
  [...digits].reverse().forEach((ch, i) => {
    c = D[c][P[i % 8][+ch]];
  });
  return c === 0;
}

// GSTIN check character: mod-36 over the first 14 characters, weights 1 and 2 alternating.
const GSTIN_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  [...first14].forEach((ch, i) => {
    const product = GSTIN_ALPHABET.indexOf(ch) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  });
  return GSTIN_ALPHABET[(36 - (sum % 36)) % 36];
}

// ABA routing number: 3(d1+d4+d7) + 7(d2+d5+d8) + (d3+d6+d9) is a multiple of 10.
export function abaChecksumValid(rtn: string): boolean {
  return [...rtn].reduce((sum, ch, i) => sum + +ch * [3, 7, 1][i % 3], 0) % 10 === 0;
}
