import Evaporate from 'evaporate-patched';
import { PART_SIZE } from '../../fixture.js';

export default class EvaporatePatched {
  async setup({ endpoint }) {
    this.uploader = await Evaporate.create({
      multipartEndpoint: endpoint,
      partSize: PART_SIZE,
      maxConcurrentParts: 2,
      progressIntervalMS: 100,
      logging: false,
    });
  }

  add(options) {
    return this.uploader.add(options);
  }

  cancel() {
    return this.uploader.cancel();
  }
}
