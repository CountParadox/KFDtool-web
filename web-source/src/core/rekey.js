// What the app can do with a radio (KFDtool.P25/ManualRekey/ManualRekeyApplication.cs).

import { ThreeWire } from './threewire.js';
import { partitionKeys } from './partition.js';
import { wrapKey, wrappedLength } from './keywrap.js';
import { hex } from './bytes.js';
import * as kmm from './kmm.js';

const { MESSAGE, INVENTORY } = kmm;
const KVL_MAX_BYTES = 250; // a KVL 4000 can't cope with gaps inside a message
const KEKS_ON_ACTIVE_KEYSET = 0xff; // same as a KVL3000+
const DEFAULT_KEYSET = 1; // same as a KVL3000+
const MAX_KEYS_PER_REPLY = 78; // TIA-102.AACD-A 3.9.2.11
const ERASE_ALGORITHM = 0x81; // same as a KVL3000+
const ERASED_KEY = new Uint8Array(8).fill(0xff);
const AES256 = 0x84;

export class Rekey {
  /**
   * @param {import('./adapter.js').Adapter} adapter
   * @param {{log?:(text:string)=>void, warn?:(text:string)=>void, progress?:(done:number,total:number)=>void}} [on]
   */
  constructor(adapter, { log = () => {}, warn = () => {}, progress = () => {}, timeoutMs } = {}) {
    this.adapter = adapter;
    this.wire = new ThreeWire(adapter, log, timeoutMs);
    this.warn = warn;
    this.progress = progress;
  }

  /** Runs `work` in a session, and always tries to close the session afterwards. */
  async #session(work) {
    await this.adapter.prepare();
    const device = await this.wire.begin();
    let result;
    try {
      result = await work(device);
    } catch (error) {
      await this.wire.end().catch(() => {}); // the first error is the one that matters
      throw error;
    }
    try {
      await this.wire.end();
    } catch (error) {
      this.warn(`The radio did what was asked, but didn't close the session properly: ${error.message}`);
    }
    return result;
  }

  async #ask(message, id, type) {
    const reply = kmm.parseKmm(await this.wire.transfer(message));
    if (reply.id === MESSAGE.NEGATIVE_ACK) {
      throw new Error(`The radio refused: ${kmm.statusText(reply.status)}`);
    }
    if (reply.id !== id || (type !== undefined && reply.type !== type)) {
      throw new Error(`The radio sent an unexpected message (0x${hex(reply.id)})`);
    }
    return reply;
  }

  #inventory(type) {
    return this.#ask(kmm.inventoryCommand(type), MESSAGE.INVENTORY_RESPONSE, type);
  }

  async #activeKeyset() {
    const { ids } = await this.#inventory(INVENTORY.ACTIVE_KEYSET_IDS);
    return ids.length ? ids[0] : DEFAULT_KEYSET;
  }

  /** Sends groups of keys that belong in one message each. */
  async #modifyKeys(groups, activeKeyset, toMessage) {
    const total = groups.reduce((sum, group) => sum + group.length, 0);
    let done = 0;
    this.progress(done, total);
    try {
      for (const group of groups) {
        const [first] = group;
        let { keysetId } = first;
        if (first.useActiveKeyset) keysetId = first.isKek ? KEKS_ON_ACTIVE_KEYSET : activeKeyset;
        const reply = await this.#ask(await toMessage(group, keysetId), MESSAGE.REKEY_ACK);
        const bad = reply.keys.find((k) => k.status !== 0);
        if (bad) {
          const what = first.erase ? "The radio didn't erase the key"
            : `The radio didn't accept key ID 0x${hex(bad.keyId, 4)}, algorithm 0x${hex(bad.algorithmId)}`;
          throw new Error(`${what}. ${kmm.statusText(bad.status)}`);
        }
        done += group.length;
        this.progress(done, total);
      }
    } catch (error) {
      if (total > 1) error.message += ` (${done} of ${total} keys were confirmed before this)`;
      throw error;
    }
    return total;
  }

  /**
   * @param {{useActiveKeyset:boolean,keysetId:number,sln:number,isKek:boolean,keyId:number,algorithmId:number,key:Uint8Array}[]} keys
   * @param {{algorithmId:number,keyId:number,key:Uint8Array}|null} kek encrypts the keys on their way to the radio
   */
  async loadKeys(keys, kek = null) {
    if (kek && kek.algorithmId !== AES256) {
      throw new Error('Only an AES-256 KEK can encrypt a keyload');
    }
    // Everything that can go wrong on this side does so before the radio is touched.
    const prepared = [];
    for (const key of keys) {
      prepared.push({ ...key, wire: kek ? await wrapKey(key.key, kek.key) : key.key });
    }
    const lengthOnWire = kek ? (key) => wrappedLength(key.length) : undefined;
    partitionKeys(prepared, undefined, lengthOnWire);

    return this.#session(async (device) => {
      const activeKeyset = device === 'radio' ? await this.#activeKeyset() : DEFAULT_KEYSET;
      const groups = partitionKeys(prepared, device === 'kvl' ? KVL_MAX_BYTES : undefined, lengthOnWire);
      return this.#modifyKeys(groups, activeKeyset, (group, keysetId) => kmm.modifyKeyCommand({
        keysetId, algorithmId: group[0].algorithmId, kek,
        keys: group.map((k) => ({ sln: k.sln, keyId: k.keyId, key: k.wire, isKek: k.isKek, erase: false })),
      }));
    });
  }

  /** @param {{useActiveKeyset:boolean,keysetId:number,sln:number,isKek:boolean}[]} keys */
  async eraseKeys(keys) {
    const items = keys.map((k) => ({ ...k, algorithmId: ERASE_ALGORITHM, key: ERASED_KEY, erase: true }));
    return this.#session(async () => {
      const activeKeyset = await this.#activeKeyset();
      return this.#modifyKeys(partitionKeys(items), activeKeyset, (group, keysetId) => kmm.modifyKeyCommand({
        keysetId, algorithmId: ERASE_ALGORITHM,
        keys: group.map((k) => ({ sln: k.sln, keyId: 0xffff, key: ERASED_KEY, isKek: k.isKek, erase: true })),
      }));
    });
  }

  eraseAllKeys() {
    return this.#session(async () => {
      await this.#ask(kmm.zeroizeCommand(), MESSAGE.ZEROIZE_RESPONSE);
    });
  }

  /** Lists the keys in the radio. It returns numbers only: radios never give keys back. */
  listKeys() {
    return this.#session(async () => {
      const keys = [];
      const seen = new Set();
      let marker = 0;
      do {
        seen.add(marker);
        const reply = await this.#ask(kmm.listActiveKeysCommand(marker, MAX_KEYS_PER_REPLY),
          MESSAGE.INVENTORY_RESPONSE, INVENTORY.ACTIVE_KEYS);
        keys.push(...reply.keys);
        marker = reply.marker;
        if (marker !== 0 && seen.has(marker)) throw new Error('The radio keeps sending the same part of its key list');
      } while (marker !== 0);
      return keys.sort((a, b) => a.keysetId - b.keysetId || a.sln - b.sln);
    });
  }

  listKeysets() {
    return this.#session(async () =>
      (await this.#inventory(INVENTORY.KEYSET_TAGGING)).keysets.sort((a, b) => a.keysetId - b.keysetId));
  }

  activateKeyset(superseded, activated) {
    return this.#session(async () => {
      const { changes } = await this.#ask(kmm.changeoverCommand(superseded, activated), MESSAGE.CHANGEOVER_RESPONSE);
      if (!changes.length) throw new Error("The radio answered, but didn't report a keyset change");
      return changes[changes.length - 1];
    });
  }

  listRsis() {
    return this.#session(async () => (await this.#inventory(INVENTORY.RSI_ITEMS)).items
      .sort((a, b) => a.rsi - b.rsi || a.messageNumber - b.messageNumber));
  }

  changeRsi(oldRsi, newRsi, messageNumber) {
    return this.#session(async () => {
      const reply = await this.#ask(kmm.changeRsiCommand(oldRsi, newRsi, messageNumber), MESSAGE.CHANGE_RSI_RESPONSE);
      if (reply.status !== 0) throw new Error(`The radio refused: ${kmm.statusText(reply.status)}`);
    });
  }

  // The Windows app reads these two in separate sessions, and so does this.
  readKmfRsi() {
    return this.#session(async () => (await this.#inventory(INVENTORY.KMF_RSI)).kmfRsi);
  }

  readMnp() {
    return this.#session(async () => (await this.#inventory(INVENTORY.MNP)).mnp);
  }

  loadKmfConfig(kmfRsi, mnp) {
    return this.#session(async () => {
      const reply = await this.#ask(kmm.loadConfigCommand(kmfRsi, mnp), MESSAGE.LOAD_CONFIG_RESPONSE);
      if (reply.status !== 0) throw new Error(`The radio refused: ${kmm.statusText(reply.status)}`);
      return { rsi: reply.rsi, messageNumber: reply.messageNumber };
    });
  }

  /** Opens and closes a session, to see that the radio answers. */
  detect() {
    return this.#session(async (device) => device);
  }
}
