// P25 key management messages (TIA-102.AACA / AACD), ported from KFDtool.P25.
import { concat, hex2, u16 } from './bytes.js';

export const MSG = {
  INVENTORY_CMD: 0x0d,
  INVENTORY_RSP: 0x0e,
  MODIFY_KEY: 0x13,
  NAK: 0x16,
  REKEY_ACK: 0x1d,
  ZEROIZE_CMD: 0x21,
  ZEROIZE_RSP: 0x22,
};

export const INV = { ACTIVE_KEYSETS: 0x02, ACTIVE_KEYS: 0xfd };

const IMMEDIATE = 0x80;

const STATUS = {
  0x00: ['Command was performed', 'Command was executed successfully'],
  0x01: ['Command not performed', 'Command could not be performed due to an unspecified reason'],
  0x02: ['Item does not exist', 'Key / Keyset needed to perform the operation does not exist'],
  0x03: ['Invalid Message ID', 'Message ID is invalid/unsupported'],
  0x04: ['Invalid MAC', 'MAC is invalid'],
  0x05: ['Out of Memory', 'Memory unavailable to process the command / message'],
  0x06: ['Could not decrypt the message', 'KEK does not exist'],
  0x07: ['Invalid Message Number', 'Message Number is invalid'],
  0x08: ['Invalid Key ID', 'Key ID is invalid or not present'],
  0x09: ['Invalid Algorithm ID', 'ALGID is invalid or not present'],
  0x0a: ['Invalid MFID', 'MFID is invalid'],
  0x0b: ['Module Failure', 'Encryption Hardware failure'],
  0x0c: ['MI all zeros', 'Received MI was all zeros'],
  0x0d: ['Keyfail', 'Key identified by ALGID/Key ID is erased'],
  0xff: ['Unknown', 'Unknown'],
};

export function describeStatus(code) {
  const [name, reason] = STATUS[code] ?? ['Reserved', 'Reserved'];
  return `${name} (0x${hex2(code)}): ${reason}`;
}

export function buildFrame(messageId, body, format = IMMEDIATE) {
  return concat(
    [messageId, ...u16(7 + body.length), format, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
    body,
  );
}

export const listActiveKeysets = () => buildFrame(MSG.INVENTORY_CMD, [INV.ACTIVE_KEYSETS]);

export const listActiveKeys = (marker, max) =>
  buildFrame(MSG.INVENTORY_CMD, [
    INV.ACTIVE_KEYS, (marker >> 16) & 0xff, (marker >> 8) & 0xff, marker & 0xff, ...u16(max),
  ]);

export const zeroize = () => buildFrame(MSG.ZEROIZE_CMD, []);

// items: [{ sln, keyId, key: Uint8Array, isKek, erase }]. Keys must already be
// wrapped when a kek ({ algorithmId, keyId }) is given.
export function modifyKey({ keysetId, algorithmId, items, kek = null }) {
  const body = [
    0x00, 0x00,
    kek ? kek.algorithmId : 0x80, ...u16(kek ? kek.keyId : 0),
    keysetId, algorithmId, items[0].key.length, items.length,
  ];
  for (const item of items) {
    body.push((item.isKek ? 0x80 : 0) | (item.erase ? 0x20 : 0));
    body.push(...u16(item.sln), ...u16(item.keyId), ...item.key);
  }
  return buildFrame(MSG.MODIFY_KEY, body);
}

export function parseFrame(frame) {
  if (frame.length < 10) throw new Error('The radio sent a message that is too short');
  const bodyLength = ((frame[1] << 8) | frame[2]) - 7;
  if (bodyLength < 0 || frame.length < 10 + bodyLength) {
    throw new Error('The radio sent a message with a bad length');
  }
  const body = frame.subarray(10, 10 + bodyLength);
  const need = (n) => {
    if (body.length !== n) throw new Error('The radio sent a message with a bad item count');
  };
  const word = (i) => (body[i] << 8) | body[i + 1];
  const id = frame[0];

  if (id === MSG.INVENTORY_RSP && body.length >= 3 && body[0] === INV.ACTIVE_KEYSETS) {
    need(3 + word(1));
    return { type: 'activeKeysets', keysets: Array.from(body.subarray(3)) };
  }
  if (id === MSG.INVENTORY_RSP && body.length >= 6 && body[0] === INV.ACTIVE_KEYS) {
    const count = word(4);
    need(6 + count * 6);
    const keys = [];
    for (let i = 6; i < body.length; i += 6) {
      keys.push({
        keysetId: body[i], sln: word(i + 1), algorithmId: body[i + 3], keyId: word(i + 4),
      });
    }
    return { type: 'activeKeys', marker: (body[1] << 16) | (body[2] << 8) | body[3], keys };
  }
  if (id === MSG.REKEY_ACK && body.length >= 2) {
    need(2 + body[1] * 4);
    const keys = [];
    for (let i = 2; i < body.length; i += 4) {
      keys.push({ algorithmId: body[i], keyId: word(i + 1), status: body[i + 3] });
    }
    return { type: 'rekeyAck', keys };
  }
  if (id === MSG.NAK) {
    need(4);
    return { type: 'nak', status: body[3] };
  }
  if (id === MSG.ZEROIZE_RSP) return { type: 'zeroized' };
  throw new Error(`The radio sent an unexpected message (0x${hex2(id)})`);
}

/* TIA-102.AACD-A Annex A (no final inversion), sent low byte first */
export function crc16(data) {
  let crc = 0xffff;
  for (const b of data) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return [crc & 0xff, crc >> 8];
}

export const OPCODE = {
  READY_REQ: 0xc0, READY_MR: 0xd0, READY_KVL: 0xd1, TRANSFER_DONE: 0xc1,
  KMM: 0xc2, DISCONNECT_ACK: 0x90, DISCONNECT: 0x92,
};

export function threeWireFrame(kmm) {
  if (kmm.length > 512) throw new Error('Message is too large for the radio');
  const body = concat([0x00, 0xff, 0xff, 0xff], kmm);
  return concat([OPCODE.KMM, ...u16(body.length + 2)], body, crc16(body));
}

// RFC 3394 key wrap. WebCrypto's own AES-KW refuses the single-block keys (DES)
// that P25 allows, so this drives AES one block at a time instead.
export async function wrapKey(tek, kek) {
  if (kek.length !== 32) throw new Error('The KEK must be a 32 byte AES-256 key');
  if (tek.length === 0 || tek.length % 8 !== 0) {
    throw new Error('This key length cannot be encrypted with a KEK; load it as a clear keyload');
  }
  const aes = await crypto.subtle.importKey('raw', kek, 'AES-CBC', false, ['encrypt']);
  const zeroIv = new Uint8Array(16);
  const n = tek.length / 8;
  let a = new Uint8Array(8).fill(0xa6);
  const r = [];
  for (let i = 0; i < n; i++) r.push(tek.slice(i * 8, i * 8 + 8));
  for (let j = 0; j < 6; j++) {
    for (let i = 0; i < n; i++) {
      const out = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-CBC', iv: zeroIv }, aes, concat(a, r[i])),
      );
      a = out.slice(0, 8);
      a[7] ^= n * j + i + 1;
      r[i] = out.slice(8, 16);
    }
  }
  return concat(a, ...r);
}
