import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cap, createLocalBackend } from '../../src/sandbox/shell-sandbox.js';

test('local sandbox keeps the tool command on PATH even when a login profile resets PATH', async () => {
    const workdir = mkdtempSync(path.join(os.tmpdir(), 'local-'));
    writeFileSync(path.join(workdir, '.bash_profile'), 'export PATH=/usr/bin:/bin\n');
    const backend = createLocalBackend({ workdir });
    await backend.start({ invoke: async name => ({ via: name }), tools: [] });
    try {
        const r = await backend.run('tool inventory', { timeoutMs: 20000, outputBytes: 1000 });
        assert.equal(r.exitCode, 0, r.stderr);
        assert.equal(r.stdout.trim(), '{"via":"inventory"}');
    } finally {
        await backend.close();
    }
});

test('local sandbox timeout and abort terminate forked child processes and honor pre-aborted signals', async () => {
    const workdir = mkdtempSync(path.join(os.tmpdir(), 'local-'));
    const backend = createLocalBackend({ workdir });
    await backend.start({ invoke: async () => ({}), tools: [] });
    try {
        const t0 = Date.now();
        const timedOut = await backend.run('sleep 4; echo after', { timeoutMs: 250, outputBytes: 1000 });
        assert.ok(Date.now() - t0 < 2000, 'timeout waited for orphaned child process');
        assert.equal(timedOut.exitCode, 124);
        assert.equal(timedOut.timedOut, true);

        const liveAbort = new AbortController();
        setTimeout(() => liveAbort.abort(), 200);
        const t1 = Date.now();
        const aborted = await backend.run('sleep 4; echo after', {
            timeoutMs: 10000,
            signal: liveAbort.signal,
            outputBytes: 1000,
        });
        assert.ok(Date.now() - t1 < 2000, 'abort waited for orphaned child process');
        assert.notEqual(aborted.exitCode, 0);

        const preAborted = new AbortController();
        preAborted.abort();
        const t2 = Date.now();
        const cancelled = await backend.run('sleep 4; echo after', {
            timeoutMs: 10000,
            signal: preAborted.signal,
            outputBytes: 1000,
        });
        assert.ok(Date.now() - t2 < 500, 'pre-aborted signal still ran child process');
        assert.notEqual(cancelled.exitCode, 0);
        assert.equal(cancelled.stdout, '');
    } finally {
        await backend.close();
    }
});

test('cap enforces UTF-8 byte limits without splitting multi-byte characters', () => {
    const boxDrawing = '─'.repeat(500);
    const cappedBox = cap(boxDrawing, 1000);
    assert.ok(cappedBox.endsWith('\n…[truncated]'));
    const boxPrefix = cappedBox.slice(0, -'\n…[truncated]'.length);
    assert.ok(Buffer.byteLength(boxPrefix, 'utf8') <= 1000);
    assert.equal(boxPrefix.includes('\uFFFD'), false);

    const emoji = '🧱'.repeat(400);
    const cappedEmoji = cap(emoji, 1001);
    assert.ok(cappedEmoji.endsWith('\n…[truncated]'));
    const emojiPrefix = cappedEmoji.slice(0, -'\n…[truncated]'.length);
    assert.ok(Buffer.byteLength(emojiPrefix, 'utf8') <= 1001);
    assert.equal(emojiPrefix.includes('\uFFFD'), false);
    assert.equal(emojiPrefix.isWellFormed(), true);
});
