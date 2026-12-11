import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ASSETS, cap, startPoller, waitHealthy } from './shell-sandbox.js';

const HOME = '/root';
const RELAY_PORT = 7777;

async function readJson(file) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
        return null;
    }
}

async function writeJson(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

export function createFlooBackend({
    apiKey,
    image = 'node:22-bookworm',
    agentName,
    sharedDir,
    privateDir,
    loadClient,
    idlePauseMs = 180000,
    cohort,
    statePath,
    persist = true,
}) {
    let client, sbx, token, relayUrl, stopPoll, relayProc, restarting, pollArgs;
    let paused = false,
        busy = 0,
        idleTimer = null,
        pausing = null,
        waking = null;
    const env = () => ({
        HOME,
        PATH: `${HOME}/bin:/shared/tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
        TOOL_API_TOKEN: token,
        TOOL_RELAY_URL: `http://127.0.0.1:${RELAY_PORT}`,
        SHARED_TOOLS: '/shared/tools',
    });
    const exec = async (cmd, opts = {}) => {
        const proc = await sbx.exec(['bash', '-lc', cmd], { workdir: HOME, env: env(), ...opts });
        const [stdout, stderr, exitCode] = await Promise.all([
            proc.stdout.readText(),
            proc.stderr.readText(),
            proc.wait(),
        ]);
        return { exitCode, stdout, stderr };
    };
    const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = null;
        if (!idlePauseMs || busy > 0 || paused || !sbx) return;
        idleTimer = setTimeout(() => {
            pauseNow().catch(() => {});
        }, idlePauseMs);
        idleTimer.unref?.();
    };
    const pauseNow = () =>
        (pausing ??= (async () => {
            if (busy > 0 || paused || !sbx) return;
            stopPoll?.();
            stopPoll = null;
            try {
                await relayProc?.kill();
            } catch {}
            try {
                await sbx.experimentalPause();
                paused = true;
                pollArgs?.log?.(`floo sandbox ${sbx.sandboxId} paused after idle`);
            } catch (e) {
                pollArgs?.log?.(`floo pause failed: ${String(e?.message ?? e).slice(0, 160)}`);
                await startRelay().catch(() => {});
                if (pollArgs) stopPoll = startPoller({ relayUrl, token, ...pollArgs, onDead: restartRelay });
            }
        })().finally(() => {
            pausing = null;
        }));
    const wake = async () => {
        if (pausing) await pausing;
        if (!paused) return;
        await (waking ??= (async () => {
            await sbx.experimentalResume();
            paused = false;
            await startRelay();
            stopPoll = startPoller({ relayUrl, token, ...pollArgs, onDead: restartRelay });
            pollArgs?.log?.(`floo sandbox ${sbx.sandboxId} resumed`);
        })().finally(() => {
            waking = null;
        }));
    };
    const awake = async fn => {
        busy++;
        clearTimeout(idleTimer);
        try {
            await wake();
            return await fn();
        } finally {
            busy--;
            armIdle();
        }
    };
    const startRelay = async () => {
        relayProc = await sbx.exec(['node', '/opt/harness/relay.cjs', String(RELAY_PORT), token], {
            workdir: HOME,
            env: env(),
        });
        await waitHealthy(relayUrl, 30000);
    };
    const restartRelay = () =>
        (restarting ??= (async () => {
            try {
                await relayProc?.kill();
            } catch {}
            await startRelay();
        })().finally(() => {
            restarting = null;
        }));
    const backend = {
        kind: 'floo',
        get sandboxId() {
            return sbx?.sandboxId;
        },
        get paused() {
            return paused;
        },
        env,
        async start({ invoke, tools, log }) {
            client = loadClient ? await loadClient() : new (await import('floo-sandbox')).FlooClient({ apiKey });
            token = crypto.randomBytes(24).toString('hex');
            pollArgs = { invoke, log };
            const saved = persist && statePath ? await readJson(statePath) : null;
            if (saved?.sandboxId)
                try {
                    sbx = await client.sandboxes.fromId(saved.sandboxId);
                    if ((await sbx.poll()) !== null) throw new Error('sandbox has finished');
                    log?.(`floo sandbox ${saved.sandboxId} resumed from the last run`);
                    await exec("pkill -f '/opt/harness/relay[.]cjs' || true", { timeoutMs: 15000 }).catch(() => {});
                } catch (e) {
                    sbx = null;
                    log?.(
                        `floo sandbox ${saved.sandboxId} could not be resumed (${String(e?.message ?? e).slice(0, 160)}); creating a new one`,
                    );
                }
            if (!sbx) {
                const app = await client.apps.fromName('minecraft-agent-harness', { createIfMissing: true });
                sbx = await client.sandboxes.create(app, client.images.fromRegistry(image), {
                    experimentalPersistent: true,
                    encryptedPorts: [RELAY_PORT],
                });
                await sbx.setTags({ agent: agentName ?? '', cohort: cohort || '' }).catch(() => {});
            }
            if (persist && statePath)
                await writeJson(statePath, {
                    sandboxId: sbx.sandboxId,
                    agent: agentName,
                    updatedAt: new Date().toISOString(),
                });
            await sbx.filesystem.writeText(
                await fs.readFile(path.join(ASSETS, 'relay.cjs'), 'utf8'),
                '/opt/harness/relay.cjs',
            );
            await sbx.filesystem.writeText(JSON.stringify(tools), '/opt/harness/tools.json');
            await sbx.filesystem.writeText(await fs.readFile(path.join(ASSETS, 'tool'), 'utf8'), '/opt/harness/tool');
            await exec(
                'mkdir -p /shared/tools ~/bin && chmod +x /opt/harness/tool && ln -sf /opt/harness/tool ~/bin/tool',
                { timeoutMs: 30000 },
            );
            relayUrl = (await sbx.tunnels())[RELAY_PORT]?.url;
            if (!relayUrl) throw new Error(`floo sandbox has no tunnel for relay port ${RELAY_PORT}`);
            await startRelay();
            stopPoll = startPoller({ relayUrl, token, invoke, log, onDead: restartRelay });
            await backend.syncShared();
            await backend.pushPrivate();
            armIdle();
        },
        async syncShared() {
            if (!sharedDir) return;
            const dir = path.join(sharedDir, 'tools');
            let names = [];
            try {
                names = await fs.readdir(dir);
            } catch {
                return;
            }
            for (const n of names)
                if (/^[a-z][a-z0-9_-]{0,39}$/.test(n))
                    await sbx.filesystem.writeText(await fs.readFile(path.join(dir, n), 'utf8'), `/shared/tools/${n}`);
            if (names.length) await exec('chmod +x /shared/tools/* 2>/dev/null || true', { timeoutMs: 15000 });
        },
        async pushPrivate() {
            if (!privateDir) return;
            let names = [];
            try {
                names = await fs.readdir(privateDir);
            } catch {
                return;
            }
            for (const n of names)
                if (/^[a-z][a-z0-9_-]{0,39}$/.test(n))
                    await sbx.filesystem.writeText(
                        await fs.readFile(path.join(privateDir, n), 'utf8'),
                        `${HOME}/bin/${n}`,
                    );
            if (names.length) await exec(`chmod +x ${HOME}/bin/* 2>/dev/null || true`, { timeoutMs: 15000 });
        },
        async pullDir(remote, localDir) {
            await fs.mkdir(localDir, { recursive: true });
            let entries = [];
            try {
                entries = await sbx.filesystem.listFiles(remote);
            } catch {
                return;
            }
            for (const e of entries)
                if (e.type === 'file' && /^[a-z][a-z0-9_-]{0,39}$/.test(e.name))
                    await fs.writeFile(path.join(localDir, e.name), await sbx.filesystem.readText(e.path), {
                        mode: 0o755,
                    });
        },
        async pullShared() {
            if (sharedDir) await backend.pullDir('/shared/tools', path.join(sharedDir, 'tools'));
        },
        run(cmd, opts) {
            return awake(() => backend.runAwake(cmd, opts));
        },
        async runAwake(cmd, { timeoutMs, signal, outputBytes }) {
            const proc = await sbx.exec(['bash', '-lc', `export PATH="${env().PATH}"; ${cmd}`], {
                workdir: HOME,
                env: env(),
                timeoutMs,
            });
            const onAbort = () => proc.kill().catch(() => {});
            signal?.addEventListener('abort', onAbort, { once: true });
            try {
                const [stdout, stderr, exitCode] = await Promise.all([
                    proc.stdout.readText(),
                    proc.stderr.readText(),
                    proc.wait(),
                ]);
                await backend.pullShared().catch(() => {});
                if (privateDir) await backend.pullDir(`${HOME}/bin`, privateDir).catch(() => {});
                const timedOut = exitCode === -1;
                return {
                    exitCode: timedOut ? 124 : exitCode,
                    timedOut,
                    stdout: cap(stdout, outputBytes),
                    stderr: cap(timedOut ? `command timed out after ${timeoutMs}ms` : stderr, outputBytes),
                };
            } finally {
                signal?.removeEventListener('abort', onAbort);
            }
        },
        writeFile(rel, content) {
            return awake(() => sbx.filesystem.writeText(content, path.posix.join(HOME, rel)));
        },
        async close() {
            clearTimeout(idleTimer);
            idleTimer = null;
            stopPoll?.();
            if (pausing) await pausing.catch(() => {});
            try {
                await relayProc?.kill();
            } catch {}
            try {
                if (persist && !paused && sbx) {
                    await sbx.experimentalPause();
                    paused = true;
                } else if (!persist) await sbx?.terminate();
            } catch {}
            client?.close();
        },
    };
    return backend;
}
