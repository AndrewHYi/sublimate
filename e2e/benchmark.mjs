import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import { startFixture, runUpload } from './fixture.mjs';

const dist = process.argv[2] || 'dist';
const scripts = (await readdir(dist)).filter(name => name.endsWith('.js'));
const sizes = await Promise.all(scripts.map(async name => gzipSync(await readFile(path.join(dist, name))).length));
const gzipBytes = sizes.reduce((a, b) => a + b, 0);
assert.ok(gzipBytes > 0 && gzipBytes <= 15 * 1024, '15 KiB compressed JavaScript budget');
const browser = await chromium.launch();
const MiB = 1024 ** 2;
const page = await browser.newPage();
await page.addInitScript(() => {
  // Count bodies handed to XHR, including requests waiting on a browser socket.
  const metrics = window.partMetrics = { count: 0, bytes: 0, peakCount: 0, peakBytes: 0 };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function(body) {
    if (body instanceof Blob) {
      metrics.count++;
      metrics.bytes += body.size;
      metrics.peakCount = Math.max(metrics.peakCount, metrics.count);
      metrics.peakBytes = Math.max(metrics.peakBytes, metrics.bytes);
      const settled = () => { metrics.count--; metrics.bytes -= body.size; };
      this.addEventListener('readystatechange', () => {
        if (this.readyState === 4) settled();
      }, { capture: true });
    }
    return send.call(this, body);
  };
});

console.log('| Revision | Files × MiB | Median MiB/s | Peak parts | Peak part bytes | Signing calls | JS gzip bytes |');
console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
try {
  for (const files of [[36], [36, 36, 36]]) {
    const speeds = [];
    let peakCount = 0, peakBytes = 0;
    const expectedBytes = files.reduce((a, b) => a + b) * MiB;
    const expectedCalls = files.reduce((n, mb) => n + Math.ceil(Math.ceil(mb / 6) / 5), 0);
    for (let round = 0; round < 4; round++) {
      const fixture = await startFixture({ dist });
      try {
        const start = performance.now();
        const results = await runUpload(page, fixture, files.map(mb => mb * MiB));
        const seconds = (performance.now() - start) / 1000;
        results.forEach(result => assert.ok(result.key, result.failure));
        assert.equal(fixture.metrics.bytes, expectedBytes);
        assert.equal(fixture.metrics.signBatches.length, expectedCalls);
        assert.ok(fixture.metrics.signBatches.every(batch => batch.length <= 5));
        const metrics = await page.evaluate(() => window.partMetrics);
        assert.equal(metrics.count, 0);
        assert.equal(metrics.bytes, 0);
        assert.ok(metrics.peakCount >= 1 && metrics.peakCount <= 5, 'shared five-part limit');
        assert.ok(metrics.peakBytes > 0 && metrics.peakBytes <= 30 * MiB, 'five 6 MiB bodies');
        peakCount = Math.max(peakCount, metrics.peakCount);
        peakBytes = Math.max(peakBytes, metrics.peakBytes);
        if (round > 0) speeds.push(expectedBytes / MiB / seconds);
      } finally { await fixture.close(); }
    }
    const median = speeds.sort((a, b) => a - b)[1].toFixed(1);
    console.log(`| ${process.env.BENCH_REVISION || 'working tree'} | ${files.length} × 36 | ${median} | ${peakCount} | ${peakBytes} | ${expectedCalls} | ${gzipBytes} |`);
  }
} finally { await browser.close(); }
