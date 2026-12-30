// A pretend KFDshield for the tests, joined to the simulated radio in web-source/test/sim.
// It has its own framing code, so a mistake in the page's framing can't hide here.
import { SimRadio } from '../web-source/test/sim/radio.mjs';

const ESCAPES = { 0x61: 0x62, 0x63: 0x64, 0x70: 0x71 };

export class Shield {
  constructor({ protocol = [2, 2, 0], ...radio } = {}) {
    this.protocol = protocol;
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
    const info = { 1: this.protocol, 2: [1, 8, 8], 3: [4, 1, 2, 3, 4], 4: [2], 5: [1, 0], 6: [0] };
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
