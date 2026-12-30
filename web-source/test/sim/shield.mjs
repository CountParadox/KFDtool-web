// The real kfd-avr firmware, compiled for an Uno, running on a simulated ATmega328P.
// A simulated radio is wired to the data line and exchanges the actual line signal.
import { readFileSync } from 'node:fs';
import {
  AVRClock, AVREEPROM, AVRIOPort, AVRTimer, AVRUSART, CPU, EEPROMMemoryBackend, PinState,
  avrInstruction, clockConfig, portBConfig, portCConfig, portDConfig, timer0Config, timer1Config, usart0Config,
} from 'avr8js';

const MHZ = 16;
const BIT = (MHZ * 1e6) / 4000; // the line runs at 4 kbaud
const PIN = { SENSE_RX: 2, DATA_RX: 3, SENSE_TX: 4, DATA_TX: 5 };

function loadHex(file) {
  const flash = new Uint8Array(0x8000);
  for (const line of readFileSync(file, 'utf8').trim().split(/\r?\n/)) {
    if (line.slice(7, 9) !== '00') continue;
    const at = parseInt(line.slice(3, 7), 16);
    for (let i = 0; i < parseInt(line.slice(1, 3), 16); i++) flash[at + i] = parseInt(line.substr(9 + i * 2, 2), 16);
  }
  return new Uint16Array(flash.buffer);
}

/** The radio's side of the data line: reads and writes start bit, 8 bits MSB first, even parity. */
class LineModem {
  constructor(shield, radio) {
    this.shield = shield;
    this.radio = radio;
    this.busy = false; // the radio pulling the line low
    this.sending = 0;
    this.queue = Promise.resolve();
    radio.send = (bytes) => this.transmit(bytes);
  }

  lineChanged(low) {
    if (this.receiving || this.sending) return;
    if (low) {
      this.receiving = true;
      const bits = [];
      const sample = () => {
        bits.push(this.shield.lineLow ? 0 : 1);
        if (bits.length < 10) return this.shield.at(BIT, sample);
        return this.shield.at(BIT, () => this.waitForIdle(bits)); // the line is held low after the parity bit
      };
      this.shield.at(BIT / 2, sample);
    }
  }

  waitForIdle(bits) {
    if (this.shield.lineLow) return this.shield.at(BIT / 8, () => this.waitForIdle(bits));
    this.receiving = false;
    const byte = bits.slice(1, 9).reduce((v, bit) => v * 2 + bit, 0);
    const parity = bits.slice(1, 9).reduce((v, bit) => v ^ bit, 0);
    const signature = bits.every((b) => b === 0);
    if (bits[0] !== 0 || (!signature && bits[9] !== parity)) throw new Error(`radio: bad line signal ${bits}`);
    this.radio.receive(byte);
    return undefined;
  }

  transmit(bytes) {
    this.sending++;
    let delay = BIT * 8; // a radio takes a moment to answer
    for (const byte of bytes) {
      const data = Array.from({ length: 8 }, (_, i) => (byte >> (7 - i)) & 1);
      const bits = [0, ...data, data.reduce((a, b) => a ^ b, 0), 0, 0, 0, 0]; // held low, then released
      bits.forEach((bit, i) => this.shield.at(delay + i * BIT, () => this.pull(bit === 0)));
      delay += bits.length * BIT;
      this.shield.at(delay, () => this.pull(false));
      delay += BIT * 2;
    }
    this.shield.at(delay, () => { this.sending--; });
  }

  pull(low) { this.busy = low; this.shield.updateLine(); }
}

export class SimShield {
  /**
   * @param {import('./radio.mjs').SimRadio|null} radio
   * @param {{hexFile?:URL, speed?:number}} options `speed` limits it to so many times real time
   */
  constructor(radio, { hexFile = new URL('../../src/firmware/uno.hex', import.meta.url), speed = 20 } = {}) {
    this.program = loadHex(hexFile);
    this.eeprom = new EEPROMMemoryBackend(1024);
    this.radio = radio;
    this.speed = speed;
    this.onByte = () => {};
    this.events = [];
    this.fault = null;
    this.reset();
  }

  /** What opening the port does to an Uno. */
  reset() {
    const cpu = new CPU(this.program);
    this.cpu = cpu;
    this.events = [];
    this.portB = new AVRIOPort(cpu, portBConfig);
    this.portC = new AVRIOPort(cpu, portCConfig);
    this.portD = new AVRIOPort(cpu, portDConfig);
    this.timers = [new AVRTimer(cpu, timer0Config), new AVRTimer(cpu, timer1Config)];
    this.clock = new AVRClock(cpu, MHZ * 1e6, clockConfig);
    this.memory = new AVREEPROM(cpu, this.eeprom);
    this.usart = new AVRUSART(cpu, usart0Config, MHZ * 1e6);
    this.usart.onByteTransmit = (b) => this.onByte(b);
    this.toUno = [];
    this.nextByteAt = 0;
    this.modem = this.radio && new LineModem(this, this.radio);
    if (this.radio) this.radio.reset();
    this.lineLow = false;
    this.portD.setPin(PIN.DATA_RX, true);
    this.portD.setPin(PIN.SENSE_RX, true);
    this.portD.addListener(() => this.updateLine());
  }

  /** Bytes from the computer, at most as fast as 115200 baud delivers them. */
  write(bytes) { this.toUno.push(...bytes); }

  at(cycles, run) {
    const when = this.cpu.cycles + cycles;
    let i = this.events.length;
    while (i > 0 && this.events[i - 1].when > when) i--;
    this.events.splice(i, 0, { when, run });
  }

  // Data and sense are open collector lines with pull-ups, as on the KFDshield.
  updateLine() {
    const low = this.portD.pinState(PIN.DATA_TX) === PinState.High || Boolean(this.modem && this.modem.busy) || this.fault === 0x01;
    const senseLow = this.portD.pinState(PIN.SENSE_TX) === PinState.High || this.fault === 0x02;
    this.portD.setPin(PIN.SENSE_RX, !senseLow);
    if (low !== this.lineLow) {
      this.lineLow = low;
      this.portD.setPin(PIN.DATA_RX, !low);
      if (this.modem && !this.modem.busy) this.modem.lineChanged(low);
    }
  }

  run(cycles) {
    const { cpu } = this;
    const end = cpu.cycles + cycles;
    const perByte = (MHZ * 1e6 * 10) / 115200;
    while (cpu.cycles < end && cpu === this.cpu) {
      avrInstruction(cpu);
      cpu.tick();
      while (this.events.length && this.events[0].when <= cpu.cycles) this.events.shift().run();
      if (this.toUno.length && this.usart.rxEnable && !this.usart.rxBusy && cpu.cycles >= this.nextByteAt) {
        this.usart.writeByte(this.toUno.shift());
        this.nextByteAt = cpu.cycles + perByte;
      } else if (this.toUno.length && !this.usart.rxEnable) {
        this.toUno.shift(); // nobody listens yet, so the byte is lost
      }
    }
  }

  start() {
    this.running = true;
    this.updateLine();
    const slice = (MHZ * 1e6) / 200; // 5 ms
    let last = performance.now();
    let budget = 0;
    const loop = () => {
      if (!this.running) return;
      const now = performance.now();
      budget = Math.min(budget + (now - last) * MHZ * 1000 * this.speed, slice * 20);
      last = now;
      try {
        for (let i = 0; i < 4 && budget >= slice; i++) { this.run(slice); budget -= slice; }
      } catch (error) { this.running = false; this.error = error; console.error(error); return; }
      setImmediate(loop);
    };
    loop();
    return this;
  }

  stop() { this.running = false; }
}
