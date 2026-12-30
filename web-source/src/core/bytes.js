// Small helpers for bytes and hex text.

export const hex = (value, width = 2) => value.toString(16).toUpperCase().padStart(width, '0');

export const toHex = (bytes, separator = '') => Array.from(bytes, (b) => hex(b)).join(separator);

/** Reads hex text. Spaces, dashes and colons between bytes are allowed. */
export function fromHex(text) {
  const clean = text.replace(/[\s:-]/g, '');
  if (!/^([0-9a-fA-F]{2})*$/.test(clean)) {
    throw new Error('Key must be hex digits (0-9, A-F), two for each byte');
  }
  return Uint8Array.from(clean.match(/../g) || [], (pair) => parseInt(pair, 16));
}

export const concat = (...parts) => Uint8Array.from(parts.flatMap((part) => Array.from(part)));

export const u16 = (value) => [(value >> 8) & 0xff, value & 0xff];
export const u24 = (value) => [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
export const readU16 = (bytes, at) => (bytes[at] << 8) | bytes[at + 1];
export const readU24 = (bytes, at) => (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];

export function requireRange(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be from ${min} to ${max}`);
  }
  return value;
}
