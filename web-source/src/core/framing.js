// Serial framing used by the KFD-AVR firmware (fw/ino/kfd-avr/SerialProtocol.cpp):
// 0x61 starts a packet, 0x63 ends it, and 0x70 escapes those three values inside it.

const START = 0x61;
const END = 0x63;
const ESCAPE = 0x70;
const PLACEHOLDER = new Map([[START, 0x62], [END, 0x64], [ESCAPE, 0x71]]);
const ORIGINAL = new Map(Array.from(PLACEHOLDER, ([value, placeholder]) => [placeholder, value]));

export function encodeFrame(packet) {
  const out = [START];
  for (const b of packet) {
    if (PLACEHOLDER.has(b)) out.push(ESCAPE, PLACEHOLDER.get(b));
    else out.push(b);
  }
  out.push(END);
  return Uint8Array.from(out);
}

/** Turns a stream of serial bytes into packets. Bytes outside a packet are dropped. */
export class FrameDecoder {
  #packet = null;
  #escaped = false;

  reset() {
    this.#packet = null;
    this.#escaped = false;
  }

  /** @returns {Uint8Array[]} the packets that this chunk completed */
  push(chunk) {
    const done = [];
    for (const b of chunk) {
      if (b === START) {
        this.#packet = [];
        this.#escaped = false;
      } else if (this.#packet === null) {
        continue;
      } else if (b === END) {
        if (!this.#escaped) done.push(Uint8Array.from(this.#packet));
        this.reset();
      } else if (this.#escaped) {
        // A bad escape means line noise, so the whole packet is thrown away.
        if (ORIGINAL.has(b)) {
          this.#packet.push(ORIGINAL.get(b));
          this.#escaped = false;
        } else this.reset();
      } else if (b === ESCAPE) {
        this.#escaped = true;
      } else {
        this.#packet.push(b);
      }
    }
    return done;
  }
}
