import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createFlooBackend } from '../../src/sandbox/floo.js';

const RELAY = path.join(mkdtempSync(path.join(os.tmpdir(), 'relay-')), 'relay.cjs');
copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/sandbox/assets/relay.cjs'), RELAY);

function fakeClient() {
    const port = 21000 + Math.floor(Math.random() * 20000);
    const calls = { created: [], connected: [], writes: [], execs: [], paused: 0, resumed: 0, terminated: 0 };
    class FakeSandbox {
        sandboxId = 'fake-floo-sbx';
        relay = null;
        token = null;
        finished = false;
        filesystem = {
            writeText: async (data, remotePath) => calls.writes.push({ data, remotePath }),
            readText: async () => '',
            listFiles: async () => [],
        };
        async exec(command, opts) {
            calls.execs.push({ command, opts });
            if (command[1] === '/opt/harness/relay.cjs') {
                this.token = command.at(-1);
                this.relay = spawn(process.execPath, [RELAY, String(port), this.token], { stdio: 'ignore' });
                const proc = this.relay;
                return {
                    stdout: { readText: async () => '' },
                    stderr: { readText: async () => '' },
                    wait: async () => 0,
                    kill: async () => proc.kill('SIGKILL'),
                };
            }
            return {
                stdout: { readText: async () => 'ok\n' },
                stderr: { readText: async () => '' },
                wait: async () => 0,
                kill: async () => {},
            };
        }
        async tunnels() {
            return { 7777: { url: `http://127.0.0.1:${port}` } };
        }
        async poll() {
            return this.finished ? 0 : null;
        }
        async setTags(tags) {
            calls.tags = tags;
        }
        async experimentalPause() {
            calls.paused++;
        }
        async experimentalResume() {
            calls.resumed++;
        }
        async terminate() {
            calls.terminated++;
        }
    }
    const client = {
        apps: { fromName: async (name, opts) => ({ appId: 'app-1', name, opts }) },
        images: { fromRegistry: tag => ({ tag }) },
        sandboxes: {
            create: async (app, image, params) => {
                calls.created.push({ app, image, params });
                client.last = new FakeSandbox();
                return client.last;
            },
            fromId: async id => {
                calls.connected.push(id);
                if (client.gone) throw new Error('sandbox not found');
                client.last = new FakeSandbox();
                client.last.sandboxId = id;
                client.last.finished = Boolean(client.finished);
                return client.last;
            },
        },
        close() {
            calls.closed = true;
        },
    };
    return { client, calls, port };
}

async function callThroughRelay(port, token, name, args) {
    const r = await fetch(`http://127.0.0.1:${port}/call`, {
        method: 'POST',
        headers: { 'x-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ name, args }),
        signal: AbortSignal.timeout(10000),
    });
    return r.json();
}

test('floo creates a persistent sandbox with a relay tunnel, runs commands and pauses on exit', async () => {
    const { client, calls, port } = fakeClient();
    const statePath = path.join(mkdtempSync(path.join(os.tmpdir(), 'floo-state-')), 'floo-sandbox.json');
    const backend = createFlooBackend({
        apiKey: 'k',
        agentName: 'T',
        loadClient: async () => client,
        idlePauseMs: 0,
        statePath,
    });
    await backend.start({ invoke: async (name, args) => ({ name, args }), tools: [], log: () => {} });
    assert.equal(calls.created.length, 1);
    assert.deepEqual(calls.created[0].image, { tag: 'node:22-bookworm' });
    assert.deepEqual(calls.created[0].params, { experimentalPersistent: true, encryptedPorts: [7777] });
    assert.deepEqual(calls.tags, { agent: 'T', cohort: '' });
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).sandboxId, 'fake-floo-sbx');
    assert.deepEqual(await callThroughRelay(port, client.last.token, 'place_block', { y: 1 }), {
        ok: true,
        result: { name: 'place_block', args: { y: 1 } },
    });
    const run = await backend.run('echo ok', { timeoutMs: 5000, outputBytes: 1024 });
    assert.deepEqual(run, { exitCode: 0, timedOut: false, stdout: 'ok\n', stderr: '' });
    await backend.writeFile('notes/plan.md', 'plan');
    assert.ok(calls.writes.some(w => w.remotePath === '/root/notes/plan.md' && w.data === 'plan'));
    await backend.close();
    assert.equal(calls.paused, 1);
    assert.equal(calls.terminated, 0);
    assert.equal(calls.closed, true);
});

test('floo resumes the saved sandbox by id and falls back to a new one when it is gone', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'floo-state-'));
    const statePath = path.join(dir, 'floo-sandbox.json');
    writeFileSync(statePath, JSON.stringify({ sandboxId: 'saved-sbx' }));
    const first = fakeClient();
    const logs = [];
    const resumed = createFlooBackend({
        apiKey: 'k',
        agentName: 'T',
        loadClient: async () => first.client,
        idlePauseMs: 0,
        statePath,
    });
    await resumed.start({ invoke: async () => 'x', tools: [], log: m => logs.push(m) });
    assert.deepEqual(first.calls.connected, ['saved-sbx']);
    assert.equal(first.calls.created.length, 0);
    assert.ok(logs.some(l => /resumed from the last run/.test(l)));
    await resumed.close();

    const second = fakeClient();
    second.client.finished = true;
    const fallbackLogs = [];
    const fallback = createFlooBackend({
        apiKey: 'k',
        agentName: 'T',
        loadClient: async () => second.client,
        idlePauseMs: 0,
        statePath,
    });
    await fallback.start({ invoke: async () => 'x', tools: [], log: m => fallbackLogs.push(m) });
    assert.equal(second.calls.created.length, 1);
    assert.ok(fallbackLogs.some(l => /could not be resumed/.test(l)));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).sandboxId, 'fake-floo-sbx');
    await fallback.close();
});
