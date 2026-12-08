import { createHash } from 'node:crypto';

export function storage() {
  const objects = new Map();
  const uploads = new Map();
  const sent = [];
  let counter = 0;
  return { objects, uploads, sent, async send(command) {
    const type = command.constructor.name;
    const input = command.input;
    sent.push({ type, input });
    const key = input.Key;
    if (type === 'GetObjectCommand') {
      const value = objects.get(key);
      if (!value) throw Object.assign(Error(), { $metadata: { httpStatusCode: 403 } });
      return { ...value, Body: { transformToString: async () => value.body } };
    }
    if (type === 'PutObjectCommand') {
      const existing = objects.get(key);
      if (input.IfNoneMatch && existing || input.IfMatch && existing?.ETag !== input.IfMatch)
        throw Object.assign(Error(), { $metadata: { httpStatusCode: 412 } });
      const ETag = '"' + createHash('md5').update(input.Body).digest('hex') + '"';
      objects.set(key, { body: input.Body, ETag }); return { ETag };
    }
    if (type === 'CreateMultipartUploadCommand') {
      const UploadId = 'multipart-' + ++counter;
      uploads.set(UploadId, { Key: key, UploadId, Metadata: input.Metadata, ContentType: input.ContentType, Parts: [] });
      return { UploadId };
    }
    if (type === 'ListMultipartUploadsCommand') return { Uploads: [...uploads.values()].filter(o => o.Key.startsWith(input.Prefix)) };
    if (type === 'ListObjectsV2Command') return { Contents: [...objects.keys()].filter(k => k.startsWith(input.Prefix)).map(Key => ({ Key })) };
    if (type === 'HeadObjectCommand') return objects.get(key);
    const upload = uploads.get(input.UploadId);
    if (!upload || upload.Key !== key) throw Object.assign(Error(), { name: 'NoSuchUpload' });
    if (type === 'ListPartsCommand') return { Parts: upload.Parts };
    if (type === 'CompleteMultipartUploadCommand') {
      objects.set(key, { Metadata: upload.Metadata, ContentType: upload.ContentType, ContentLength: 36 * 1024 ** 2 });
      uploads.delete(input.UploadId); return {};
    }
    if (type === 'AbortMultipartUploadCommand') { uploads.delete(input.UploadId); return {}; }
    throw Error('Unexpected fake operation ' + type);
  } };
}
