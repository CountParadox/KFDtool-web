// Putting the KFD-AVR firmware on an Arduino. The .hex files are compiled from
// fw/ino/kfd-avr by .github/workflows/build-web.yml.

import { BOARDS, flash, touch1200 } from '../core/flasher.js';
import { parseHex } from '../core/intelhex.js';
import { ask, field, h } from './dom.js';
import { WebSerialLink } from '../core/webserial.js';
import { changed, disconnect, log, state } from './state.js';
import uno from '../firmware/uno.hex';
import nano from '../firmware/nano.hex';
import mega from '../firmware/mega.hex';
import leonardo from '../firmware/leonardo.hex';
import micro from '../firmware/micro.hex';

const INCLUDED = { uno, nano, mega, leonardo, micro };
const IN_BOOTLOADER = [0x0036, 0x0037]; // USB product IDs of a Leonardo or Micro that's ready to be written

async function pickPort() {
  try { return await navigator.serial.requestPort(); } catch (error) {
    if (error.name === 'NotFoundError') return null; // the picker was closed
    throw error;
  }
}

/** @returns {Promise<boolean>} false if it was called off */
async function writeFirmware(board, image, progress) {
  let port = await pickPort();
  if (!port) return false;
  if (WebSerialLink.isKfd100(port)) throw new Error('That port is a KFD100, not an Arduino. Nothing was written.');
  if (board.protocol === 'avr109' && !IN_BOOTLOADER.includes(port.getInfo().usbProductId)) {
    progress('Restarting the board', 0, 1);
    await touch1200(port);
    const go = await ask({
      title: 'Pick the port again',
      body: h('p', {}, `The ${board.name} restarted and now shows up as a new port, for about 8 seconds. If you miss it, press the board's reset button twice quickly.`),
      buttons: [['Cancel', null, 'plain'], ['Pick the port', true, 'main']],
    });
    port = go && await pickPort();
    if (!port) return false;
  }
  await flash(port, board, image, progress);
  return true;
}

export function firmwareScreen(outcome) {
  const out = outcome();
  const board = h('select', {}, BOARDS.map((b) => h('option', { value: b.id }, b.name)));
  const file = h('input', { type: 'file', accept: '.hex' });
  const fileField = field('File', file, 'A program compiled for the board above, without a bootloader. The page only checks that it fits.');
  const source = h('select', { onchange: () => { fileField.hidden = source.value !== 'own'; } },
    h('option', { value: 'included' }, `KFD-AVR ${__FIRMWARE_VERSION__}`), h('option', { value: 'own' }, 'My own .hex file'));
  fileField.hidden = true;

  const start = async () => {
    if (state.busy || state.connecting) { out.bad('Wait for the current job to finish'); return; }
    const target = BOARDS.find((b) => b.id === board.value);
    const own = source.value === 'own';
    let image;
    try {
      if (own && !file.files.length) throw new Error('Choose a .hex file');
      image = parseHex(own ? await file.files[0].text() : INCLUDED[target.id], target.maxBytes);
    } catch (error) { out.bad(error); return; }
    const go = await ask({
      title: `Replace what's on the ${target.name}?`,
      body: [h('p', {}, 'This overwrites the program on the board. Unplug the radio first, and keep the board plugged in until it finishes.')],
      buttons: [['Cancel', null, 'plain'], ['Pick the port', true, 'main']],
    });
    if (!go) return;
    state.busy = 'Writing the firmware';
    changed();
    button.disabled = true;
    log(`Writing ${own ? 'a chosen .hex file' : `KFD-AVR ${__FIRMWARE_VERSION__}`} to an ${target.name}`);
    let stage = '';
    try {
      if (state.shield) await disconnect();
      const done = await writeFirmware(target, image, (name, at, total) => {
        if (name !== stage) { stage = name; log(name); }
        out.busy(total > 1 ? `${name}: ${Math.round((at / total) * 100)}%` : `${name}…`);
      });
      if (done) {
        log('Firmware written and checked');
        out.good(own ? 'Your file is on the board, and it reads back correctly.'
          : 'The firmware is on the board, and it reads back correctly. Press Connect to use it.');
      } else out.clear();
    } catch (error) {
      log(`Writing the firmware failed. ${error.message}`);
      out.bad(/Failed to open/.test(error.message)
        ? "Couldn't open that port. Close anything else that may be using it, such as the Windows KFDtool or the Arduino IDE, then try again." : error);
    } finally {
      state.busy = '';
      button.disabled = !navigator.serial;
      changed();
    }
  };
  const button = h('button', { type: 'button', class: 'main', disabled: !navigator.serial, onclick: start }, 'Write firmware');
  return [h('h2', {}, 'Put firmware on an Arduino'),
    h('p', { class: 'lead' }, 'Turns an Arduino into a key loader, or updates one. Pick the Arduino that your adapter is built on. This is new, and has only been tested on simulated boards.'),
    field('Board', board), field('Firmware', source), fileField,
    h('div', { class: 'actions' }, button), out.element];
}
