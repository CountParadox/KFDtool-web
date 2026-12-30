// Key checks and key generation, ported from KFDtool.P25.
import { hex, hex2 } from './bytes.js';

export const ALGORITHMS = [
  { id: 0x84, name: 'AES-256', bytes: 32 },
  { id: 0x81, name: 'DES-OFB', bytes: 8 },
  { id: 0xaa, name: 'ADP / RC4', bytes: 5 },
  { id: 0x9f, name: 'DES-XL', bytes: 8 },
];

export const algorithmName = (id) =>
  ALGORITHMS.find((a) => a.id === id)?.name ?? `Algorithm 0x${hex2(id)}`;

const isDes = (id) => id === 0x81 || id === 0x9f;
const TYPE_1 = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x41];

// Sets the lowest bit of each byte so that the byte has an odd number of ones.
export function fixParity(key) {
  return Uint8Array.from(key, (b) => {
    let ones = 0;
    for (let v = b >> 1; v; v >>= 1) ones += v & 1;
    return (b & 0xfe) | (ones % 2 === 0 ? 1 : 0);
  });
}

export function generateKey(algorithmId) {
  const { bytes } = ALGORITHMS.find((a) => a.id === algorithmId);
  for (;;) {
    const random = crypto.getRandomValues(new Uint8Array(bytes));
    const key = isDes(algorithmId) ? fixParity(random) : random;
    if (!WEAK_DES.has(hex(key))) return key;
  }
}

const GUESSABLE = new Set([
  '0000000000000000', '0001020304050607', '0123456789ABCDEF',
  '00'.repeat(32), '0001020304050607'.repeat(4), '0123456789ABCDEF'.repeat(4),
  '0000000000', '0001020304', '0123456789',
]);

const WEAK_DES = new Set([
  '0101010101010101', 'FEFEFEFEFEFEFEFE', 'E0E0E0E0F1F1F1F1', '1F1F1F1F0E0E0E0E',
  '011F011F010E010E', '1F011F010E010E01', '01E001E001F101F1', 'E001E001F101F101',
  '01FE01FE01FE01FE', 'FE01FE01FE01FE01', '1FE01FE00EF10EF1', 'E01FE01FF10EF10E',
  '1FFE1FFE0EFE0EFE', 'FE1FFE1FFE0EFE0E', 'E0FEE0FEF1FEF1FE', 'FEE0FEE0FEF1FEF1',
  '01011F1F01010E0E', '0101E0E00101F1F1', '0101FEFE0101FEFE', '011F1F01010E0E01',
  '011FE0FE010EF1FE', '011FFEE0010EFEF1', '01E01FFE01F10EFE', 'FE01E01FFE01F10E',
  '01E0E00101F1F101', '01E0FE1F01F1FE0E', '01FE1FE001FE0EF1', '01FEE01F01FEF10E',
  '01FEFE0101FEFE01', '1F01011F0E01010E', '1F01E0FE0E01F1FE', '1F01FEE00E01FEF1',
  '1F1F01010E0E0101', '1F1FE0E00E0EF1F1', '1F1FFEFE0E0EFEFE', '1FE001FE0EF101FE',
  '1FE0E01F0EF1F10E', '1FE0FE010EF1FE01', '1FFE01E00EFE01F1', '1FFEE0010EFEF101',
  '1FFEFE1F0EFEFE0E', 'E0011FFEF1010EFE', 'E001FE1FF101FE0E', 'E01F01FEF10E01FE',
  'E01F1FE0F10E0EF1', 'E01FFE01F10EFE01', 'E0E00101F1F10101', 'E0E01F1FF1F10E0E',
  'E0E0FEFEF1F1FEFE', 'E0FE011FF1FE010E', 'E0FE1F01F1FE0E01', 'E0FEFEE0F1FEFEF1',
  'FE0101FEFE0101FE', 'FE011FE0FE010EF1', 'FE1F01E0FE0E01F1', 'FE1FE001FE0EF101',
  'FE1F1FFEFE0E0EFE', 'FEE0011FFEF1010E', 'FEE01F01FEF10E01', 'FEE0E0FEFEF1F1FE',
  'FEFE0101FEFE0101', 'FEFE1F1FFEFE0E0E', 'FEFEE0E0FEFEF1F1',
]);

// Returns { level: 'ok' | 'warning' | 'error', message }.
export function validateKey({ keysetId, sln, isKek, keyId, algorithmId, key }) {
  const error = (message) => ({ level: 'error', message });
  const warning = (message) => ({ level: 'warning', message });
  const within = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

  if (!within(keysetId, 1, 255)) return error('Keyset ID must be from 1 to 255');
  if (!within(sln, 0, 65535)) return error('SLN/CKR must be from 0 to 65535');
  if (!within(keyId, 0, 65535)) return error('Key ID must be from 0 to 65535');
  if (!within(algorithmId, 0, 255)) return error('Algorithm ID must be from 0 to 255');
  if (algorithmId === 0x80) return error('Algorithm ID 0x80 is reserved for clear operation');
  if (TYPE_1.includes(algorithmId)) {
    return warning(`Algorithm 0x${hex2(algorithmId)} is a Type 1 algorithm, so the key was not checked`);
  }
  const algorithm = ALGORITHMS.find((a) => a.id === algorithmId);
  if (!algorithm) {
    return warning(`Algorithm 0x${hex2(algorithmId)} is unassigned, so the key was not checked`);
  }
  if (key.length !== algorithm.bytes) {
    return error(`${algorithm.name} needs a ${algorithm.bytes} byte key, but this one is ${key.length} bytes`);
  }
  const text = hex(key);
  if (isDes(algorithmId)) {
    if (text !== hex(fixParity(key))) return error('The key has invalid DES parity');
    if (WEAK_DES.has(text)) return warning('This key is cryptographically weak');
  }
  if (GUESSABLE.has(text)) return warning('This key is easily guessable');
  if (sln === 0) return warning('SLN 0 is valid, but some equipment has trouble with it');
  if (sln <= 4095 && isKek) return warning('This SLN is in the range for TEKs, but the key type is KEK');
  if (sln >= 4096 && sln <= 61439) {
    return warning('This SLN uses a crypto group other than 0 or 15, which some equipment has trouble with');
  }
  if (sln >= 61440 && !isKek) return warning('This SLN is in the range for KEKs, but the key type is TEK');
  return { level: 'ok', message: '' };
}
