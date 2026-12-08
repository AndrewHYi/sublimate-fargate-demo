import SerialFetch, { post } from '../serial-fetch/index.js';

export default class Rehydrate extends SerialFetch {
  upload(endpoint, options, signal) {
    return super.upload(endpoint, options, signal, {
      saved: options.saved,
      scope: { implementation: 'rehydrate' },
      async checkpoint(identity, receipt) {
        await post(endpoint, 'checkpoint', { ...identity, ...receipt }, signal);
        await options.onSaved?.(receipt.partNumber, signal);
      },
      // Keep the multipart upload available when a tab or its network disappears.
      abortOnError: error => signal.aborted || error.putStatus === 403,
    });
  }
}
