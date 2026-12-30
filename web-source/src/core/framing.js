// Serial framing. Both kinds of adapter wrap the same commands, each in its own way:
// KFD-AVR  (fw/ino/kfd-avr/SerialProtocol.cpp): 0x61 starts a packet and 0x63 ends it.
// KFD100   (KfdToolSerialProtocol.cs): 0x61 both starts and ends a packet.
// A value with a meaning of its own is sent as the escape byte and a placeholder.

const framing = (end, escape, placeholders) => ({
  start: 0x61, end, escape,
  placeholder: new Map(placeholders),
  original: new Map(placeholders.map(([value, placeholder]) => [placeholder, value])),
});

export const KFD_AVR = framing(0x63, 0x70, [[0x61, 0x62], [0x63, 0x64], [0x70, 0x71]]);
export const KFD100 = framing(0x61, 0x63, [[0x61, 0x62], [0x63, 0x64]]);

export function encodeFrame(packet, { start, end, escape, placeholder } = KFD_AVR) {
  const out = [start];
  for (const b of packet) {
    if (placeholder.has(b)) out.push(escape, placeholder.get(b));
    else out.push(b);
  }
  out.push(end);
  return Uint8Array.from(out);
}

/** Turns a stream of serial bytes into packets. Bytes outside a packet are dropped. */
export class FrameDecoder {
  #framing;
  #packet = null;
  #escaped = false;

  constructor(framing = KFD_AVR) { this.#framing = framing; }

  reset() {
    this.#packet = null;
    this.#escaped = false;
  }

  /** @returns {Uint8Array[]} the packets that this chunk completed */
  push(chunk) {
    const { start, end, escape, original } = this.#framing;
    const done = [];
    for (const b of chunk) {
      // Where one value does both, it ends a packet only if there is something in it.
      if (b === end && this.#packet && (start !== end || this.#packet.length || this.#escaped)) {
        if (!this.#escaped) done.push(Uint8Array.from(this.#packet));
        this.reset();
      } else if (b === start) {
        this.#packet = [];
        this.#escaped = false;
      } else if (this.#packet === null) {
        continue;
      } else if (this.#escaped) {
        // A bad escape means line noise, so the whole packet is thrown away.
        if (original.has(b)) {
          this.#packet.push(original.get(b));
          this.#escaped = false;
        } else this.reset();
      } else if (b === escape) {
        this.#escaped = true;
      } else {
        this.#packet.push(b);
      }
    }
    return done;
  }
}
