// esbuild records each input's contribution to this particular candidate bundle.
export function checkPackagePin(name, inputs, manifest, lock) {
  const spec = manifest.dependencies[name];
  const repo = /^(?:git\+https:\/\/github\.com\/|github:)([\w.-]+\/[\w.-]+?)(?:\.git)?#([a-f0-9]{40})$/.exec(spec);
  const path = 'node_modules/' + name;
  const included = Object.entries(inputs).some(([input, info]) => input.startsWith(path + '/') && info.bytesInOutput > 0);
  const installed = lock.packages[path];
  if (included && repo && repo[1].toLowerCase() !== 'andrewhyi/sublimate-fargate-demo' &&
      lock.packages[''].dependencies[name] === spec && installed && !installed.link) {
    const pin = 'github.com/' + repo[1] + '.git#' + repo[2];
    if (['git+https://' + pin, 'git+ssh://git@' + pin].includes(installed.resolved)) return;
  }
  throw Error(name + ' must bundle a dependency pinned to a commit in its own GitHub repository');
}
