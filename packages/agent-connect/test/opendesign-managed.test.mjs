import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { adapter } from '../adapters/opendesign.mjs';

test('managed Open Design dispatch fails closed on ambiguous response without a second invocation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abr106-od-'));
  try {
    const script = path.join(dir, 'fake-daemon.cjs');
    const countFile = path.join(dir, 'calls.txt');
    await fs.writeFile(script, [
      "const fs=require('node:fs');",
      "fs.appendFileSync(" + JSON.stringify(countFile) + ",'call\\n');",
      "process.stderr.write('ECONNRESET');",
      "process.exitCode=1;",
    ].join('\n'));
    await assert.rejects(adapter.send({
      message: 'test', noAmbiguousRetry: true,
      signal: new AbortController().signal,
      env: { CHAT_DIR: dir, OD_DATA_DIR: dir, OD_BIN: process.execPath,
        OD_CLI: script, OD_DAEMON_URL: 'http://127.0.0.1:9' },
    }), /OD_AMBIGUOUS_PROVIDER_OUTCOME/);
    const calls = await fs.readFile(countFile, 'utf8');
    assert.equal(calls.trim().split('\n').length, 1);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
