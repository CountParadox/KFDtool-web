// Key management messages (KFDtool.P25/Kmm), TIA-102.AACA-A and TIA-102.AACD-A.

import { concat, hex, readU16, readU24, requireRange, u16, u24 } from './bytes.js';

export const MESSAGE = {
  CHANGE_RSI_COMMAND: 0x03, CHANGE_RSI_RESPONSE: 0x04,
  CHANGEOVER_COMMAND: 0x05, CHANGEOVER_RESPONSE: 0x06,
  INVENTORY_COMMAND: 0x0d, INVENTORY_RESPONSE: 0x0e,
  MODIFY_KEY_COMMAND: 0x13, NEGATIVE_ACK: 0x16, REKEY_ACK: 0x1d,
  ZEROIZE_COMMAND: 0x21, ZEROIZE_RESPONSE: 0x22,
  LOAD_CONFIG_RESPONSE: 0xfc, LOAD_CONFIG_COMMAND: 0xfd,
};

export const INVENTORY = {
  ACTIVE_KEYSET_IDS: 0x02, RSI_ITEMS: 0x0b, KEYSET_TAGGING: 0xf9,
  ACTIVE_KEYS: 0xfd, MNP: 0xfe, KMF_RSI: 0xff,
};

const RESPONSE_NONE = 0;
const RESPONSE_IMMEDIATE = 2;
const CLEAR = 0x80;

export const STATUS = [
  ['Command was performed', 'Command was executed successfully'],
  ['Command not performed', 'Command could not be performed due to an unspecified reason'],
  ['Item does not exist', 'Key or keyset needed to perform the operation does not exist'],
  ['Invalid message ID', 'Message ID is invalid or unsupported'],
  ['Invalid MAC', 'MAC is invalid'],
  ['Out of memory', 'Memory unavailable to process the command'],
  ['Could not decrypt the message', 'KEK does not exist'],
  ['Invalid message number', 'Message number is invalid'],
  ['Invalid key ID', 'Key ID is invalid or not present'],
  ['Invalid algorithm ID', 'Algorithm ID is invalid or not present'],
  ['Invalid MFID', 'MFID is invalid'],
  ['Module failure', 'Encryption hardware failure'],
  ['MI all zeros', 'Received MI was all zeros'],
  ['Keyfail', 'Key identified by algorithm ID and key ID is erased'],
];

export function statusText(status) {
  const [name, reason] = STATUS[status] || (status === 0xff ? ['Unknown', 'Unknown'] : ['Reserved', 'Reserved']);
  return `${name} (0x${hex(status)}): ${reason}`;
}

/** Wraps a message body with the ID, length, format and RSI fields. */
function frame(messageId, responseKind, body) {
  return concat([messageId], u16(7 + body.length), [responseKind << 6],
    [0xff, 0xff, 0xff], [0xff, 0xff, 0xff], body);
}

const command = (messageId, body) => frame(messageId, RESPONSE_IMMEDIATE, body);
const response = (messageId, body) => frame(messageId, RESPONSE_NONE, body);

/* ---- messages to the radio ---- */

export const inventoryCommand = (type) => command(MESSAGE.INVENTORY_COMMAND, [type]);

export const listActiveKeysCommand = (marker, maxKeys) =>
  command(MESSAGE.INVENTORY_COMMAND, [INVENTORY.ACTIVE_KEYS, ...u24(marker), ...u16(maxKeys)]);

export const zeroizeCommand = () => command(MESSAGE.ZEROIZE_COMMAND, []);

export function loadConfigCommand(kmfRsi, mnp) {
  requireRange(kmfRsi, 0, 0xffffff, 'KMF RSI');
  requireRange(mnp, 0, 0xffff, 'Message number period');
  return command(MESSAGE.LOAD_CONFIG_COMMAND, [...u24(kmfRsi), ...u16(mnp)]);
}

export function changeRsiCommand(oldRsi, newRsi, messageNumber) {
  requireRange(oldRsi, 0, 0xffffff, 'Current RSI');
  requireRange(newRsi, 0, 0xffffff, 'New RSI');
  requireRange(messageNumber, 0, 0xffff, 'Message number');
  return command(MESSAGE.CHANGE_RSI_COMMAND,
    [0x01, ...u24(oldRsi), ...u24(newRsi), ...u16(messageNumber)]);
}

export function changeoverCommand(superseded, activated) {
  requireRange(superseded, 1, 0xff, 'Keyset to retire');
  requireRange(activated, 1, 0xff, 'Keyset to activate');
  return command(MESSAGE.CHANGEOVER_COMMAND, [0x01, superseded, activated]);
}

/**
 * @param {object} m
 * @param {{sln:number,keyId:number,key:Uint8Array,isKek:boolean,erase:boolean}[]} m.keys
 *   with keys already wrapped when `kek` is given
 * @param {{algorithmId:number,keyId:number}} [m.kek] the key that wrapped them
 */
export function modifyKeyCommand({ keysetId, algorithmId, keys, kek }) {
  requireRange(keysetId, 0, 0xff, 'Keyset ID');
  requireRange(algorithmId, 0, 0xff, 'Algorithm ID');
  const items = keys.map((k) => {
    requireRange(k.sln, 0, 0xffff, 'SLN');
    requireRange(k.keyId, 0, 0xffff, 'Key ID');
    if (k.key.length !== keys[0].key.length) throw new Error('Keys in one message must have the same length');
    return concat([(k.isKek ? 0x80 : 0) | (k.erase ? 0x20 : 0)], u16(k.sln), u16(k.keyId), k.key);
  });
  return command(MESSAGE.MODIFY_KEY_COMMAND, concat(
    [0x00, 0x00], [kek ? kek.algorithmId : CLEAR], u16(kek ? kek.keyId : 0),
    [keysetId, algorithmId, keys[0].key.length, keys.length], ...items));
}

/* ---- messages from the radio emulator ---- */

export const activeKeysetIdsResponse = (ids) =>
  response(MESSAGE.INVENTORY_RESPONSE, [INVENTORY.ACTIVE_KEYSET_IDS, ...u16(ids.length), ...ids]);

export const rsiItemsResponse = (items) =>
  response(MESSAGE.INVENTORY_RESPONSE, [INVENTORY.RSI_ITEMS, ...u16(items.length),
    ...items.flatMap((i) => [...u24(i.rsi), ...u16(i.messageNumber)])]);

export const rekeyAck = (messageId, statuses) =>
  response(MESSAGE.REKEY_ACK, [messageId, statuses.length,
    ...statuses.flatMap((s) => [s.algorithmId, ...u16(s.keyId), s.status])]);

export const negativeAck = (messageId, status) =>
  response(MESSAGE.NEGATIVE_ACK, [messageId, ...u16(0), status]);

/* ---- parsing ---- */

function need(body, length, name) {
  if (body.length < length) {
    throw new Error(`The ${name} message is too short: expected ${length} bytes, got ${body.length}`);
  }
}

function readItems(body, at, count, size, name, read) {
  need(body, at + count * size, name);
  return Array.from({ length: count }, (_, i) => read(at + i * size));
}

// mmmm ddddd yyyyyyy, then hhhhh mmmmmm ssssss 0000000
function readDateTime(b, at) {
  const month = b[at] >> 4;
  const day = ((b[at] & 0x0f) << 1) | (b[at + 1] >> 7);
  const year = 2000 + (b[at + 1] & 0x7f);
  const hour = b[at + 2] >> 3;
  const minute = ((b[at + 2] & 0x07) << 3) | (b[at + 3] >> 5);
  const second = ((b[at + 3] & 0x1f) << 1) | (b[at + 4] >> 7);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  const two = (n) => String(n).padStart(2, '0');
  return `${year}-${two(month)}-${two(day)} ${two(hour)}:${two(minute)}:${two(second)}`;
}

function readKeysets(body) {
  need(body, 3, 'keyset list');
  const keysets = [];
  let at = 3;
  for (let i = 0; i < readU16(body, 1); i++) {
    need(body, at + 3, 'keyset list');
    const format = body[at];
    const keyset = { type: format & 0x80 ? 'KEK' : 'TEK', keysetId: body[at + 1], reserved: null, activation: null };
    at += 3;
    if (format & 0x40) {
      need(body, at + 3, 'keyset list');
      keyset.reserved = readU24(body, at);
      at += 3;
    }
    if (format & 0x20) {
      need(body, at + 5, 'keyset list');
      keyset.activation = readDateTime(body, at);
      at += 5;
    }
    const nameLength = format & 0x0f;
    need(body, at + nameLength, 'keyset list');
    keyset.name = String.fromCharCode(...body.slice(at, at + nameLength));
    at += nameLength;
    keysets.push(keyset);
  }
  return keysets;
}

function parseInventoryResponse(body) {
  need(body, 1, 'inventory');
  const type = body[0];
  switch (type) {
    case INVENTORY.ACTIVE_KEYSET_IDS:
      need(body, 3, 'keyset ID list');
      return { type, ids: readItems(body, 3, readU16(body, 1), 1, 'keyset ID list', (at) => body[at]) };
    case INVENTORY.ACTIVE_KEYS:
      need(body, 6, 'key list');
      return {
        type,
        marker: readU24(body, 1),
        keys: readItems(body, 6, readU16(body, 4), 6, 'key list', (at) => ({
          keysetId: body[at], sln: readU16(body, at + 1), algorithmId: body[at + 3], keyId: readU16(body, at + 4),
        })),
      };
    case INVENTORY.RSI_ITEMS:
      need(body, 3, 'RSI list');
      return {
        type,
        items: readItems(body, 3, readU16(body, 1), 5, 'RSI list', (at) => ({
          rsi: readU24(body, at), messageNumber: readU16(body, at + 3),
        })),
      };
    case INVENTORY.MNP:
      need(body, 3, 'message number period');
      return { type, mnp: readU16(body, 1) };
    case INVENTORY.KMF_RSI:
      need(body, 4, 'KMF RSI');
      return { type, kmfRsi: readU24(body, 1) };
    case INVENTORY.KEYSET_TAGGING:
      return { type, keysets: readKeysets(body) };
    default:
      throw new Error(`The radio sent an unknown inventory type (0x${hex(type)})`);
  }
}

function parseModifyKey(body) {
  need(body, 9, 'key');
  if (body[2] !== CLEAR) throw new Error(`Can't read keys encrypted with algorithm 0x${hex(body[2])}`);
  const algorithmId = body[6];
  const keyLength = body[7];
  return {
    keysetId: body[5],
    algorithmId,
    keys: readItems(body, 9, body[8], 5 + keyLength, 'key', (at) => ({
      isKek: (body[at] & 0x80) !== 0, erase: (body[at] & 0x20) !== 0,
      sln: readU16(body, at + 1), keyId: readU16(body, at + 3), key: body.slice(at + 5, at + 5 + keyLength),
    })),
  };
}

/** @returns {{id:number}} the message ID and the fields of that message */
export function parseKmm(bytes) {
  need(bytes, 10, 'radio');
  const id = bytes[0];
  const length = readU16(bytes, 1);
  if (length < 7 || bytes.length < 3 + length) throw new Error('The message length is wrong');
  const body = bytes.slice(10, 3 + length);
  switch (id) {
    case MESSAGE.INVENTORY_COMMAND:
      need(body, 1, 'inventory command');
      return { id, type: body[0] };
    case MESSAGE.INVENTORY_RESPONSE:
      return { id, ...parseInventoryResponse(body) };
    case MESSAGE.MODIFY_KEY_COMMAND:
      return { id, ...parseModifyKey(body) };
    case MESSAGE.NEGATIVE_ACK:
      need(body, 4, 'negative acknowledgment');
      return { id, acknowledged: body[0], messageNumber: readU16(body, 1), status: body[3] };
    case MESSAGE.REKEY_ACK:
      need(body, 2, 'rekey acknowledgment');
      return {
        id,
        acknowledged: body[0],
        keys: readItems(body, 2, body[1], 4, 'rekey acknowledgment', (at) => ({
          algorithmId: body[at], keyId: readU16(body, at + 1), status: body[at + 3],
        })),
      };
    case MESSAGE.ZEROIZE_RESPONSE:
      return { id };
    case MESSAGE.LOAD_CONFIG_RESPONSE:
      need(body, 6, 'configuration');
      return { id, rsi: readU24(body, 0), messageNumber: readU16(body, 3), status: body[5] };
    case MESSAGE.CHANGE_RSI_RESPONSE:
      need(body, 8, 'RSI change');
      return { id, oldRsi: readU24(body, 1), newRsi: readU24(body, 4), status: body[7] };
    case MESSAGE.CHANGEOVER_RESPONSE:
      need(body, 1, 'changeover');
      return {
        id,
        changes: readItems(body, 1, body[0], 2, 'changeover', (at) => ({
          superseded: body[at], activated: body[at + 1],
        })),
      };
    default:
      throw new Error(`Unknown message (0x${hex(id)})`);
  }
}

const NAMES = Object.fromEntries(Object.entries(MESSAGE).map(([k, v]) => [v, k.toLowerCase().replace(/_/g, ' ')]));

/** Describes a message for the log, with every key replaced by dots. */
export function describeKmm(bytes) {
  const shown = Array.from(bytes, (b) => hex(b));
  if (bytes[0] === MESSAGE.MODIFY_KEY_COMMAND) {
    // Hide everything after the item count if the lengths don't add up.
    const keyLength = bytes[17];
    const count = bytes[18];
    const regular = bytes.length === 19 + count * (5 + keyLength);
    for (let i = 19; i < shown.length; i++) {
      if (!regular || (i - 19) % (5 + keyLength) >= 5) shown[i] = '··';
    }
  }
  return `${NAMES[bytes[0]] || 'unknown message'}: ${shown.join(' ')}`;
}
