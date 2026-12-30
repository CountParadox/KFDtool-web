// Compares messages, key splitting and key checks with the original code's output.
// Input: test/original/vectors.jsonl (see test/original/build.sh).
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import * as kmm from '../src/core/kmm.js';
import { fromHex, toHex } from '../src/core/bytes.js';
import { partitionKeys } from '../src/core/partition.js';
import { wrapKey } from '../src/core/keywrap.js';
import { fixDesParity, generateKey, validateKey } from '../src/core/validate.js';

const COMMANDS = {
  keysetIds: () => kmm.inventoryCommand(kmm.INVENTORY.ACTIVE_KEYSET_IDS),
  keysets: () => kmm.inventoryCommand(kmm.INVENTORY.KEYSET_TAGGING),
  kmfRsi: () => kmm.inventoryCommand(kmm.INVENTORY.KMF_RSI),
  mnp: () => kmm.inventoryCommand(kmm.INVENTORY.MNP),
  rsis: () => kmm.inventoryCommand(kmm.INVENTORY.RSI_ITEMS),
  zeroize: () => kmm.zeroizeCommand(),
  keys: (v) => kmm.listActiveKeysCommand(v.a, v.b),
  loadConfig: (v) => kmm.loadConfigCommand(v.a, v.b),
  changeRsi: (v) => kmm.changeRsiCommand(v.a, v.b, v.c),
  changeover: (v) => kmm.changeoverCommand(v.a, v.b),
};
const LEVEL = { Success: 'ok', Warning: 'warning', Error: 'error' };
const counts = {};

for (const line of readFileSync(new URL('original/vectors.jsonl', import.meta.url), 'utf8').trim().split('\n')) {
  const v = JSON.parse(line);
  if (v.t === 'kmm') assert.equal(toHex(COMMANDS[v.f](v)), v.out, line);
  if (v.t === 'modify') {
    const kek = v.kek ? { ...v.kek[0], key: fromHex(v.kek[0].key) } : null;
    const keys = [];
    for (const k of v.keys) {
      const key = fromHex(k.key);
      keys.push({ ...k, key: kek ? await wrapKey(key, kek.key) : key });
    }
    assert.equal(toHex(kmm.modifyKeyCommand({ ...v, keys, kek })), v.out, line);
  }
  if (v.t === 'partition') {
    const keys = v.keys.map((k, i) => ({ ...k, i, key: fromHex(k.key) }));
    assert.deepEqual(partitionKeys(keys, v.max).map((g) => g.map((k) => k.i)), v.out);
  }
  if (v.t === 'validate') {
    const got = validateKey({ ...v, key: fromHex(v.key) });
    assert.equal(got.level, LEVEL[v.out], `${line}\n${JSON.stringify(got)}`);
  }
  if (v.t === 'parity') assert.equal(toHex(fixDesParity(fromHex(v.key))), v.out);
  counts[v.t] = (counts[v.t] || 0) + 1;
}

// Key wrap against another implementation, for the key lengths that it accepts.
for (let i = 0; i < 20; i++) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const kek = crypto.getRandomValues(new Uint8Array(32));
  const wrapper = await crypto.subtle.importKey('raw', kek, 'AES-KW', false, ['wrapKey']);
  const inner = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
  assert.equal(toHex(await wrapKey(key, kek)), toHex(new Uint8Array(await crypto.subtle.wrapKey('raw', inner, wrapper, 'AES-KW'))));
}
await assert.rejects(wrapKey(new Uint8Array(5), new Uint8Array(32)), /can't be sent encrypted/);

for (const id of [0x84, 0x81, 0x9f, 0xaa]) {
  const key = generateKey(id);
  assert.notEqual(validateKey({ keysetId: 1, sln: 1, isKek: false, keyId: 1, algorithmId: id, key }).level, 'error');
}
// The log must never show key bytes.
const secret = 'C7'.repeat(32);
const shown = kmm.describeKmm(kmm.modifyKeyCommand({ keysetId: 1, algorithmId: 0x84,
  keys: [1, 2].map((sln) => ({ sln, keyId: 7, key: fromHex(secret), isKek: false, erase: false })) }));
assert.ok(!shown.includes('C7') && (shown.match(/··/g) || []).length === 64, shown);

console.log('Same as the original:', counts);
