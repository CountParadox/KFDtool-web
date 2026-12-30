// What the page knows right now. Nothing here is stored anywhere: closing the page forgets it.

import { CancelledError } from '../core/adapter.js';
import { Rekey } from '../core/rekey.js';
import { hex, toHex } from '../core/bytes.js';
import { WebSerialLink, findAdapter } from '../core/webserial.js';

const listeners = new Set();
export const onChange = (listener) => listeners.add(listener);
export const changed = () => listeners.forEach((listener) => listener());

export const state = {
  shield: null, // { link, adapter, info }
  connecting: false,
  busy: '', // what the adapter is doing
  file: null, // { lock, contents, handle, name, dirty }
};

/* ---- log ---- */

const MAX_LOG = 3000;
export const logLines = [];
const logListeners = new Set();
export const onLog = (listener) => { logListeners.add(listener); return () => logListeners.delete(listener); };

export function log(text) {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  logLines.push(`${time}.${String(now.getMilliseconds()).padStart(3, '0')}  ${text}`);
  if (logLines.length > MAX_LOG) logLines.splice(0, logLines.length - MAX_LOG);
  logListeners.forEach((listener) => listener());
}

/* ---- adapter ---- */

export async function connect() {
  let port;
  try {
    port = await navigator.serial.requestPort();
  } catch (error) {
    if (error.name === 'NotFoundError') return; // the picker was closed
    throw error;
  }
  state.connecting = true;
  changed();
  const link = new WebSerialLink(port);
  const { usbVendorId, usbProductId } = port.getInfo();
  log(`Connecting to ${usbVendorId === undefined ? 'a port with no USB numbers' : `USB ${[usbVendorId, usbProductId].map((n) => hex(n, 4)).join(':')}`} in ${navigator.userAgent}`);
  try {
    try {
      await link.open();
    } catch (error) {
      log(`Couldn't open the port: ${error.message}`);
      throw new Error("Couldn't open that port. Close anything else that may be using it, such as the Windows KFDtool or the Arduino IDE's serial monitor, then try again.");
    }
    let adapter;
    try { adapter = await findAdapter(link, { isKfd100: WebSerialLink.isKfd100(port) }); } catch (error) {
      log(`${error.message} It sent ${link.heard.length ? toHex(link.heard.slice(0, 16), ' ') : 'nothing'}.`);
      throw error;
    }
    link.heard = null;
    // KFD-AVR speaks version 2. The KFD100 speaks version 1, which has the same commands but fewer of them.
    if (adapter.protocol[0] !== 2 && !(adapter.isKfd100 && adapter.protocol[0] === 1)) {
      throw new Error(`This adapter speaks protocol ${adapter.protocol.join('.')}, which this page doesn't know.`);
    }
    await adapter.prepare();
    const info = await adapter.readInfo();
    log(`Connected${adapter.isKfd100 ? ' to a KFD100' : ''}: protocol ${info.protocol}, firmware ${info.firmware}, model ${info.model}`);
    const closed = link.onClose;
    link.onClose = (error) => {
      closed(error);
      log(error.message);
      state.shield = null;
      changed();
    };
    state.shield = { link, adapter, info };
  } catch (error) {
    await link.close();
    throw error;
  } finally {
    state.connecting = false;
    changed();
  }
}

export const disconnect = () => state.shield && state.shield.link.close();

/**
 * Runs one job on the adapter; only one can run at a time.
 * @param {(rekey:Rekey, adapter:Adapter)=>Promise<any>} job
 */
export async function withShield(what, job, { progress } = {}) {
  if (!state.shield) throw new Error('Connect the adapter first');
  if (state.busy) throw new Error('Wait for the current job to finish');
  state.busy = what;
  changed();
  const warnings = [];
  const { adapter } = state.shield;
  log(`${what}…`);
  try {
    const value = await job(new Rekey(adapter, { log, warn: (text) => { log(text); warnings.push(text); }, progress }), adapter);
    log(`${what}: done`);
    return { value, warnings };
  } catch (error) {
    if (!(error instanceof CancelledError)) log(`${what}: failed. ${error.message}`);
    throw error;
  } finally {
    state.busy = '';
    changed();
  }
}
