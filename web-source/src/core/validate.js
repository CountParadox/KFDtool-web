// Checks a key before it's stored or sent (KFDtool.P25/Validator/FieldValidator.cs).

import { hex, toHex } from './bytes.js';

export const ALGORITHMS = [
  { id: 0x84, name: 'AES-256', length: 32 },
  { id: 0x81, name: 'DES-OFB', length: 8 },
  { id: 0x9f, name: 'DES-XL', length: 8 },
  { id: 0xaa, name: 'ADP/RC4', length: 5 },
];
const OTHER_NAMES = {
  0x00: 'ACCORDION', 0x01: 'BATON (odd)', 0x02: 'FIREFLY', 0x03: 'MAYFLY', 0x04: 'SAVILLE',
  0x05: 'PADSTONE', 0x41: 'BATON (even)', 0x80: 'Clear', 0x83: 'Triple DES', 0x85: 'AES-128',
  0xa0: 'DVI-XL', 0xa1: 'DVP-XL',
};
const TYPE_1 = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x41];
const FIRST_KEK_SLN = 61440;

export const isDes = (algorithmId) => algorithmId === 0x81 || algorithmId === 0x9f;
export const isKekSln = (sln) => sln >= FIRST_KEK_SLN;

export function algorithmName(id) {
  const known = ALGORITHMS.find((a) => a.id === id);
  return known ? known.name : OTHER_NAMES[id] || 'Unknown';
}

// Weak, semi-weak and possibly weak DES keys, NIST SP 800-67 Rev 2 3.3.2
const WEAK_DES_KEYS = new Set(`
  0101010101010101 FEFEFEFEFEFEFEFE E0E0E0E0F1F1F1F1 1F1F1F1F0E0E0E0E 011F011F010E010E
  1F011F010E010E01 01E001E001F101F1 E001E001F101F101 01FE01FE01FE01FE FE01FE01FE01FE01
  1FE01FE00EF10EF1 E01FE01FF10EF10E 1FFE1FFE0EFE0EFE FE1FFE1FFE0EFE0E E0FEE0FEF1FEF1FE
  FEE0FEE0FEF1FEF1 01011F1F01010E0E 0101E0E00101F1F1 0101FEFE0101FEFE 011F1F01010E0E01
  011FE0FE010EF1FE 011FFEE0010EFEF1 01E01FFE01F10EFE FE01E01FFE01F10E 01E0E00101F1F101
  01E0FE1F01F1FE0E 01FE1FE001FE0EF1 01FEE01F01FEF10E 01FEFE0101FEFE01 1F01011F0E01010E
  1F01E0FE0E01F1FE 1F01FEE00E01FEF1 1F1F01010E0E0101 1F1FE0E00E0EF1F1 1F1FFEFE0E0EFEFE
  1FE001FE0EF101FE 1FE0E01F0EF1F10E 1FE0FE010EF1FE01 1FFE01E00EFE01F1 1FFEE0010EFEF101
  1FFEFE1F0EFEFE0E E0011FFEF1010EFE E001FE1FF101FE0E E01F01FEF10E01FE E01F1FE0F10E0EF1
  E01FFE01F10EFE01 E0E00101F1F10101 E0E01F1FF1F10E0E E0E0FEFEF1F1FEFE E0FE011FF1FE010E
  E0FE1F01F1FE0E01 E0FEFEE0F1FEFEF1 FE0101FEFE0101FE FE011FE0FE010EF1 FE1F01E0FE0E01F1
  FE1FE001FE0EF101 FE1F1FFEFE0E0EFE FEE0011FFEF1010E FEE01F01FEF10E01 FEE0E0FEFEF1F1FE
  FEFE0101FEFE0101 FEFE1F1FFEFE0E0E FEFEE0E0FEFEF1F1
`.trim().split(/\s+/));

const GUESSABLE_KEYS = new Set([
  '00'.repeat(5), '00'.repeat(8), '00'.repeat(32),
  '0001020304', '0001020304050607', '0001020304050607'.repeat(4),
  '0123456789', '0123456789ABCDEF', '0123456789ABCDEF'.repeat(4),
]);

const oddParity = (b) => {
  let ones = 0;
  for (let i = 1; i < 8; i++) ones += (b >> i) & 1;
  return (b & 0xfe) | (ones % 2 ? 0 : 1);
};

/** Sets the lowest bit of every byte so that the byte has an odd number of ones. */
export const fixDesParity = (key) => key.map(oddParity);

const error = (message) => ({ level: 'error', message });
const warning = (message) => ({ level: 'warning', message });

/** @returns {{level:'ok'|'warning'|'error', message:string}} */
export function validateKey({ keysetId, sln, isKek, keyId, algorithmId, key }) {
  const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (!inRange(keysetId, 1, 255)) return error('Keyset ID must be from 1 to 255 (hex 01 to FF)');
  if (!inRange(sln, 0, 65535)) return error('SLN must be from 0 to 65535 (hex 0000 to FFFF)');
  if (!inRange(keyId, 0, 65535)) return error('Key ID must be from 0 to 65535 (hex 0000 to FFFF)');
  if (!inRange(algorithmId, 0, 255)) return error('Algorithm ID must be from 0 to 255 (hex 00 to FF)');
  if (algorithmId === 0x80) return error('Algorithm ID 0x80 means "not encrypted", so it can\'t have a key');
  if (key.length < 1 || key.length > 255) return error('Enter a key');
  if (TYPE_1.includes(algorithmId)) {
    return warning(`Algorithm 0x${hex(algorithmId)} is a Type 1 algorithm, so the key hasn't been checked.`);
  }
  const algorithm = ALGORITHMS.find((a) => a.id === algorithmId);
  if (!algorithm) {
    return warning(`Algorithm 0x${hex(algorithmId)} isn't one this page knows, so the key hasn't been checked.`);
  }
  if (key.length !== algorithm.length) {
    return error(`An ${algorithm.name} key needs ${algorithm.length} bytes (${algorithm.length * 2} hex digits), and this has ${key.length}`.replace(/^An DES/, 'A DES'));
  }
  if (isDes(algorithmId)) {
    if (toHex(fixDesParity(key)) !== toHex(key)) {
      return error('The key has wrong DES parity. "Fix DES parity" under Tools corrects it.');
    }
    if (WEAK_DES_KEYS.has(toHex(key))) return warning('This key is cryptographically weak.');
  }
  if (GUESSABLE_KEYS.has(toHex(key))) return warning('This key is easy to guess.');
  if (sln === 0) return warning('SLN 0 is valid, but some equipment has trouble with it.');
  if (sln <= 4095 && isKek) return warning('This SLN is in the range for TEKs, but the key type is KEK.');
  if (sln >= 4096 && sln < FIRST_KEK_SLN) {
    return warning('This SLN is valid, but its crypto group is neither 0 nor 15, and some equipment has trouble with that.');
  }
  if (isKekSln(sln) && !isKek) return warning('This SLN is in the range for KEKs, but the key type is TEK.');
  return { level: 'ok', message: '' };
}

/** Makes a random key for one of the known algorithms. */
export function generateKey(algorithmId) {
  const algorithm = ALGORITHMS.find((a) => a.id === algorithmId);
  if (!algorithm) throw new Error(`Can't generate a key for algorithm 0x${hex(algorithmId)}`);
  const key = crypto.getRandomValues(new Uint8Array(algorithm.length));
  return isDes(algorithmId) ? fixDesParity(key) : key;
}
