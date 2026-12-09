import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

export class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function requireCondition(ok, status = 400, message = 'Invalid proof request') {
  if (!ok) throw new Problem(status, message);
}

async function jsonBody(request) {
  requireCondition(request.headers['content-type']?.split(';')[0] === 'application/json', 415);
  const origin = request.headers.origin;
  requireCondition(!origin || new URL(origin).host === request.headers.host, 403);
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    requireCondition(bytes <= 24 * 1024, 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    requireCondition(value && typeof value === 'object' && !Array.isArray(value));
    return value;
  } catch { throw new Problem(400, 'Invalid JSON'); }
}

export function proofServer({ demo, task, scenarios, route, log = console.info }) {
  const operations = new Set(['config', 'start', 'sign', 'complete', 'abort', 'image', 'checkpoint', 'resume']);
  const prefix = '/' + task.toLowerCase() + '/' + demo + '/';
  const assets = new Map([['', ['index.html', 'text/html']], ['app.js', ['app.js', 'text/javascript']],
    ['style.css', ['style.css', 'text/css']], ['implementations.json', ['implementations.json', 'application/json']]]);
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Proof-Task', task);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      if (request.method === 'GET' && path === '/healthz') return response.end('ok');
      requireCondition(path.startsWith(prefix), 404, 'Unknown route');
      const relative = path.slice(prefix.length);
      let asset = assets.get(relative);
      if (request.method === 'GET' && relative.startsWith('gallery/')) {
        const file = relative.endsWith('/') ? relative + 'index.html' : relative;
        const match = /^gallery\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.(html|css|js)$/.exec(file);
        requireCondition(match, 404, 'Unknown gallery page');
        asset = [file, { html: 'text/html', css: 'text/css', js: 'text/javascript' }[match[1]]];
      }
      if (request.method === 'GET' && relative.startsWith('implementations/')) {
        const catalog = JSON.parse(await readFile(new URL('../dist/implementations.json', import.meta.url), 'utf8'));
        const names = ['sublimate', ...catalog.map(entry => entry.id)];
        requireCondition(names.some(id => relative === 'implementations/' + id + '.js'), 404, 'Unknown implementation');
        asset = [relative, 'text/javascript'];
      }
      if (request.method === 'GET' && asset) {
        const [name, type] = asset;
        if (name === 'implementations.json') response.setHeader('Access-Control-Allow-Origin', '*');
        response.setHeader('Content-Type', type + '; charset=utf-8');
        try {
          return response.end(await readFile(new URL('../dist/' + name, import.meta.url)));
        } catch (error) {
          if (error.code === 'ENOENT') throw new Problem(404, 'Asset not found');
          throw error;
        }
      }
      const [api, scenario, action, ...extra] = relative.split('/');
      requireCondition(api === 'api' && scenarios.includes(scenario) && action && !extra.length, 404);
      requireCondition(request.method === 'POST', 405);
      if (operations.has(action)) {
        const requestId = randomUUID();
        const start = performance.now();
        response.setHeader('X-Demo-Request-Id', requestId);
        response.once('finish', () => log(JSON.stringify({
          event: 'upload-api', demo, scenario, task, action, requestId,
          status: response.statusCode, elapsedMs: Math.round(performance.now() - start),
        })));
      }
      const result = await route({ scenario, action, body: await jsonBody(request), request, response });
      if (typeof result === 'string') {
        response.setHeader('Content-Type', 'text/plain');
        return response.end(result);
      }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(result));
    } catch (error) {
      const known = error instanceof Problem;
      response.statusCode = known ? error.status : 503;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ error: known ? error.message : 'Proof storage unavailable' }));
    }
  });
}

export function settings(demo, port) {
  const { S3_BUCKET: bucket, AWS_REGION: region, TASK_ID: task, RUN_ID: run } = process.env;
  requireCondition(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? '') &&
    /^[a-z]{2}-[a-z]+-[0-9]+$/.test(region ?? '') && ['A', 'B'].includes(task) &&
    /^[a-z0-9][a-z0-9-]{0,99}$/.test(run ?? ''), 500, 'Invalid deployment settings');
  return { demo, bucket, region, task, run, port: Number(process.env.PORT || port) };
}
