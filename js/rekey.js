// Keyload operations over the three-wire interface, ported from KFDtool.P25.
import {
  OPCODE, crc16, describeStatus, listActiveKeys, listActiveKeysets, modifyKey, parseFrame,
  threeWireFrame, wrapKey, zeroize,
} from './kmm.js';
import { hex2 } from './bytes.js';

async function expect(adapter, opcode) {
  const got = await adapter.receive();
  if (got !== opcode) throw new Error(`The radio sent an unexpected code (0x${hex2(got)})`);
}

async function begin(adapter) {
  await adapter.prepare();
  if (adapter.supports(2, 2)) {
    await adapter.command([0x19, 0x00], { length: 1 });
  } else {
    await adapter.command([0x16, 0x00], { length: 1 });
    await adapter.send([OPCODE.READY_REQ]);
  }
  const ready = await adapter.receive();
  if (ready === OPCODE.READY_MR) return 'radio';
  if (ready === OPCODE.READY_KVL) return 'keyloader';
  throw new Error(`The radio sent an unexpected code (0x${hex2(ready)})`);
}

async function end(adapter) {
  await adapter.send([OPCODE.TRANSFER_DONE]);
  await expect(adapter, OPCODE.TRANSFER_DONE);
  await adapter.send([OPCODE.DISCONNECT]);
  await expect(adapter, OPCODE.DISCONNECT_ACK);
}

async function session(adapter, work) {
  const device = await begin(adapter);
  let result;
  try {
    result = await work(device);
  } catch (error) {
    // Close the session so the radio leaves keyload mode, but report the original problem.
    adapter.radioBytes.clear();
    await end(adapter).catch(() => adapter.send([OPCODE.DISCONNECT]).catch(() => {}));
    throw error;
  }
  await end(adapter);
  return result;
}

async function exchange(adapter, kmm, expected) {
  await adapter.send(threeWireFrame(kmm));
  await expect(adapter, OPCODE.KMM);
  const length = ((await adapter.receive()) << 8) | (await adapter.receive());
  if (length < 6) throw new Error('The radio sent a message with a bad length');
  const body = new Uint8Array(length - 2);
  for (let i = 0; i < body.length; i++) body[i] = await adapter.receive();
  const received = [await adapter.receive(), await adapter.receive()];
  if (received.join() !== crc16(body).join()) {
    throw new Error('The message from the radio was corrupted (checksum mismatch)');
  }
  const reply = parseFrame(body.subarray(4));
  if (reply.type === 'nak') throw new Error(`The radio refused: ${describeStatus(reply.status)}`);
  if (reply.type !== expected) throw new Error('The radio sent an unexpected message');
  return reply;
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()];
}

// Splits keys into messages: one algorithm, type and keyset each, within size.
export function partition(keys, maxBytes = 512, wrapped = false) {
  const out = [];
  for (const sameAlg of groupBy(keys, (k) => k.algorithmId)) {
    const length = sameAlg[0].key.length;
    if (sameAlg.some((k) => k.key.length !== length)) {
      throw new Error('Keys with the same algorithm must all be the same length');
    }
    const max = Math.floor((maxBytes - 27) / (5 + length + (wrapped ? 8 : 0)));
    if (max < 1) throw new Error('Key is too large');
    for (const isKek of [false, true]) {
      const sameType = sameAlg.filter((k) => k.isKek === isKek);
      const active = sameType.filter((k) => k.useActiveKeyset);
      const fixed = groupBy(sameType.filter((k) => !k.useActiveKeyset), (k) => k.keysetId);
      for (const group of [active, ...fixed]) {
        for (let i = 0; i < group.length; i += max) out.push(group.slice(i, i + max));
      }
    }
  }
  return out;
}

async function activeKeyset(adapter) {
  const { keysets } = await exchange(adapter, listActiveKeysets(), 'activeKeysets');
  return keysets[0] ?? 1;
}

async function modify(adapter, group, active, message) {
  const [first] = group;
  let { keysetId } = first;
  if (first.useActiveKeyset) keysetId = first.isKek ? 0xff : active;
  const reply = await exchange(adapter, modifyKey({ ...message, keysetId }), 'rekeyAck');
  const failed = reply.keys.find((k) => k.status !== 0);
  if (failed) {
    throw new Error(`The radio rejected key ID ${failed.keyId}: ${describeStatus(failed.status)}`);
  }
}

// keys: [{ useActiveKeyset, keysetId, sln, isKek, keyId, algorithmId, key }]
export async function loadKeys(adapter, keys, kek = null) {
  if (keys.length === 0) throw new Error('No keys selected');
  if (kek && kek.algorithmId !== 0x84) throw new Error('Only an AES-256 KEK can encrypt a keyload');
  // Prepare everything that can fail before the radio is touched.
  const prepared = await Promise.all(
    keys.map(async (k) => ({ ...k, sent: kek ? await wrapKey(k.key, kek.key) : k.key })),
  );
  const count = { done: 0 };
  try {
    await session(adapter, async (device) => {
      const active = device === 'radio' ? await activeKeyset(adapter) : 1;
      for (const group of partition(prepared, device === 'radio' ? 512 : 250, !!kek)) {
        await modify(adapter, group, active, {
          algorithmId: group[0].algorithmId,
          kek,
          items: group.map((k) => ({ sln: k.sln, keyId: k.keyId, key: k.sent, isKek: k.isKek })),
        });
        count.done += group.length;
      }
    });
  } catch (error) {
    if (count.done === 0) throw error;
    throw new Error(`${error.message}. ${count.done} of ${keys.length} keys were already loaded`);
  }
}

// slots: [{ useActiveKeyset, keysetId, sln, isKek }]
export function eraseKeys(adapter, slots) {
  // The key ID, algorithm and dummy key match what a KVL 3000+ sends.
  const key = new Uint8Array(8).fill(0xff);
  const items = slots.map((s) => ({ ...s, algorithmId: 0x81, keyId: 0xffff, key }));
  return session(adapter, async () => {
    const active = await activeKeyset(adapter);
    for (const group of partition(items)) {
      await modify(adapter, group, active, {
        algorithmId: 0x81, items: group.map((k) => ({ ...k, erase: true })),
      });
    }
  });
}

export const eraseAllKeys = (adapter) =>
  session(adapter, () => exchange(adapter, zeroize(), 'zeroized'));

export function viewKeys(adapter) {
  return session(adapter, async () => {
    const keys = [];
    const seen = new Set();
    let marker = 0;
    do {
      if (seen.has(marker)) throw new Error('The radio repeated part of its key list');
      seen.add(marker);
      const reply = await exchange(adapter, listActiveKeys(marker, 78), 'activeKeys');
      keys.push(...reply.keys);
      marker = reply.marker;
    } while (marker !== 0);
    return keys;
  });
}

export const detectRadio = (adapter) => session(adapter, async (device) => device);

