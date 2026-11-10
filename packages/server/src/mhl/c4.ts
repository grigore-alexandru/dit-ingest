import { createHash } from 'node:crypto';

const C4_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** SMPTE ST 2114 C4 ID: SHA-512 as big-endian base58, left-padded with '1' to 88 chars, prefixed 'c4'. */
export function c4id(data: Uint8Array): string {
  let n = BigInt('0x' + createHash('sha512').update(data).digest('hex'));
  let s = '';
  while (n > 0n) {
    s = C4_ALPHABET.charAt(Number(n % 58n)) + s;
    n /= 58n;
  }
  return 'c4' + s.padStart(88, '1');
}
