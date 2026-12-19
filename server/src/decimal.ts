/** Exact fixed-point decimal arithmetic (scale 6) on BigInt — no floats anywhere.
 *  All money math in the accounting engine goes through this module. */

export const SCALE = 6;
const FACTOR = 10n ** BigInt(SCALE);
const HALF = FACTOR / 2n;

export type Dec = string;

export class DecimalError extends Error {}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/** Parse a decimal string/number into a scaled BigInt (scale 6, half-up on excess digits). */
export function parseDec(input: string | number): bigint {
  const s = String(input).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new DecimalError(`invalid_decimal:${s}`);
  const negative = s.startsWith('-');
  const [intPart, fracPart = ''] = s.replace('-', '').split('.');
  const frac = (fracPart + '0000000').slice(0, SCALE + 1); // keep one extra digit for rounding
  let value = BigInt(intPart) * FACTOR + BigInt(frac.slice(0, SCALE));
  const nextDigit = BigInt(frac[SCALE]);
  if (nextDigit >= 5n) value += 1n; // half-up (away from zero on magnitudes)
  return negative ? -value : value;
}

export function decAdd(a: Dec, b: Dec): Dec {
  return formatScaled(parseDec(a) + parseDec(b));
}

export function decSub(a: Dec, b: Dec): Dec {
  return formatScaled(parseDec(a) - parseDec(b));
}

export function decNeg(a: Dec): Dec {
  return formatScaled(-parseDec(a));
}

/** Multiply two scale-6 decimals with half-up rounding back to scale 6. */
export function decMul(a: Dec, b: Dec): Dec {
  const product = parseDec(a) * parseDec(b); // scale 12
  return formatScaled(divRound(product, FACTOR));
}

/** Divide with half-up rounding to scale 6. */
export function decDiv(a: Dec, b: Dec): Dec {
  const divisor = parseDec(b);
  if (divisor === 0n) throw new DecimalError('division_by_zero');
  // a/b at scale 6: (a * FACTOR) / b with rounding
  return formatScaled(divRound(parseDec(a) * FACTOR, divisor));
}

function divRound(num: bigint, den: bigint): bigint {
  const negative = num < 0n !== den < 0n;
  const n = num < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const q = n / d;
  const r = n % d;
  const rounded = r * 2n >= d ? q + 1n : q;
  return negative ? -rounded : rounded;
}

export function decCmp(a: Dec, b: Dec): number {
  const x = parseDec(a);
  const y = parseDec(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function decIsZero(a: Dec): boolean {
  return parseDec(a) === 0n;
}

export function decAbs(a: Dec): Dec {
  const v = parseDec(a);
  return formatScaled(v < 0n ? -v : v);
}

/** True when the string is a valid non-negative decimal with ≤ SCALE fraction digits. */
export function isValidDec(input: unknown): input is Dec {
  if (typeof input !== 'string') return false;
  if (!/^-?\d+(\.\d{1,6})?$/.test(input.trim())) return false;
  try {
    parseDec(input);
    return true;
  } catch {
    return false;
  }
}

export function isValidAmount(input: unknown): input is Dec {
  return isValidDec(input) && !decIsZero(String(input).trim()) && !String(input).trim().startsWith('-');
}

/** Canonical string: scale-6 value with trailing zeros trimmed (but keeps ≥0 dp). */
export function formatScaled(v: bigint): Dec {
  const negative = v < 0n;
  const abs = negative ? -v : v;
  const int = abs / FACTOR;
  const frac = abs % FACTOR;
  let fracStr = frac.toString().padStart(SCALE, '0').replace(/0+$/, '');
  const body = fracStr ? `${int}.${fracStr}` : `${int}`;
  return negative ? `-${body}` : body;
}

export function decFromInt(n: number): Dec {
  return formatScaled(BigInt(Math.trunc(n)) * FACTOR);
}

/** Display helper (NOT used for math): fixed fraction digits. */
export function decFixed(a: Dec, dp = 2): string {
  const v = parseDec(a);
  const negative = v < 0n;
  const abs = negative ? -v : v;
  const scale = pow10(dp);
  const scaled = divRound(abs, FACTOR / scale);
  const int = scaled / scale;
  const frac = (scaled % scale).toString().padStart(dp, '0');
  return `${negative ? '-' : ''}${int}${dp ? '.' + frac : ''}`;
}

/** Exact sum of decimal strings (empty/invalid-safe). */
export function sumDecValues(values: Dec[]): Dec {
  let acc: Dec = '0';
  for (const v of values) {
    if (isValidDec(v)) acc = decAdd(acc, v);
  }
  return acc;
}
