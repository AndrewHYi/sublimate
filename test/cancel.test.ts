import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sublimate } from '../src/index.js';
import { fileOfSize, server, until } from './server.js';

describe('cancellation', () => {
  let api: ReturnType<typeof server>;
  let client: Sublimate;
  const part = 6 * 1024 ** 2;
  beforeEach(() => {
    api = server();
    client = new Sublimate();
    client.setup({ endpoint: '/api' });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('cancels before start and continues accepting later files', async () => {
    const error = vi.fn();
    const first = client.add({ name: 'a', file: fileOfSize(1), error });
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.all([client.cancel(), client.cancel(), rejected]);
    expect(api.calls.start).toHaveLength(0);
    expect(api.calls.abort).toHaveLength(0);
    expect(error).toHaveBeenCalledOnce();
    await expect(client.add({ name: 'b', file: fileOfSize(1) })).resolves.toBe('objects/b');
    await client.cancel();
    expect(client.count()).toBe(2);
  });

  it.each(['start', 'sign', 'put'] as const)('waits for backend cleanup after cancelling %s', async route => {
    api.handlers[route] = () => {};
    api.handlers.abort = () => {};
    const complete = vi.fn();
    const upload = client.add({ name: 'a', file: fileOfSize(1), complete });
    const rejected = expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => expect(api.calls[route]).toHaveLength(1));
    const done = vi.fn();
    const cancellation = client.cancel().then(done);
    await until(() => expect(api.calls.abort).toHaveLength(1));
    expect(api.calls[route][0].aborted).toBe(true);
    expect(done).not.toHaveBeenCalled();
    const abort = api.calls.abort[0];
    const { requestId } = api.calls.start[0].payload;
    expect(abort.payload).toEqual(route === 'start'
      ? { requestId, name: 'a' }
      : { requestId, uploadId: requestId, key: 'objects/a' });
    abort.reply({}, 204);
    await Promise.all([cancellation, rejected]);
    expect(complete).not.toHaveBeenCalled();
    expect(api.calls.complete).toHaveLength(0);
  });

  it('cancels queued parts together with five in-flight PUTs across two files', async () => {
    api.handlers.put = () => {};
    const uploads = Promise.allSettled([
      client.add({ name: 'a', file: fileOfSize(part * 5) }),
      client.add({ name: 'b', file: fileOfSize(part * 5) }),
    ]);
    await until(() => expect(api.calls.put).toHaveLength(5));
    await client.cancel();
    for (const result of await uploads) expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    expect(api.calls.put).toHaveLength(5);
    expect(api.calls.put.every(x => x.aborted)).toBe(true);
    expect(api.calls.abort.map(x => x.payload.key).sort()).toEqual(['objects/a', 'objects/b']);
  });

  it('can cancel during retry backoff', async () => {
    api.handlers.put = x => x.reply('', 503);
    const warn = vi.fn();
    const upload = client.add({ name: 'a', file: fileOfSize(10), warn });
    const rejected = expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => expect(warn).toHaveBeenCalledOnce());
    await Promise.all([client.cancel(), rejected]);
    expect(api.calls.put).toHaveLength(1);
    expect(api.calls.abort).toHaveLength(1);
  });

  it('prevents completion when the final progress listener cancels', async () => {
    let cleanup: Promise<void> | undefined;
    const progress = (fraction: number) => { if (fraction === 1) cleanup = client.cancel(); };
    await expect(client.add({ name: 'a', file: fileOfSize(1), progress })).rejects.toMatchObject({ name: 'AbortError' });
    await cleanup;
    expect(api.calls.abort).toHaveLength(1);
    expect(api.calls.complete).toHaveLength(0);
  });

  it('settles a dispatched completion before returning from cancel', async () => {
    api.handlers.complete = () => {};
    const upload = client.add({ name: 'a', file: fileOfSize(1) });
    await until(() => expect(api.calls.complete).toHaveLength(1));
    const cancellation = client.cancel();
    api.calls.complete[0].reply({ key: 'objects/a' });
    await expect(upload).resolves.toBe('objects/a');
    await cancellation;
    expect(api.calls.abort).toHaveLength(0);
    expect(api.calls.complete[0].aborted).toBe(false);
  });

  it('propagates an unconfirmed backend abort from both promises', async () => {
    api.handlers.put = () => {};
    api.handlers.abort = x => x.reply('', 403);
    const upload = client.add({ name: 'a', file: fileOfSize(1) });
    const rejected = expect(upload).rejects.toMatchObject({ name: 'AggregateError', errors: [
      expect.objectContaining({ name: 'AbortError' }), expect.objectContaining({ message: 'POST failed with HTTP 403' }),
    ] });
    await until(() => expect(api.calls.put).toHaveLength(1));
    await Promise.all([expect(client.cancel()).rejects.toThrow('abort could not be confirmed'), rejected]);
  });

  it('reports a non-Error thrown while reading a file and cleans up the session', async () => {
    const file = fileOfSize(3);
    vi.mocked(file.slice).mockImplementation(() => { throw 'unreadable'; });
    const error = vi.fn();
    await expect(client.add({ name: 'a', file, error })).rejects.toBe('unreadable');
    expect(error).toHaveBeenCalledWith('unreadable');
    expect(api.calls.abort).toHaveLength(1);
  });
});
