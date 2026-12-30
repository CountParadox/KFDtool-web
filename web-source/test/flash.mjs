// Flashes every board's firmware. The Uno, Nano and Mega are simulated chips running the real
// bootloaders from the Arduino AVR core; the Leonardo and Micro's USB can't be simulated, so
// a stand-in written from Caterina's source answers for them.
// Usage: node test/flash.mjs PATH_TO_ARDUINO_AVR_CORE [PART/PARTS], e.g. 0/4 for a quarter of them
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { AVRTimer, AVRUSART, CPU, avrInstruction, timer0Config, timer1Config, usart0Config } from 'avr8js';
import { BOARDS, flash } from '../src/core/flasher.js';
import { parseHex } from '../src/core/intelhex.js';
import { Adapter } from '../src/core/adapter.js';
import { Rekey } from '../src/core/rekey.js';
import { waitForShield } from '../src/core/webserial.js';
import { toHex } from '../src/core/bytes.js';
import { SimRadio } from './sim/radio.mjs';
import { SimShield } from './sim/shield.mjs';

const bootloaders = `${process.argv[2]}/bootloaders`;
const firmware = (id) => readFileSync(new URL(`../src/firmware/${id}.hex`, import.meta.url), 'utf8');
const MHZ = 16;

/** Places a bootloader's .hex file, which starts high in the memory, into `flashBytes`. */
function place(flashBytes, file) {
  let base = 0;
  for (const line of readFileSync(file, 'utf8').trim().split(/\r?\n/)) {
    const b = Buffer.from(line.slice(1), 'hex');
    if (b[3] === 2) base = b.readUInt16BE(4) * 16;
    if (b[3] === 4) base = b.readUInt16BE(4) * 65536;
    if (b[3] === 0) flashBytes.set(b.subarray(4, 4 + b[0]), base + b.readUInt16BE(1));
  }
}

/** The part of a browser's SerialPort that the flasher uses. */
class Port {
  signals = { dataTerminalReady: true };
  async open({ baudRate }) {
    this.baudRate = baudRate;
    this.readable = new ReadableStream({ start: (c) => { this.out = c; } });
    this.writable = new WritableStream({ write: (bytes) => this.receive(bytes) });
  }
  async setSignals(s) { if (s.dataTerminalReady && !this.signals.dataTerminalReady) this.reset(); this.signals = s; }
  async close() { assert.ok(!this.readable.locked && !this.writable.locked); this.out = null; }
  reply(b) { if (this.out) this.out.enqueue(Uint8Array.of(b)); }
}

class Chip extends Port {
  constructor({ flashSize, sram, start, pageSize, bootBaud, file }) {
    super();
    Object.assign(this, { flashSize, sram, start, pageSize, bootBaud });
    this.program = new Uint16Array(flashSize / 2).fill(0xffff);
    this.bytes = new Uint8Array(this.program.buffer);
    place(this.bytes, `${bootloaders}/${file}`);
    this.boot = this.bytes.slice(start);
    this.running = true;
    this.reset();
    let last = performance.now();
    const loop = () => {
      if (!this.running) return;
      const now = performance.now();
      const end = this.cpu.cycles + Math.min(now - last, 20) * MHZ * 1000;
      last = now;
      while (this.cpu.cycles < end) this.step();
      setTimeout(loop, 1);
    };
    loop();
  }
  reset() {
    this.cpu = new CPU(this.program, this.sram);
    this.cpu.pc = this.start / 2;
    this.cpu.data[0x54] = 0x02; // MCUSR: the reset pin was used
    this.timers = [new AVRTimer(this.cpu, timer0Config), new AVRTimer(this.cpu, timer1Config)];
    this.usart = new AVRUSART(this.cpu, usart0Config, MHZ * 1e6);
    this.sent = []; // on their way through the USB chip, which takes about a millisecond
    this.usart.onByteTransmit = (b) => { this.sent.push([this.cpu.cycles + MHZ * 1000, b]); };
    this.queue = [];
    this.fifo = []; // the chip's receive buffer, which avr8js leaves out
    this.next = 0;
    this.buffer = new Map();
  }
  /** What Chrome does with bytes at the wrong speed. */
  noise() {
    const old = this.out;
    this.readable = new ReadableStream({ start: (c) => { this.out = c; } });
    old.error(new DOMException('Framing error', 'FramingError'));
  }
  receive(bytes) { this.queue.push(...bytes.map((b) => (this.baudRate === this.bootBaud ? b : b ^ 0x5a))); }
  step() {
    const { cpu } = this;
    if (this.program[cpu.pc] === 0x95e8) this.storeProgramMemory();
    avrInstruction(cpu);
    cpu.tick();
    while (this.sent.length && this.sent[0][0] <= cpu.cycles) {
      const [, b] = this.sent.shift();
      if (this.baudRate === this.bootBaud) this.reply(b); else if (this.out) this.noise();
    }
    if (this.queue.length && cpu.cycles >= this.next) {
      const b = this.queue.shift();
      this.next = cpu.cycles + (MHZ * 1e7) / this.bootBaud;
      if (this.usart.rxEnable) {
        if (this.fifo.length === 3) this.fifo.pop(); // two are held, and a third waits until the next one replaces it
        this.fifo.push(b);
      }
    }
    if (this.fifo.length && !(cpu.data[0xc0] & 0x80)) this.usart.writeByte(this.fifo.shift(), true);
  }
  /** SPM, which avr8js leaves out: fills the page buffer, erases a page or writes one. */
  storeProgramMemory() {
    const { data } = this.cpu;
    const z = data[30] + data[31] * 256 + (this.flashSize > 65536 ? data[0x5b] * 65536 : 0);
    const page = z - (z % this.pageSize);
    const what = data[0x57] & 0x1f;
    if ((what === 3 || what === 5) && page >= this.start) throw new Error('the bootloader was about to be overwritten');
    if (what === 1) this.buffer.set(z % this.pageSize, data[0] + data[1] * 256);
    if (what === 3) this.bytes.fill(0xff, page, page + this.pageSize);
    if (what === 5) {
      for (const [at, word] of this.buffer) this.program[(page + at) / 2] &= word;
      this.buffer.clear();
    }
    data[0x57] = 0;
  }
}

class Caterina extends Port {
  bytes = new Uint8Array(32768).fill(0x55);
  input = [];
  at = 0;
  commands = '';
  receive(bytes) {
    this.input.push(...bytes);
    for (;;) {
      const c = String.fromCharCode(this.input[0]);
      const size = this.input[1] * 256 + this.input[2];
      const need = { A: 3, g: 4, B: 4 + size }[c] || 1;
      if (!this.input.length || !(this.input.length >= need)) return;
      const p = this.input.splice(0, need);
      this.commands += c;
      const say = (...b) => b.forEach((x) => this.reply(x));
      if (c === 'S') say(...Buffer.from('CATERIN'));
      else if (c === 's') say(0x87, 0x95, 0x1e);
      else if (c === 'e') { this.bytes.fill(0xff, 0, 0x7000); say(13); }
      else if (c === 'A') { this.at = (p[1] * 256 + p[2]) * 2; say(13); }
      else if (c === 'B') { assert.equal(p[3], 0x46); assert.equal(this.at % 128, 0); this.bytes.set(p.slice(4), this.at); this.at += size; say(13); }
      else if (c === 'g') { say(...this.bytes.slice(this.at, this.at + size)); this.at += size; }
      else if ('PLE'.includes(c)) say(13);
      else say(0x3f);
    }
  }
}

const M328 = { flashSize: 32768, sram: 2048, pageSize: 128 };
const OPTIBOOT = { ...M328, start: 0x7e00, bootBaud: 115200, file: 'optiboot/optiboot_atmega328.hex' };
const OLD = { ...M328, start: 0x7800, bootBaud: 57600, file: 'atmega/ATmegaBOOT_168_atmega328.hex' };
const MEGA = { flashSize: 262144, sram: 8192 + 256, pageSize: 256, start: 0x3e000, bootBaud: 115200, file: 'stk500v2/stk500boot_v2_mega2560.hex' };
const board = (id) => BOARDS.find((b) => b.id === id);

const JOBS = {
  'uno, Optiboot': () => write('uno', new Chip(OPTIBOOT)),
  'nano, new bootloader': () => write('nano', new Chip(OPTIBOOT)),
  'nano, old bootloader at the second speed': () => write('nano', new Chip(OLD)),
  'mega, STK500v2': () => write('mega', new Chip(MEGA)),
  'leonardo, stand-in': () => write('leonardo', new Caterina()),
  'micro, stand-in': () => write('micro', new Caterina()),
  'a board that never answers': async () => {
    const dead = new Port();
    dead.receive = () => {}; dead.reset = () => {};
    await assert.rejects(flash(dead, board('uno'), new Uint8Array(128)), /didn't answer/);
    await assert.rejects(flash(dead, board('leonardo'), new Uint8Array(128)), /didn't answer/);
  },
  'the wrong chip is left alone': async () => {
    const chip = new Caterina();
    await assert.rejects(flash(chip, { ...board('leonardo'), signature: '1E950F' }, new Uint8Array(128)), /Nothing was written/);
    assert.ok(chip.bytes.every((b) => b === 0x55));
  },
  'a page that reads back wrong is reported': async () => {
    const chip = new Caterina();
    const { receive } = chip;
    chip.receive = function broken(bytes) { receive.call(this, bytes); if (this.commands.endsWith('B')) this.bytes[130] = 0; };
    await assert.rejects(flash(chip, board('leonardo'), new Uint8Array(400).fill(7)), /differs from the firmware at 0x0082.*try again/);
  },
  '.hex files': async () => {
    const text = firmware('uno');
    assert.throws(() => parseHex(text.replace(/:10(....)00../, ':10$100FF'), 32256), /damaged/);
    assert.throws(() => parseHex(text.replace(':00000001FF', ''), 32256), /cut short/);
    assert.throws(() => parseHex(text, 1000), /too big/);
    assert.throws(() => parseHex('hello', 1000), /valid/);
    for (const b of BOARDS) {
      const image = parseHex(firmware(b.id), b.maxBytes);
      assert.ok(!Buffer.from(image).includes('!!!'), 'a Mega bootloader takes this for a command');
      console.log(`      ${b.id}: ${image.length} bytes`);
    }
  },
  'the Uno firmware loads and lists a key': async () => {
    const radio = new SimRadio();
    const shield = new SimShield(radio).start();
    const link = { write: async (b) => shield.write(b) };
    shield.onByte = (b) => link.onData([b]);
    const adapter = new Adapter(link);
    await waitForShield(adapter);
    console.log(`      firmware ${(await adapter.readInfo()).firmware}`);
    const rekey = new Rekey(adapter);
    const key = crypto.getRandomValues(new Uint8Array(32));
    await rekey.loadKeys([{ useActiveKeyset: true, keysetId: 1, sln: 101, isKek: false, keyId: 7, algorithmId: 0x84, key }]);
    assert.equal(toHex(radio.keys.get('1/101').key), toHex(key));
    assert.equal((await rekey.listKeys()).length, 1);
    shield.stop();
  },
};

async function write(id, chip) {
  const image = parseHex(firmware(id), board(id).maxBytes);
  const stages = new Set();
  await flash(chip, board(id), image, (stage) => stages.add(stage));
  chip.running = false;
  assert.equal(toHex(chip.bytes.slice(0, image.length)), toHex(image));
  if (chip.boot) assert.equal(toHex(chip.bytes.slice(chip.start)), toHex(chip.boot), 'the bootloader changed');
  assert.deepEqual([...stages], ['Starting the bootloader', 'Writing', 'Checking']);
}

const [part, parts] = (process.argv[3] || '0/1').split('/').map(Number);
let failed = 0;
for (const [i, [name, job]] of Object.entries(JOBS).entries()) {
  if (i % parts !== part) continue;
  const began = Date.now();
  let timer;
  try {
    await Promise.race([job(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('took too long')), 60000); })]);
    console.log(`ok    ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)`);
  } catch (error) { failed++; console.log(`FAIL  ${name}: ${error.stack.slice(0, 900)}`); }
  clearTimeout(timer);
}
process.exit(failed ? 1 : 0);
