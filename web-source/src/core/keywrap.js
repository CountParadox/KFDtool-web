// Wraps a key with an AES-256 key encryption key (RFC 3394), the way
// ModifyKeyCommand.cs does. The browser's own AES-KW refuses 8 byte keys, which
// DES needs, so the steps are done here on top of the browser's AES.

// Copyright 2019-2022 KFDtool, LLC; 2023 Natalie Moore; 2023 Bryan Biedenkapp N2PLL. MIT licence, see LICENSE.txt.

import { concat } from './bytes.js';

export const wrappedLength = (length) => length + 8;

export async function wrapKey(key, kek) {
  if (kek.length !== 32) throw new Error('The KEK must be an AES-256 key (32 bytes)');
  if (key.length < 8 || key.length % 8) {
    throw new Error(`A ${key.length} byte key can't be sent encrypted, because AES key wrap needs whole blocks of 8 bytes`);
  }
  const aes = await crypto.subtle.importKey('raw', kek, 'AES-CBC', false, ['encrypt']);
  const zeros = new Uint8Array(16);
  // With an all-zero IV the first CBC block is the plain AES encryption of that block.
  const encryptBlock = async (block) =>
    new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: zeros }, aes, block)).slice(0, 16);

  const n = key.length / 8;
  const r = Array.from({ length: n }, (_, i) => key.slice(i * 8, i * 8 + 8));
  let a = new Uint8Array(8).fill(0xa6);
  for (let j = 0; j < 6; j++) {
    for (let i = 0; i < n; i++) {
      const b = await encryptBlock(concat(a, r[i]));
      a = b.slice(0, 8);
      a[7] ^= n * j + i + 1; // at most 6 * 32 blocks, so the count fits one byte
      r[i] = b.slice(8);
    }
  }
  return concat(a, ...r);
}
