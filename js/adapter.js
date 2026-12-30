// Talks to a KFD adapter over a byte stream (Web Serial, or the simulator).
// Ported from KFDtool.Adapter.
import { hex, hex2, u16 } from './bytes.js';

export const FRAMING = {
  // KFDshield, KFDmicro, KFDnano, KFDpico and Arduino builds
  avr: { som: 0x61, eom: 0x63, esc: 0x70, map: { 0x61: 0x62, 0x63: 0x64, 0x70: 0x71 } },
  // Original KFDtool KFD100
  kfdtool: { som: 0x61, eom: 0x61, esc: 0x63, map: { 0x61: 0x62, 0x63: 0x64 } },
};

export function encodePacket(data, framing) {
  const out = [framing.som];
  for (const b of data) {
    if (b in framing.map) out.push(framing.esc, framing.map[b]);
    else out.push(b);
  }
  out.push(framing.eom);
  return Uint8Array.from(out);
}

export class PacketDecoder {
  constructor(framing, onPacket) {
    this.framing = framing;
    this.onPacket = onPacket;
    this.unescape = Object.fromEntries(Object.entries(framing.map).map(([k, v]) => [v, Number(k)]));
    this.reset();
  }

  reset() {
    this.started = false;
    this.escaped = false;
    this.bad = false;
    this.buffer = [];
  }

  push(bytes) {
    const { som, eom, esc } = this.framing;
    for (const b of bytes) {
      if (this.started && b === eom && (som !== eom || this.buffer.length > 0)) {
        const packet = this.buffer;
        const ok = !this.bad && !this.escaped;
        this.reset();
        if (ok) this.onPacket(Uint8Array.from(packet));
      } else if (b === som) {
        this.reset();
        this.started = true;
      } else if (!this.started) {
        // noise between packets, for example a bootloader starting up
      } else if (this.escaped) {
        this.escaped = false;
        if (b in this.unescape) this.buffer.push(this.unescape[b]);
        else this.bad = true;
      } else if (b === esc) {
        this.escaped = true;
      } else {
        this.buffer.push(b);
      }
    }
  }
}

class PacketQueue {
  constructor() {
    this.items = [];
    this.waiter = null;
    this.error = null;
  }

  push(item) {
    if (this.waiter) this.waiter.resolve(item);
    else this.items.push(item);
  }

  fail(error) {
    this.error = error;
    this.waiter?.reject(error);
  }

  clear() {
    this.items = [];
  }

  next(timeoutMs, message) {
    if (this.items.length) return Promise.resolve(this.items.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject)(new Error(message)), timeoutMs);
      const finish = (fn) => (value) => {
        clearTimeout(timer);
        this.waiter = null;
        fn(value);
      };
      this.waiter = { resolve: finish(resolve), reject: finish(reject) };
    });
  }
}

const MODELS = ['Not set', 'KFD100', 'KFDshield', 'KFDmicro', 'KFDpico', 'bblkey', 'KFDnano', 'Reserved'];

const SELF_TEST = {
  0x01: 'Data shorted to ground',
  0x02: 'Sense shorted to ground',
  0x03: 'Data shorted to power',
  0x04: 'Sense shorted to power',
  0x05: 'Data and Sense shorted',
  0x06: 'Sense and Data shorted',
};

const ERRORS = [
  'other error', 'invalid command length', 'invalid command', 'invalid read request',
  'read failed', 'invalid write request', 'write failed',
];

const RECEIVED_BYTE = 0x31;
const COMMAND_TIMEOUT = 2000;

export class Adapter {
  // stream: { write(bytes): Promise, onData, onClose, close(): Promise }
  constructor(stream, framing) {
    this.stream = stream;
    this.framing = framing;
    this.replies = new PacketQueue();
    this.radioBytes = new PacketQueue();
    this.decoder = new PacketDecoder(framing, (p) => {
      (p[0] === RECEIVED_BYTE ? this.radioBytes : this.replies).push(p);
    });
    this.protocol = [0, 0, 0];
    stream.onData = (bytes) => this.decoder.push(bytes);
    stream.onClose = () => {
      const error = new Error('The adapter was disconnected');
      this.replies.fail(error);
      this.radioBytes.fail(error);
    };
  }

  supports(major, minor) {
    return this.protocol[0] > major || (this.protocol[0] === major && this.protocol[1] >= minor);
  }

  async command(bytes, { length, timeout = COMMAND_TIMEOUT } = {}) {
    await this.stream.write(encodePacket(bytes, this.framing));
    const reply = await this.replies.next(timeout, 'The adapter did not answer');
    if (reply[0] === 0x20) {
      throw new Error(`The adapter reported an error: ${ERRORS[reply[1]] ?? 'unknown'}`);
    }
    // a reply opcode is always the command opcode plus 0x10
    if (reply[0] !== bytes[0] + 0x10 || (length !== undefined && reply.length !== length)) {
      throw new Error('The adapter sent an unexpected answer');
    }
    return reply;
  }

  async read(item, length) {
    const reply = await this.command([0x11, item], { length });
    if (reply[1] !== item) throw new Error('The adapter sent an unexpected answer');
    return reply.subarray(2);
  }

  // Run before every operation, as the desktop app does.
  async prepare() {
    this.decoder.reset();
    this.replies.clear();
    this.radioBytes.clear();
    this.protocol = Array.from(await this.read(0x01, 5));
    if (this.supports(2, 1)) await this.command([0x12, 0x03], { length: 1 });
  }

  async info() {
    await this.prepare();
    const firmware = await this.read(0x02, 5);
    const model = (await this.read(0x04, 3))[0];
    const uniqueId = await this.read(0x03);
    const serial = await this.read(0x06);
    return {
      firmware: Array.from(firmware).join('.'),
      protocol: this.protocol.join('.'),
      model: MODELS[model] ?? 'Unknown',
      uniqueId: hex(uniqueId.subarray(1)),
      serial: String.fromCharCode(...serial.subarray(1)).replace(/[^\x20-\x7e]/g, ''),
    };
  }

  // Returns null when everything is fine, otherwise a description of the fault.
  async selfTest() {
    await this.prepare();
    const [, result] = await this.command([0x15], { length: 2 });
    if (result === 0) return null;
    return `${SELF_TEST[result] ?? 'Unknown self test result'} (0x${hex2(result)})`;
  }

  async send(bytes) {
    if (this.supports(2, 1)) {
      for (let i = 0; i < bytes.length; i += 250) {
        const part = bytes.slice(i, i + 250);
        await this.command([0x18, 0x00, ...u16(part.length), ...part], { length: 1 });
      }
    } else {
      for (const b of bytes) await this.command([0x17, 0x00, b], { length: 1 });
    }
  }

  async receive(timeout = 5000) {
    const packet = await this.radioBytes.next(
      timeout, 'The radio did not answer. Check the cable, and that the radio is on and ready for keyloading',
    );
    if (packet.length !== 3) throw new Error('The adapter sent an unexpected answer');
    return packet[2];
  }

  close() {
    return this.stream.close();
  }
}

// Wraps a Web Serial port as the stream Adapter expects.
export class SerialStream {
  static async open(port) {
    await port.open({ baudRate: 115200, bufferSize: 4096 });
    // ATmega32u4 boards only transmit while DTR is set
    await port.setSignals({ dataTerminalReady: true }).catch(() => {});
    return new SerialStream(port);
  }

  constructor(port) {
    this.port = port;
    this.onData = null;
    this.onClose = null;
    this.closing = false;
    this.pump = this.run();
  }

  async run() {
    while (this.port.readable && !this.closing) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.onData?.(value);
        }
      } catch {
        // framing or overrun errors are recoverable; a lost device ends the loop
      } finally {
        this.reader.releaseLock();
      }
    }
    this.onClose?.();
  }

  async write(bytes) {
    if (!this.port.writable) throw new Error('The adapter was disconnected');
    const writer = this.port.writable.getWriter();
    try {
      await writer.write(bytes);
    } finally {
      writer.releaseLock();
    }
  }

  async close() {
    this.closing = true;
    await this.reader?.cancel().catch(() => {});
    await this.pump;
    await this.port.close().catch(() => {});
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Opening the port resets many Arduino boards, and their bootloader needs a
// quiet line to hand over to the firmware, so failed attempts wait in silence.
export async function connect(stream, framings = [FRAMING.avr, FRAMING.kfdtool], quietMs = 2500) {
  let lastError;
  for (const wait of [100, quietMs]) {
    await sleep(wait);
    for (const framing of framings) {
      const adapter = new Adapter(stream, framing);
      try {
        const info = await adapter.info();
        return { adapter, info };
      } catch (error) {
        lastError = error;
      }
    }
  }
  await stream.close();
  throw new Error(`No KFD adapter answered on that port. ${lastError.message}.`);
}
