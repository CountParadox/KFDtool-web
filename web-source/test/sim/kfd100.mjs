// The original KFD100: its own firmware sources, compiled to WebAssembly by build-kfd100.sh,
// with this file as the chip around them. A simulated radio is wired to the data line.
import { readFileSync } from 'node:fs';
import { LineModem } from './line.mjs';

const CLOCK = 24e6;
const IDLE = CLOCK / 20000; // how long one round of the main loop with nothing to do takes here
const pin = (port, bit) => port * 256 + bit;
const DATA_TX = pin(1, 4); const DATA_RX = pin(1, 8); const SENSE_TX = pin(2, 16); const SENSE_RX = pin(2, 32);
const PAUSE = Symbol('nothing to do');

export class SimKfd100 {
  constructor(radio, { wasmFile = process.env.KFD100_WASM || new URL('kfd100.wasm', import.meta.url), speed = 20 } = {}) {
    this.module = new WebAssembly.Module(readFileSync(wasmFile));
    this.radio = radio;
    this.speed = speed;
    this.onByte = () => {};
    this.fault = null;
    this.replug();
  }

  /** Opening the port does nothing to a KFD100. */
  reset() {}

  replug() {
    this.now = 0;
    this.pins = new Map();
    this.events = [];
    this.fromHost = [];
    this.timerStart = 0;
    this.edge = false;
    this.edgeEnabled = false;
    this.inInterrupt = false;
    this.quiet = 0;
    this.end = 0;
    this.modem = this.radio && new LineModem(this, this.radio, CLOCK);
    if (this.radio) this.radio.reset();
    this.lineLow = false;
    this.chip = new WebAssembly.Instance(this.module, { chip: this.#imports() }).exports;
    // Information memory, as the maker's setup leaves it: model 1, revision 1.1, a serial number.
    const memory = new Uint8Array(this.chip.memory.buffer);
    memory.set([0x10, 1, 1, 1, 0x11], 0x1900);
    memory.set([0x20, ...Buffer.from('123456'), 0x22], 0x1880);
    this.stackTop = this.chip.__stack_pointer.value;
  }

  #imports() {
    const bytes = (at, size) => new Uint8Array(this.chip.memory.buffer, at, size);
    const send = (at, size) => { for (const b of bytes(at, size)) this.onByte(b); this.advance(1000); return 0; };
    return {
      delay: (cycles) => this.advance(cycles),
      wait: () => this.advance(100),
      pin_read: (port, bit) => { this.advance(20); return this.level(pin(port, bit)) ? 1 : 0; },
      pin_write: (port, bits, level) => {
        for (let bit = 1; bit < 256; bit *= 2) if (bits & bit) this.pins.set(pin(port, bit), level === 2 ? !this.pins.get(pin(port, bit)) : level === 1);
        this.updateLine();
      },
      pin_interrupt: (port, bits, what) => {
        if (pin(port, bits) !== DATA_RX) throw new Error('KFD100: unexpected interrupt pin');
        if (what === 2) this.edge = false; else this.edgeEnabled = what === 1;
      },
      receive: (into, size) => {
        if (this.fromHost.length) {
          this.quiet = 0;
          bytes(into, 1)[0] = this.fromHost.shift();
          this.advance(100);
          return 1;
        }
        if (this.now >= this.end && this.quiet++ > 1) throw PAUSE; // eslint-disable-line no-throw-literal
        this.advance(IDLE);
        return 0;
      },
      send,
      send_later: send,
    };
  }

  level(which) {
    if (which === DATA_RX) return !this.lineLow;
    if (which === SENSE_RX) return !(this.pins.get(SENSE_TX) || this.fault === 0x02);
    return false;
  }

  updateLine() {
    const low = Boolean(this.pins.get(DATA_TX)) || Boolean(this.modem && this.modem.busy) || this.fault === 0x01;
    if (low === this.lineLow) return;
    this.lineLow = low;
    if (low) this.edge = true;
    if (this.modem && !this.modem.busy) this.modem.lineChanged(low);
  }

  at(cycles, run) {
    const when = this.now + cycles;
    let i = this.events.length;
    while (i > 0 && this.events[i - 1].when > when) i--;
    this.events.splice(i, 0, { when, run });
  }

  /** Lets time pass: line signals change, and interrupts run unless one is running already. */
  advance(cycles) {
    const end = this.now + cycles;
    for (;;) {
      if (this.chip.timer_cleared()) this.timerStart = this.now;
      if (!this.inInterrupt && this.edge && this.edgeEnabled) { this.edge = false; this.interrupt(this.chip.pin_interrupt); continue; }
      const period = this.inInterrupt ? 0 : this.chip.timer_period();
      const tick = period ? this.timerStart + period : Infinity;
      const event = this.events.length ? this.events[0].when : Infinity;
      if (Math.min(tick, event) > end) break;
      if (event <= tick) { this.now = Math.max(this.now, event); this.events.shift().run(); } else {
        this.now = Math.max(this.now, tick);
        this.timerStart = tick; // counts on from zero
        this.interrupt(this.chip.timer_interrupt);
      }
    }
    this.now = Math.max(this.now, end);
  }

  interrupt(routine) {
    this.inInterrupt = true;
    try { routine(); } finally { this.inInterrupt = false; }
  }

  /** Bytes from the computer. */
  write(bytes) { this.fromHost.push(...bytes); }

  run(cycles) {
    this.end = this.now + cycles;
    this.quiet = 0;
    try { this.chip.run(); } catch (error) {
      if (error !== PAUSE) throw error;
      this.chip.__stack_pointer.value = this.stackTop;
    }
  }

  start() {
    this.running = true;
    this.updateLine();
    const slice = CLOCK / 200; // 5 ms
    let last = performance.now();
    let budget = 0;
    const loop = () => {
      if (!this.running) return;
      const now = performance.now();
      budget = Math.min(budget + ((now - last) / 1000) * CLOCK * this.speed, slice * 20);
      last = now;
      try {
        for (let i = 0; i < 4 && budget >= slice; i++) { const from = this.now; this.run(slice); budget -= this.now - from; }
      } catch (error) { this.running = false; this.error = error; console.error(error); return; }
      setImmediate(loop);
    };
    loop();
    return this;
  }

  stop() { this.running = false; }
}
