// The radio's end of the three-wire line, shared by the simulated adapters.

/** Reads and writes start bit, 8 bits MSB first, even parity. */
export class LineModem {
  constructor(adapter, radio, clock) {
    this.adapter = adapter;
    this.bit = clock / 4000; // the line runs at 4 kbaud
    this.radio = radio;
    this.busy = false; // the radio pulling the line low
    this.sending = 0;
    this.freeAt = 0;
    radio.send = (bytes) => this.transmit(bytes);
  }

  lineChanged(low) {
    if (this.receiving || this.sending) return;
    if (low) {
      this.receiving = true;
      const bits = [];
      const sample = () => {
        bits.push(this.adapter.lineLow ? 0 : 1);
        if (bits.length < 10) return this.adapter.at(this.bit, sample);
        return this.adapter.at(this.bit, () => this.waitForIdle(bits)); // the line is held low after the parity bit
      };
      this.adapter.at(this.bit / 2, sample);
    }
  }

  waitForIdle(bits) {
    if (this.adapter.lineLow) return this.adapter.at(this.bit / 8, () => this.waitForIdle(bits));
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
    // A radio takes a moment to answer, and finishes what it was sending first.
    let delay = Math.max(this.bit * 8, this.freeAt - this.adapter.now);
    for (const byte of bytes) {
      const data = Array.from({ length: 8 }, (_, i) => (byte >> (7 - i)) & 1);
      const bits = [0, ...data, data.reduce((a, b) => a ^ b, 0), 0, 0, 0, 0]; // held low, then released
      bits.forEach((bit, i) => this.adapter.at(delay + i * this.bit, () => this.pull(bit === 0)));
      delay += bits.length * this.bit;
      this.adapter.at(delay, () => this.pull(false));
      delay += this.bit * 2;
    }
    this.freeAt = this.adapter.now + delay;
    this.adapter.at(delay - this.bit * 2, () => { this.sending--; }); // it listens again at once
  }

  pull(low) { this.busy = low; this.adapter.updateLine(); }
}
