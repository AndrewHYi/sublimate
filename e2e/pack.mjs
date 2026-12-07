import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = process.cwd();
const temp = mkdtempSync(path.join(tmpdir(), 'sublimate-consumer-'));
try {
  const [{ filename, files }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', temp]));
  assert.ok(files.some(f => f.path === 'dist/index.d.ts'));
  writeFileSync(path.join(temp, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', path.join(temp, filename)], { cwd: temp });
  const manifest = JSON.parse(readFileSync(path.join(temp, 'node_modules/sublimate/package.json')));
  assert.deepEqual(Object.keys(manifest.dependencies || {}), []);
  writeFileSync(path.join(temp, 'consumer.ts'), `
    import { Sublimate } from 'sublimate';
    const uploader = new Sublimate();
    uploader.setup({ endpoint: '/api' });
    const count: number = uploader.count();
    if (count !== 0) throw new Error('Expected a fresh instance');
    export function upload(file: File): Promise<string> {
      return uploader.add({ file, name: file.name, complete(xhr, key, stats) {
        console.log(xhr.responseText, key, stats.totalUploaded);
      } });
    }
    export const cancel = (): Promise<void> => uploader.cancel();
  `);
  execFileSync(path.join(root, 'node_modules/.bin/tsc'), [
    '--strict', '--module', 'nodenext', '--target', 'ES2022', 'consumer.ts'
  ], { cwd: temp, stdio: 'inherit' });
  execFileSync(process.execPath, ['consumer.js'], { cwd: temp, stdio: 'inherit' });
  console.log('Installed and imported the packed library in a clean, strict TypeScript consumer.');
} finally { rmSync(temp, { recursive: true, force: true }); }
