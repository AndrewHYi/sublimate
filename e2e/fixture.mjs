import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultDist = fileURLToPath(new URL('../dist/', import.meta.url));

async function listen(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      res.writeHead(500).end(error.message);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })
  };
}

export async function startFixture({ hideEtag = false, loseCompletion = false, checksums = [], dist = defaultDist } = {}) {
  const metrics = {
    bytes: 0, signBatches: [], commits: 0, completeRequests: 0,
    aborts: 0, completedParts: [], preflights: 0
  };
  const uploads = new Map();
  const bucket = await listen(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', app.origin);
    if (!hideEtag) res.setHeader('Access-Control-Expose-Headers', 'ETag');
    if (req.method === 'OPTIONS') {
      metrics.preflights++;
      res.setHeader('Access-Control-Allow-Methods', 'PUT');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-amz-checksum-sha256');
      res.writeHead(204).end();
      return;
    }
    const [, uploadId, number] = req.url.split('/');
    const session = uploads.get(uploadId);
    if (req.method !== 'PUT' || !session?.signed.has(Number(number))) {
      res.writeHead(403).end();
      return;
    }
    let bytes = 0;
    const expected = checksums[Number(number) - 1];
    const digest = expected && createHash('sha256');
    for await (const chunk of req) {
      bytes += chunk.length;
      digest?.update(chunk);
    }
    if (expected && (req.headers['x-amz-checksum-sha256'] !== expected || digest.digest('base64') !== expected)) {
      res.writeHead(400).end('Incorrect part checksum');
      return;
    }
    metrics.bytes += bytes;
    const etag = '"' + number + '-' + bytes + '"';
    session.parts.set(Number(number), etag);
    res.writeHead(200, { ETag: etag }).end();
  });
  const app = await listen(async (req, res) => {
    if (req.method === 'GET') {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Multipart fixture</title>');
      } else if (/^\/[\w-]+\.js$/.test(req.url)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(await readFile(path.join(dist, req.url.slice(1))));
      } else res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    const key = 'uploads/' + body.name;
    if (req.url === '/api/start') {
      uploads.set(body.requestId, { key, parts: new Map(), signed: new Set(), committed: false });
      json({ uploadId: body.requestId, key });
      return;
    }
    const session = uploads.get(body.uploadId);
    if (!session || session.key !== body.key) {
      res.writeHead(404).end();
      return;
    }
    switch (req.url) {
      case '/api/sign':
        metrics.signBatches.push(body.partNumbers);
        json({ urls: body.partNumbers.map(partNumber => {
          session.signed.add(partNumber);
          return {
            partNumber, url: bucket.origin + '/' + body.uploadId + '/' + partNumber,
            checksumSHA256: checksums[partNumber - 1],
          };
        }) });
        break;
      case '/api/complete':
        if (!body.parts.length || !body.parts.every(({ partNumber, etag }, i) =>
          i + 1 === partNumber && session.parts.get(partNumber) === etag)) {
          res.writeHead(400).end('Invalid part list');
          return;
        }
        metrics.completeRequests++;
        metrics.completedParts = body.parts.map(p => p.partNumber);
        if (!session.committed) {
          session.committed = true;
          metrics.commits++;
          if (loseCompletion) {
            // Deliver headers first so a browser cannot transparently retry a stale socket.
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
            res.write('{"key":', () => res.destroy());
            return;
          }
        }
        json({ key: session.key, source: 'api' });
        break;
      case '/api/abort':
        metrics.aborts++;
        json({});
        break;
      default:
        res.writeHead(404).end();
    }
  });
  return { origin: app.origin, metrics, close: () => Promise.all([app.close(), bucket.close()]) };
}

export async function runUpload(page, fixture, sizes) {
  await page.goto(fixture.origin);
  return page.evaluate(async fileSizes => {
    const { Sublimate } = await import('/index.js');
    const uploader = new Sublimate();
    uploader.setup({ endpoint: '/api' });
    const block = new Uint8Array(1024 ** 2);
    return Promise.all(fileSizes.map(async (size, index) => {
      const full = Array(Math.floor(size / block.length)).fill(block);
      const name = 'file-' + index;
      const file = new File([...full, block.subarray(0, size % block.length)], name);
      const result = { calls: 0, progress: [], errors: [], warnings: [] };
      try {
        result.key = await uploader.add({
          name, file,
          progress(fraction, stats) { result.progress.push({ fraction, stats }); },
          complete(xhr, key, stats) {
            result.calls++;
            result.callback = { key, stats, body: JSON.parse(xhr.responseText), url: xhr.responseURL };
          },
          error(message) { result.errors.push(message); },
          warn(message) { result.warnings.push(message); }
        });
      } catch (error) { result.failure = error.message; }
      return result;
    }));
  }, sizes);
}
