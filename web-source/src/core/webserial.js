// Connects the adapter through the browser's Web Serial interface.

import { Adapter } from './adapter.js';
import { KFD100, KFD_AVR } from './framing.js';

/** A serial port as the link that Adapter expects. */
export class WebSerialLink {
  #port;
  #reader = null;
  #writer = null;
  #pump = null;
  #closing = false;
  /** The first few bytes that arrive while connecting, for the log if they make no sense. */
  heard = [];
  onData = () => {};
  onClose = () => {};

  constructor(port) { this.#port = port; }

  /** The USB numbers in the KFD100's own firmware (fw/KFDtool/USB_config/descriptors.h). */
  static isKfd100(port) {
    const { usbVendorId, usbProductId } = port.getInfo();
    return usbVendorId === 0x2047 && usbProductId === 0x0a7c;
  }

  async open() {
    await this.#port.open({ baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', bufferSize: 4096 });
    this.#writer = this.#port.writable.getWriter();
    this.#pump = this.#readForever();
  }

  async #readForever() {
    let failure = null;
    // A read error such as a framing error is not the end: the port gives a new stream.
    while (this.#port.readable && !this.#closing && !failure) {
      this.#reader = this.#port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.#reader.read();
          if (done) break;
          if (this.heard && this.heard.length < 16) this.heard.push(...value);
          this.onData(value);
        }
      } catch (error) {
        if (error.name === 'NetworkError') failure = error; // unplugged
      } finally {
        this.#reader.releaseLock();
        this.#reader = null;
      }
    }
    if (!this.#closing) {
      this.#closing = true;
      await this.#release();
      this.onClose(new Error('The adapter was unplugged'));
    }
  }

  write(bytes) {
    if (this.#closing) return Promise.reject(new Error('The adapter is not connected'));
    return this.#writer.write(bytes);
  }

  async close() {
    if (this.#closing) return;
    this.#closing = true;
    if (this.#reader) await this.#reader.cancel().catch(() => {});
    await this.#pump;
    await this.#release();
    this.onClose(new Error('The adapter was disconnected'));
  }

  async #release() {
    try { this.#writer.releaseLock(); } catch { /* already gone */ }
    await this.#port.close().catch(() => {});
  }
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** @returns {Promise<boolean>} whether the firmware answered in time */
async function answers(adapter, totalMs, tryMs) {
  const end = Date.now() + totalMs;
  for (;;) {
    try {
      await adapter.readProtocolVersion(tryMs);
      await pause(200); // so that answers to earlier tries aren't taken for later ones
      return true;
    } catch (error) {
      // A question that the adapter only heard half of gets a bad reply, so try again then too.
      if (error.name !== 'TimeoutError' && !/^The adapter (sent|reported)/.test(error.message)) throw error;
      await pause(50);
      if (Date.now() >= end) return false;
    }
  }
}

/**
 * Finds out which kind of adapter is on the port, and waits for it to answer. Opening the
 * port resets an Uno, which then spends a couple of seconds in its bootloader and blinking
 * its lights before it listens. A KFD100 doesn't restart, and its USB numbers give it away.
 * Anything else is asked as KFD-AVR first, then as a KFD100 in case it's a copy of one.
 * @returns {Promise<Adapter>}
 */
export async function findAdapter(link, { isKfd100 = false, avrMs = 8000, kfd100Ms = 2000, tryMs = 500 } = {}) {
  if (!isKfd100) {
    const adapter = new Adapter(link, KFD_AVR);
    if (await answers(adapter, avrMs, tryMs)) return adapter;
  }
  const adapter = new Adapter(link, KFD100);
  if (await answers(adapter, kfd100Ms, tryMs)) return adapter;
  throw new Error(isKfd100
    ? "The KFD100 didn't answer. Unplug it, plug it back in, then try again."
    : "The port opened, but nothing on it answered like a KFDshield or a KFD100. Check that you picked the right port. If an Arduino has no KFD-AVR firmware yet, use \"Put firmware on an Arduino\".");
}
