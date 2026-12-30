// A pretend adapter and radio, for trying the page and testing it without hardware.
import { FRAMING, PacketDecoder, encodePacket } from './adapter.js';
import { MSG, INV, OPCODE, buildFrame, threeWireFrame, crc16 } from './kmm.js';
import { u16 } from './bytes.js';

export class SimulatedRadio {
  constructor({ framing = FRAMING.avr, protocol = [2, 2, 0], device = OPCODE.READY_MR, pageSize = 78 } = {}) {
    Object.assign(this, { framing, protocol, device, pageSize });
    this.onData = null;
    this.onClose = null;
    this.keys = new Map(); // "keyset/sln" -> { keysetId, sln, algorithmId, keyId, key, isKek }
    this.activeKeyset = 1;
    this.wire = []; // every byte sent to the radio
    this.pending = [];
    this.rejectWith = 0;
    this.corrupt = false;
    this.unplugged = false;
    this.decoder = new PacketDecoder(framing, (p) => this.command(p));
  }

  async write(bytes) {
    this.decoder.push(bytes);
  }

  async close() {
    this.onClose?.();
  }

  packet(bytes) {
    const data = encodePacket(bytes, this.framing);
    setTimeout(() => this.onData?.(data), 0);
  }

  radioSends(bytes) {
    if (!this.unplugged) for (const b of bytes) this.packet([0x31, 0x00, b]);
  }

  command(p) {
    const done = () => this.packet([p[0] + 0x10]);
    switch (p[0]) {
      case 0x11: {
        const items = {
          0x01: this.protocol, 0x02: [1, 8, 8], 0x03: [4, 0xde, 0xad, 0xbe, 0xef],
          0x04: [0x02], 0x05: [1, 0], 0x06: [0],
        };
        this.packet([0x21, p[1], ...items[p[1]]]);
        break;
      }
      case 0x12: done(); break;
      case 0x15: this.packet([0x25, 0x00]); break;
      case 0x16: this.pending = []; done(); break;
      case 0x17: done(); this.receive(p.subarray(2)); break;
      case 0x18: done(); this.receive(p.subarray(4)); break;
      case 0x19: this.pending = []; done(); this.receive([OPCODE.READY_REQ]); break;
      default: this.packet([0x20, 0x02]);
    }
  }

  receive(bytes) {
    this.wire.push(...bytes);
    this.pending.push(...bytes);
    while (this.pending.length) {
      const op = this.pending[0];
      if (op === OPCODE.KMM) {
        if (this.pending.length < 3) return;
        const length = (this.pending[1] << 8) | this.pending[2];
        if (this.pending.length < 3 + length) return;
        const body = this.pending.slice(3, 3 + length - 2);
        const crc = this.pending.slice(3 + length - 2, 3 + length);
        this.pending.splice(0, 3 + length);
        const [low, high] = crc16(body);
        if (crc[0] !== low || crc[1] !== high) return;
        const reply = threeWireFrame(this.message(body.slice(4)));
        if (this.corrupt) reply[reply.length - 3] ^= 0x01;
        this.radioSends(reply);
      } else {
        this.pending.shift();
        if (op === OPCODE.READY_REQ) this.radioSends([this.device]);
        if (op === OPCODE.TRANSFER_DONE) this.radioSends([OPCODE.TRANSFER_DONE]);
        if (op === OPCODE.DISCONNECT) this.radioSends([OPCODE.DISCONNECT_ACK]);
      }
    }
  }

  message(kmm) {
    const body = kmm.slice(10);
    if (kmm[0] === MSG.INVENTORY_CMD && body[0] === INV.ACTIVE_KEYSETS) {
      return buildFrame(MSG.INVENTORY_RSP, [INV.ACTIVE_KEYSETS, 0, 1, this.activeKeyset], 0);
    }
    if (kmm[0] === MSG.INVENTORY_CMD && body[0] === INV.ACTIVE_KEYS) {
      const start = (body[1] << 16) | (body[2] << 8) | body[3];
      const all = [...this.keys.values()];
      const page = all.slice(start, start + this.pageSize);
      const next = start + page.length < all.length ? start + page.length : 0;
      return buildFrame(MSG.INVENTORY_RSP, [
        INV.ACTIVE_KEYS, (next >> 16) & 0xff, (next >> 8) & 0xff, next & 0xff, ...u16(page.length),
        ...page.flatMap((k) => [k.keysetId, ...u16(k.sln), k.algorithmId, ...u16(k.keyId)]),
      ], 0);
    }
    if (kmm[0] === MSG.ZEROIZE_CMD) {
      this.keys.clear();
      return buildFrame(MSG.ZEROIZE_RSP, [], 0);
    }
    if (kmm[0] === MSG.MODIFY_KEY) {
      const [keysetId, algorithmId, keyLength, count] = body.slice(5, 9);
      const acks = [];
      for (let i = 0; i < count; i++) {
        const item = body.slice(9 + i * (5 + keyLength), 9 + (i + 1) * (5 + keyLength));
        const sln = (item[1] << 8) | item[2];
        const keyId = (item[3] << 8) | item[4];
        acks.push(algorithmId, ...u16(keyId), this.rejectWith);
        if (this.rejectWith) continue;
        const slot = `${keysetId}/${sln}`;
        if (item[0] & 0x20) this.keys.delete(slot);
        else {
          this.keys.set(slot, {
            keysetId, sln, algorithmId, keyId, key: item.slice(5), isKek: !!(item[0] & 0x80),
          });
        }
      }
      return buildFrame(MSG.REKEY_ACK, [MSG.MODIFY_KEY, count, ...acks], 0);
    }
    return buildFrame(MSG.NAK, [kmm[0], 0, 0, 0x03], 0);
  }
}
