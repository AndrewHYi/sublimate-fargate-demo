import { createHash } from 'node:crypto';
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, ListMultipartUploadsCommand, UploadPartCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { fixturePart, FILE_SIZE, MIME_TYPE, NAME, PART_COUNT, PART_SIZE } from '../fixture.js';
import { Problem, requireCondition } from './http.js';

const checksums = Array.from({ length: PART_COUNT }, (_, i) =>
  createHash('sha256').update(fixturePart(i + 1)).digest('base64'));
const disposition = 'inline; filename="' + NAME + '"';
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(value);
const validPart = n => Number.isInteger(n) && n >= 1 && n <= PART_COUNT;

const validETag = tag => typeof tag === 'string' && /^"[\x21\x23-\x7e]{1,256}"$/.test(tag);

function savedUpload(state) {
  if (!state?.parts || !['active', 'completing'].includes(state.status)) return null;
  return { requestId: state.requestId, operationId: state.operationId, key: state.key, uploadId: state.uploadId,
    endpoint: '/a/sublimate/api/' + state.scenario, size: FILE_SIZE, partSize: PART_SIZE, parts: state.parts };
}

export function uploadRoutes({ s3, config, sessions, presign = getSignedUrl }) {
  const { bucket, task } = config;
  // Only A receives lifecycle mutations. Serialize a retry and cancellation for the same session.
  const pending = new Map();
  async function serial(secret, work) {
    const next = (pending.get(secret) ?? Promise.resolve()).then(work, work);
    pending.set(secret, next);
    try { return await next; }
    finally { if (pending.get(secret) === next) pending.delete(secret); }
  }
  async function active(key) {
    const uploads = [];
    let markers = {};
    for (;;) {
      const page = await s3.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key, ...markers }));
      for (const entry of page.Uploads ?? []) if (entry.Key === key) uploads.push(entry.UploadId);
      if (!page.IsTruncated) return uploads;
      markers = { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker };
    }
  }
  async function discard(key, id) {
    try { await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: id })); }
    catch (error) { if (error.name !== 'NoSuchUpload') throw error; }
  }
  async function completed(key, operationId) {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }));
    if (!page.Contents?.some(o => o.Key === key)) return false;
    const object = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    requireCondition(object.Metadata?.requestid === operationId && object.ContentLength === FILE_SIZE, 409,
      'Object belongs to another upload');
    return true;
  }
  async function handle(session, action, body, response) {
    const state = session.value;
    const key = state.key;
    const base = { Bucket: bucket, Key: key };
    if (action === 'image') {
      requireCondition(body.key === key, 403, 'Object does not belong to this session');
      requireCondition(state.status === 'complete', 409, 'Upload has not completed');
      const object = await s3.send(new HeadObjectCommand(base));
      requireCondition(object.ContentLength === FILE_SIZE && object.ContentType === MIME_TYPE &&
        object.Metadata?.requestid === state.operationId, 409, 'Object does not match the completed image');
      const expiresIn = Math.min(900, Math.floor((state.expires - Date.now()) / 1000));
      requireCondition(expiresIn > 0, 403, 'Expired proof session');
      const command = new GetObjectCommand({ ...base, ResponseContentType: MIME_TYPE,
        ResponseContentDisposition: disposition, ResponseCacheControl: 'no-store' });
      return { url: await presign(s3, command, { expiresIn }) };
    }
    requireCondition(validId(body.requestId));
    if (state.operationId) requireCondition(state.operationId === body.requestId, 409, 'Session already claimed');
    if (action === 'start') {
      requireCondition(body.name === NAME && body.size === FILE_SIZE && body.partSize === PART_SIZE);
      requireCondition(!['aborted', 'aborting'].includes(state.status), 409, 'Upload aborted');
      if (!state.uploadId) {
        state.operationId = body.requestId;
        state.status = 'starting';
        await sessions.save(session);
        // A lost CreateMultipartUpload response is recoverable because this run owns exactly this key.
        const [found, ...duplicates] = await active(key);
        for (const id of duplicates) await discard(key, id);
        const id = found ?? (await s3.send(new CreateMultipartUploadCommand({
          ...base, ChecksumAlgorithm: 'SHA256', ContentType: MIME_TYPE,
          ContentDisposition: disposition, CacheControl: 'no-store',
          Metadata: { requestid: body.requestId },
        }))).UploadId;
        requireCondition(typeof id === 'string' && id.length > 0, 503);
        state.uploadId = id;
        state.status = 'active';
        await sessions.save(session);
      }
      return { key, uploadId: state.uploadId };
    }
    if (action === 'abort' && !Object.hasOwn(body, 'uploadId') && !Object.hasOwn(body, 'key')) {
      requireCondition(body.name === NAME);
    } else {
      requireCondition(typeof body.uploadId === 'string' && state.uploadId === body.uploadId && body.key === key,
        403, 'Upload does not belong to this session');
    }
    if (action === 'checkpoint') {
      requireCondition(state.parts && state.status === 'active', 409);
      const { partNumber, etag } = body;
      requireCondition(validPart(partNumber) && validETag(etag));
      const previous = state.parts[partNumber - 1];
      if (previous) requireCondition(previous.etag === etag, 409, 'Conflicting part receipt');
      else {
        requireCondition(partNumber === state.parts.length + 1, 409, 'Missing earlier receipt');
        state.parts.push({ partNumber, etag });
        await sessions.save(session);
      }
      return {};
    }
    if (action === 'sign') {
      requireCondition(state.status === 'active', 409);
      const ns = body.partNumbers;
      requireCondition(Array.isArray(ns) && ns.length > 0 && ns.length <= 5 &&
        ns.every(validPart) && new Set(ns).size === ns.length);
      // The six-part proof uses batches 1–5 and 6. Each response comes from one task.
      const target = ns.includes(PART_COUNT) ? 'B' : 'A';
      if (task !== target) {
        response.statusCode = 307;
        response.setHeader('Location', '/' + target.toLowerCase() + '/sublimate/api/' + state.scenario + '/sign');
        return {};
      }
      const urls = await Promise.all(ns.map(async partNumber => {
        const checksumSHA256 = checksums[partNumber - 1];
        const command = new UploadPartCommand({
          ...base, UploadId: state.uploadId, PartNumber: partNumber, ChecksumSHA256: checksumSHA256,
        });
        const url = await presign(s3, command, {
          expiresIn: 120, unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
        });
        return { partNumber, url, checksumSHA256 };
      }));
      return { urls };
    }
    if (action === 'abort') {
      requireCondition(state.status !== 'complete', 409, 'Upload already completed');
      if (state.status === 'aborted') return {};
      if (state.status === 'completing') requireCondition(!await completed(key, body.requestId), 409, 'Upload already completed');
      state.operationId = body.requestId;
      state.status = 'aborting';
      await sessions.save(session);
      const outstanding = new Set(await active(key));
      if (state.uploadId) outstanding.add(state.uploadId);
      for (const id of outstanding) await discard(key, id);
      requireCondition((await active(key)).length === 0, 503, 'Abort still pending');
      state.status = 'aborted';
      await sessions.save(session);
      return {};
    }
    requireCondition(action === 'complete', 404);
    requireCondition(['active', 'completing', 'complete'].includes(state.status), 409);
    requireCondition(Array.isArray(body.parts) && body.parts.length === PART_COUNT);
    const parts = body.parts.map((entry, index) => {
      requireCondition(entry && typeof entry === 'object');
      const { partNumber, etag } = entry;
      requireCondition(partNumber === index + 1 && validETag(etag));
      if (state.parts) requireCondition(state.parts[index]?.etag === etag, 409, 'Part receipt mismatch');
      return { PartNumber: partNumber, ETag: etag, ChecksumSHA256: checksums[index] };
    });
    const manifest = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    requireCondition(!state.manifest || state.manifest === manifest, 409, 'Different completion manifest');
    if (state.status === 'complete') return { key };
    // Reconcile completion after S3 commits but its response (or our receipt) is lost.
    const recovered = state.status === 'completing' && await completed(key, body.requestId);
    state.manifest = manifest;
    state.status = 'completing';
    await sessions.save(session);
    if (!recovered) await s3.send(new CompleteMultipartUploadCommand({
      ...base, UploadId: state.uploadId, MultipartUpload: { Parts: parts }, IfNoneMatch: '*',
    }));
    state.status = 'complete';
    await sessions.save(session);
    return { key };
  }
  return async ({ action, scenario, body, request, response }) => {
    requireCondition(action === 'sign' || task === 'A', 403);
    const checkpointed = body.implementation === 'rehydrate';
    const scope = checkpointed ? '_rehydrate_' + scenario : '';
    // Reopening the demo must never replace an active upload with a fresh cookie.
    if (checkpointed && (action === 'resume' || action === 'config')) {
      const token = sessions.token(request, scope, true);
      const resumable = token && await serial(token, async () => {
        let session;
        try { session = await sessions.read(token, scenario); }
        catch (error) {
          if (error instanceof Problem && error.status === 403) return null;
          throw error;
        }
        const state = session.value;
        if (state.parts && (state.status === 'starting' || state.status === 'aborting')) {
          requireCondition(action === 'resume', 409, 'Check the current upload before starting another');
          // Finish the original operation with its original ID before the cookie can be replaced.
          const original = { requestId: state.operationId, name: NAME };
          if (state.status === 'starting') await handle(session, 'start', { ...original, size: FILE_SIZE, partSize: PART_SIZE });
          else await handle(session, 'abort', original);
        }
        return savedUpload(state);
      });
      if (action === 'resume') return resumable;
      requireCondition(!resumable, 409, 'Resume or discard the current upload first');
    }
    if (action === 'config') {
      const issued = await sessions.issue(scenario, response, checkpointed ? { parts: [] } : {}, scope);
      return { ...issued, endpoint: '/a/sublimate/api/' + scenario };
    }
    requireCondition(['start', 'sign', 'complete', 'abort', 'image', 'checkpoint'].includes(action), 404);
    if (action === 'checkpoint') requireCondition(checkpointed, 400);
    const token = sessions.token(request, scope);
    const run = async () => handle(await sessions.read(token, scenario), action, body, response);
    return action === 'sign' || action === 'image' ? run() : serial(token, run);
  };
}
