import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DownloadQueue } from '../src/queue.js';
import { createApp } from '../src/server.js';

function makeTempQueue() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-server-test-'));
  const queue = new DownloadQueue({
    stateFile: path.join(tmpDir, 'state.json'),
    defaultOutputDir: path.join(tmpDir, 'downloads'),
    startCleanupTimer: false,
  });
  return { tmpDir, queue };
}

test('GET /api/health returns JSON with binaries info', async () => {
  const { tmpDir, queue } = makeTempQueue();
  try {
    const app = createApp({ queue, engineToken: '' });
    const res = await app.request('/api/health');
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      mode: string;
      binaries: { ytDlp: { available: boolean }; ffmpeg: { available: boolean } };
    };
    assert.equal(body.mode, 'media-engine');
    assert.ok(body.binaries);
    assert.equal(typeof body.binaries.ytDlp.available, 'boolean');
    assert.equal(typeof body.binaries.ffmpeg.available, 'boolean');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/queue returns empty list without sessionId and isolates sessions', async () => {
  const { tmpDir, queue } = makeTempQueue();
  try {
    const app = createApp({ queue, engineToken: '' });
    queue.enqueue({ sessionId: 's1', url: 'https://youtu.be/abc', title: 'A' }, { autoStart: false });

    const rEmpty = await app.request('/api/queue');
    assert.equal(rEmpty.status, 200);
    assert.deepEqual(await rEmpty.json(), { jobs: [] });

    const rOther = await app.request('/api/queue?sessionId=s2');
    assert.deepEqual(await rOther.json(), { jobs: [] });

    const rOwner = await app.request('/api/queue?sessionId=s1');
    const ownerJson = (await rOwner.json()) as { jobs: Array<{ title: string }> };
    assert.equal(ownerJson.jobs.length, 1);
    assert.equal(ownerJson.jobs[0].title, 'A');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/inspect and /api/downloads reject invalid payloads', async () => {
  const { tmpDir, queue } = makeTempQueue();
  try {
    const app = createApp({ queue, engineToken: '' });

    const badJson = await app.request('/api/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    assert.equal(badJson.status, 400);

    const badUrl = await app.request('/api/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    assert.equal(badUrl.status, 400);

    const badDl = await app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'not-a-url' }),
    });
    assert.equal(badDl.status, 400);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Unknown job IDs and removed admin endpoints return 404', async () => {
  const { tmpDir, queue } = makeTempQueue();
  try {
    const app = createApp({ queue, engineToken: '' });

    assert.equal((await app.request('/api/downloads/missing/cancel', { method: 'POST' })).status, 404);
    assert.equal((await app.request('/api/downloads/missing/retry', { method: 'POST' })).status, 404);
    assert.equal((await app.request('/api/downloads/missing', { method: 'DELETE' })).status, 404);
    assert.equal((await app.request('/api/downloads/missing/file')).status, 404);

    assert.equal((await app.request('/api/settings', { method: 'PUT', body: '{}' })).status, 404);
    assert.equal((await app.request('/api/settings/cookies', { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await app.request('/api/downloads', { method: 'DELETE' })).status, 404);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bearer auth protects /api/* while keeping /api/health open', async () => {
  const { tmpDir, queue } = makeTempQueue();
  try {
    const app = createApp({ queue, engineToken: 'secret-token' });

    assert.equal((await app.request('/api/health')).status, 200);
    assert.equal((await app.request('/api/queue')).status, 401);
    assert.equal(
      (
        await app.request('/api/queue', {
          headers: { Authorization: 'Bearer wrong' },
        })
      ).status,
      401
    );
    assert.equal(
      (
        await app.request('/api/queue', {
          headers: { Authorization: 'Bearer secret-token' },
        })
      ).status,
      200
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('X-Request-Id is generated when absent and echoed when provided', async () => {
  const { tmpDir, queue } = makeTempQueue();
  try {
    const app = createApp({ queue, engineToken: '' });

    const rGenerated = await app.request('/api/health');
    const generatedId = rGenerated.headers.get('X-Request-Id');
    assert.ok(generatedId && generatedId.length > 0);

    const rEchoed = await app.request('/api/health', {
      headers: { 'X-Request-Id': 'trace-abc-123' },
    });
    assert.equal(rEchoed.headers.get('X-Request-Id'), 'trace-abc-123');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
