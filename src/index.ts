import { concurrency, PartPool, partSizeFor } from './parts.js';
import { request, retry } from './transport.js';

export interface ProgressStats {
  speed: number;
  readableSpeed: string;
  loaded: number;
  totalUploaded: number;
  remainingSize: number;
  secondsLeft: number;
  fileSize: number;
}

export interface UploadOptions {
  name: string;
  file: File;
  progress?: (fraction: number, stats: ProgressStats) => void;
  complete?: (xhr: XMLHttpRequest, objectKey: string, stats: ProgressStats) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

export interface UploadConfig {
  endpoint: string;
}

function notify<T extends unknown[]>(callback: ((...args: T) => void) | undefined, ...args: T) {
  try {
    callback?.(...args);
  } catch (error) {
    globalThis.reportError(error);
  }
}

function requestId() {
  // getRandomValues also works on HTTP origins, including internal load balancers.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function field(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null ? Reflect.get(data, key) : undefined;
}

function textField(data: unknown, key: string): string {
  const value = field(data, key);
  if (typeof value !== 'string' || !value) throw new Error(`Invalid backend response: missing ${key}`);
  return value;
}

class Progress {
  #started = performance.now();
  #total = 0;

  constructor(private options: UploadOptions) {}

  stats(loaded: number): ProgressStats {
    const fileSize = this.options.file.size;
    const remainingSize = fileSize - this.#total;
    const speed = this.#total * 1000 / Math.max(1, performance.now() - this.#started);
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    const unit = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, speed)) / 10));
    return {
      loaded, fileSize, totalUploaded: this.#total, remainingSize, speed,
      readableSpeed: speed > 0 ? `${(speed / 1024 ** unit).toFixed(2)} ${units[unit]}/s` : '',
      secondsLeft: speed > 0 ? Math.round(remainingSize / speed) : -1,
    };
  }

  update(loaded: number, complete = false) {
    this.#total += loaded;
    const stats = this.stats(loaded);
    const fraction = stats.fileSize > 0 ? this.#total / stats.fileSize : Number(complete);
    notify(this.options.progress, fraction, stats);
  }
}

export class Sublimate {
  #endpoint?: string;
  #accepted = 0;
  #pool = new PartPool();
  #active = new Map<AbortController, Promise<string>>();

  setup({ endpoint }: UploadConfig): void {
    if (!endpoint.trim() || /[?#]/.test(endpoint)) throw new TypeError('Expected an upload API endpoint path');
    this.#endpoint = endpoint.trim().replace(/\/+$/, '');
  }

  count(): number {
    return this.#accepted;
  }

  async add(options: UploadOptions): Promise<string> {
    const endpoint = this.#endpoint;
    if (endpoint === undefined) throw new Error('Call setup before adding a file');
    if (!options.name.trim() || typeof options.file?.slice !== 'function') {
      throw new TypeError('Expected a name and a File');
    }
    const partSize = partSizeFor(options.file.size);
    const controller = new AbortController();
    this.#accepted++;
    const result = Promise.resolve()
      .then(() => this.#upload(endpoint, options, partSize, controller))
      .finally(() => this.#active.delete(controller));
    this.#active.set(controller, result);
    return result;
  }

  async cancel(): Promise<void> {
    const active = [...this.#active];
    for (const [controller] of active) controller.abort();
    const results = await Promise.allSettled(active.map(([, promise]) => promise));
    for (const result of results) {
      if (result.status === 'rejected' && result.reason?.name !== 'AbortError') throw result.reason;
    }
  }

  async #upload(endpoint: string, options: UploadOptions, partSize: number, controller: AbortController) {
    const { signal } = controller;
    const { file, name } = options;
    const id = requestId();
    const progress = new Progress(options);
    const warn = (message: string) => notify(options.warn, message);
    const post = (route: string, body: object, forRequest = signal) =>
      retry(() => request('POST', `${endpoint}/${route}`, JSON.stringify(body), forRequest), forRequest, warn);

    let identity: Record<string, string> = { requestId: id, name };
    let started = false;
    let completion: XMLHttpRequest;
    let objectKey: string;
    try {
      progress.update(0);
      signal.throwIfAborted();
      started = true;
      const start = await post('start', { ...identity, size: file.size, partSize });
      const session: unknown = JSON.parse(start.responseText);
      identity = { requestId: id, uploadId: textField(session, 'uploadId'), key: textField(session, 'key') };

      const sign = async (partNumbers: number[]) => {
        const xhr = await post('sign', { ...identity, partNumbers });
        const rows = field(JSON.parse(xhr.responseText), 'urls');
        if (!Array.isArray(rows) || rows.length !== partNumbers.length) throw new Error('Invalid signing response');
        return partNumbers.map(partNumber => {
          const row = rows.find(row => field(row, 'partNumber') === partNumber);
          const url = textField(row, 'url');
          const checksumSHA256 = field(row, 'checksumSHA256');
          if (checksumSHA256 !== undefined &&
              (typeof checksumSHA256 !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(checksumSHA256))) {
            throw new Error('Invalid backend response: expected base64 SHA-256 in checksumSHA256');
          }
          return { url, checksumSHA256 };
        });
      };

      const parts: {partNumber: number; etag: string}[] = [];
      const count = Math.max(1, Math.ceil(file.size / partSize));
      for (let start = 1; start <= count; start += concurrency) {
        const numbers = Array.from({ length: Math.min(concurrency, count - start + 1) }, (_, i) => start + i);
        const signedParts = await sign(numbers);
        const batch = await Promise.all(numbers.map((partNumber, i) => this.#pool.run(signal, async () => {
          const offset = (partNumber - 1) * partSize;
          const blob = file.slice(offset, offset + partSize);
          let signed = signedParts[i];
          let highWater = 0;
          const update = (loaded: number) => {
            const delta = Math.min(blob.size, loaded) - highWater;
            if (delta > 0) {
              highWater += delta;
              progress.update(delta);
            }
          };
          const xhr = await retry(async expired => {
            if (expired) [signed] = await sign([partNumber]);
            return request('PUT', signed.url, blob, signal, { progress: update, checksumSHA256: signed.checksumSHA256 });
          }, signal, warn);
          const etag = xhr.getResponseHeader('ETag');
          if (!etag) throw new Error('Missing ETag on part response. Expose ETag in the bucket CORS policy.');
          update(blob.size);
          return { partNumber, etag };
        })));
        parts.push(...batch);
      }

      // Once dispatched, completion may have committed even if its response was lost.
      signal.throwIfAborted();
      completion = await post('complete', { ...identity, parts }, new AbortController().signal);
      objectKey = textField(JSON.parse(completion.responseText), 'key');
    } catch (error) {
      controller.abort(error);
      let failure = error;
      if (started) {
        try {
          await post('abort', identity, new AbortController().signal);
        } catch (cleanupError) {
          failure = new AggregateError([error, cleanupError], 'Upload failed and backend abort could not be confirmed');
        }
      }
      notify(options.error, failure instanceof Error ? failure.message : String(failure));
      throw failure;
    }

    progress.update(0, true);
    notify(options.complete, completion, objectKey, progress.stats(0));
    return objectKey;
  }
}
