// Reads the Intel HEX files that the Arduino tools make.

/** @returns {Uint8Array} the program from address 0, with any gaps filled with 0xff */
export function parseHex(text, maxBytes) {
  const parts = [];
  let base = 0;
  let size = 0;
  let ended = false;
  for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    if (ended || !/^:([0-9a-f]{2}){5,}$/i.test(line)) throw new Error("This isn't a valid .hex file");
    const bytes = Uint8Array.from(line.slice(1).match(/../g), (pair) => parseInt(pair, 16));
    if (bytes.length !== bytes[0] + 5 || bytes.reduce((sum, b) => (sum + b) & 0xff, 0) !== 0) {
      throw new Error('The .hex file is damaged');
    }
    const data = bytes.slice(4, -1);
    const type = bytes[3];
    if (type === 0) {
      const at = base + bytes[1] * 256 + bytes[2];
      parts.push([at, data]);
      size = Math.max(size, at + data.length);
    } else if (type === 1) ended = true;
    else if (type === 2) base = (data[0] * 256 + data[1]) * 16;
    else if (type === 4) base = (data[0] * 256 + data[1]) * 65536;
    else if (type !== 3 && type !== 5) throw new Error("This isn't a valid .hex file");
  }
  if (!ended || !size) throw new Error('The .hex file is empty or cut short');
  if (size > maxBytes) {
    throw new Error("That program is too big for this board, or it includes a bootloader. Use the .hex file without the bootloader.");
  }
  const image = new Uint8Array(size).fill(0xff);
  for (const [at, data] of parts) image.set(data, at);
  if (!parts.some(([at]) => at === 0)) throw new Error("That .hex file doesn't start at the beginning of the chip's memory");
  return image;
}
