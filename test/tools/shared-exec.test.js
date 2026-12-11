import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startLocalSharedMachine } from '../../src/shared-machine/local.js';
import { OUT_CAP, serveSharedMachine } from '../../src/shared-machine/server.js';
import { createSharedExecTool, sharedExecCall } from '../../src/tools/shared-exec.js';

function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('pre-aborted signal never dispatches to shared machine and failed calls clean up abort listeners', async () => {
    const dir = tmpDir('shared-abort-');
    const sock = path.join(dir, 'shared.sock');
    const seen = [];
    const server = await serveSharedMachine({
        socketPath: sock,
        run: async req => {
            seen.push(req.command);
            return { exitCode: 0, stdout: 'ok', stderr: '', ms: 1 };
        },
    });
    try {
        const preAborted = new AbortController();
        preAborted.abort();
        await assert.rejects(
            sharedExecCall(
                sock,
                { agent: 'Ada', command: 'echo hi', timeout: 5 },
                { signal: preAborted.signal, waitMs: 2000 },
            ),
            { name: 'AbortError' },
        );
        await new Promise(r => setTimeout(r, 50));
        assert.deepEqual(seen, []);

        const live = new AbortController();
        await assert.rejects(
            sharedExecCall(
                path.join(dir, 'missing.sock'),
                { agent: 'Ada', command: 'echo hi', timeout: 5 },
                { signal: live.signal, waitMs: 2000 },
            ),
            /shared machine unavailable/,
        );
        assert.equal(getEventListeners(live.signal, 'abort').length, 0);
    } finally {
        await new Promise(r => server.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('queued cancelled requests are skipped and one-shot sockets ignore pipelined second frames', async () => {
    const dir = tmpDir('shared-queue-');
    const sock = path.join(dir, 'shared.sock');
    let releaseFirst;
    const firstStarted = new Promise(resolve => {
        releaseFirst = resolve;
    });
    let unblockFirst;
    const gate = new Promise(resolve => {
        unblockFirst = resolve;
    });
    const executed = [];
    const server = await serveSharedMachine({
        socketPath: sock,
        concurrency: 1,
        run: async req => {
            executed.push(req.command);
            if (req.command === 'first') {
                releaseFirst();
                await gate;
            }
            return { exitCode: 0, stdout: req.command, stderr: '', ms: 1 };
        },
    });
    try {
        const firstPromise = sharedExecCall(sock, { agent: 'Ada', command: 'first', timeout: 5 }, { waitMs: 5000 });
        await firstStarted;

        const cancelled = new AbortController();
        const secondPromise = sharedExecCall(
            sock,
            { agent: 'Bob', command: 'second_cancelled', timeout: 5 },
            { signal: cancelled.signal, waitMs: 5000 },
        );
        await new Promise(r => setTimeout(r, 40));
        cancelled.abort();
        await assert.rejects(secondPromise, { name: 'AbortError' });
        await new Promise(r => setTimeout(r, 40));

        unblockFirst();
        const firstRes = await firstPromise;
        assert.equal(firstRes.stdout, 'first');

        const thirdRes = await sharedExecCall(sock, { agent: 'Cara', command: 'third', timeout: 5 }, { waitMs: 5000 });
        assert.equal(thirdRes.stdout, 'third');
        assert.deepEqual(executed, ['first', 'third']);

        // Pipelining two newline-delimited frames on one socket must only run the first request.
        const rawOut = await new Promise((resolve, reject) => {
            const client = net.connect(sock, () => {
                client.write(
                    JSON.stringify({ agent: 'Ada', command: 'pipelined_1', timeout: 5 }) +
                        '\n' +
                        JSON.stringify({ agent: 'Ada', command: 'pipelined_2', timeout: 5 }) +
                        '\n',
                );
            });
            let data = '';
            client.setEncoding('utf8');
            client.on('data', chunk => {
                data += chunk;
            });
            client.on('end', () => resolve(data));
            client.on('error', reject);
        });
        assert.equal(JSON.parse(rawOut.trim()).stdout, 'pipelined_1');
        await new Promise(r => setTimeout(r, 40));
        assert.deepEqual(executed, ['first', 'third', 'pipelined_1']);
    } finally {
        await new Promise(r => server.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('local shared machine preserves valid UTF-8 on truncation, logs UTF-8 outBytes, and reaps background pipe holders', async () => {
    const dir = tmpDir('shared-local-');
    const root = path.join(dir, 'shared');
    const sock = path.join(dir, 'shared.sock');
    fs.mkdirSync(root, { recursive: true });
    const server = await startLocalSharedMachine({ socketPath: sock, root, peers: ['Ada'] });
    const records = [];
    const tool = createSharedExecTool({
        socketPath: sock,
        agentName: 'Ada',
        sharedPath: root,
        vm: false,
        record: (_name, meta) => records.push(meta),
    });
    try {
        // 15998 ASCII bytes + 4-byte emoji (🎉) straddles OUT_CAP (16000) at byte 2 of 4.
        const res = await tool.execute('t1', {
            command: `python3 -c 'import sys; sys.stdout.write("a" * (${OUT_CAP - 2}) + "\\U0001f389" * 10)'`,
            timeout: 10,
        });
        const parsed = JSON.parse(res.content[0].text);
        assert.equal(parsed.exit_code, 0);
        assert.equal(parsed.truncated, true);
        assert.equal(parsed.stdout.includes('\uFFFD'), false);
        assert.equal(Buffer.byteLength(parsed.stdout, 'utf8'), OUT_CAP - 2);
        assert.equal(records.at(-1).outBytes, OUT_CAP - 2);

        // Multi-byte non-truncated output records exact UTF-8 byte count rather than UTF-16 code units.
        await tool.execute('t2', {
            command: `python3 -c 'import sys; sys.stdout.write("\\U0001f389" * 3)'`,
            timeout: 10,
        });
        assert.equal(records.at(-1).outBytes, 12);

        // A background child inheriting stdout/stderr must not wedge close until timeout.
        const t0 = Date.now();
        const bg = await tool.execute('t3', {
            command: 'sleep 15 & echo ready',
            timeout: 8,
        });
        const elapsed = Date.now() - t0;
        const bgParsed = JSON.parse(bg.content[0].text);
        assert.equal(bgParsed.exit_code, 0);
        assert.equal(bgParsed.timed_out, undefined);
        assert.equal(bgParsed.stdout, 'ready\n');
        assert.ok(elapsed < 3000, `expected prompt completion, took ${elapsed}ms`);
    } finally {
        await new Promise(r => server.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
