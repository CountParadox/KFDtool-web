// A pretend KFDshield for the tests, joined to the simulated radio in web-source/test/sim.
// It has its own framing code, so a mistake in the page's framing can't hide here.
import { SimRadio } from '../web-source/test/sim/radio.mjs';

const ESCAPES = { 0x61: 0x62, 0x63: 0x64, 0x70: 0x71 };

export class Shield {
  constructor({ protocol = [2, 2, 0], ...radio } = {}) {
    this.protocol = protocol;
    this.firmware = [1, 8, 8];
    this.model = 2;
    this.usb = { usbVendorId: 0x2341, usbProductId: 0x0043 };
    this.radio = new SimRadio(radio);
    this.radio.send = (bytes) => { for (const b of bytes) this.packet([0x31, 0, b]); };
    this.onData = () => {};
    this.wire = []; // every byte put on the radio's data line
    this.buffer = null;
  }

  packet(p) {
    const out = [0x61, ...p.flatMap((b) => (ESCAPES[b] ? [0x70, ESCAPES[b]] : [b])), 0x63];
    setTimeout(() => this.onData(Uint8Array.from(out)), 0);
  }

  async write(bytes) {
    for (const b of bytes) {
      if (b === 0x61) this.buffer = [];
      else if (b === 0x63) { const p = this.buffer; this.buffer = null; this.command(p); } else this.buffer.push(b);
    }
  }

  command(raw) {
    const p = [];
    for (let i = 0; i < raw.length; i++) p.push(raw[i] === 0x70 ? +Object.keys(ESCAPES).find((k) => ESCAPES[k] === raw[i + 1]) : raw[i]), i += raw[i] === 0x70 ? 1 : 0;
    const radio = (bytes) => { for (const b of bytes) { this.wire.push(b); this.radio.receive(b); } };
    const info = { 1: this.protocol, 2: this.firmware, 3: [4, 1, 2, 3, 4], 4: [this.model], 5: [1, 0], 6: [0] };
    if (p[0] === 0x11) { this.packet([0x21, p[1], ...info[p[1]]]); return; }
    if (p[0] === 0x15) { this.packet([0x25, 0]); return; }
    this.packet([p[0] + 0x10]);
    if (p[0] === 0x16) radio([0]);
    if (p[0] === 0x17) radio([p[2]]);
    if (p[0] === 0x18) {
      if (p[2] * 256 + p[3] !== p.length - 4) throw new Error('shield: wrong length');
      radio(p.slice(4));
    }
    if (p[0] === 0x19) radio([0, 0xc0]);
  }

  /** What navigator.serial.requestPort() would give the page. */
  port() {
    let controller;
    return {
      getInfo: () => this.usb,
      open: async () => {
        this.readable = new ReadableStream({ start: (c) => { controller = c; } });
        this.onData = (b) => controller.enqueue(b);
      },
      close: async () => {},
      get readable() { return this.shield.readable; },
      writable: new WritableStream({ write: (b) => this.write(b) }),
      shield: this,
    };
  }
}

/**
 * A pretend KFD100. It takes packets apart as fw/KFDtool/SerialProtocol.c does, which gives up
 * on a packet when a byte follows the fourth, and only knows one-byte commands.
 */
export class Kfd100 extends Shield {
  constructor(options = {}) {
    super({ protocol: [1, 0, 0], ...options });
    Object.assign(this, { firmware: [1, 3, 0], model: 1, usb: { usbVendorId: 0x2047, usbProductId: 0x0a7c }, started: false, escaped: false, buffer: [] });
  }

  packet(p) {
    const out = [0x61, ...p.flatMap((b) => ({ 0x61: [0x63, 0x62], 0x63: [0x63, 0x64] }[b] || [b])), 0x61];
    setTimeout(() => this.onData(Uint8Array.from(out)), 0);
  }

  async write(bytes) {
    for (const b of bytes) {
      if (this.buffer.length === 4) Object.assign(this, { buffer: [], started: false, escaped: false });
      else if (b === 0x61) {
        this.started = !this.started;
        if (this.started) { this.buffer = []; this.escaped = false; } else this.obey(this.buffer);
      } else if (!this.started) continue;
      else if (this.escaped) { if (b === 0x62) this.buffer.push(0x61); if (b === 0x64) this.buffer.push(0x63); this.escaped = false; }
      else if (b === 0x63) this.escaped = true;
      else this.buffer.push(b);
    }
  }

  obey(p) {
    if (!p.length) return;
    if (p[0] > 0x17) throw new Error(`KFD100: command ${p[0]} is unknown to it`);
    this.command(p.flatMap((b) => (ESCAPES[b] ? [0x70, ESCAPES[b]] : [b])));
  }
}

/** A board waiting in its bootloader: STK500 v1 (Uno), or AVR109 (Leonardo). */
export class BootBoard {
  constructor({ avr109 = false, productId = 0x0043 } = {}) {
    Object.assign(this, { avr109, productId });
    this.flash = new Uint8Array(32768).fill(0xff);
    this.opened = [];
    this.input = [];
    this.at = 0;
  }

  getInfo() { return { usbVendorId: 0x2341, usbProductId: this.productId }; }
  async open({ baudRate }) {
    this.opened.push(baudRate);
    this.readable = new ReadableStream({ start: (c) => { this.out = c; } });
    this.writable = new WritableStream({ write: (b) => { this.input.push(...b); while (this.avr109 ? this.caterina() : this.stk500()); } });
  }
  async setSignals() { this.input = []; }
  async close() { if (this.readable.locked || this.writable.locked) throw new Error('still in use'); }
  say(...bytes) { this.out.enqueue(Uint8Array.from(bytes)); return true; }
  store(data) { this.flash.set(data, this.at); }

  stk500() {
    const p = this.input;
    const length = { 0x55: 4, 0x64: 5 + p[1] * 256 + p[2], 0x74: 5 }[p[0]] || 2;
    if (!p.length || !(p.length >= length)) return false;
    const c = p.splice(0, length);
    if (c[length - 1] !== 0x20) throw new Error('bootloader: out of step');
    if (c[0] === 0x55) this.at = (c[1] + c[2] * 256) * 2;
    if (c[0] === 0x64) this.store(c.slice(4, -1));
    if (c[0] === 0x75) return this.say(0x14, 0x1e, 0x95, 0x0f, 0x10);
    if (c[0] === 0x74) return this.say(0x14, ...this.flash.slice(this.at, this.at + c[1] * 256 + c[2]), 0x10);
    return this.say(0x14, 0x10);
  }

  caterina() {
    const p = this.input;
    const letter = String.fromCharCode(p[0]);
    const length = { A: 3, g: 4, B: 4 + p[1] * 256 + p[2] }[letter] || 1;
    if (!p.length || !(p.length >= length)) return false;
    const c = p.splice(0, length);
    if (letter === 'S') return this.say(...Array.from('CATERIN', (x) => x.charCodeAt(0)));
    if (letter === 's') return this.say(0x87, 0x95, 0x1e);
    if (letter === 'A') this.at = (c[1] * 256 + c[2]) * 2;
    if (letter === 'B') this.store(c.slice(4));
    if (letter === 'g') return this.say(...this.flash.slice(this.at, this.at + c[1] * 256 + c[2]));
    return this.say(0x0d);
  }
}
