// Connects the shield through the browser's Web Serial interface.

/** A serial port as the link that Adapter expects. */
export class WebSerialLink {
  #port;
  #reader = null;
  #writer = null;
  #pump = null;
  #closing = false;
  onData = () => {};
  onClose = () => {};

  constructor(port) { this.#port = port; }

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
      this.onClose(new Error('The shield was unplugged'));
    }
  }

  write(bytes) {
    if (this.#closing) return Promise.reject(new Error('The shield is not connected'));
    return this.#writer.write(bytes);
  }

  async close() {
    if (this.#closing) return;
    this.#closing = true;
    if (this.#reader) await this.#reader.cancel().catch(() => {});
    await this.#pump;
    await this.#release();
    this.onClose(new Error('The shield was disconnected'));
  }

  async #release() {
    try { this.#writer.releaseLock(); } catch { /* already gone */ }
    await this.#port.close().catch(() => {});
  }
}

/**
 * Waits for the firmware to answer. Opening the port resets an Uno, which then spends
 * a couple of seconds in its bootloader and blinking its lights before it listens.
 */
export async function waitForShield(adapter, { totalMs = 8000, tryMs = 500 } = {}) {
  const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const end = Date.now() + totalMs;
  for (;;) {
    try {
      const version = await adapter.readProtocolVersion(tryMs);
      await pause(200); // so that answers to earlier tries aren't taken for later ones
      return version;
    } catch (error) {
      // A question that the shield only heard half of gets a bad reply, so try again then too.
      if (error.name !== 'TimeoutError' && !/^The shield (sent|reported)/.test(error.message)) throw error;
      await pause(50);
      if (Date.now() >= end) {
        throw new Error("The port opened, but nothing on it answered like a KFDshield. Check that you picked the right port. If the Arduino has no KFD-AVR firmware yet, use \"Put firmware on an Arduino\".");
      }
    }
  }
}
