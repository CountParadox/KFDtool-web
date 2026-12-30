// A simulated P25 radio, written from the protocol and not from the app's own code, so
// that a mistake in the app can't hide behind the same mistake here.

function crc(bytes) {
  // Reflected CRC-16/X-25 without the final inversion, sent low byte first.
  let reg = 0xffff;
  for (const b of bytes) for (let i = 0; i < 8; i++) {
    const bit = ((b >> i) & 1) ^ (reg & 1);
    reg >>= 1;
    if (bit) reg ^= 0x8408;
  }
  return [reg & 255, reg >> 8];
}

export class SimRadio {
  /** @param {{keysetIds?:number[], refuseSln?:number, silent?:boolean, badCrc?:boolean, deaf?:boolean}} options */
  constructor(options = {}) {
    this.options = options;
    this.keys = new Map(); // "keyset/sln" -> { alg, kid, key }
    this.rsis = [{ rsi: 1234567, mn: 5 }, { rsi: 10000001, mn: 9 }];
    this.kmf = 9999999 - 1;
    this.mnp = 1000;
    this.activeKeyset = 1;
    this.keks = new Map(); // kid -> recorded wrapped keys
    this.wrapped = [];
    this.messages = [];
    this.sessions = 0;
    this.send = () => {}; // set by whoever connects the radio
    this.reset();
  }

  reset() { this.state = 'idle'; this.buffer = []; }

  /** One byte from the key loader. A key signature arrives as 0x00. */
  receive(b) {
    if (this.options.silent) return;
    if (this.state === 'idle') { if (b === 0x00) this.state = 'signature'; return; }
    if (this.state === 'signature') {
      if (b === 0xc0) { this.state = 'open'; this.sessions++; this.send([this.options.kvl ? 0xd1 : 0xd0]); }
      else if (b !== 0x00) this.reset();
      return;
    }
    if (this.state === 'closing') {
      if (b === 0x92) this.send([0x90]);
      this.reset();
      return;
    }
    this.buffer.push(b);
    const [opcode, hi, lo] = this.buffer;
    if (opcode === 0xc1) { this.state = 'closing'; this.buffer = []; this.send([0xc1]); return; }
    if (opcode !== 0xc2) { this.reset(); return; }
    if (this.buffer.length < 3) return;
    const length = hi * 256 + lo;
    if (this.buffer.length < 3 + length) return;
    const body = this.buffer.slice(3, 1 + length);
    const [a, c] = crc(body);
    if (a !== this.buffer[1 + length] || c !== this.buffer[2 + length]) throw new Error('radio: bad crc from the app');
    this.buffer = [];
    this.answer(body.slice(4));
  }

  reply(id, body) {
    const kmm = [id, (body.length + 7) >> 8, (body.length + 7) & 255, 0x00, 255, 255, 255, 255, 255, 255, ...body];
    const inner = [0x00, 0xff, 0xff, 0xff, ...kmm];
    const check = crc(inner);
    if (this.options.badCrc) check[0] ^= 1;
    this.send([0xc2, (inner.length + 2) >> 8, (inner.length + 2) & 255, ...inner, ...check]);
  }

  answer(kmm) {
    this.messages.push(kmm);
    if (kmm[1] * 256 + kmm[2] !== kmm.length - 3 || kmm[3] !== 0x80) throw new Error('radio: bad message header');
    const id = kmm[0];
    const b = kmm.slice(10);
    const n24 = (at) => b[at] * 65536 + b[at + 1] * 256 + b[at + 2];
    const n16 = (at) => b[at] * 256 + b[at + 1];
    const p24 = (v) => [v >> 16, (v >> 8) & 255, v & 255];
    const p16 = (v) => [v >> 8, v & 255];
    if (this.options.refuse === id) return this.reply(0x16, [id, 0, 0, 0x01]);
    if (id === 0x0d) {
      if (b[0] === 0x02) { const ids = this.options.keysetIds || []; return this.reply(0x0e, [0x02, ...p16(ids.length), ...ids]); }
      if (b[0] === 0x0b) return this.reply(0x0e, [0x0b, ...p16(this.rsis.length), ...this.rsis.flatMap((r) => [...p24(r.rsi), ...p16(r.mn)])]);
      if (b[0] === 0xfe) return this.reply(0x0e, [0xfe, ...p16(this.mnp)]);
      if (b[0] === 0xff) return this.reply(0x0e, [0xff, ...p24(this.kmf)]);
      if (b[0] === 0xf9) {
        // Two keysets: one plain, one with an activation time of 2026-12-30 17:45:58.
        const date = [(12 << 4) | (30 >> 1), ((30 & 1) << 7) | 26, (17 << 3) | (45 >> 3), ((45 & 7) << 5) | (58 >> 1), (58 & 1) << 7];
        const name = (s) => Array.from(s, (c) => c.charCodeAt(0));
        const plain = [0x06, 1, 0, ...name('SET 01')];
        const dated = [0x26, 2, 0, ...date, ...name('SET 02')];
        return this.reply(0x0e, this.options.datedKeyset ? [0xf9, 0, 2, ...plain, ...dated] : [0xf9, 0, 1, ...plain]);
      }
      if (b[0] === 0xfd) {
        const all = Array.from(this.keys, ([where, k]) => [...where.split('/').map(Number), k]);
        const start = n24(1);
        const page = all.slice(start, start + Math.min(n16(4), this.options.pageSize || 1000));
        const next = start + page.length < all.length ? start + page.length : 0;
        return this.reply(0x0e, [0xfd, ...p24(next), ...p16(page.length), ...page.flatMap(([ks, sln, k]) => [ks, ...p16(sln), k.alg, ...p16(k.kid)])]);
      }
    }
    if (id === 0x13) {
      const [, , kekAlg, , , keyset, alg, length, count] = b;
      const statuses = [];
      for (let i = 0, at = 9; i < count; i++, at += 5 + length) {
        const sln = n16(at + 1); const kid = n16(at + 3); const key = b.slice(at + 5, at + 5 + length);
        if (key.length !== length) throw new Error('radio: short key message');
        let status = 0;
        if (sln === this.options.refuseSln) status = 0x05;
        else if (b[at] & 0x20) status = this.keys.delete(`${keyset}/${sln}`) ? 0 : 0x02;
        else if (kekAlg !== 0x80) this.wrapped.push({ kekAlg, kekId: n16(3), keyset, sln, kid, alg, key });
        else this.keys.set(`${keyset}/${sln}`, { alg, kid, key, kek: (b[at] & 0x80) !== 0 });
        statuses.push(alg, ...p16(kid), status);
      }
      return this.reply(0x1d, [0x13, count, ...statuses]);
    }
    if (id === 0x21) { this.keys.clear(); return this.reply(0x22, []); }
    if (id === 0xfd) { this.kmf = n24(0); this.mnp = n16(3); return this.reply(0xfc, [...p24(this.kmf), 0, 0, 0]); }
    if (id === 0x05) { this.activeKeyset = b[2]; return this.reply(0x06, [1, b[1], b[2]]); }
    if (id === 0x03) {
      const oldRsi = n24(1); const newRsi = n24(4);
      let status = 0;
      if (oldRsi === 0) this.rsis.push({ rsi: newRsi, mn: n16(7) });
      else {
        const at = this.rsis.findIndex((r) => r.rsi === oldRsi);
        if (at < 0) status = 0x02;
        else if (newRsi === 0) this.rsis.splice(at, 1);
        else this.rsis[at] = { rsi: newRsi, mn: n16(7) };
      }
      return this.reply(0x04, [1, ...p24(oldRsi), ...p24(newRsi), status]);
    }
    return this.reply(0x16, [id, 0, 0, 0x03]);
  }
}
