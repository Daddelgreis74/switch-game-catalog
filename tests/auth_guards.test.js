const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..');

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on('error', reject);
    });
}

function startServer(envOverrides) {
    const child = spawn(process.execPath, [path.join(APP_ROOT, 'server.js')], {
        cwd: APP_ROOT,
        env: { ...process.env, ...envOverrides },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    let exited = false;
    let exitCode = null;
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    const exitPromise = new Promise((resolve) => {
        child.once('exit', (code, signal) => {
            exited = true;
            exitCode = code ?? signal;
            resolve(exitCode);
        });
        child.once('error', (err) => {
            stderr += `\nspawn error: ${err.message}`;
            exited = true;
            resolve(-1);
        });
    });

    async function waitReady(baseUrl, timeoutMs = 10000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (exited) {
                throw new Error(`Server exited early (${exitCode}): ${stderr.slice(-500)}`);
            }
            try {
                const res = await fetch(`${baseUrl}/api/auth/me`);
                if (res.ok) return;
            } catch (_) {}
            await new Promise((r) => setTimeout(r, 120));
        }
        throw new Error(`Server readiness timeout. stderr=${stderr.slice(-500)}`);
    }

    async function stop() {
        if (exited) return;
        child.kill('SIGTERM');
        const timedOut = await Promise.race([
            exitPromise.then(() => false),
            new Promise((r) => setTimeout(() => r(true), 3000))
        ]);
        if (timedOut && !exited) {
            child.kill('SIGKILL');
            await exitPromise;
        }
    }

    return { waitReady, stop };
}

function cookieFrom(res) {
    const raw = res.headers.get('set-cookie') || '';
    return raw.split(';')[0];
}

async function login(baseUrl, username, password) {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
    });
    assert.equal(res.status, 200, `login failed for ${username}`);
    return cookieFrom(res);
}

test('RBAC guards, key persistence, permission tightening, and static key blocking across roles and restarts', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sgc-auth-test-'));
    const gamesDir = path.join(tmpRoot, 'games');
    const configDir = path.join(tmpRoot, 'config');
    const keysDir = path.join(tmpRoot, 'keys');
    const cacheDir = path.join(tmpRoot, 'cache');
    const keysPath = path.join(keysDir, 'prod.keys');
    const dbPath = path.join(configDir, 'games_db.json');
    const sqlitePath = path.join(configDir, 'catalog.db');
    fs.mkdirSync(gamesDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(keysDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    // Seed three dummy game files for moderator / coadmin / admin deletion tests.
    const seedGames = {};
    const gameFiles = {};
    for (const [k, tid] of [
        ['game_mod', '0100000000010000'],
        ['game_coadmin', '0100000000020000'],
        ['game_admin', '0100000000030000']
    ]) {
        const fp = path.join(gamesDir, `${k}.nsp`);
        fs.writeFileSync(fp, `dummy-${k}`);
        gameFiles[k] = fp;
        seedGames[k] = {
            titleId: tid,
            title: `Demo ${k}`,
            type: 'Base',
            fileName: `${k}.nsp`,
            filePath: fp,
            fileSize: 10,
            categories: ['Action'],
            languages: ['English']
        };
    }
    fs.writeFileSync(dbPath, JSON.stringify(seedGames));

    // Seed a legacy key file in isolated CACHE_DIR and an overly permissive 0o644 key file at keysPath.
    const legacyCacheKeys = path.join(cacheDir, 'prod.keys');
    const legacyContent = 'legacy_key = 00000000000000000000000000000000\n';
    fs.writeFileSync(legacyCacheKeys, legacyContent);
    fs.writeFileSync(keysPath, 'old_key = 11111111111111111111111111111111\n', { mode: 0o644 });
    fs.chmodSync(keysPath, 0o644);

    let port = await getFreePort();
    let baseUrl = `http://127.0.0.1:${port}`;
    const baseEnv = {
        GAMES_DIR: gamesDir,
        KEYS_PATH: keysPath,
        CACHE_DIR: cacheDir,
        DB_PATH: dbPath,
        SQLITE_PATH: sqlitePath
    };

    let srv = startServer({ ...baseEnv, PORT: String(port) });
    try {
        await srv.waitReady(baseUrl);

        // 1. Register admin (first user) and regular member, then create moderator & coadmin via admin API.
        const regAdmin = await fetch(`${baseUrl}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'adminuser', password: 'AdminPassword123!' })
        });
        assert.equal(regAdmin.status, 201);
        const adminCookie = cookieFrom(regAdmin);

        const regMember = await fetch(`${baseUrl}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'memberuser', password: 'MemberPassword123!' })
        });
        assert.equal(regMember.status, 201);
        const memberCookie = cookieFrom(regMember);

        for (const [uname, role] of [['moduser', 'moderator'], ['coadminuser', 'coadmin']]) {
            const r = await fetch(`${baseUrl}/api/admin/users`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
                body: JSON.stringify({ username: uname, password: 'RolePassword123!', role })
            });
            assert.equal(r.status, 201, `failed to create ${role}`);
        }
        const modCookie = await login(baseUrl, 'moduser', 'RolePassword123!');
        const coadminCookie = await login(baseUrl, 'coadminuser', 'RolePassword123!');

        // 2. Legacy key file in CACHE_DIR must return 404 over HTTP (raw and percent-encoded).
        assert.equal((await fetch(`${baseUrl}/cache/prod.keys`)).status, 404);
        assert.equal((await fetch(`${baseUrl}/cache/prod%2ekeys`)).status, 404);

        // 3. Anonymous callers receive 401 and mutate nothing.
        assert.equal((await fetch(`${baseUrl}/api/upload-keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ keysContent: 'anon_key = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n' })
        })).status, 401);
        assert.equal((await fetch(`${baseUrl}/api/games/0100000000010000/taxonomy`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ categories: ['Indie'], languages: ['German'] })
        })).status, 401);
        assert.equal((await fetch(`${baseUrl}/api/games/game_mod`, { method: 'DELETE' })).status, 401);
        assert.equal(fs.existsSync(gameFiles.game_mod), true);

        // 4. Low-privilege member receives 403 and mutates nothing.
        assert.equal((await fetch(`${baseUrl}/api/upload-keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
            body: JSON.stringify({ keysContent: 'member_key = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\n' })
        })).status, 403);
        assert.equal((await fetch(`${baseUrl}/api/games/0100000000010000/taxonomy`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
            body: JSON.stringify({ categories: ['Indie'], languages: ['German'] })
        })).status, 403);
        assert.equal((await fetch(`${baseUrl}/api/games/game_mod`, {
            method: 'DELETE',
            headers: { Cookie: memberCookie }
        })).status, 403);
        assert.equal(fs.existsSync(gameFiles.game_mod), true);
        assert.equal(fs.readFileSync(keysPath, 'utf8'), 'old_key = 11111111111111111111111111111111\n');

        // 5. Moderator, Co-Admin, and Admin all succeed on upload-keys, taxonomy update, and delete.
        for (const [label, cookie, gameKey, tid, cat] of [
            ['moderator', modCookie, 'game_mod', '0100000000010000', 'Indie'],
            ['coadmin', coadminCookie, 'game_coadmin', '0100000000020000', 'RPG'],
            ['admin', adminCookie, 'game_admin', '0100000000030000', 'Puzzle']
        ]) {
            const newKeys = `master_key_${label} = 0123456789ABCDEF0123456789ABCDEF\n`;
            const uk = await fetch(`${baseUrl}/api/upload-keys`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: cookie },
                body: JSON.stringify({ keysContent: newKeys })
            });
            assert.equal(uk.status, 200, `${label} upload-keys failed`);
            assert.equal(fs.readFileSync(keysPath, 'utf8'), newKeys);
            // Existing 0o644 key file must have permissions tightened to 0o600 on Unix.
            if (process.platform !== 'win32') {
                assert.equal(fs.statSync(keysPath).mode & 0o777, 0o600);
            }
            // Legacy cache key fixture must remain untouched (no new writes into public cache).
            assert.equal(fs.readFileSync(legacyCacheKeys, 'utf8'), legacyContent);

            const tx = await fetch(`${baseUrl}/api/games/${tid}/taxonomy`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Cookie: cookie },
                body: JSON.stringify({ categories: [cat], languages: ['German'] })
            });
            assert.equal(tx.status, 200, `${label} taxonomy update failed`);
            const txJson = await tx.json();
            assert.deepEqual(txJson.categories, [cat]);
            assert.deepEqual(txJson.languages, ['German']);

            // Verify taxonomy persisted in games_db.json before deleting.
            const persistedDb = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
            assert.deepEqual(persistedDb[gameKey].categories, [cat]);

            const dl = await fetch(`${baseUrl}/api/games/${gameKey}`, {
                method: 'DELETE',
                headers: { Cookie: cookie }
            });
            assert.equal(dl.status, 200, `${label} delete game failed`);
            assert.equal(fs.existsSync(gameFiles[gameKey]), false);
        }

        // 6. Restart server and verify uploaded keys remain active even after legacy cache removal.
        await srv.stop();
        fs.unlinkSync(legacyCacheKeys);
        assert.equal(fs.existsSync(legacyCacheKeys), false);
        assert.equal(fs.readFileSync(keysPath, 'utf8'), 'master_key_admin = 0123456789ABCDEF0123456789ABCDEF\n');
        port = await getFreePort();
        baseUrl = `http://127.0.0.1:${port}`;
        srv = startServer({ ...baseEnv, PORT: String(port) });
        await srv.waitReady(baseUrl);
        const catRes = await fetch(`${baseUrl}/api/catalog`);
        assert.equal(catRes.status, 200);
        const catAfterRestart = await catRes.json();
        assert.equal(Array.isArray(catAfterRestart.items), true);
        assert.equal(catAfterRestart.keysMissing, undefined);
        const gamesRes = await fetch(`${baseUrl}/api/games`);
        assert.equal(gamesRes.status, 200);
        const gamesAfterRestart = await gamesRes.json();
        assert.deepEqual(gamesAfterRestart, {});

        // 7. Read-only existing KEYS_PATH must return 500 rather than silently writing to a shadowed fallback.
        if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
            await srv.stop();
            fs.chmodSync(keysPath, 0o444);
            fs.chmodSync(keysDir, 0o555);
            try {
                port = await getFreePort();
                baseUrl = `http://127.0.0.1:${port}`;
                srv = startServer({ ...baseEnv, PORT: String(port) });
                await srv.waitReady(baseUrl);
                const roRes = await fetch(`${baseUrl}/api/upload-keys`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
                    body: JSON.stringify({ keysContent: 'ro_overwrite = CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC\n' })
                });
                assert.equal(roRes.status, 500);
            } finally {
                fs.chmodSync(keysDir, 0o755);
                fs.chmodSync(keysPath, 0o600);
            }
        }
    } finally {
        await srv.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});
