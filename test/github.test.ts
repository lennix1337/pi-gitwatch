import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ghEnv, ghRunner } from '../src/github.ts';

test('gh runs with telemetry off, so no detached send-telemetry child opens a console window', () => {
  const env = ghEnv({ PATH: 'x', GH_TELEMETRY: 'log' });
  assert.equal(env.GH_TELEMETRY, '0');
  assert.equal(env.PATH, 'x');
});

async function withFakeGh<T>(script: string, body: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  const saved = process.env.PATH;
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${saved}`;
  try { return await body(); } finally { process.env.PATH = saved; rmSync(dir, { recursive: true, force: true }); }
}

test('ghRunner resolves stdout and hands gh the telemetry-off environment', { skip: process.platform === 'win32' }, async () => {
  const out = await withFakeGh('echo "$GH_TELEMETRY:$1"', () => ghRunner(['pr']));
  assert.equal(out.trim(), '0:pr');
});

test('ghRunner rejects with only the last two stderr lines, capped at 300 characters', { skip: process.platform === 'win32' }, async () => {
  const script = `echo first >&2; echo "" >&2; echo second >&2; echo ${'x'.repeat(400)} >&2; exit 1`;
  await withFakeGh(script, async () => {
    await assert.rejects(ghRunner(['api']), (error: Error) => {
      assert.ok(error.message.startsWith('second xxx'), error.message.slice(0, 30));
      assert.equal(error.message.length, 300);
      assert.ok(!error.message.includes('first'));
      return true;
    });
  });
});

test('ghRunner still rejects with a message when gh fails silently', { skip: process.platform === 'win32' }, async () => {
  await withFakeGh('exit 3', async () => {
    await assert.rejects(ghRunner([]), (error: Error) => error.message.length > 0);
  });
});
