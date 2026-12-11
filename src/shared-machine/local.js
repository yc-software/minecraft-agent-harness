import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { OUT_CAP, sharedReadme, logEntry, serveSharedMachine } from './server.js';

function clipUtf8(b, n) {
    if (b.length <= n) return { text: b.toString('utf8'), truncated: false };
    let end = n;
    while (end > 0 && end > n - 4 && (b[end] & 0xc0) === 0x80) end--;
    if (end > 0) {
        const lead = b[end - 1];
        const width =
            (lead & 0x80) === 0
                ? 1
                : (lead & 0xe0) === 0xc0
                  ? 2
                  : (lead & 0xf0) === 0xe0
                    ? 3
                    : (lead & 0xf8) === 0xf0
                      ? 4
                      : 1;
        if (end - 1 + width > n) end--;
    }
    return { text: b.subarray(0, end).toString('utf8'), truncated: true };
}

export async function startLocalSharedMachine({ socketPath, root, peers = [] }) {
    for (const d of ['plans', 'notes', 'tools']) fs.mkdirSync(path.join(root, d), { recursive: true });
    const readme = path.join(root, 'README.md');
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, sharedReadme(peers, { root }));
    const logFile = path.join(root, 'log');
    fs.appendFileSync(logFile, '');
    const capLimit = OUT_CAP + 1;
    const run = (req, { signal } = {}) =>
        new Promise(resolve => {
            const started = Date.now();
            if (signal?.aborted) {
                resolve({
                    exitCode: null,
                    signal: 'SIGKILL',
                    timedOut: false,
                    stdout: '',
                    stderr: '',
                    truncated: false,
                    ms: 0,
                });
                return;
            }
            const child = spawn('/bin/bash', ['-c', req.command], {
                cwd: root,
                detached: true,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: {
                    PATH: '/usr/local/bin:/usr/bin:/bin',
                    HOME: root,
                    LANG: 'C.UTF-8',
                    TERM: 'dumb',
                    AGENT: req.agent,
                    TMPDIR: '/tmp',
                },
            });
            const killGroup = () => {
                if (child.pid) {
                    try {
                        process.kill(-child.pid, 'SIGKILL');
                    } catch {}
                }
            };
            const bufs = { stdout: [], stderr: [] },
                sizes = { stdout: 0, stderr: 0 };
            for (const k of ['stdout', 'stderr'])
                child[k].on('data', d => {
                    if (sizes[k] < capLimit) {
                        const take = Math.min(d.length, capLimit - sizes[k]);
                        bufs[k].push(take === d.length ? d : Buffer.from(d.subarray(0, take)));
                    }
                    sizes[k] += d.length;
                });
            let timedOut = false;
            const t = setTimeout(() => {
                timedOut = true;
                killGroup();
            }, req.timeout * 1000);
            signal?.addEventListener('abort', killGroup, { once: true });
            child.on('exit', killGroup);
            child.on('close', (code, exitSignal) => {
                clearTimeout(t);
                signal?.removeEventListener('abort', killGroup);
                killGroup();
                const o = clipUtf8(Buffer.concat(bufs.stdout), OUT_CAP),
                    e = clipUtf8(Buffer.concat(bufs.stderr), OUT_CAP);
                const res = {
                    exitCode: code,
                    signal: exitSignal,
                    timedOut,
                    stdout: o.text,
                    stderr: e.text,
                    truncated: o.truncated || e.truncated,
                    ms: Date.now() - started,
                };
                try {
                    fs.appendFileSync(logFile, logEntry(started, req, res));
                } catch {}
                resolve(res);
            });
            child.on('error', err => {
                clearTimeout(t);
                signal?.removeEventListener('abort', killGroup);
                resolve({
                    exitCode: null,
                    error: String(err.message).slice(0, 200),
                    stdout: '',
                    stderr: '',
                    ms: Date.now() - started,
                });
            });
        });
    return serveSharedMachine({ socketPath, run, concurrency: 4 });
}
