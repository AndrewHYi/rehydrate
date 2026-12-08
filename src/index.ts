export interface Receipt {
  partNumber: number;
  etag: string;
}

export interface SavedUpload {
  requestId: string;
  operationId: string;
  key: string;
  uploadId: string;
  endpoint: string;
  size: number;
  partSize: number;
  parts: Receipt[];
}

export interface UploadOptions {
  name: string;
  file: Blob;
  saved?: SavedUpload | null;
  progress?: (fraction: number) => void;
  complete?: (response: Response, key: string) => void;
  error?: (message: string) => void;
  /** Called after the server confirms a receipt. A pause must honor the abort signal. */
  onSaved?: (partNumber: number, signal: AbortSignal) => void | Promise<void>;
}

const defaultPartSize = 6 * 1024 * 1024;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const quotedETag = (value: unknown): value is string => typeof value === 'string' && /^"[\x21\x23-\x7e]+"$/.test(value);

function notify<T extends unknown[]>(callback: ((...args: T) => void) | undefined, ...args: T) {
  try { callback?.(...args); }
  catch (error) { globalThis.reportError?.(error); }
}

function validate(saved: SavedUpload) {
  if (!saved || !nonempty(saved.requestId) || !nonempty(saved.operationId) || !nonempty(saved.key) || !nonempty(saved.uploadId) ||
      !positive(saved.size) || !positive(saved.partSize) || !Array.isArray(saved.parts) ||
      saved.parts.length > Math.ceil(saved.size / saved.partSize) ||
      !saved.parts.every((p, i) => p?.partNumber === i + 1 && quotedETag(p.etag))) {
    throw new Error('Invalid saved upload');
  }
}

function requestId() {
  // getRandomValues also supports the demo's HTTP origins.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

async function post(endpoint: string, action: string, fields: object, signal?: AbortSignal) {
  const response = await fetch(endpoint + '/' + action, {
    // Fetch's default CORS mode preserves Origin on Firefox's same-origin 307
    // under a no-referrer policy. Session cookies stay on their own origin.
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...fields, implementation: 'rehydrate' }),
  });
  if (!response.ok) throw new Error(action + ' returned HTTP ' + response.status);
  return response;
}

function identity(saved: SavedUpload) {
  return { requestId: saved.operationId, key: saved.key, uploadId: saved.uploadId };
}

export default class Rehydrate {
  #endpoint?: string;
  #accepted = 0;
  #partSize = defaultPartSize;
  #active?: { controller: AbortController; result: Promise<string> };

  setup({ endpoint, partSize = defaultPartSize }: { endpoint: string; partSize?: number }) {
    if (this.#active) throw new Error('An upload is active');
    if (!nonempty(endpoint) || !positive(partSize)) throw new TypeError('Expected an endpoint and a positive part size');
    if (globalThis.location && new URL(endpoint, location.href).origin !== location.origin) {
      throw new TypeError('Expected a same-origin upload endpoint');
    }
    this.#endpoint = endpoint.replace(/\/+$/, '');
    this.#partSize = partSize;
  }

  count() { return this.#accepted; }

  #configuredEndpoint() {
    if (this.#endpoint === undefined) throw new Error('Call setup with an upload endpoint');
    return this.#endpoint;
  }

  /** Fixed-layout protocols may supply dimensions omitted from older session responses. */
  async findSaved(layout?: Pick<SavedUpload, 'size' | 'partSize'>): Promise<SavedUpload | null> {
    const endpoint = this.#configuredEndpoint();
    const saved = await (await post(endpoint, 'resume', {})).json();
    if (saved === null) return null;
    const record = { ...layout, ...saved, endpoint };
    validate(record);
    return record;
  }

  async discard(saved: SavedUpload) {
    if (this.#active) throw new Error('Cancel the active upload first');
    validate(saved);
    await post(this.#configuredEndpoint(), 'abort', identity(saved));
  }

  async add(options: UploadOptions): Promise<string> {
    const endpoint = this.#configuredEndpoint();
    if (this.#active) throw new Error('An upload is active');
    const { name, file, saved } = options;
    if (!nonempty(name) || !positive(file?.size) || typeof file.slice !== 'function') {
      throw new TypeError('Expected a name and a nonempty file');
    }
    if (saved) {
      validate(saved);
      if (saved.size !== file.size || saved.endpoint !== endpoint) throw new Error('File size or endpoint differs from the saved upload');
    }
    this.#accepted++;
    const controller = new AbortController();
    const result = Promise.resolve().then(() => this.#upload(endpoint, options, controller.signal))
      .finally(() => { this.#active = undefined; });
    this.#active = { controller, result };
    return result;
  }

  async cancel(): Promise<void> {
    const active = this.#active;
    if (!active) return;
    active.controller.abort();
    try { await active.result; }
    catch (error) { if (error !== active.controller.signal.reason) throw error; }
  }

  async #upload(endpoint: string, options: UploadOptions, signal: AbortSignal) {
    const { file, name, saved } = options;
    const partSize = saved?.partSize ?? this.#partSize;
    const parts = [...(saved?.parts ?? [])];
    const operation = saved?.operationId ?? requestId();
    let owner: object = saved ? identity(saved) : { requestId: operation, name };
    let started = Boolean(saved);
    let denied = false;
    const progress = (bytes: number) => notify(options.progress, Math.min(bytes, file.size) / file.size);
    try {
      progress(parts.length * partSize);
      signal.throwIfAborted();
      started = true;
      const { key, uploadId } = saved ?? await (await post(endpoint, 'start',
        { ...owner, size: file.size, partSize }, signal)).json();
      if (!nonempty(key) || !nonempty(uploadId)) throw new Error('Missing upload identity');
      owner = { requestId: operation, key, uploadId };
      for (let offset = parts.length * partSize; offset < file.size; offset += partSize) {
        const partNumber = parts.length + 1;
        const signed = await post(endpoint, 'sign', { ...owner, partNumbers: [partNumber] }, signal);
        const { urls } = await signed.json();
        const part = urls?.[0];
        if (!Array.isArray(urls) || urls.length !== 1 || part?.partNumber !== partNumber ||
            !nonempty(part.url) || !nonempty(part.checksumSHA256)) throw new Error('Invalid signing response');
        const blob = file.slice(offset, offset + partSize);
        const put = await fetch(part.url, { method: 'PUT', credentials: 'omit', redirect: 'error', signal, body: blob,
          headers: { 'x-amz-checksum-sha256': part.checksumSHA256 } });
        if (!put.ok) {
          denied = put.status === 403;
          throw new Error('Part ' + partNumber + ' returned HTTP ' + put.status);
        }
        const etag = put.headers.get('ETag');
        if (!quotedETag(etag)) throw new Error('Missing or invalid ETag for part ' + partNumber);
        const receipt = { partNumber, etag };
        await post(endpoint, 'checkpoint', { ...owner, ...receipt }, signal);
        parts.push(receipt);
        progress(offset + blob.size);
        await options.onSaved?.(partNumber, signal);
      }
      // A dispatched completion may already have committed. Wait for the backend's answer.
      signal.throwIfAborted();
      const response = await post(endpoint, 'complete', { ...owner, parts });
      const result = await response.clone().json();
      if (result.key !== key) throw new Error('Unexpected completion key');
      notify(options.complete, response, key);
      return key;
    } catch (cause) {
      let failure = cause;
      if (started && (signal.aborted || denied)) {
        try { await post(endpoint, 'abort', owner); }
        catch (cleanup) { failure = new AggregateError([cause, cleanup], 'Backend abort could not be confirmed'); }
      }
      notify(options.error, failure instanceof Error ? failure.message : 'Upload failed');
      throw failure;
    }
  }
}
