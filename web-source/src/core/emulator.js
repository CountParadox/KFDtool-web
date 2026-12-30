// Acts as a radio, so another key loader can load keys into this page
// (MrRunProducer in KFDtool.P25/ThreeWire/ThreeWireProtocol.cs).

import { ThreeWire, OPCODE } from './threewire.js';
import { CancelledError } from './adapter.js';
import { hex } from './bytes.js';
import * as kmm from './kmm.js';

const KEY_SIGNATURE = 0x00; // a key signature reaches the adapter as a zero byte
const INVALID_MESSAGE_ID = 0x03;

/**
 * Runs until `signal` stops it.
 * @param {(key:object)=>void} onKey called for every key another loader sends
 */
export async function runEmulator(adapter, { signal, onKey, log = () => {}, timeoutMs }) {
  const wire = new ThreeWire(adapter, log, timeoutMs);
  await adapter.prepare();
  log('Waiting for a key loader');
  while (!signal.aborted) {
    try {
      if ((await adapter.getByte(0, signal)) !== KEY_SIGNATURE) continue;
      if ((await adapter.getByte(wire.timeoutMs, signal)) !== OPCODE.READY_REQUEST) continue;
      log('A key loader connected');
      await adapter.sendByte(OPCODE.READY_MR);
      await serve(wire, onKey, log, signal);
    } catch (error) {
      if (error instanceof CancelledError) return;
      if (error.name !== 'TimeoutError' || error.message === "The adapter didn't answer") throw error;
      log(`Session ended early: ${error.message}`);
    }
  }
}

async function serve(wire, onKey, log, signal) {
  const { adapter } = wire;
  for (;;) {
    const opcode = await adapter.getByte(wire.timeoutMs, signal);
    if (opcode === OPCODE.TRANSFER_DONE) {
      await adapter.sendByte(OPCODE.TRANSFER_DONE);
      if ((await adapter.getByte(wire.timeoutMs, signal)) !== OPCODE.DISCONNECT) return;
      await adapter.sendByte(OPCODE.DISCONNECT_ACK);
      log('The key loader finished');
      return;
    }
    if (opcode !== OPCODE.KMM) {
      log(`Unexpected byte from the key loader (0x${hex(opcode)})`);
      return;
    }
    let bytes;
    try {
      bytes = await wire.receiveKmm();
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      log(error.message);
      return;
    }
    const answer = reply(bytes, onKey);
    if (answer) await wire.sendKmm(answer);
  }
}

function reply(bytes, onKey) {
  let message;
  try {
    message = kmm.parseKmm(bytes);
  } catch {
    message = null;
  }
  if (message && message.id === kmm.MESSAGE.INVENTORY_COMMAND) {
    // Both answers are the ones the Windows app gives.
    if (message.type === kmm.INVENTORY.ACTIVE_KEYSET_IDS) return kmm.activeKeysetIdsResponse([]);
    if (message.type === kmm.INVENTORY.RSI_ITEMS) return kmm.rsiItemsResponse([{ rsi: 0, messageNumber: 0 }]);
  }
  if (message && message.id === kmm.MESSAGE.MODIFY_KEY_COMMAND) {
    for (const key of message.keys) onKey({ ...key, keysetId: message.keysetId, algorithmId: message.algorithmId });
    return kmm.rekeyAck(message.id, message.keys.map((k) => ({ algorithmId: message.algorithmId, keyId: k.keyId, status: 0 })));
  }
  return bytes.length ? kmm.negativeAck(bytes[0], INVALID_MESSAGE_ID) : null;
}
