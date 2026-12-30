import { h } from './dom.js';
import { connect, disconnect, onChange, state } from './state.js';
import { attempt, emulatorRunning, SCREENS } from './screens.js';
import { openFile, saveFile } from './files.js';

const nav = document.getElementById('nav');
const screen = document.getElementById('screen');
const shieldSlot = document.getElementById('shield-slot');
const fileSlot = document.getElementById('file-slot');
let current = null;
let shownFile = null;

function drawNav() {
  const groups = Array.from(new Set(SCREENS.map((s) => s.group)));
  nav.replaceChildren(...groups.map((group) => h('div', { class: 'nav-group' }, h('h2', {}, group),
    SCREENS.filter((s) => s.group === group).map((s) => h('button', {
      type: 'button', 'aria-current': s === current ? 'page' : undefined, onclick: () => go(s),
    }, s.title)))));
}

function drawScreen() {
  shownFile = state.file;
  screen.replaceChildren(...current.build().filter(Boolean));
  update();
}

function go(target) {
  if (emulatorRunning()) {
    attempt(() => { throw new Error('This page is acting as a radio. Stop that first.'); });
    return;
  }
  current = target;
  drawNav();
  drawScreen();
  screen.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

function drawShield() {
  const { shield, connecting, busy } = state;
  let text = 'Not connected';
  if (connecting) text = 'Waiting for the adapter…';
  else if (shield) text = `Firmware ${shield.info.firmware}${shield.info.model === 'Not set' ? '' : `, ${shield.info.model}`}`;
  shieldSlot.replaceChildren(h('span', { class: `dot ${shield ? 'on' : connecting ? 'wait' : ''}` }),
    h('div', {}, h('strong', {}, 'Adapter'), h('span', { role: 'status' }, text)),
    shield ? h('button', { type: 'button', class: 'plain', disabled: Boolean(busy), onclick: disconnect }, 'Disconnect')
      : h('button', { type: 'button', class: 'main', disabled: connecting || !navigator.serial, onclick: () => attempt(connect) }, 'Connect'));
}

function drawFile() {
  const { file } = state;
  fileSlot.replaceChildren(h('span', { class: `dot ${file ? (file.dirty ? 'wait' : 'on') : ''}` }),
    h('div', {}, h('strong', {}, 'Key file'), h('span', {}, file ? `${file.name}${file.dirty ? ' (not saved)' : ''}` : 'None open')),
    file ? h('button', { type: 'button', class: file.dirty ? 'main' : 'plain', disabled: !file.dirty, onclick: () => attempt(saveFile) }, 'Save')
      : h('button', { type: 'button', class: 'plain', onclick: () => attempt(openFile) }, 'Open'));
}

function update() {
  drawShield();
  drawFile();
  for (const button of screen.querySelectorAll('[data-shield]')) {
    button.disabled = !state.shield || Boolean(state.busy);
    button.title = state.shield ? '' : 'Connect the adapter first';
  }
}

onChange(() => {
  if (current.usesFile && shownFile !== state.file) drawScreen();
  else update();
});

window.addEventListener('beforeunload', (event) => {
  if ((state.file && state.file.dirty) || state.busy) {
    event.preventDefault();
    event.returnValue = '';
  }
});

go(SCREENS.find((s) => s.id === 'check'));
if (!navigator.serial) {
  document.body.prepend(h('p', { class: 'unsupported', role: 'alert' },
    "This browser can't reach a serial port. Open this file in Microsoft Edge or Google Chrome on a computer."));
}
