import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sublimate } from '../src/index.js';
import { partSizeFor } from '../src/parts.js';
import { fileOfSize, server, until } from './server.js';

const part = 6 * 1024 ** 2;

describe('Sublimate', () => {
  let api: ReturnType<typeof server>;
  let client: Sublimate;
  beforeEach(() => {
    api = server();
    client = new Sublimate();
    client.setup({ endpoint: '/api/' });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('requires setup and validates options before accepting a file', async () => {
    client = new Sublimate();
    const file = fileOfSize(1);
    await expect(client.add({ name: 'a', file })).rejects.toThrow('setup');
    for (const endpoint of [' ', '/api?x', '/api#x']) {
      expect(() => client.setup({ endpoint })).toThrow(TypeError);
    }
    client.setup({ endpoint: '/' });
    await expect(client.add({ name: '', file })).rejects.toThrow(TypeError);
    await expect(client.add({ name: 'a', file: null as unknown as File })).rejects.toThrow(TypeError);
    await expect(client.add({ name: 'a', file: {} as File })).rejects.toThrow(TypeError);
    await expect(client.add({ name: 'a', file: fileOfSize(-1) })).rejects.toThrow(RangeError);
    expect(client.count()).toBe(0);
    await client.add({ name: 'a', file });
    expect(api.calls.start[0].url).toBe('/start');
  });

  it('uses six MiB by default, grows at 10,000 parts, and enforces S3 maximums', () => {
    expect(partSizeFor(0)).toBe(part);
    expect(partSizeFor(part * 10_000)).toBe(part);
    expect(partSizeFor(part * 10_000 + 1)).toBe(part + 1);
    const max = 5 * 1024 ** 3;
    expect(partSizeFor(max * 10_000)).toBe(max);
    for (const size of [max * 10_000 + 1, -1, 1.5, NaN]) expect(() => partSizeFor(size)).toThrow();
  });

  it.each([0, 1, part - 1, part, part + 1])('uploads all %i bytes including an empty final part', async size => {
    const file = fileOfSize(size);
    const progress = vi.fn();
    const complete = vi.fn();
    const key = await client.add({ name: 'résumé.csv', file, progress, complete });
    expect(key).toBe('objects/résumé.csv');
    expect(client.count()).toBe(1);
    const { requestId } = api.calls.start[0].payload;
    expect(requestId).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(api.calls.start[0].payload).toEqual({ requestId, name: 'résumé.csv', size, partSize: part });
    expect(api.calls.start[0].headers.get('Content-Type')).toBe('application/json');
    expect(api.calls.put.map(x => x.blob.size)).toEqual(size <= part ? [size] : [part, 1]);
    expect(progress.mock.calls[0]).toEqual([0, {
      speed: 0, readableSpeed: '', loaded: 0, totalUploaded: 0,
      remainingSize: size, secondsLeft: -1, fileSize: size,
    }]);
    expect(progress.mock.lastCall).toMatchObject([1, { totalUploaded: size, remainingSize: 0, loaded: 0 }]);
    expect(complete).toHaveBeenCalledOnce();
    const [xhr, objectKey, stats] = complete.mock.calls[0];
    expect(xhr).toBe(api.calls.complete[0]);
    expect(JSON.parse(xhr.responseText)).toEqual({ key });
    expect(objectKey).toBe(key);
    expect(stats).toMatchObject({ loaded: 0, totalUploaded: size, fileSize: size, remainingSize: 0 });
    if (size) {
      expect(stats.speed).toBeGreaterThan(0);
      expect(stats.readableSpeed).toMatch(/\/s$/);
      expect(stats.secondsLeft).toBe(0);
    }
  });

  it('orders completion by part number despite reversed signing rows and out-of-order PUTs', async () => {
    const put = api.handlers.put;
    api.handlers.put = () => {};
    const upload = client.add({ name: 'big', file: fileOfSize(part * 5 + 1) });
    await until(() => expect(api.calls.put).toHaveLength(5));
    for (const x of [...api.calls.put].reverse()) put(x);
    await until(() => expect(api.calls.put).toHaveLength(6));
    put(api.calls.put[5]);
    await upload;
    expect(api.calls.sign.map(x => x.payload.partNumbers)).toEqual([[1, 2, 3, 4, 5], [6]]);
    expect(api.calls.complete[0].payload.parts).toEqual(
      [1, 2, 3, 4, 5, 6].map(partNumber => ({ partNumber, etag: `"${partNumber}"` })),
    );
  });

  it('bounds sliced bytes and PUTs across two files, including the handoff of a released slot', async () => {
    const put = api.handlers.put;
    api.handlers.put = () => {};
    const a = fileOfSize(part * 5);
    const b = fileOfSize(part * 5);
    const uploads = Promise.all([client.add({ name: 'a', file: a }), client.add({ name: 'b', file: b })]);
    await until(() => expect(api.calls.put).toHaveLength(5));
    expect(a.slice).toHaveBeenCalledTimes(5);
    expect(b.slice).toHaveBeenCalledTimes(0);
    put(api.calls.put[0]);
    await until(() => expect(api.calls.put).toHaveLength(6));
    expect(b.slice).toHaveBeenCalledTimes(1);
    for (const xhr of api.calls.put.slice(1)) put(xhr);
    await until(() => expect(api.calls.put).toHaveLength(10));
    api.calls.put.slice(6).forEach(put);
    await expect(uploads).resolves.toEqual(['objects/a', 'objects/b']);
    expect(client.count()).toBe(2);
    expect(new Set(api.calls.start.map(x => x.payload.requestId)).size).toBe(2);
  });

  it('snapshots the endpoint for each accepted file', async () => {
    const a = client.add({ name: 'a', file: fileOfSize(7) });
    client.setup({ endpoint: ' /other/// ' });
    const b = client.add({ name: 'b', file: fileOfSize(7) });
    await Promise.all([a, b]);
    expect(api.calls.complete.map(x => x.url)).toEqual(['/api/complete', '/other/complete']);
  });

  it('retries transient failures without counting retransmitted bytes', async () => {
    const put = api.handlers.put;
    api.handlers.put = x => {
      x.progress(4);
      if (api.calls.put.length === 1) x.reply('', 503);
      else { x.progress(2); put(x); }
    };
    const progress = vi.fn();
    const warn = vi.fn();
    await client.add({ name: 'a', file: fileOfSize(10), progress, warn });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('503'));
    expect(api.calls.sign).toHaveLength(1);
    expect(api.calls.put).toHaveLength(2);
    expect(progress.mock.calls.map(([fraction, stats]) => [fraction, stats.loaded])).toEqual([
      [0, 0], [0.4, 4], [1, 6], [1, 0],
    ]);
  });

  it.each([
    [400, '<Code>ExpiredToken</Code>'],
    [403, '<Code>RequestExpired</Code>'],
    [403, '<Code>AccessDenied</Code><Message>Request has expired</Message>'],
  ])('refreshes an expired part URL (%i, %s)', async (status, xml) => {
    const put = api.handlers.put;
    api.handlers.put = x => api.calls.put.length === 1 ? x.reply(xml, status) : put(x);
    await client.add({ name: 'a', file: fileOfSize(6) });
    expect(api.calls.sign.map(x => x.payload.partNumbers)).toEqual([[1], [1]]);
    expect(api.calls.put[1].url).not.toBe(api.calls.put[0].url);
  });

  it.each([true, false])('takes each checksum from its signed descriptor, including on refresh (%s)', async keepChecksum => {
    const initial = 'A'.repeat(43) + '=';
    const replacement = 'B'.repeat(42) + 'A=';
    const refreshedChecksum = keepChecksum ? replacement : undefined;
    api.handlers.sign = x => {
      const refreshed = api.calls.sign.length > 1;
      const checksum = refreshed ? refreshedChecksum : initial;
      x.reply({ urls: x.payload.partNumbers.map(partNumber => ({
        partNumber,
        url: `https://bucket.test/${refreshed ? 'new' : 'old'}/${partNumber}`,
        checksumSHA256: partNumber === 1 ? checksum : undefined,
      })).reverse() });
    };
    const put = api.handlers.put;
    let attempts = 0;
    api.handlers.put = x => {
      if (x.url.endsWith('/1')) {
        attempts++;
        if (attempts === 1) return x.reply('', 503);
        if (attempts === 2) return x.reply('<Code>RequestExpired</Code>', 403);
      }
      put(x);
    };
    await client.add({ name: 'a', file: fileOfSize(part + 1) });
    const header = 'x-amz-checksum-sha256';
    expect(api.calls.put.filter(x => x.url.endsWith('/1')).map(x => [x.url, x.headers.get(header)])).toEqual([
      ['https://bucket.test/old/1', initial],
      ['https://bucket.test/old/1', initial],
      ['https://bucket.test/new/1', keepChecksum ? replacement : undefined],
    ]);
    expect(api.calls.put.find(x => x.url.endsWith('/2'))?.headers.has(header)).toBe(false);
    expect([...api.calls.start, ...api.calls.sign, ...api.calls.complete].every(x => !x.headers.has(header))).toBe(true);
  });

  it.each([
    [403, '<Code>AccessDenied</Code><Message>Access Denied</Message>'],
    [403, '<Code>SignatureDoesNotMatch</Code>'],
    [404, ''],
    [302, ''],
    [101, ''],
  ])('aborts on permanent HTTP %i', async (status, xml) => {
    api.handlers.put = x => x.reply(xml, status);
    const error = vi.fn();
    const warn = vi.fn();
    await expect(client.add({ name: 'a', file: fileOfSize(1), error, warn })).rejects.toThrow(`HTTP ${status}`);
    expect(api.calls.sign).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(`PUT failed with HTTP ${status}`);
    expect(api.calls.abort[0].payload).toEqual({
      requestId: api.calls.start[0].payload.requestId,
      uploadId: api.calls.start[0].payload.requestId, key: 'objects/a',
    });
    expect(api.calls.complete).toHaveLength(0);
  });

  it('rejects missing or unexposed ETags and stops sibling PUTs', async () => {
    api.handlers.put = x => { if (x.url.includes('/1?')) x.reply(''); };
    await expect(client.add({ name: 'a', file: fileOfSize(part + 1) })).rejects.toThrow('Expose ETag');
    expect(api.calls.abort).toHaveLength(1);
    expect(api.calls.put[1].aborted).toBe(true);
  });

  it('replays a lost completion response with the identical manifest and fires complete once', async () => {
    const complete = vi.fn();
    const committed = new Set<string>();
    api.handlers.complete = x => {
      committed.add(x.payload.requestId);
      if (api.calls.complete.length === 1) x.onerror();
      else x.reply({ key: 'canonical-key' });
    };
    await expect(client.add({ name: 'a', file: fileOfSize(1), complete })).resolves.toBe('canonical-key');
    expect(committed.size).toBe(1);
    expect(api.calls.complete).toHaveLength(2);
    expect(api.calls.complete[1].payload).toEqual(api.calls.complete[0].payload);
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0][0]).toBe(api.calls.complete[1]);
    expect(api.calls.abort).toHaveLength(0);
  });

  it('retries timeouts, rate limiting and HTTP 408 with a stable start identity', async () => {
    const start = api.handlers.start;
    api.handlers.start = x => {
      if (api.calls.start.length === 1) x.ontimeout();
      else if (api.calls.start.length === 2) x.reply('', 429);
      else start(x);
    };
    const sign = api.handlers.sign;
    api.handlers.sign = x => api.calls.sign.length === 1 ? x.reply('', 408) : sign(x);
    await client.add({ name: 'a', file: fileOfSize(1) });
    expect(api.calls.start).toHaveLength(3);
    expect(new Set(api.calls.start.map(x => x.payload.requestId)).size).toBe(1);
    expect(api.calls.sign).toHaveLength(2);
  });

  it('aborts by request ID when all start responses are lost', async () => {
    api.handlers.start = x => x.onerror();
    const warn = vi.fn();
    await expect(client.add({ name: 'a', file: fileOfSize(1), warn })).rejects.toThrow('network error');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(api.calls.start).toHaveLength(3);
    expect(api.calls.abort[0].payload).toEqual({ requestId: api.calls.start[0].payload.requestId, name: 'a' });
  });

  it.each([
    ['start', null, 'uploadId'],
    ['start', { uploadId: 'id', key: '' }, 'key'],
    ['sign', null, 'signing response'],
    ['sign', { urls: [] }, 'signing response'],
    ['sign', { urls: [0] }, 'url'],
    ['sign', { urls: [{ partNumber: 1, url: 1 }] }, 'url'],
    ['sign', { urls: [{ partNumber: 1, url: 'https://bucket.test/1', checksumSHA256: null }] }, 'checksumSHA256'],
    ['sign', { urls: [{ partNumber: 1, url: 'https://bucket.test/1', checksumSHA256: 'invalid' }] }, 'checksumSHA256'],
    ['complete', '{', 'JSON'],
  ] as const)('rejects malformed %s responses (%j)', async (route, body, error) => {
    api.handlers[route] = x => x.reply(body);
    await expect(client.add({ name: 'a', file: fileOfSize(1) })).rejects.toThrow(error);
    expect(api.calls.abort).toHaveLength(1);
  });

  it('reports observer exceptions without losing a committed upload', async () => {
    const report = vi.fn();
    vi.stubGlobal('reportError', report);
    const thrown = new Error('observer failure');
    const complete = () => { throw thrown; };
    await expect(client.add({ name: 'a', file: fileOfSize(1), complete })).resolves.toBe('objects/a');
    expect(report).toHaveBeenCalledWith(thrown);
    expect(api.calls.abort).toHaveLength(0);
  });
});
