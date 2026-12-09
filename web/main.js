import { observeUpload } from './trace.js';
import { mount } from './ui.js';

const scenarios = {
  success: { title: 'A different server signs the last part', description: 'A busy app can spread requests across two servers. Either server can give your browser permission to upload. A second server signs the link for the last part. Your browser can use that link to finish the same file.' },
  cancel: { title: 'Cancel after one part uploads', description: 'Start the demo to see what happens to a partial file. As soon as storage accepts a part, the demo automatically cancels the upload and discards the unfinished image.' },
};

export function startDemo([baseline, ...candidates]) {
  const params = new URLSearchParams(location.search);
  const scenario = Object.hasOwn(scenarios, params.get('scenario')) ? params.get('scenario') : 'success';
  const requested = params.getAll('implementation');
  const selected = requested.length === 0 ? baseline : requested.length === 1 &&
    [baseline, ...candidates].find(({ id }) => id === requested[0]);

  const baselineLink = document.querySelector('nav a[data-implementation="sublimate"]');
  baselineLink.search = new URLSearchParams({ scenario });
  if (selected !== baseline) baselineLink.removeAttribute('aria-current');
  baselineLink.after(...candidates.map(candidate => {
    const link = document.createElement('a');
    link.href = baselineLink.pathname + '?' + new URLSearchParams({ scenario, implementation: candidate.id });
    link.textContent = 'After · ' + candidate.label;
    link.dataset.implementation = candidate.id;
    if (candidate === selected) link.setAttribute('aria-current', 'page');
    return link;
  }));
  if (!selected) {
    const main = document.createElement('main');
    const heading = document.createElement('h1');
    heading.textContent = 'Unknown upload implementation';
    main.append(heading);
    document.getElementById('app').append(main);
    return;
  }
  document.title = selected.label + ' Fargate upload';
  mount({ implementation: selected, scenarios, scenario, upload: async ({ config, file, progress, ready, signed, accepted, proof, trace, saved, onSaved }) => {
    const { default: Uploader } = await selected.load();
    const restore = observeUpload(config.endpoint, trace, signed, accepted);
    try {
      const uploader = new Uploader();
      proof.implementation = selected.id;
      await uploader.setup({ endpoint: config.endpoint });
      const result = uploader.add({ name: file.name, file, progress, saved, onSaved, warn: () => trace('Retry scheduled') });
      ready(() => uploader.cancel());
      return await result.then(key => {
        proof.promiseOutcome = 'resolved';
        trace('Upload promise resolved');
        return key;
      }, error => {
        proof.promiseOutcome = 'rejected';
        trace('Upload promise rejected');
        throw error;
      });
    } finally { restore(); }
  } });
}
