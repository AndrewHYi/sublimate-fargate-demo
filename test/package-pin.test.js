import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPackagePin } from '../implementations/package-pin.mjs';

test('the bundle must contain bytes from its independently pinned GitHub package', () => {
  const base = 'git+https://github.com/example/uploader.git#';
  const pin = base + 'a'.repeat(40);
  const input = {'node_modules/uploader/dist/index.js': {bytesInOutput: 100}};
  function check(inputs, spec, resolved) {
    const deps = {uploader:spec};
    checkPackagePin('uploader', inputs, {dependencies:deps}, {packages:{'':{dependencies:deps},
      'node_modules/uploader':{resolved}}});
  }
  check(input, pin, pin);
  check(input, 'github:example/uploader#' + 'a'.repeat(40), pin);
  check(input, pin, pin.replace('https://github.com/', 'ssh://git@github.com/'));
  for (const [inputs, spec, resolved] of [
    [{}, pin, pin], [{'node_modules/uploader/index.js': {bytesInOutput:0}}, pin, pin],
    [input, base + 'main', base + 'main'], [input, pin, base + 'b'.repeat(40)],
    [input, 'file:../uploader', 'file:../uploader'],
    [input, pin.replace('example/uploader','AndrewHYi/sublimate-fargate-demo'), pin.replace('example/uploader','AndrewHYi/sublimate-fargate-demo')],
  ]) assert.throws(() => check(inputs, spec, resolved), /own GitHub repository/);
});
