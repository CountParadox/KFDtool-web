// The three wire interface protocol spoken over the radio's keyload port
// (KFDtool.P25/ThreeWire/ThreeWireProtocol.cs), TIA-102.AACD-A.

import { crc16 } from './crc16.js';
import { concat, hex, u16 } from './bytes.js';
import { describeKmm } from './kmm.js';
import { TimeoutError } from './adapter.js';

export const OPCODE = {
  READY_REQUEST: 0xc0, TRANSFER_DONE: 0xc1, KMM: 0xc2,
  READY_MR: 0xd0, READY_KVL: 0xd1, DISCONNECT_ACK: 0x90, DISCONNECT: 0x92,
};
export const TIMEOUT_MS = 5000;

export const NO_RADIO =
  "The radio didn't answer. Check that it's switched on and that the keyload adapter is firmly attached.";

export class ThreeWire {
  constructor(adapter, log = () => {}, timeoutMs = TIMEOUT_MS) {
    this.adapter = adapter;
    this.log = log;
    this.timeoutMs = timeoutMs;
  }

  /** Wakes the radio's keyload port. @returns {Promise<'radio'|'kvl'>} */
  async begin() {
    if (this.adapter.canSendKeySignatureAndReadyRequest) {
      await this.adapter.sendKeySignatureAndReadyRequest();
    } else {
      await this.adapter.sendKeySignature();
      await this.adapter.sendData([OPCODE.READY_REQUEST]);
    }
    this.log('Sent key signature and ready request');
    let opcode;
    try {
      opcode = await this.adapter.getByte(this.timeoutMs);
    } catch (error) {
      throw error instanceof TimeoutError ? new TimeoutError(NO_RADIO) : error;
    }
    if (opcode === OPCODE.READY_MR) { this.log('Radio is ready'); return 'radio'; }
    if (opcode === OPCODE.READY_KVL) { this.log('Key loader is ready'); return 'kvl'; }
    throw new Error(`The radio gave an unexpected answer (0x${hex(opcode)})`);
  }

  async end() {
    await this.adapter.sendData([OPCODE.TRANSFER_DONE]);
    await this.#expect(OPCODE.TRANSFER_DONE);
    await this.adapter.sendData([OPCODE.DISCONNECT]);
    await this.#expect(OPCODE.DISCONNECT_ACK);
    this.log('Session closed');
  }

  async #expect(opcode) {
    const got = await this.adapter.getByte(this.timeoutMs);
    if (got !== opcode) {
      throw new Error(`The radio gave an unexpected answer (0x${hex(got)} instead of 0x${hex(opcode)})`);
    }
  }

  async sendKmm(kmm) {
    if (kmm.length > 512) throw new Error('The message is too long');
    this.log(`Sent ${describeKmm(kmm)}`);
    const body = concat([0x00, 0xff, 0xff, 0xff], kmm); // control, destination RSI
    await this.adapter.sendData(concat([OPCODE.KMM], u16(body.length + 2), body, crc16(body)));
  }

  /** Reads a message whose opcode has already arrived. */
  async receiveKmm() {
    const next = () => this.adapter.getByte(this.timeoutMs);
    const length = ((await next()) << 8) | (await next());
    if (length < 6) throw new Error('The radio sent a message with a wrong length');
    const body = new Uint8Array(length - 2);
    for (let i = 0; i < body.length; i++) body[i] = await next();
    const expected = crc16(body);
    const got = [await next(), await next()];
    if (got[0] !== expected[0] || got[1] !== expected[1]) {
      throw new Error("The radio's message arrived damaged (checksum mismatch). Check the cable and try again.");
    }
    const kmm = body.slice(4);
    this.log(`Received ${describeKmm(kmm)}`);
    return kmm;
  }

  async transfer(kmm) {
    await this.sendKmm(kmm);
    let opcode;
    try {
      opcode = await this.adapter.getByte(this.timeoutMs);
    } catch (error) {
      if (error instanceof TimeoutError) throw new TimeoutError('The radio stopped answering in the middle of the session');
      throw error;
    }
    if (opcode !== OPCODE.KMM) {
      throw new Error(`The radio gave an unexpected answer (0x${hex(opcode)} instead of a message)`);
    }
    return this.receiveKmm();
  }
}
