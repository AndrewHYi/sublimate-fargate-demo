import { PART_COUNT } from '../fixture.js';

// Only publish known protocol fields. Error bodies can contain request details.
const codes = new Set(['AccessDenied', 'AuthorizationHeaderMalformed', 'BadDigest', 'EntityTooSmall',
  'ExpiredToken', 'InternalError', 'InvalidAccessKeyId', 'InvalidDigest', 'InvalidPart', 'InvalidPartOrder',
  'InvalidRequest', 'InvalidSecurity', 'InvalidToken', 'NoSuchBucket', 'NoSuchUpload', 'OperationAborted',
  'PreconditionFailed', 'RequestExpired', 'RequestTimeTooSkewed', 'RequestTimeout', 'ServiceUnavailable',
  'SignatureDoesNotMatch', 'SlowDown', 'TokenRefreshRequired']);

export function startTrace(demo, scenario, run, rows) {
  const start = performance.now();
  return (action, { task, part, status, code, requestId } = {}) => {
    const row = { run, elapsedMs: Math.round(performance.now() - start), action };
    if (task === 'A' || task === 'B') row.task = task;
    if (Number.isInteger(part) && part >= 1 && part <= PART_COUNT) row.part = part;
    if (Number.isInteger(status) && status >= 100 && status <= 599) row.status = status;
    if (typeof requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))
      row.requestId = requestId;
    if (code) row.code = codes.has(code) ? code : 'UnrecognizedErrorCode';
    rows.push(row);
    console.info('[upload trace]', { demo, scenario, ...row });
  };
}

function storageErrorCode(text) {
  const xml = new DOMParser().parseFromString(text, 'application/xml');
  return xml.querySelector('Error > Code')?.textContent;
}

export function observeRequest(xhr, trace, action, details, { storage = false } = {}) {
  xhr.addEventListener('loadstart', () => trace(action + ' started', details));
  // Evaporate settles some promises in onreadystatechange. Capture the response first.
  xhr.addEventListener('readystatechange', () => {
    if (xhr.readyState !== 4 || !xhr.status) return;
    trace(action + ' response', { ...details, status: xhr.status,
      task: storage ? details.task : xhr.getResponseHeader('X-Proof-Task'),
      requestId: storage ? undefined : xhr.getResponseHeader('X-Demo-Request-Id'),
      code: storage && xhr.status >= 400 && ['', 'text'].includes(xhr.responseType) ? storageErrorCode(xhr.responseText) : undefined });
  }, true);
  for (const [event, label] of [['error', 'network error'], ['timeout', 'timed out'], ['abort', 'interrupted']]) {
    xhr.addEventListener(event, () => trace(action + ' ' + label, details));
  }
}

// Keep the signed URL lookup private to this upload. Only the signer and part number enter the trace.
export function observeUpload(endpoint, trace, signed, accepted) {
  const issued = new Map();
  const apiRoutes = new Map(['start', 'sign', 'complete', 'abort', 'checkpoint'].map(op => [endpoint + '/' + op, op]));
  function match(method, url) {
    const target = new URL(url, location.href);
    if (method === 'POST' && target.origin === location.origin && apiRoutes.has(target.pathname)) {
      const op = apiRoutes.get(target.pathname);
      return { op, action: 'API ' + op, details: {} };
    }
    if (method === 'PUT' && issued.has(target.href))
      return { storage: true, action: 'S3 PUT', details: issued.get(target.href) };
  }
  function recordSigned(task, urls) {
    if ((task !== 'A' && task !== 'B') || !Array.isArray(urls)) return;
    const parts = [];
    for (const entry of urls) {
      const part = entry?.partNumber;
      if (!Number.isInteger(part) || part < 1 || part > PART_COUNT || typeof entry.url !== 'string') continue;
      issued.set(entry.url, { task, part });
      parts.push(part);
      trace('Part URL issued', { task, part });
    }
    signed(task, parts);
  }
  function recordPut({ task, part }, status) {
    if (status >= 200 && status < 300) accepted({ task, partNumber: part, status });
  }

  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...args) {
    const request = match(method.toUpperCase(), url);
    if (request) {
      observeRequest(this, trace, request.action, request.details, request);
      if (request.storage) this.addEventListener('readystatechange', () => {
        if (this.readyState === XMLHttpRequest.DONE) recordPut(request.details, this.status);
      }, true);
      if (request.op === 'sign') this.addEventListener('load', () => {
        if (this.status !== 200) return;
        let body;
        try { body = this.responseType === 'json' ? this.response : JSON.parse(this.responseText); }
        catch { return; }
        recordSigned(this.getResponseHeader('X-Proof-Task'), body?.urls);
      }, { once: true });
    }
    return nativeOpen.call(this, method, url, ...args);
  };

  const nativeFetch = window.fetch;
  window.fetch = async function(input, init) {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const request = match(method.toUpperCase(), input instanceof Request ? input.url : input);
    if (!request) return nativeFetch.call(this, input, init);
    const { action, details, op, storage } = request;
    trace(action + ' started', details);
    let response;
    try { response = await nativeFetch.call(this, input, init); }
    catch (error) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
      let event = 'network error';
      if (error.name === 'TimeoutError') event = 'timed out';
      else if (signal?.aborted || error.name === 'AbortError') event = 'interrupted';
      trace(action + ' ' + event, details);
      throw error;
    }
    const task = storage ? details.task : response.headers.get('X-Proof-Task');
    let code;
    if (storage && response.status >= 400) {
      const body = await response.clone().text().catch(() => '');
      code = storageErrorCode(body);
    }
    trace(action + ' response', { ...details, task, code, status: response.status,
      requestId: storage ? undefined : response.headers.get('X-Demo-Request-Id') });
    if (op === 'sign' && response.status === 200) {
      const body = await response.clone().json().catch(() => null);
      recordSigned(task, body?.urls);
    }
    if (storage) recordPut(details, response.status);
    return response;
  };
  return () => {
    XMLHttpRequest.prototype.open = nativeOpen;
    window.fetch = nativeFetch;
  };
}
