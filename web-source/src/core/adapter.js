// Commands understood by the adapter's firmware, KFD-AVR and the original KFD100 alike
// (KFDtool.Adapter/Protocol/Adapter/AdapterProtocol.cs, fw/ino/kfd-avr/ControlOpCodes.h).

import { FrameDecoder, KFD100, KFD_AVR, encodeFrame } from './framing.js';
import { hex, toHex, u16 } from './bytes.js';

const CMD = {
  READ: 0x11, WRITE_INFO: 0x12, SELF_TEST: 0x15, SEND_KEY_SIG: 0x16,
  SEND_BYTE: 0x17, SEND_BYTES: 0x18, SEND_KEY_SIG_AND_READY_REQ: 0x19,
};
const RSP_ERROR = 0x20;
const BCST_RECEIVE_BYTE = 0x31;
const READ = { PROTOCOL: 0x01, FIRMWARE: 0x02, UNIQUE_ID: 0x03, MODEL: 0x04, HARDWARE: 0x05, SERIAL: 0x06 };
const WRITE_DEFAULT_TRANSFER_SPEED = 0x03;

const ERRORS = {
  0x01: 'wrong command length', 0x02: 'unknown command', 0x03: 'unknown read command',
  0x04: 'read failed', 0x05: 'unknown write command', 0x06: 'write failed',
};
const MODELS = {
  0x00: 'Not set', 0x01: 'KFD100', 0x02: 'KFDshield', 0x03: 'KFDmicro',
  0x04: 'KFDpico', 0x05: 'bblkey', 0x06: 'KFDnano', 0x07: 'Reserved',
};
const SELF_TEST = {
  0x01: 'Data is shorted to ground', 0x02: 'Sense is shorted to ground',
  0x03: 'Data is shorted to power', 0x04: 'Sense is shorted to power',
  0x05: 'Data and sense are shorted together', 0x06: 'Sense and data are shorted together',
};

// The firmware's buffer holds 512 bytes, and every byte could need escaping.
const MAX_BYTES_PER_COMMAND = 250;

// A KFD100 can't tell the start of a packet from its end. If it missed a byte, or was left
// halfway through a packet, it would take every later start for an end. Enough zeros overflow
// its 128 byte buffer, which makes it wait for a start again. Outside a packet it ignores them.
const RESYNC_BYTES = 200;

export class TimeoutError extends Error {
  constructor(message) { super(message); this.name = 'TimeoutError'; }
}
export class CancelledError extends Error {
  constructor() { super('Stopped'); this.name = 'CancelledError'; }
}

/** Packets waiting to be read, and the readers waiting for packets. */
class Queue {
  #items = [];
  #readers = [];
  #closed = null;

  push(item) {
    const reader = this.#readers.shift();
    if (reader) reader.resolve(item);
    else this.#items.push(item);
  }
  clear() { this.#items = []; }
  close(error) {
    this.#closed = error;
    for (const reader of this.#readers.splice(0)) reader.reject(error);
  }
  /** @param {number} timeoutMs 0 waits until something arrives or `signal` stops it */
  read(timeoutMs, message, signal) {
    if (this.#items.length) return Promise.resolve(this.#items.shift());
    if (this.#closed) return Promise.reject(this.#closed);
    if (signal && signal.aborted) return Promise.reject(new CancelledError());
    return new Promise((resolve, reject) => {
      let timer = null;
      const finish = (settle) => (value) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', stop);
        this.#readers = this.#readers.filter((r) => r !== reader);
        settle(value);
      };
      const reader = { resolve: finish(resolve), reject: finish(reject) };
      const stop = () => reader.reject(new CancelledError());
      if (signal) signal.addEventListener('abort', stop);
      if (timeoutMs > 0) timer = setTimeout(() => reader.reject(new TimeoutError(message)), timeoutMs);
      this.#readers.push(reader);
    });
  }
}

const atLeast = (version, major, minor) =>
  version[0] > major || (version[0] === major && version[1] >= minor);

/**
 * Talks to the adapter over a link: an object with `write(bytes)`, `onData` and `onClose`.
 * Replies to commands and bytes heard from the radio are kept apart, so a stray byte
 * on the radio line can't be mistaken for a reply.
 */
export class Adapter {
  #link;
  #framing;
  #decoder;
  #resync = false;
  #replies = new Queue();
  #radio = new Queue();
  timeoutMs = 2000;
  protocol = [0, 0, 0];

  constructor(link, framing = KFD_AVR) {
    this.#link = link;
    this.#framing = framing;
    this.#decoder = new FrameDecoder(framing);
    this.#resync = this.isKfd100;
    link.onData = (chunk) => {
      for (const packet of this.#decoder.push(chunk)) {
        if (packet[0] === BCST_RECEIVE_BYTE) {
          if (packet.length === 3) this.#radio.push(packet[2]);
        } else this.#replies.push(packet);
      }
    };
    link.onClose = (error) => {
      const reason = error || new Error('The adapter was disconnected');
      this.#replies.close(reason);
      this.#radio.close(reason);
    };
  }

  get isKfd100() { return this.#framing === KFD100; }
  get canSendKeySignatureAndReadyRequest() { return atLeast(this.protocol, 2, 2); }
  get #canSendBytes() { return atLeast(this.protocol, 2, 1); }

  async #command(packet, timeoutMs = this.timeoutMs) {
    this.#replies.clear();
    if (this.#resync) await this.#link.write(new Uint8Array(RESYNC_BYTES));
    this.#resync = this.isKfd100; // until it answers
    await this.#link.write(encodeFrame(packet, this.#framing));
    const reply = await this.#replies.read(timeoutMs, "The adapter didn't answer");
    this.#resync = false;
    if (reply[0] === RSP_ERROR) {
      throw new Error(`The adapter reported an error: ${ERRORS[reply[1]] || 'unspecified'}`);
    }
    if (reply[0] !== packet[0] + 0x10) {
      throw new Error(`The adapter sent an unexpected reply (${toHex(reply, ' ')})`);
    }
    return reply;
  }

  async #read(what, length, timeoutMs) {
    const reply = await this.#command([CMD.READ, what], timeoutMs);
    if (reply[1] !== what || (length && reply.length !== length)) {
      throw new Error(`The adapter sent an unexpected reply (${toHex(reply, ' ')})`);
    }
    return reply.slice(2);
  }

  async #readCounted(what) {
    const data = await this.#read(what);
    if (data.length < 1 || data[0] !== data.length - 1) {
      throw new Error("The adapter's reply has the wrong length");
    }
    return data.slice(1);
  }

  async readProtocolVersion(timeoutMs) {
    this.protocol = Array.from(await this.#read(READ.PROTOCOL, 5, timeoutMs));
    return this.protocol;
  }

  /** Forgets anything left over and puts the adapter in a known state. Done before every task. */
  async prepare() {
    this.#decoder.reset();
    this.#replies.clear();
    this.#radio.clear();
    await this.readProtocolVersion();
    if (atLeast(this.protocol, 2, 1)) {
      await this.#command([CMD.WRITE_INFO, WRITE_DEFAULT_TRANSFER_SPEED]);
    }
  }

  async readInfo() {
    const firmware = await this.#read(READ.FIRMWARE, 5);
    const uniqueId = await this.#readCounted(READ.UNIQUE_ID);
    const model = (await this.#read(READ.MODEL, 3))[0];
    const hardware = await this.#read(READ.HARDWARE, 4);
    const serial = await this.#readCounted(READ.SERIAL);
    return {
      protocol: this.protocol.join('.'),
      firmware: Array.from(firmware).join('.'),
      uniqueId: uniqueId.length ? toHex(uniqueId) : 'None',
      model: MODELS[model] || `Unknown (0x${hex(model)})`,
      hardware: hardware[0] || hardware[1] ? `${hardware[0]}.${hardware[1]}` : 'Not set',
      serial: serial.length ? String.fromCharCode(...serial) : 'None',
    };
  }

  /** @returns {Promise<string>} the fault that was found, or '' */
  async selfTest() {
    const reply = await this.#command([CMD.SELF_TEST]);
    if (reply.length !== 2) throw new Error("The adapter's reply has the wrong length");
    if (reply[1] === 0) return '';
    return `${SELF_TEST[reply[1]] || 'Unknown self test result'} (0x${hex(reply[1])})`;
  }

  async sendKeySignature() { await this.#command([CMD.SEND_KEY_SIG, 0x00]); }

  async sendKeySignatureAndReadyRequest() {
    await this.#command([CMD.SEND_KEY_SIG_AND_READY_REQ, 0x00]);
  }

  async sendByte(b) { await this.#command([CMD.SEND_BYTE, 0x00, b]); }

  async sendData(data) {
    if (!this.#canSendBytes) {
      for (const b of data) await this.sendByte(b);
      return;
    }
    for (let at = 0; at < data.length; at += MAX_BYTES_PER_COMMAND) {
      const part = data.slice(at, at + MAX_BYTES_PER_COMMAND);
      await this.#command([CMD.SEND_BYTES, 0x00, ...u16(part.length), ...part]);
    }
  }

  /** The next byte heard from the radio. */
  getByte(timeoutMs, signal) {
    return this.#radio.read(timeoutMs, "The radio didn't answer", signal);
  }
}
