// Puts a program on an Arduino through the bootloader that it came with.
//   arduino: STK500 version 1, spoken by Optiboot and the older ATmegaBOOT (Uno, Nano)
//   wiring:  STK500 version 2 (Mega 2560)
//   avr109:  Caterina (Leonardo, Micro)
// The bootloader itself is never written, so a failed attempt can be repeated.

import { hex, toHex } from './bytes.js';

const M328P = { chip: 'ATmega328P', signature: '1E950F', pageSize: 128, protocol: 'arduino' };
const M32U4 = { chip: 'ATmega32U4', signature: '1E9587', pageSize: 128, protocol: 'avr109', baudRates: [57600], maxBytes: 28672 };

export const BOARDS = [
  { id: 'uno', name: 'Arduino Uno', ...M328P, baudRates: [115200], maxBytes: 32256 },
  { id: 'nano', name: 'Arduino Nano', ...M328P, baudRates: [115200, 57600], maxBytes: 30720 }, // new and old bootloader
  { id: 'mega', name: 'Arduino Mega 2560', chip: 'ATmega2560', signature: '1E9801', pageSize: 256, protocol: 'wiring', baudRates: [115200], maxBytes: 253952 },
  { id: 'leonardo', name: 'Arduino Leonardo', ...M32U4 },
  { id: 'micro', name: 'Arduino Micro', ...M32U4 },
];

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A serial port with reads that wait for a number of bytes. */
export class BootPort {
  #port;
  #reader;
  #writer;
  #pump;
  #received = [];
  #wake = () => {};
  #closed = false;

  constructor(port) { this.#port = port; }

  async open(baudRate) {
    await this.#port.open({ baudRate, bufferSize: 4096 });
    this.#writer = this.#port.writable.getWriter();
    this.#pump = this.#readForever();
  }

  async #readForever() {
    // Line noise, or a bootloader that runs at another speed, ends the stream but not the
    // port: it gives a new stream. Only a NetworkError means that it was unplugged.
    while (this.#port.readable && !this.#closed) {
      this.#reader = this.#port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.#reader.read();
          if (done) break;
          this.#received.push(...value);
          this.#wake();
        }
      } catch (error) {
        if (error.name === 'NetworkError') this.#closed = true;
      } finally {
        this.#reader.releaseLock();
        this.#reader = null;
      }
    }
    this.#closed = true;
    this.#wake();
  }

  /** Restarts the board, as the Arduino IDE does. */
  async restart() {
    await this.#port.setSignals({ dataTerminalReady: false, requestToSend: false });
    await pause(250);
    await this.#port.setSignals({ dataTerminalReady: true, requestToSend: true });
    await pause(50);
    this.clear();
  }

  clear() { this.#received = []; }

  write(bytes) { return this.#writer.write(Uint8Array.from(bytes)); }

  async read(count, timeoutMs = 1000) {
    const end = Date.now() + timeoutMs;
    while (this.#received.length < count) {
      const left = end - Date.now();
      if (this.#closed) throw new Error('The board was disconnected');
      if (left <= 0) throw new Error("The board stopped answering");
      let timer;
      await new Promise((resolve) => { this.#wake = resolve; timer = setTimeout(resolve, left); });
      clearTimeout(timer);
    }
    return Uint8Array.from(this.#received.splice(0, count));
  }

  async close() {
    this.#closed = true;
    if (this.#reader) await this.#reader.cancel().catch(() => {});
    await this.#pump;
    this.#writer.releaseLock();
    await this.#port.close().catch(() => {});
  }
}

/** Opening at 1200 baud and closing again tells a Leonardo or Micro to start its bootloader. */
export async function touch1200(port) {
  await port.open({ baudRate: 1200 });
  await port.setSignals({ dataTerminalReady: false }).catch(() => {});
  await port.close().catch(() => {});
}

/* ---- bootloader protocols: start, signature, erase, write, read, finish ---- */

const unexpected = (reply) => new Error(`The board gave an unexpected answer (${toHex(reply, ' ')})`);

class Stk500v1 {
  constructor(port) { this.port = port; }

  async #ask(command, replyLength = 0) {
    await this.port.write([...command, 0x20]);
    const reply = await this.port.read(replyLength + 2);
    if (reply[0] !== 0x14 || reply[replyLength + 1] !== 0x10) throw unexpected(reply.slice(0, 4));
    return reply.slice(1, -1);
  }

  async start() {
    // Optiboot blinks for 0.4 s before it listens, and the chip holds only two bytes
    // meanwhile. More than one greeting in that time would put it out of step for good, so
    // this sends one and waits, and restarts the board before another try.
    for (let i = 0; i < 4; i++) {
      await this.port.restart();
      await this.port.write([0x30, 0x20]);
      try {
        const reply = await this.port.read(2, 800);
        if (reply[0] === 0x14 && reply[1] === 0x10) {
          await pause(60); // answers to earlier tries may still be on their way
          this.port.clear();
          await this.#ask([0x50]);
          return;
        }
      } catch (error) { if (/disconnected/.test(error.message)) throw error; }
    }
    throw new NoBootloader();
  }

  signature() { return this.#ask([0x75], 3); }
  async erase() { /* each page is erased as it's written */ }
  #address(at) { return this.#ask([0x55, (at >> 1) & 0xff, at >> 9]); }
  async write(at, page) {
    await this.#address(at);
    await this.#ask([0x64, page.length >> 8, page.length & 0xff, 0x46, ...page]);
  }
  async read(at, length) {
    await this.#address(at);
    return this.#ask([0x74, length >> 8, length & 0xff, 0x46], length);
  }
  finish() { return this.#ask([0x51]); }
}

class Stk500v2 {
  #sequence = 0;
  constructor(port) { this.port = port; }

  async #ask(body, timeoutMs = 2000) {
    const sequence = this.#sequence;
    this.#sequence = (sequence + 1) & 0xff;
    const message = [0x1b, sequence, body.length >> 8, body.length & 0xff, 0x0e, ...body];
    const checksum = (bytes) => bytes.reduce((a, b) => a ^ b, 0);
    await this.port.write([...message, checksum(message)]);
    const head = await this.port.read(5, timeoutMs);
    if (head[0] !== 0x1b || head[1] !== sequence || head[4] !== 0x0e) throw unexpected(head);
    const rest = await this.port.read(head[2] * 256 + head[3] + 1, timeoutMs);
    if (checksum([...head, ...rest]) !== 0) throw new Error("The board's answer arrived damaged");
    if (rest[0] !== body[0] || rest[1] !== 0) throw unexpected(rest.slice(0, 4));
    return rest.slice(2, -1);
  }

  async start() {
    await this.port.restart();
    for (let i = 0; i < 6; i++) {
      this.port.clear();
      this.#sequence = 1;
      try {
        await this.#ask([0x01], 300);
        await this.#ask([0x10, 200, 100, 25, 32, 0, 0x53, 3, 0xac, 0x53, 0, 0]);
        return;
      } catch (error) { if (/disconnected/.test(error.message)) throw error; }
    }
    throw new NoBootloader();
  }

  async signature() {
    const bytes = [];
    for (let i = 0; i < 3; i++) bytes.push((await this.#ask([0x1d, 4, 4, 0, 0x30, 0, i, 0]))[3]);
    return bytes;
  }
  async erase() { /* each page is erased as it's written */ }
  #address(at) {
    const word = at >> 1;
    return this.#ask([0x06, (word >> 24) & 0xff, (word >> 16) & 0xff, (word >> 8) & 0xff, word & 0xff]);
  }
  async write(at, page) {
    await this.#address(at);
    await this.#ask([0x13, page.length >> 8, page.length & 0xff, 0xc1, 10, 0x40, 0x4c, 0x20, 0xff, 0xff, ...page]);
  }
  async read(at, length) {
    await this.#address(at);
    return (await this.#ask([0x14, length >> 8, length & 0xff, 0x20])).slice(0, length);
  }
  finish() { return this.#ask([0x11, 1, 1]); }
}

class Avr109 {
  constructor(port) { this.port = port; }

  async #ok(command, timeoutMs) {
    await this.port.write(command);
    const reply = await this.port.read(1, timeoutMs);
    if (reply[0] !== 0x0d) throw unexpected(reply);
  }

  async start() {
    this.port.clear();
    await this.port.write([0x53]); // 'S'
    let name = '';
    try { name = String.fromCharCode(...await this.port.read(7)); } catch (error) {
      if (/disconnected/.test(error.message)) throw error;
    }
    if (name !== 'CATERIN') throw new NoBootloader();
    await this.#ok([0x50]);
  }
  async signature() {
    await this.port.write([0x73]);
    return (await this.port.read(3)).reverse();
  }
  erase() { return this.#ok([0x65], 5000); }
  #address(at) { return this.#ok([0x41, at >> 9, (at >> 1) & 0xff]); }
  async write(at, page) {
    await this.#address(at);
    await this.#ok([0x42, page.length >> 8, page.length & 0xff, 0x46, ...page]);
  }
  async read(at, length) {
    await this.#address(at);
    await this.port.write([0x67, length >> 8, length & 0xff, 0x46]);
    return this.port.read(length);
  }
  async finish() {
    await this.#ok([0x4c]);
    await this.#ok([0x45]);
  }
}

class NoBootloader extends Error {
  constructor() {
    super("The board didn't answer. Check that you picked the right board and port. If it still fails, press the board's reset button just as you start.");
    this.name = 'NoBootloader';
  }
}

const PROTOCOLS = { arduino: Stk500v1, wiring: Stk500v2, avr109: Avr109 };

/**
 * Writes `image` to the board, reads it all back and starts it.
 * @param {(stage:string, done:number, total:number)=>void} progress
 */
export async function flash(port, board, image, progress = () => {}) {
  if (!image.length || image.length > board.maxBytes) throw new Error('The program is too big for this board');
  const padded = new Uint8Array(Math.ceil(image.length / board.pageSize) * board.pageSize).fill(0xff);
  padded.set(image);

  for (const [attempt, baudRate] of board.baudRates.entries()) {
    const link = new BootPort(port);
    await link.open(baudRate);
    let writing = false;
    try {
      const loader = new PROTOCOLS[board.protocol](link);
      progress('Starting the bootloader', 0, 1);
      await loader.start();
      const signature = toHex(await loader.signature());
      if (signature !== board.signature) {
        throw new Error(`This board has a different chip (${signature}) than the ${board.name}'s ${board.chip}. Nothing was written.`);
      }
      writing = true;
      await loader.erase();
      for (let at = 0; at < padded.length; at += board.pageSize) {
        progress('Writing', at, padded.length);
        await loader.write(at, padded.slice(at, at + board.pageSize));
      }
      for (let at = 0; at < padded.length; at += board.pageSize) {
        progress('Checking', at, padded.length);
        const page = await loader.read(at, board.pageSize);
        const wrong = page.findIndex((b, i) => b !== padded[at + i]);
        if (wrong >= 0) throw new Error(`What's on the board differs from the firmware at 0x${hex(at + wrong, 4)}`);
      }
      writing = false;
      await loader.finish().catch(() => {}); // it's all written and checked, and the board may restart first
      return;
    } catch (error) {
      if (error instanceof NoBootloader && attempt + 1 < board.baudRates.length) continue;
      if (writing) error.message += ". The firmware on the board is incomplete, but its bootloader isn't touched, so you can try again.";
      throw error;
    } finally {
      await link.close();
    }
  }
}
