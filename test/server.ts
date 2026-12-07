import { vi } from 'vitest';

type Route = 'start' | 'sign' | 'put' | 'complete' | 'abort';
type Handler = (xhr: MockXHR) => void;

interface Payload {
  requestId: string;
  name: string;
  key: string;
  size: number;
  partSize: number;
  uploadId: string;
  partNumbers: number[];
  parts: {partNumber: number; etag: string}[];
}

export class MockXHR {
  method = '';
  url = '';
  timeout = 0;
  headers = new Map<string, string>();
  payload!: Payload;
  blob!: Blob;
  status = 0;
  responseText = '';
  upload = { onprogress: undefined as ((event: {loaded: number}) => void) | undefined };
  onload!: () => void;
  onabort!: () => void;
  onerror!: () => void;
  ontimeout!: () => void;
  etag: string | null = null;
  aborted = false;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers.set(name, value);
  }

  getResponseHeader(name: string) {
    return name.toLowerCase() === 'etag' ? this.etag : null;
  }

  abort() {
    this.aborted = true;
    this.onabort();
  }

  reply(data: unknown, status = 200) {
    this.status = status;
    this.responseText = typeof data === 'string' ? data : JSON.stringify(data);
    this.onload();
  }

  progress(bytes: number) {
    this.upload.onprogress?.({ loaded: bytes });
  }
}

export function server() {
  const calls: Record<Route, MockXHR[]> = { start: [], sign: [], put: [], complete: [], abort: [] };
  const handlers: Record<Route, Handler> = {
    start: x => x.reply({ uploadId: x.payload.requestId, key: `objects/${x.payload.name}` }),
    sign: x => x.reply({
      urls: x.payload.partNumbers.map(partNumber => ({
        partNumber, url: `https://bucket.test/${x.payload.uploadId}/${partNumber}?sign=${calls.sign.length}`,
      })).reverse(),
    }),
    put: x => {
      x.progress(x.blob.size);
      x.etag = `"${new URL(x.url).pathname.split('/').at(-1)}"`;
      x.reply('');
    },
    complete: x => x.reply({ key: x.payload.key }),
    abort: x => x.reply('', 204),
  };

  class XHR extends MockXHR {
    send(body: Blob | string) {
      const route = this.method === 'PUT' ? 'put' : this.url.split('/').at(-1) as Route;
      if (typeof body === 'string') this.payload = JSON.parse(body);
      else this.blob = body;
      calls[route].push(this);
      queueMicrotask(() => { if (!this.aborted) handlers[route](this); });
    }
  }
  vi.stubGlobal('XMLHttpRequest', XHR);
  return { calls, handlers };
}

export function fileOfSize(size: number) {
  // Tap the File/Blob size and slice interfaces without allocating giant fixtures.
  const file = new File([], 'fixture');
  Object.defineProperty(file, 'size', { value: size });
  vi.spyOn(file, 'slice').mockImplementation((start = 0, end = size) => {
    const blob = new Blob();
    Object.defineProperty(blob, 'size', { value: Math.min(size, end) - start });
    return blob;
  });
  return file;
}

export const until = (check: () => void) => vi.waitFor(check, { interval: 2, timeout: 2000 });
