import init, { upload } from '../target/bindgen/ferrumist.js';
import wasm from '../target/bindgen/ferrumist_bg.wasm';

let ready;
export default class Ferrumist {
  #endpoint;
  #active;
  #accepted = 0;

  async setup({ endpoint }) {
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new TypeError('Expected a signing endpoint');
    ready ??= init({ module_or_path: wasm }).catch(error => { ready = undefined; throw error; });
    await ready;
    this.#endpoint = endpoint.replace(/\/+$/, '');
  }

  count() { return this.#accepted; }

  add({ name, file, progress }) {
    if (!this.#endpoint) throw new Error('Await setup before uploading');
    if (this.#active) throw new Error('An upload is already active');
    if (!name || !(file instanceof File) || !file.size) throw new TypeError('Expected a name and a nonempty File');
    const controller = new AbortController();
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    this.#accepted++;
    const result = upload(this.#endpoint, id, name, file, controller.signal, progress ?? (() => {}))
      .finally(() => { this.#active = undefined; });
    this.#active = { controller, result };
    return result;
  }

  async cancel() {
    const active = this.#active;
    if (!active) return;
    active.controller.abort();
    try { await active.result; }
    catch (error) { if (error?.name !== 'AbortError') throw error; }
  }
}
