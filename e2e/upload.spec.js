import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { startFixture, runUpload } from './fixture.mjs';

test('uploads cross-origin parts and returns the replayed backend completion XHR once', async ({ page }) => {
  const fixture = await startFixture({ loseCompletion: true });
  try {
    const [result] = await runUpload(page, fixture, [6 * 1024 ** 2 + 17]);
    expect(result.key).toBe('uploads/file-0');
    expect(result.callback).toMatchObject({ key: result.key, body: { key: result.key, source: 'api' } });
    expect(new URL(result.callback.url).pathname).toBe('/api/complete');
    expect(result.calls).toBe(1);
    expect(result.progress[0].fraction).toBe(0);
    expect(result.progress.at(-1).fraction).toBe(1);
    expect(Object.keys(result.callback.stats).sort()).toEqual(
      ['fileSize', 'loaded', 'readableSpeed', 'remainingSize', 'secondsLeft', 'speed', 'totalUploaded']);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(fixture.metrics.preflights).toBeGreaterThan(0);
    expect(fixture.metrics.completeRequests).toBe(2);
    expect(fixture.metrics.commits).toBe(1);
    expect(fixture.metrics.completedParts).toEqual([1, 2]);
    expect(fixture.metrics.bytes).toBe(6 * 1024 ** 2 + 17);
  } finally { await fixture.close(); }
});

test('sends the signed SHA-256 checksum on a cross-origin part PUT', async ({ page }) => {
  const checksum = createHash('sha256').update(Buffer.alloc(17)).digest('base64');
  const fixture = await startFixture({ checksums: [checksum] });
  try {
    const [result] = await runUpload(page, fixture, [17]);
    expect(result.key).toBe('uploads/file-0');
    expect(fixture.metrics.preflights).toBeGreaterThan(0);
    expect(fixture.metrics.bytes).toBe(17);
    expect(fixture.metrics.commits).toBe(1);
  } finally { await fixture.close(); }
});

test('a bucket that hides ETag triggers one error and backend cleanup', async ({ page }) => {
  const fixture = await startFixture({ hideEtag: true });
  try {
    const [result] = await runUpload(page, fixture, [10]);
    expect(result.failure).toContain('ETag');
    expect(result.errors).toEqual([result.failure]);
    expect(result.calls).toBe(0);
    expect(fixture.metrics.aborts).toBe(1);
    expect(fixture.metrics.commits).toBe(0);
  } finally { await fixture.close(); }
});

test('an empty file completes as a single zero-byte part', async ({ page }) => {
  const fixture = await startFixture();
  try {
    const [result] = await runUpload(page, fixture, [0]);
    expect(result.key).toBe('uploads/file-0');
    expect(result.progress.at(-1).fraction).toBe(1);
    expect(fixture.metrics.completedParts).toEqual([1]);
    expect(fixture.metrics.bytes).toBe(0);
  } finally { await fixture.close(); }
});
