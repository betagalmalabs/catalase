// Catalase — tests for main-process logic that needs no real window: the
// port-7432 netstat match, git status parsing, Stage all / commit scoping
// in a subfolder workspace, the git timeout, and the BYOK key store's
// handling of unreadable files. Plain Node `assert` like
// test-prompt-detector.js; `electron` is replaced with a small fake (paths
// into a temp dir, a reversible safeStorage) so the real modules load
// outside Electron. Git tests run against throwaway repos in the temp dir
// and are skipped when git can't be found. Nothing here touches port 7432,
// the real userData folder, or any repository of yours.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');

const TAG = '[test-main-process]';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-main-test-'));
const USER_DATA = path.join(TMP, 'userData');
fs.mkdirSync(USER_DATA);

// Fake safeStorage: "encrypts" by prefixing, so anything without the prefix
// fails to decrypt -- like a DPAPI blob from another Windows user, or a
// libsecret blob read under Electron's basic_text fallback.
const deprecated = (name) => () => { throw new Error(`safeStorage.${name} is deprecated in Electron: use the async API`); };
const tick = () => new Promise((resolve) => setImmediate(resolve)); // lets concurrent callers interleave, as the real async API does
const fakeSafeStorage = {
  available: true,
  backend: 'gnome_libsecret',
  isAsyncEncryptionAvailable() { return tick().then(() => this.available); },
  encryptStringAsync: async (s) => { await tick(); return Buffer.from(`ENC:${s}`); },
  decryptStringAsync: async (b) => {
    await tick();
    const s = b.toString();
    if (!s.startsWith('ENC:')) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.');
    return { shouldReEncrypt: false, result: s.slice(4) };
  },
  getSelectedStorageBackend() { return this.backend; },
  // The synchronous API is deprecated and will be removed: nothing may call it.
  isEncryptionAvailable: deprecated('isEncryptionAvailable'),
  encryptString: deprecated('encryptString'),
  decryptString: deprecated('decryptString'),
};
// One shared app object so tests can flip isPackaged (the updater reads it
// at call time). A fake electron-updater records what the code asks of it.
const fakeApp = { isPackaged: false, getVersion: () => '0.0.0-test', getPath: () => USER_DATA };
const { EventEmitter } = require('node:events');
const fakeAutoUpdater = Object.assign(new EventEmitter(), {
  checks: 0, installs: [], order: [],
  checkForUpdates() { this.checks++; return Promise.resolve(); },
  failInstall: false,
  quitAndInstall(...args) {
    this.installs.push(args);
    this.order.push('install');
    if (this.onInstall) this.onInstall();
    if (this.failInstall) throw new Error('installer could not start');
  },
});
const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron-updater') return { autoUpdater: fakeAutoUpdater };
  if (request === 'electron') {
    return {
      app: fakeApp,
      dialog: {},
      ipcMain: { handle() {}, on() {} },
      BrowserWindow: { getAllWindows: () => [] },
      safeStorage: fakeSafeStorage,
    };
  }
  return originalLoad.call(this, request, ...rest);
};

let passed = 0;
let failed = 0;
let skipped = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`${TAG} PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`${TAG} FAIL: ${name}`);
    console.error(`  ${err.message}`);
  }
}
function skip(name, why) {
  skipped++;
  console.log(`${TAG} SKIP: ${name} (${why})`);
}

// Runs fn with process.platform reporting `platform` (settingsStore reads
// it at call time to decide whether a Linux keyring could be involved).
function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  const restore = () => Object.defineProperty(process, 'platform', original);
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

function findGit() {
  const candidates = ['git'];
  if (process.platform === 'win32' && process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'Git', 'bin', 'git.exe'));
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch { /* try the next */ }
  }
  return null;
}

(async () => {
  // ---- aiBackend.js: which netstat rows count as listening on 7432 -------
  const { listeningPidsOnPort } = require('../main/aiBackend.js');

  await test('port match: only exact :7432 listeners, IPv4 and IPv6', () => {
    const netstat = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:7432         0.0.0.0:0              LISTENING       5340',
      '  TCP    [::1]:7432             [::]:0                 LISTENING       4444',
      '  TCP    0.0.0.0:17432          0.0.0.0:0              LISTENING       1111',
      '  TCP    127.0.0.1:27432        0.0.0.0:0              LISTENING       2222',
      '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       7432',
      '  TCP    127.0.0.1:50123        127.0.0.1:7432         ESTABLISHED     3333',
      '  TCP    127.0.0.1:7432         127.0.0.1:50123        ESTABLISHED     5340',
      '  TCP    127.0.0.1:7432         127.0.0.1:50999        TIME_WAIT       0',
      '  UDP    0.0.0.0:7432           *:*                                    6666',
    ].join('\r\n');
    assert.deepStrictEqual([...listeningPidsOnPort(netstat, 7432)].sort(), ['4444', '5340']);
  });

  await test('port match: works when Windows prints the state in another language', () => {
    const german = [
      '  TCP    127.0.0.1:7432         0.0.0.0:0              ABHÖREN          5340',
      '  TCP    0.0.0.0:17432          0.0.0.0:0              ABHÖREN          1111',
      '  TCP    127.0.0.1:7432         127.0.0.1:50123        HERGESTELLT      5340',
    ].join('\r\n');
    assert.deepStrictEqual([...listeningPidsOnPort(german, 7432)], ['5340']);
  });

  // ---- workspace.js: git status -z parsing -------------------------------
  const workspace = require('../main/workspace.js');

  await test('status parsing: unquoted names, renames, workspace-relative paths', () => {
    const out = [
      ' M packages/web/src/a.js',
      '?? packages/web/my notes.md',
      '?? packages/web/café notes.txt',
      'R  packages/web/new.js', 'packages/web/old.js',
      ' M README.md', // outside the open folder
      '',
    ].join('\0');
    assert.deepStrictEqual(workspace.parsePorcelainZ(out, 'packages/web/'), [
      { code: ' M', relPath: 'src/a.js' },
      { code: '??', relPath: 'my notes.md' },
      { code: '??', relPath: 'café notes.txt' },
      { code: 'R ', relPath: 'new.js' },
    ]);
  });

  // ---- gitPanel.js against throwaway repos -------------------------------
  const git = findGit();
  if (!git) {
    skip('git tests', 'git not found');
  } else {
    // Wrap runGit before gitPanel takes its reference, so a test can make
    // git reject --no-relative the way git older than 2.28 does: usage text
    // on stderr that doesn't name the option, exit code 129, and an error
    // message that -- like every execFile error -- repeats the command line.
    let rejectNoRelative = false;
    const realRunGit = workspace.runGit;
    workspace.runGit = (args, ...rest) => {
      if (rejectNoRelative && args.includes('--no-relative')) {
        const stderr = 'usage: git diff [<options>] [<commit>] [--] [<path>...]\n   or: git diff [<options>] --cached [<commit>] [--] [<path>...]\n';
        const error = Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${stderr}`), { code: 129 });
        return Promise.resolve({ error, stderr, stdout: '' });
      }
      return realRunGit(args, ...rest);
    };
    const gitPanel = require('../main/gitPanel.js');
    const g = (args, cwd) => execFileSync(git, args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    let repoCount = 0;
    function makeRepo() {
      const repo = path.join(TMP, `repo${repoCount++}`);
      const web = path.join(repo, 'web');
      fs.mkdirSync(web, { recursive: true });
      g(['init', '-q', repo], TMP);
      g(['config', 'user.email', 'test@example.com'], repo);
      g(['config', 'user.name', 'test'], repo);
      g(['config', 'core.autocrlf', 'false'], repo);
      fs.writeFileSync(path.join(repo, 'shared.txt'), 'one\ntwo\nthree\n');
      fs.writeFileSync(path.join(web, 'mine.txt'), 'a\nb\nc\n');
      g(['add', '.'], repo);
      g(['commit', '-q', '-m', 'init'], repo);
      return { repo, web, head: () => g(['rev-parse', 'HEAD'], repo).trim() };
    }

    await test('Stage all in a subfolder stages only that folder', async () => {
      const { repo, web } = makeRepo();
      fs.writeFileSync(path.join(repo, 'outside.txt'), 'x\n');
      fs.writeFileSync(path.join(web, 'inside.txt'), 'y\n');
      assert.deepStrictEqual(await gitPanel.stageAll(web), { ok: true });
      assert.deepStrictEqual(g(['diff', '--cached', '--name-only'], repo).trim().split('\n'), ['web/inside.txt']);
    });

    await test('commit refuses when files outside the folder are staged', async () => {
      const { repo, web, head } = makeRepo();
      fs.writeFileSync(path.join(repo, 'shared.txt'), 'changed\n');
      fs.writeFileSync(path.join(web, 'mine.txt'), 'changed\n');
      g(['add', '.'], repo);
      const before = head();
      const result = await gitPanel.commit(web, 'should be refused');
      assert.strictEqual(result.error && result.error.code, 'STAGED_OUTSIDE_FOLDER');
      assert.match(result.error.message, /shared\.txt/);
      assert.strictEqual(head(), before, 'nothing may be committed');
      g(['restore', '--staged', 'shared.txt'], repo);
      const retry = await gitPanel.commit(web, 'inside only');
      assert.strictEqual(retry.ok, true, JSON.stringify(retry.error));
      assert.notStrictEqual(head(), before, 'the in-folder commit should land once the outside file is unstaged');
    });

    await test('commit refuses a file moved into the folder from outside', async () => {
      const { repo, web, head } = makeRepo();
      g(['mv', 'shared.txt', 'web/shared.txt'], repo);
      const before = head();
      const result = await gitPanel.commit(web, 'move in');
      assert.strictEqual(result.error && result.error.code, 'STAGED_OUTSIDE_FOLDER');
      assert.strictEqual(head(), before);
    });

    await test('a rename entirely inside the folder still commits', async () => {
      const { repo, web } = makeRepo();
      g(['mv', 'web/mine.txt', 'web/renamed.txt'], repo);
      const result = await gitPanel.commit(web, 'rename inside');
      assert.strictEqual(result.ok, true, JSON.stringify(result.error));
    });

    await test('commit guard still sees outside files with diff.relative=true', async () => {
      const { repo, web } = makeRepo();
      g(['config', 'diff.relative', 'true'], repo);
      fs.writeFileSync(path.join(repo, 'shared.txt'), 'changed\n');
      g(['add', 'shared.txt'], repo);
      const result = await gitPanel.commit(web, 'should be refused');
      assert.strictEqual(result.error && result.error.code, 'STAGED_OUTSIDE_FOLDER');
    });

    // Must run before the fallback test below, which turns the flag off for
    // the rest of this process.
    await test('an unrelated git failure does not turn off --no-relative', async () => {
      const notRepo = path.join(TMP, 'not-a-repo');
      fs.mkdirSync(notRepo, { recursive: true });
      const failed = await gitPanel.commit(notRepo, 'nowhere to commit');
      assert.ok(failed.error, 'a commit outside any repository must fail');
      const { repo, web, head } = makeRepo();
      g(['config', 'diff.relative', 'true'], repo);
      fs.writeFileSync(path.join(repo, 'shared.txt'), 'changed\n');
      g(['add', 'shared.txt'], repo);
      const before = head();
      const result = await gitPanel.commit(web, 'should be refused');
      assert.strictEqual(result.error && result.error.code, 'STAGED_OUTSIDE_FOLDER', JSON.stringify(result));
      assert.strictEqual(head(), before);
    });

    await test('commit guard falls back when git rejects --no-relative (git < 2.28)', async () => {
      const { repo, web } = makeRepo();
      fs.writeFileSync(path.join(repo, 'shared.txt'), 'changed\n');
      g(['add', 'shared.txt'], repo);
      rejectNoRelative = true;
      try {
        const result = await gitPanel.commit(web, 'should be refused');
        assert.strictEqual(result.error && result.error.code, 'STAGED_OUTSIDE_FOLDER', JSON.stringify(result));
      } finally {
        rejectNoRelative = false;
      }
    });

    await test('commit from the repository root is unaffected', async () => {
      const { repo } = makeRepo();
      fs.writeFileSync(path.join(repo, 'shared.txt'), 'changed\n');
      g(['add', 'shared.txt'], repo);
      const result = await gitPanel.commit(repo, 'from root');
      assert.strictEqual(result.ok, true, JSON.stringify(result.error));
    });

    await test('a hung git call returns at its timeout and the queue keeps going', async () => {
      const hang = ['-c', 'alias.hang=!node -e "setTimeout(()=>{},20000)"', 'hang'];
      const started = Date.now();
      const result = await workspace.runGit(hang, TMP, { timeout: 1500 });
      assert.strictEqual(result.error && result.error.timedOut, true);
      assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
      const next = await workspace.runGit(['--version'], TMP);
      assert.ok(!next.error && /git version/.test(next.stdout));
    });

    await test('a failure that is not a timeout is not reported as one', async () => {
      const result = await workspace.runGit(['status'], path.join(TMP, 'no-such-folder'));
      assert.ok(result.error && !result.error.timedOut);
    });

    await test('Discard removes an untracked folder', async () => {
      const { repo, web } = makeRepo();
      fs.mkdirSync(path.join(web, 'newdir', 'deeper'), { recursive: true });
      fs.writeFileSync(path.join(web, 'newdir', 'deeper', 'x.txt'), 'x\n');
      const changes = await gitPanel.getChanges(web);
      const entry = changes.untracked.find((e) => /^newdir/.test(e.relPath));
      assert.ok(entry, JSON.stringify(changes));
      const result = await gitPanel.discardFile(web, entry.relPath);
      assert.deepStrictEqual(result, { ok: true });
      assert.ok(!fs.existsSync(path.join(web, 'newdir')));
      assert.ok(fs.existsSync(path.join(repo, 'shared.txt')));
    });

    await test('Discard refuses the folder itself or a path above it', async () => {
      const { web } = makeRepo();
      fs.writeFileSync(path.join(web, 'keep.txt'), 'untracked\n');
      fs.writeFileSync(path.join(web, 'mine.txt'), 'edited\n');
      for (const p of ['.', './', '', '..', '../shared.txt', path.join(web, 'mine.txt')]) {
        const result = await gitPanel.discardFile(web, p);
        assert.strictEqual(result.error && result.error.code, 'INVALID_PATH', `${JSON.stringify(p)} -> ${JSON.stringify(result)}`);
      }
      assert.ok(fs.existsSync(path.join(web, 'keep.txt')));
      assert.strictEqual(fs.readFileSync(path.join(web, 'mine.txt'), 'utf-8'), 'edited\n');
    });
  }

  // ---- settingsStore.js: unreadable key files ----------------------------
  const store = require('../main/settingsStore.js');
  const keyFile = path.join(USER_DATA, 'catalase-keys.enc');
  const asideCount = () => fs.readdirSync(USER_DATA).filter((n) => n.startsWith('catalase-keys.enc.unreadable-')).length;
  const reset = () => {
    for (const name of fs.readdirSync(USER_DATA)) fs.rmSync(path.join(USER_DATA, name), { force: true });
    fakeSafeStorage.available = true;
    fakeSafeStorage.backend = 'gnome_libsecret';
  };

  await test('key store: save and read back, no temp file left', async () => {
    reset();
    await store.setKey('openai', 'sk-test-1234567890');
    assert.strictEqual(await store.getKey('openai'), 'sk-test-1234567890');
    assert.ok(!fs.existsSync(`${keyFile}.tmp`));
  });

  await test('key store: a file this keychain cannot decrypt is kept aside, and saving works again', async () => {
    reset();
    await withPlatform('win32', async () => {
      fs.writeFileSync(keyFile, 'blob-from-another-windows-user');
      const listed = await store.listKeys();
      assert.ok(Object.values(listed).every((k) => !k.configured));
      assert.strictEqual(asideCount(), 1);
      await store.setKey('anthropic', 'sk-ant-abcdefghijkl');
      assert.strictEqual(await store.getKey('anthropic'), 'sk-ant-abcdefghijkl');
    });
  });

  for (const [label, content] of [['null', 'null'], ['an array', '["k"]'], ['a string', '"k"'], ['truncated JSON', '{"openai":"sk-']]) {
    await test(`key store: content that is ${label} is kept aside`, async () => {
      reset();
      fs.writeFileSync(keyFile, `ENC:${content}`);
      assert.ok(Object.values(await store.listKeys()).every((k) => !k.configured));
      assert.strictEqual(asideCount(), 1);
    });
  }

  await test('key store: a file that cannot be moved aside still lets the list load and a save replace it', async () => {
    reset();
    await withPlatform('win32', async () => {
      fs.writeFileSync(keyFile, 'blob-from-another-windows-user');
      const realRename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (from === keyFile) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        return realRename(from, to);
      };
      try {
        await store.listKeys();
        assert.strictEqual(fs.readFileSync(keyFile, 'utf-8'), 'blob-from-another-windows-user');
        await store.setKey('openai', 'sk-test-0000000000');
      } finally {
        fs.renameSync = realRename;
      }
      assert.strictEqual(await store.getKey('openai'), 'sk-test-0000000000');
    });
  });

  await test('key store (Linux): keyring unavailable leaves the file alone and blocks saving', async () => {
    reset();
    await withPlatform('linux', async () => {
      await store.setKey('openai', 'sk-test-keyring-1'); // saved under gnome_libsecret
      const saved = fs.readFileSync(keyFile);
      // Next session: no keyring, Electron falls back to basic_text, and the
      // libsecret blob no longer decrypts.
      fakeSafeStorage.backend = 'basic_text';
      const realDecrypt = fakeSafeStorage.decryptStringAsync;
      fakeSafeStorage.decryptStringAsync = async () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.'); };
      try {
        assert.ok(Object.values(await store.listKeys()).every((k) => !k.configured));
        assert.strictEqual(asideCount(), 0, 'the file must not be moved');
        await assert.rejects(() => store.setKey('google', 'AIza-test'), /keyring \(gnome_libsecret\)/);
        assert.deepStrictEqual(fs.readFileSync(keyFile), saved, 'the saved keys must not be overwritten');
      } finally {
        fakeSafeStorage.decryptStringAsync = realDecrypt;
      }
      // Keyring back: the keys are there again.
      fakeSafeStorage.backend = 'gnome_libsecret';
      assert.strictEqual(await store.getKey('openai'), 'sk-test-keyring-1');
    });
  });

  await test('key store (Linux): a file saved before the backend was recorded is still protected', async () => {
    reset();
    await withPlatform('linux', async () => {
      fs.writeFileSync(keyFile, 'libsecret-blob-without-a-record');
      fakeSafeStorage.backend = 'basic_text';
      await store.listKeys();
      assert.strictEqual(asideCount(), 0);
      await assert.rejects(() => store.setKey('openai', 'sk-x'), /system keyring/);
    });
  });

  await test('key store (Linux): a genuinely bad file under the recorded keyring is still kept aside', async () => {
    reset();
    await withPlatform('linux', async () => {
      await store.setKey('openai', 'sk-test-keyring-2'); // records gnome_libsecret
      fs.writeFileSync(keyFile, 'corrupted');
      await store.listKeys();
      assert.strictEqual(asideCount(), 1);
    });
  });

  await test('key store: keychain unavailable is still an error and leaves the file alone', async () => {
    reset();
    await store.setKey('openai', 'sk-test-3333333333');
    fakeSafeStorage.available = false;
    await assert.rejects(() => store.listKeys(), /not available/);
    assert.strictEqual(asideCount(), 0);
    fakeSafeStorage.available = true;
    assert.strictEqual(await store.getKey('openai'), 'sk-test-3333333333');
  });

  await test('key store (Linux): "Replace saved keys" keeps the old file and saves', async () => {
    reset();
    await withPlatform('linux', async () => {
      await store.setKey('openai', 'sk-test-keyring-4'); // saved under gnome_libsecret
      const saved = fs.readFileSync(keyFile);
      fakeSafeStorage.backend = 'kwallet5'; // moved to KDE for good
      const realDecrypt = fakeSafeStorage.decryptStringAsync;
      fakeSafeStorage.decryptStringAsync = async (b) => {
        if (b.equals(saved)) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.');
        return realDecrypt(b);
      };
      try {
        let blocked;
        try {
          await store.setKey('google', 'AIza-test');
        } catch (err) {
          blocked = err;
        }
        assert.strictEqual(blocked && blocked.code, store.KEYRING_UNAVAILABLE);
        assert.match(blocked.message, /Replace saved keys/);
        await store.setKey('google', 'AIza-test', { replaceUnreadable: true });
        assert.strictEqual(await store.getKey('google'), 'AIza-test');
        const aside = fs.readdirSync(USER_DATA).filter((n) => n.startsWith('catalase-keys.enc.unreadable-'));
        assert.strictEqual(aside.length, 1);
        assert.deepStrictEqual(fs.readFileSync(path.join(USER_DATA, aside[0])), saved, 'the old keys must be kept');
        assert.strictEqual(fs.readFileSync(path.join(USER_DATA, 'catalase-keys.backend'), 'utf-8'), 'kwallet5');
      } finally {
        fakeSafeStorage.decryptStringAsync = realDecrypt;
      }
    });
  });

  await test('key store (Linux): replace stops if the old file cannot be moved aside', async () => {
    reset();
    await withPlatform('linux', async () => {
      fs.writeFileSync(keyFile, 'libsecret-blob');
      fakeSafeStorage.backend = 'basic_text';
      const realRename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (from === keyFile) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        return realRename(from, to);
      };
      try {
        await assert.rejects(() => store.setKey('openai', 'sk-x', { replaceUnreadable: true }), /nothing was changed/);
      } finally {
        fs.renameSync = realRename;
      }
      assert.strictEqual(fs.readFileSync(keyFile, 'utf-8'), 'libsecret-blob');
    });
  });

  await test('key store: saves made at the same time are all kept', async () => {
    reset();
    await Promise.all([
      store.setKeyAccount('openai', { name: 'Personal', key: 'sk-one-1111111111' }),
      store.setKeyAccount('openai', { name: 'Work', key: 'sk-two-2222222222' }),
      store.setKeyAccount('google', { name: 'Default', key: 'AIza-three-333333' }),
    ]);
    const accounts = await store.listKeyAccounts();
    assert.deepStrictEqual(accounts.openai.map((a) => a.name).sort(), ['Personal', 'Work']);
    assert.strictEqual(accounts.google.length, 1);
  });

  await test('key store: one failed call does not block the ones after it', async () => {
    reset();
    await assert.rejects(() => store.setKeyAccount('nope', { name: 'x', key: 'y' }), /Unknown provider/);
    await store.setKey('openai', 'sk-after-failure-1');
    assert.strictEqual(await store.getKey('openai'), 'sk-after-failure-1');
  });

  // ---- aiBackend.js: making the bundled binary executable ------------------
  {
    const aiBackendMod = require('../main/aiBackend.js');
    const resDir = path.join(TMP, 'resources');
    const exeFile = path.join(resDir, 'ai-backend', 'ai-backend');
    fs.mkdirSync(path.dirname(exeFile), { recursive: true });
    const hadResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    process.resourcesPath = resDir;
    let denial = () => Object.assign(new Error(`EPERM: operation not permitted, chmod '${exeFile}'`), { code: 'EPERM' });
    // Runs prepareExecutable() with chmod failing as it does for a root-owned file; returns what it logged.
    const runWithChmodDenied = () => {
      const realChmod = fs.chmodSync;
      const realError = console.error;
      const logged = [];
      let chmodCalls = 0;
      fs.chmodSync = () => { chmodCalls++; throw denial(); };
      console.error = (...args) => logged.push(args.join(' '));
      try {
        withPlatform('linux', () => aiBackendMod.prepareExecutable());
      } finally {
        fs.chmodSync = realChmod;
        console.error = realError;
      }
      return { logged, chmodCalls };
    };

    await test('aiBackend: an already-executable binary is left alone, with no chmod and no error (root-owned .deb install)', () => {
      fs.writeFileSync(exeFile, '#!/bin/sh\n', { mode: 0o755 });
      fs.chmodSync(exeFile, 0o755);
      const { logged, chmodCalls } = runWithChmodDenied();
      assert.strictEqual(chmodCalls, 0);
      assert.deepStrictEqual(logged, []);
    });

    await test('aiBackend: a binary that is not executable and cannot be fixed is reported with what to do', () => {
      if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root can execute anything it can read
      fs.chmodSync(exeFile, 0o644);
      const { logged, chmodCalls } = runWithChmodDenied();
      assert.strictEqual(chmodCalls, 1);
      assert.strictEqual(logged.length, 1);
      assert.match(logged[0], /not executable/);
      assert.match(logged[0], /Reinstalling/);
    });

    await test('aiBackend: on a read-only filesystem (AppImage) the message says the AppImage must be rebuilt, not to use sudo', () => {
      if (typeof process.getuid === 'function' && process.getuid() === 0) return;
      fs.chmodSync(exeFile, 0o644);
      denial = () => Object.assign(new Error(`EROFS: read-only file system, chmod '${exeFile}'`), { code: 'EROFS' });
      const { logged } = runWithChmodDenied();
      assert.strictEqual(logged.length, 1);
      assert.match(logged[0], /read-only/);
      assert.match(logged[0], /AppImage must be rebuilt/);
      assert.ok(!/sudo/.test(logged[0]));
    });

    await test('aiBackend: a binary that is not executable is fixed when chmod is allowed', () => {
      fs.chmodSync(exeFile, 0o644);
      withPlatform('linux', () => aiBackendMod.prepareExecutable());
      fs.accessSync(exeFile, fs.constants.X_OK);
    });

    if (hadResourcesPath) Object.defineProperty(process, 'resourcesPath', hadResourcesPath); else delete process.resourcesPath;
  }

  // ---- aiBackend.js: Linux /proc/net/tcp rows ----------------------------
  const { listeningInodesOnPort } = require('../main/aiBackend.js');

  await test('Linux port match: only LISTEN sockets on exactly 7432', () => {
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1D08 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41111 1 0000000000000000 100 0 0 10 0',
      '   1: 0100007F:1D08 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 42222 1 0000000000000000 20 4 30 10 -1',
      '   2: 0100007F:4428 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 43333 1 0000000000000000 100 0 0 10 0',
      '   3: 0100007F:1D08 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 0 1 0000000000000000 100 0 0 10 0',
    ].join('\n');
    assert.deepStrictEqual([...listeningInodesOnPort(tcp, 7432)], ['41111']); // 4428 hex = 17448; inode 0 = no owner
    const tcp6 = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000001000000:1D08 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51111 1 0000000000000000 100 0 0 10 0',
    ].join('\n');
    assert.deepStrictEqual([...listeningInodesOnPort(tcp6, 7432)], ['51111']);
  });

  // ---- prPanel.js: gh timeouts and failure text --------------------------
  const { describePrError } = require('../main/prPanel.js');
  const killed = (cmd) => Object.assign(new Error(`Command failed: ${cmd}`), { killed: true, code: null, signal: 'SIGTERM', stderr: '' });

  await test('gh: a timed-out auth check says it could not reach GitHub', () => {
    assert.strictEqual(describePrError(killed('gh auth status'), undefined, { step: 'auth' }).code, 'GH_AUTH_CHECK_TIMEOUT');
  });

  await test('gh: a timed-out pr create says the PR may exist, without the command line', () => {
    const e = describePrError(killed('gh pr create --title T --body SECRET-BODY'), 'h', { step: 'create' });
    assert.strictEqual(e.code, 'PR_CREATE_TIMEOUT');
    assert.ok(!JSON.stringify(e).includes('SECRET-BODY'));
  });

  await test('gh: a failure with no stderr never echoes the command line', () => {
    const err = Object.assign(new Error('Command failed: gh pr create --title T --body SECRET-BODY'), { code: 1, stderr: '' });
    const e = describePrError(err, 'h', { step: 'create' });
    assert.strictEqual(e.message, 'Pull request creation failed.');
    const withStderr = describePrError(Object.assign(err, { stderr: '\nGraphQL: base branch not found\n' }), 'h', { step: 'create' });
    assert.strictEqual(withStderr.message, 'GraphQL: base branch not found');
  });

  // ---- previewServer.js: overlapping starts and containment --------------
  const preview = require('../main/previewServer.js');
  const http = require('node:http');
  const get = (port, p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  const site = path.join(TMP, 'site');
  const outside = path.join(TMP, 'outside');
  fs.mkdirSync(site);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(site, 'index.html'), '<p>site</p>');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');

  await test('preview: two overlapping starts leave one working server and no exception', async () => {
    const uncaught = [];
    const onUncaught = (err) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      const [first, second] = await Promise.all([preview.start(site), preview.start(site)]);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepStrictEqual(uncaught, []);
      const info = preview.info();
      assert.ok(info && info.port);
      assert.strictEqual(second.port, info.port);
      assert.strictEqual(first, null, 'the replaced start reports null');
      assert.strictEqual((await get(info.port, '/')).status, 200);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  await test('preview: a link inside the workspace pointing outside it is refused', async () => {
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(site, 'docs'), process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch (err) {
      skip('preview link test', `could not create a link: ${err.message}`);
    }
    if (!linked) return;
    const { port } = await preview.start(site);
    const res = await get(port, '/docs/secret.txt');
    assert.strictEqual(res.status, 403);
    assert.ok(!res.body.includes('SECRET'));
    assert.strictEqual((await get(port, '/docs/')).status, 403);
    assert.strictEqual((await get(port, '/index.html')).status, 200);
    // The URL parser folds %2e%2e into the path before the guard sees it,
    // so this lands inside the workspace (404) -- either way, never served.
    const encoded = await get(port, '/%2e%2e/outside/secret.txt');
    assert.ok(encoded.status === 403 || encoded.status === 404, String(encoded.status));
    assert.ok(!encoded.body.includes('SECRET'));
  });

  await test('preview: a workspace at a drive or filesystem root serves files', async () => {
    const root = path.parse(TMP).root;
    const { port } = await preview.start(root);
    const rel = path.relative(root, path.join(site, 'index.html')).split(path.sep).map(encodeURIComponent).join('/');
    const res = await get(port, `/${rel}`);
    assert.strictEqual(res.status, 200, res.body);
    assert.strictEqual(res.body, '<p>site</p>');
  });
  preview.stop();

  // ---- auto-updater ----
  const updater = require('../main/updater.js');
  const withEnv = (key, value, fn) => {
    const prev = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    try { return fn(); } finally { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; }
  };

  // Official builds update from the gate; the feed URL comes from app-update.yml. Tests point at a fake one.
  const updateAuth = require('../main/updateAuth.js');
  updateAuth.configure({ feedUrl: 'https://gate.test/v1/updates' });
  await updateAuth.init({});

  await test('updater: unsupported in dev, on a .deb, and off Windows/Linux; supported on win32 and AppImage', () => {
    fakeApp.isPackaged = false;
    assert.match(updater.unsupportedReason(), /development/);
    fakeApp.isPackaged = true;
    withPlatform('win32', () => assert.strictEqual(updater.unsupportedReason(), null));
    withPlatform('linux', () => {
      withEnv('APPIMAGE', undefined, () => assert.match(updater.unsupportedReason(), /AppImage/));
      withEnv('APPIMAGE', '/x/Catalase.AppImage', () => assert.strictEqual(updater.unsupportedReason(), null));
    });
    withPlatform('darwin', () => assert.match(updater.unsupportedReason(), /not available/));
    withPlatform('win32', () => withEnv('PORTABLE_EXECUTABLE_FILE', 'C:/x/Catalase-Portable.exe', () => assert.match(updater.unsupportedReason(), /portable/)));
    fakeApp.isPackaged = false;
  });

  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const setPlatform = (v) => Object.defineProperty(process, 'platform', { value: v });
  await test('updater: an unsupported install never loads electron-updater or checks', async () => {
    fakeApp.isPackaged = false;
    const before = fakeAutoUpdater.checks;
    const result = await updater.checkForUpdates();
    assert.strictEqual(result.status, 'unsupported');
    assert.strictEqual(fakeAutoUpdater.checks, before);
    assert.strictEqual(updater.getState().status, 'unsupported');
  });

  setPlatform('win32'); // held for the async tests below; restored after the block

  // ---- activation for official updates ----
  const authCalls = [];
  const opened = [];
  let authScript = [];
  const timers = [];
  updateAuth.configure({
    openExternal: async (u) => { opened.push(u); },
    setTimer: (fn) => { const t = { fn }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    fetch: async (url, init) => {
      authCalls.push({ url, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
      const next = authScript.shift();
      return { status: next.status, json: async () => next.body };
    },
  });
  const reply = (status, body) => authScript.push({ status, body });
  const tick = async () => { const t = timers.pop(); assert.ok(t, 'no poll timer is armed'); await t.fn(); await new Promise((r) => setImmediate(r)); };
  const tokenOnDisk = () => { try { return fs.readFileSync(path.join(USER_DATA, 'update-auth.enc')); } catch { return null; } };
  async function activateForTest(token = 'ctl_test_token_aaaaaaaaaaaaaaaaaaaa') {
    reply(200, { device_code: 'dev1', user_code: 'BCDF-GHJK', verification_uri: 'https://gate.test/activate', verification_uri_complete: 'https://gate.test/activate?code=BCDF-GHJK', interval: 5, expires_in: 600 });
    await updateAuth.activate();
    reply(200, { token, email: 'a@example.com' });
    await tick();
  }

  await test('activation: without a token an update check makes no request and asks to activate', async () => {
    fakeApp.isPackaged = true;
    updater.init({ onState: () => {} });
    const before = fakeAutoUpdater.checks;
    const r = await updater.checkForUpdates();
    assert.strictEqual(r.status, 'needs-activation');
    assert.match(r.message, /Activate updates/);
    assert.strictEqual(fakeAutoUpdater.checks, before);
    assert.strictEqual(updateAuth.authHeaders(), null);
    updater.stop();
  });

  await test('activation: the device-code flow stores an encrypted token and opens the approval page', async () => {
    authCalls.length = 0; opened.length = 0;
    reply(200, { device_code: 'dev1', user_code: 'BCDF-GHJK', verification_uri: 'https://gate.test/activate', verification_uri_complete: 'https://gate.test/activate?code=BCDF-GHJK', interval: 5, expires_in: 600 });
    const st = await updateAuth.activate();
    assert.strictEqual(st.state, 'pending');
    assert.strictEqual(st.userCode, 'BCDF-GHJK');
    assert.deepStrictEqual(opened, ['https://gate.test/activate?code=BCDF-GHJK']);
    assert.match(authCalls[0].body.install_id, /^[A-Za-z0-9-]{16,64}$/);
    reply(400, { error: 'authorization_pending' }); await tick();
    assert.strictEqual(updateAuth.getStatus().state, 'pending');
    reply(400, { error: 'slow_down' }); await tick();
    reply(200, { token: 'ctl_test_token_aaaaaaaaaaaaaaaaaaaa', email: 'a@example.com' }); await tick();
    const st2 = updateAuth.getStatus();
    assert.strictEqual(st2.state, 'active');
    assert.strictEqual(st2.email, 'a@example.com');
    assert.deepStrictEqual(updateAuth.authHeaders(), { Authorization: 'Bearer ctl_test_token_aaaaaaaaaaaaaaaaaaaa' });
    const disk = tokenOnDisk();
    assert.ok(disk && disk.toString().startsWith('ENC:'), 'the token file is encrypted');
    assert.ok(!fs.readFileSync(path.join(USER_DATA, 'install-id'), 'utf8').includes('ctl_'));
    assert.strictEqual(authCalls.at(-1).body.install_id, authCalls[0].body.install_id, 'the install id stays the same across polls');
  });

  await test('activation: the updater sends the token with the check', async () => {
    updater.init({ onState: () => {} });
    await updater.checkForUpdates();
    assert.deepStrictEqual(fakeAutoUpdater.requestHeaders, { Authorization: 'Bearer ctl_test_token_aaaaaaaaaaaaaaaaaaaa' });
    updater.stop();
  });

  await test('activation: a 401 from the gate clears the token and shows the activate state, quietly', async () => {
    fakeAutoUpdater.emit('error', new Error('Cannot download "https://gate.test/v1/updates/alpha.yml", status 401: Unauthorized'));
    const s2 = updater.getState();
    assert.strictEqual(s2.status, 'needs-activation');
    assert.strictEqual(updateAuth.hasToken(), false);
    assert.strictEqual(tokenOnDisk(), null);
    assert.match(updateAuth.getStatus().message, /no longer valid/);
  });

  await test('activation: install limit and expiry are reported, and a failed save writes nothing', async () => {
    reply(200, { device_code: 'dev2', user_code: 'BCDF-GHJK', interval: 5, expires_in: 600, verification_uri: 'https://gate.test/activate' });
    await updateAuth.activate();
    reply(403, { error: 'install_limit', message: 'This account already has 5 activated installs.' }); await tick();
    assert.strictEqual(updateAuth.getStatus().state, 'error');
    assert.match(updateAuth.getStatus().message, /5 activated/);
    fakeSafeStorage.available = false;
    reply(200, { device_code: 'dev3', user_code: 'BCDF-GHJK', interval: 5, expires_in: 600, verification_uri: 'https://gate.test/activate' });
    await updateAuth.activate();
    reply(200, { token: 'ctl_never_stored_aaaaaaaaaaaaaaaaaa', email: 'a@example.com' }); await tick();
    fakeSafeStorage.available = true;
    assert.strictEqual(updateAuth.getStatus().state, 'error');
    assert.strictEqual(tokenOnDisk(), null, 'a token is never written without a secure store');
  });

  await test('activation: a build without a feed (from source) shows no activation and reports why', async () => {
    updateAuth.configure({ feedUrl: '' });
    fakeApp.isPackaged = true;
    assert.match(updater.unsupportedReason(), /made from source/);
    assert.strictEqual(updateAuth.getStatus().gated, false);
    const before = authCalls.length;
    await updateAuth.activate();
    assert.strictEqual(authCalls.length, before, 'no request to any server');
    updateAuth.configure({ feedUrl: 'https://gate.test/v1/updates' });
    fakeApp.isPackaged = false;
  });

  await test('activation: deactivating removes the token and asks the gate to free the slot', async () => {
    await activateForTest();
    authCalls.length = 0;
    reply(200, { ok: true });
    await updateAuth.deactivate();
    assert.strictEqual(updateAuth.hasToken(), false);
    assert.strictEqual(authCalls[0].url, 'https://gate.test/v1/tokens/self-revoke');
    assert.strictEqual(authCalls[0].headers.Authorization, 'Bearer ctl_test_token_aaaaaaaaaaaaaaaaaaaa');
    await activateForTest(); // the rest of the updater tests run activated
    assert.strictEqual(updateAuth.getStatus().state, 'active');
  });
  await test('updater: events drive the state machine, and nothing installs by itself', async () => {
    fakeApp.isPackaged = true;
    const seen = [];
    updater.init({ onState: (s) => seen.push(s.status), prepare: async () => { fakeAutoUpdater.order.push('prepare'); } });
    {
      await updater.checkForUpdates();
      fakeAutoUpdater.emit('checking-for-update');
      fakeAutoUpdater.emit('update-available', { version: '0.0.2-alpha' });
      fakeAutoUpdater.emit('download-progress', { percent: 41.6 });
      assert.strictEqual(updater.getState().percent, 42);
      fakeAutoUpdater.emit('update-downloaded', { version: '0.0.2-alpha' });
      assert.deepStrictEqual(seen.filter((x, i) => x !== seen[i - 1]), ['checking', 'downloading', 'downloaded']);
      assert.strictEqual(fakeAutoUpdater.autoInstallOnAppQuit, false, 'must not install on quit unasked');
      // '0.0.0-test' is not a channel version, so it follows the stable feed
      assert.strictEqual(fakeAutoUpdater.allowPrerelease, false);
      assert.strictEqual(fakeAutoUpdater.channel, 'latest');
      assert.strictEqual(fakeAutoUpdater.installs.length, 0);
      // a check while an update is already downloaded must not restart the cycle
      const checksBefore = fakeAutoUpdater.checks;
      await updater.checkForUpdates();
      assert.strictEqual(fakeAutoUpdater.checks, checksBefore);
    }
    updater.stop();
  });

  await test('updater: install tears down first, then quitAndInstall exactly once', async () => {
    fakeAutoUpdater.order.length = 0;
    const result = await updater.installUpdate();
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install']);
    assert.deepStrictEqual(fakeAutoUpdater.installs[0], [true, true]);
    updater.markQuitting(); // the real app exits here; clear the pending install and its watchdog
  });

  // An install that does not happen must undo prepare()'s teardown and leave
  // "Restart to update" available. Three signals can report it: quitAndInstall
  // throwing, an 'error' event while the install is pending, and the app still
  // running after the watchdog delay. The watchdog runs on a fake scheduler so
  // these tests use no real timers.
  const fakeScheduler = {
    timers: [],
    schedule(fn, ms) { const t = { fn, ms, cancelled: false, fired: false }; this.timers.push(t); return t; },
    cancel(t) { if (t) t.cancelled = true; },
    active() { return this.timers.filter((t) => !t.cancelled && !t.fired); },
    async fire() {
      const t = this.active().pop();
      assert.ok(t, 'no watchdog is armed');
      t.fired = true;
      t.fn();
      await flush();
    },
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  async function armDownloadedUpdate() {
    fakeAutoUpdater.order.length = 0;
    fakeAutoUpdater.onInstall = null;
    fakeScheduler.timers.length = 0;
    updater.init({
      onState: () => {},
      prepare: async () => { fakeAutoUpdater.order.push('prepare'); },
      recover: async () => { fakeAutoUpdater.order.push('recover'); },
      scheduler: fakeScheduler,
    });
    fakeAutoUpdater.emit('update-downloaded', { version: '0.0.3-alpha' });
  }

  await test('updater: a throwing quitAndInstall restores the backend and keeps the update installable', async () => {
    await armDownloadedUpdate();
    fakeAutoUpdater.failInstall = true;
    let result;
    try {
      result = await updater.installUpdate();
    } finally {
      fakeAutoUpdater.failInstall = false;
    }
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /could not be installed/);
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install', 'recover']);
    assert.strictEqual(updater.getState().status, 'downloaded', 'the update must stay on offer');
    assert.match(updater.getState().installError, /could not be installed/);
    assert.match(updater.getState().installError, /terminals were closed/, 'the message says what was lost');
    assert.strictEqual(updater.getState().installing, false);
    // and the user can try again
    fakeAutoUpdater.order.length = 0;
    const retry = await updater.installUpdate();
    assert.strictEqual(retry.ok, true);
    assert.strictEqual(updater.getState().installError, null, 'a new attempt clears the old error');
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install']);
    updater.markQuitting();
  });

  await test('updater: an error event after the install started is recovered, once', async () => {
    await armDownloadedUpdate();
    const result = await updater.installUpdate();
    assert.strictEqual(result.ok, true);
    fakeAutoUpdater.emit('error', new Error('spawn failed'));
    fakeAutoUpdater.emit('error', new Error('spawn failed again'));
    await flush();
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install', 'recover']);
    assert.strictEqual(updater.getState().status, 'downloaded');
    assert.ok(updater.getState().installError);
    assert.strictEqual(fakeScheduler.active().length, 0, 'the failure cancels the watchdog');
  });

  await test('updater: an install that never takes over is recovered by the watchdog', async () => {
    await armDownloadedUpdate();
    const result = await updater.installUpdate();
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install']);
    await fakeScheduler.fire();
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install', 'recover']);
    assert.strictEqual(updater.getState().status, 'downloaded');
    assert.ok(updater.getState().installError);
  });

  await test('updater: quitting cancels the watchdog', async () => {
    await armDownloadedUpdate();
    await updater.installUpdate();
    updater.markQuitting();
    assert.strictEqual(fakeScheduler.active().length, 0);
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install']);
  });

  await test('updater: a second install while one is in flight is refused and arms no second watchdog', async () => {
    await armDownloadedUpdate();
    const [first, second] = await Promise.all([updater.installUpdate(), updater.installUpdate()]);
    assert.strictEqual(first.ok, true);
    assert.strictEqual(second.ok, false);
    assert.match(second.error, /already being installed/);
    assert.strictEqual(fakeAutoUpdater.order.filter((x) => x === 'install').length, 1);
    assert.strictEqual(fakeScheduler.active().length, 1);
    updater.markQuitting();
  });

  await test('updater: a slow quit that has begun is waited out, but not forever', async () => {
    await armDownloadedUpdate();
    await updater.installUpdate();
    updater.markQuitBegun(); // before-quit fired after teardown
    for (let i = 0; i < 4; i++) {
      await fakeScheduler.fire();
      assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install'], `extension ${i + 1} must not recover`);
    }
    await fakeScheduler.fire(); // a window that vetoed the close never lets the quit finish
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install', 'recover']);
  });

  await test('updater: a quit that completes inside quitAndInstall is not reported as a failure', async () => {
    await armDownloadedUpdate();
    fakeAutoUpdater.onInstall = () => updater.markQuitting(); // will-quit fired synchronously
    const result = await updater.installUpdate();
    fakeAutoUpdater.onInstall = null;
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install']);
  });

  await test('updater: an error event during teardown is not an install failure', async () => {
    await armDownloadedUpdate();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    updater.init({
      onState: () => {},
      prepare: async () => { fakeAutoUpdater.order.push('prepare'); await gate; },
      recover: async () => { fakeAutoUpdater.order.push('recover'); },
      scheduler: fakeScheduler,
    });
    const pending = updater.installUpdate();
    await flush();
    assert.strictEqual(updater.getState().installing, true, 'the row shows the install is under way');
    fakeAutoUpdater.emit('error', new Error('stray network failure'));
    release();
    const result = await pending;
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install'], 'no recovery under a running teardown');
    updater.markQuitting();
  });

  await test('updater: a teardown that never finishes is cut off and the install goes ahead', async () => {
    await armDownloadedUpdate();
    updater.init({
      onState: () => {},
      prepare: () => new Promise(() => { fakeAutoUpdater.order.push('prepare'); }),
      recover: async () => { fakeAutoUpdater.order.push('recover'); },
      scheduler: fakeScheduler,
    });
    const pending = updater.installUpdate();
    await flush();
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare']);
    await fakeScheduler.fire(); // the prepare timeout
    const result = await pending;
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(fakeAutoUpdater.order, ['prepare', 'install']);
    updater.markQuitting();
  });

  await test('updater: a recovery that throws is logged and the update is still offered', async () => {
    await armDownloadedUpdate();
    updater.init({ onState: () => {}, recover: async () => { throw new Error('backend would not start'); } });
    fakeAutoUpdater.failInstall = true;
    let result;
    try {
      result = await updater.installUpdate();
    } finally {
      fakeAutoUpdater.failInstall = false;
    }
    assert.strictEqual(result.ok, false);
    assert.strictEqual(updater.getState().status, 'downloaded');
    assert.ok(updater.getState().installError);
  });

  await test('updater: install is refused when nothing was downloaded', async () => {
    fakeAutoUpdater.emit('update-not-available');
    const installs = fakeAutoUpdater.installs.length;
    const result = await updater.installUpdate();
    assert.strictEqual(result.ok, false);
    assert.strictEqual(fakeAutoUpdater.installs.length, installs);
  });

  await test('updater: errors become a friendly message and repeats are logged once', async () => {
    assert.match(updater.friendlyMessage(new Error('404 Not Found')), /No published release/);
    assert.match(updater.friendlyMessage(new Error('getaddrinfo ENOTFOUND github.com')), /internet/);
    assert.match(updater.friendlyMessage(new Error('sha512 checksum mismatch')), /verification/);
    assert.strictEqual(updater.friendlyMessage(new Error('boom')), 'The update check failed.');
    fakeAutoUpdater.emit('error', new Error('HttpError: 404'));
    assert.strictEqual(updater.getState().status, 'error');
    assert.doesNotMatch(updater.getState().message, /HttpError/, 'raw error text must stay out of the UI');
    const logFile = require('../main/errorLog.js').logPath();
    const countBefore = (fs.readFileSync(logFile, 'utf8').match(/UPDATER_ERROR/g) || []).length;
    fakeAutoUpdater.emit('error', new Error('HttpError: 404'));
    const countAfter = (fs.readFileSync(logFile, 'utf8').match(/UPDATER_ERROR/g) || []).length;
    assert.strictEqual(countAfter, countBefore, 'the same failure must not be logged again');
  });

  // renderer/public/backend-auth.js is a browser script, so it runs here in a
  // vm context with a stub window. Catches an unparseable file (the merge once
  // left a duplicate declaration) and covers the 401 retry rules.
  {
    const vm = require('node:vm');
    const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'public', 'backend-auth.js'), 'utf8');
    function loadWrapper(tokens, statusFor) {
      const calls = [];
      const window = {
        catalase: { backend: { getToken: async () => tokens.shift() ?? tokens.last } },
        fetch: async (input, init) => {
          const headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
          calls.push({ input, token: headers.get('X-Catalase-Token') });
          return { status: statusFor(calls.length) };
        },
      };
      window.fetch = window.fetch.bind(window);
      vm.runInNewContext(src, { window, Headers, Request, URL, ReadableStream });
      return { fetch: window.fetch, calls };
    }
    const BACKEND = 'http://127.0.0.1:7432/chat';

    await test('backend-auth.js: parses, attaches the token, and leaves other hosts alone', async () => {
      const w = loadWrapper(['t1'], () => 200);
      await w.fetch(BACKEND);
      await w.fetch('https://example.com/x');
      assert.strictEqual(w.calls[0].token, 't1');
      assert.strictEqual(w.calls[1].token, null);
    });

    await test('backend-auth.js: a 401 refreshes the token and retries once', async () => {
      const w = loadWrapper(['stale', 'fresh'], (n) => (n === 1 ? 401 : 200));
      const res = await w.fetch(BACKEND, { method: 'POST', body: '{}' });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(w.calls.map((c) => c.token), ['stale', 'fresh']);
    });

    await test('backend-auth.js: a bodyless Request is cloned and retried', async () => {
      const w = loadWrapper(['stale', 'fresh'], (n) => (n === 1 ? 401 : 200));
      const res = await w.fetch(new Request(BACKEND));
      assert.strictEqual(res.status, 200);
      assert.strictEqual(w.calls.length, 2);
    });

    await test('backend-auth.js: a Request with a body, or a stream body, is not retried', async () => {
      const w = loadWrapper(['stale', 'fresh'], () => 401);
      const res = await w.fetch(new Request(BACKEND, { method: 'POST', body: 'x' }));
      assert.strictEqual(res.status, 401);
      const stream = new ReadableStream({ start(c) { c.close(); } });
      await w.fetch(BACKEND, { method: 'POST', body: stream, duplex: 'half' });
      assert.strictEqual(w.calls.length, 2, 'one native call each, no retry');
    });
  }

  // ---- teardown.js: the one-shot teardown and its undo (main.js cannot load outside Electron)
  {
    const { createTeardown } = require('../main/teardown.js');
    const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    await test('teardown: runs once, shares the result, then reports complete', async () => {
      let runs = 0;
      const t = createTeardown({ steps: async () => { runs++; }, resume: async () => {}, reset: () => {} });
      assert.strictEqual(t.complete, false);
      await Promise.all([t.perform(), t.perform()]);
      assert.strictEqual(runs, 1);
      assert.strictEqual(t.complete, true);
    });

    await test('teardown: recover undoes it, resets the flags, and a later perform runs again', async () => {
      const log = [];
      const t = createTeardown({ steps: async () => { log.push('steps'); }, resume: async () => { log.push('resume'); }, reset: () => { log.push('reset'); } });
      await t.perform();
      await t.recover();
      assert.strictEqual(t.complete, false);
      await t.perform();
      assert.deepStrictEqual(log, ['steps', 'reset', 'resume', 'steps']);
      assert.strictEqual(t.complete, true);
    });

    await test('teardown: a quit during recovery waits for the backend that recovery starts', async () => {
      const log = [];
      const gate = deferred();
      const t = createTeardown({
        steps: async () => { log.push('steps'); },
        resume: async () => { log.push('resume-start'); await gate.promise; log.push('resume-end'); },
        reset: () => {},
      });
      await t.perform();
      const recovery = t.recover();
      const quit = t.perform();
      await tick();
      assert.deepStrictEqual(log, ['steps', 'resume-start'], 'the new teardown must not start yet');
      gate.resolve();
      await Promise.all([recovery, quit]);
      assert.deepStrictEqual(log, ['steps', 'resume-start', 'resume-end', 'steps']);
    });

    await test('teardown: an old teardown finishing late cannot mark the new cycle complete', async () => {
      const gate = deferred();
      let first = true;
      const t = createTeardown({ steps: async () => { if (first) { first = false; await gate.promise; } }, resume: async () => {}, reset: () => {} });
      const old = t.perform();
      const recovery = t.recover();
      gate.resolve();
      await Promise.all([old, recovery]);
      assert.strictEqual(t.complete, false);
    });

    await test('teardown: recovery waits for a teardown that is still running, then resets and resumes', async () => {
      const log = [];
      const gate = deferred();
      const t = createTeardown({
        steps: async () => { log.push('steps-start'); await gate.promise; log.push('steps-end'); },
        resume: async () => { log.push('resume'); },
        reset: () => { log.push('reset'); },
      });
      const old = t.perform();
      const recovery = t.recover();
      await tick();
      assert.deepStrictEqual(log, ['steps-start'], 'nothing is reset or restarted under a running teardown');
      gate.resolve();
      await Promise.all([old, recovery]);
      assert.deepStrictEqual(log, ['steps-start', 'steps-end', 'reset', 'resume']);
    });

    await test('teardown: a quit while recovery waits on a running teardown runs after the recovery', async () => {
      const log = [];
      const gate = deferred();
      let first = true;
      const t = createTeardown({
        steps: async () => { log.push('steps'); if (first) { first = false; await gate.promise; } },
        resume: async () => { log.push('resume'); },
        reset: () => {},
      });
      const old = t.perform();
      const recovery = t.recover();
      const quit = t.perform();
      gate.resolve();
      await Promise.all([old, recovery, quit]);
      assert.deepStrictEqual(log, ['steps', 'resume', 'steps']);
      assert.strictEqual(t.complete, true);
    });

    await test('teardown: recovery stops waiting on a stuck teardown after the ceiling', async () => {
      const log = [];
      const never = new Promise(() => {});
      let first = true;
      const warn = console.warn;
      console.warn = () => {};
      try {
        const t = createTeardown({
          steps: async () => { if (first) { first = false; await never; } },
          resume: async () => { log.push('resume'); },
          reset: () => { log.push('reset'); },
          recoverWaitMs: 20,
        });
        t.perform();
        await t.recover();
        assert.deepStrictEqual(log, ['reset', 'resume']);
        await t.perform();
        assert.strictEqual(t.complete, true);
      } finally {
        console.warn = warn;
      }
    });

    await test('teardown: a teardown recovery gave up on is told it is no longer current', async () => {
      const gate = deferred();
      const seen = [];
      let first = true;
      const warn = console.warn;
      console.warn = () => {};
      try {
        const t = createTeardown({
          steps: async ({ isCurrent }) => {
            const mine = first;
            first = false;
            if (mine) await gate.promise;
            seen.push(isCurrent());
          },
          resume: async () => {},
          reset: () => {},
          recoverWaitMs: 20,
        });
        const old = t.perform();
        await t.recover();
        gate.resolve();
        await old;
        await t.perform();
        assert.deepStrictEqual(seen, [false, true]);
        assert.strictEqual(t.complete, true);
      } finally {
        console.warn = warn;
      }
    });

    await test('teardown: a step that throws is logged and the teardown still completes', async () => {
      const err = console.error;
      const logged = [];
      console.error = (...a) => logged.push(a.join(' '));
      try {
        const t = createTeardown({ steps: async () => { throw new Error('terminal gone'); }, resume: async () => {}, reset: () => {} });
        await t.perform();
        assert.strictEqual(t.complete, true);
        assert.match(logged.join(' | '), /terminal gone/);
      } finally {
        console.error = err;
      }
    });

    await test('teardown: a failed recovery is reported and does not block a later teardown', async () => {
      const t = createTeardown({ steps: async () => {}, resume: async () => { throw new Error('no backend'); }, reset: () => {} });
      await t.perform();
      await assert.rejects(t.recover(), /no backend/);
      await t.perform();
      assert.strictEqual(t.complete, true);
    });
  }

  // ---- check-version-sync.js: the release label lives in package.json only
  {
    const { readLabelProblems } = require('./check-version-sync.js');
    const root = fs.mkdtempSync(path.join(TMP, 'label-'));
    fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'));
    const write = (workflow, guide) => {
      fs.writeFileSync(path.join(root, '.github', 'workflows', 'release.yml'), workflow);
      fs.writeFileSync(path.join(root, 'docs', 'INSTALLING.md'), guide);
    };

    await test('release file names: one rule for every OS, and the builder config follows it', async () => {
      const names = require('./artifact-names.js');
      for (const ok of [
        'Catalase-1.0.0-alpha.7-win-x64-setup.exe', 'Catalase-1.0.0-alpha.7-win-x64-setup.exe.blockmap',
        'Catalase-1.0.0-alpha.7-win-x64-portable.exe', 'Catalase-1.0.0-alpha.7-mac-arm64.dmg', 'Catalase-1.0.0-alpha.7-mac-x64.zip',
        'Catalase-1.0.0-alpha.7-linux-x64.AppImage', 'Catalase-1.0.0-alpha.7-linux-x64.deb', 'Catalase-1.0.0-alpha.7-linux-x64.rpm', 'Catalase-1.0.0-win-x64-setup.exe',
      ]) assert.ok(!names.parse(ok).error, `${ok}: ${names.parse(ok).error}`);
      for (const bad of [
        'Catalase-Setup-1.0.0-alpha.7.exe', 'Catalase-Portable-1.0.0-alpha.7.exe', 'catalase-desktop_1.0.0-alpha.7_amd64.deb',
        'Catalase-1.0.0-alpha.7-linux-amd64.deb', 'Catalase-1.0.0-alpha.7-linux-x86_64.rpm', 'Catalase-1.0.0-alpha.7-win-x64.exe',
        'Catalase-1.0.0-alpha.7-linux-x64-setup.deb', 'Catalase-1.0.0-alpha.7-mac-arm64.exe', 'Catalase-1.0.0-Alpha.7-win-x64-setup.exe', 'Catalase-1.0.0-alpha-win-x64-setup.exe',
      ]) assert.ok(names.parse(bad).error, `${bad} should be rejected`);
      assert.deepStrictEqual(names.checkConfig(require('../electron-builder.config.js')), []);
      // electron-builder expands ${arch} to x86_64 in an AppImage: a template that relies on it must be caught.
      const cfg = require('../electron-builder.config.js');
      assert.match(names.checkConfig({ ...cfg, appImage: undefined }).join('\n'), /linux-x86_64\.AppImage/);
      assert.match(names.checkConfig({ ...cfg, deb: undefined, rpm: undefined }).join('\n'), /amd64\.deb[\s\S]*x86_64\.rpm/);
    });

    await test('gated update URL: only the gate is accepted, and an official build needs one', async () => {
      const { gatedUpdateUrl } = require('./gatedUpdateUrl.js');
      assert.strictEqual(gatedUpdateUrl('https://gate.catalase.dev/v1/updates'), 'https://gate.catalase.dev/v1/updates');
      assert.strictEqual(gatedUpdateUrl('https://gate.catalase.dev/v1/updates/'), 'https://gate.catalase.dev/v1/updates');
      assert.strictEqual(gatedUpdateUrl(''), null, 'a source build has no feed');
      assert.strictEqual(gatedUpdateUrl(undefined), null);
      assert.throws(() => gatedUpdateUrl('', { require: true }), /CATALASE_REQUIRE_GATE/);
      for (const bad of [
        'https://github.com/betagalmalabs/catalase/releases/download/v1',
        'https://objects.githubusercontent.com/x/v1/updates',
        'https://pub-abc.r2.dev/v1/updates',
        'https://acct.r2.cloudflarestorage.com/bucket/v1/updates',
        'https://bucket.s3.amazonaws.com/v1/updates',
        'http://gate.catalase.dev/v1/updates',
        'https://user:pw@gate.catalase.dev/v1/updates',
        'https://gate.catalase.dev/v1/updates?token=x',
        'https://gate.catalase.dev/files',
        'not a url',
      ]) assert.throws(() => gatedUpdateUrl(bad), /CATALASE_UPDATE_URL/, bad);
      assert.strictEqual(gatedUpdateUrl('http://localhost:8799/v1/updates'), 'http://localhost:8799/v1/updates', 'a local mock is allowed outside CI');
      assert.throws(() => gatedUpdateUrl('http://localhost:8799/v1/updates', { require: true }), /local server/);
    });

    await test('release channel: parsing, channel of a build, and the user override', async () => {
      const rc = require('../main/releaseChannel.js');
      assert.strictEqual(rc.channelOf('0.0.6-alpha.2'), 'alpha');
      assert.strictEqual(rc.channelOf('0.1.0-beta.1'), 'beta');
      assert.strictEqual(rc.channelOf('0.1.0-rc.3'), 'beta');
      assert.strictEqual(rc.channelOf('1.0.0'), 'stable');
      assert.strictEqual(rc.parseVersion('0.0.6-alpha'), null, 'a pre-release needs its counter');
      assert.strictEqual(rc.parseVersion('0.0.06-alpha.1'), null, 'no leading zeros');
      assert.strictEqual(rc.parseVersion('1.0.0+20261114.abc'), null, 'build metadata stays out of the version');
      assert.strictEqual(rc.resolveChannel('0.0.6-alpha.2', 'beta'), 'beta');
      assert.strictEqual(rc.resolveChannel('0.0.6-alpha.2', null), 'alpha');
      assert.strictEqual(rc.resolveChannel('0.0.6-alpha.2', 'bogus'), 'alpha');
    });

    await test('release label: the repo as committed is consistent', async () => {
      assert.deepStrictEqual(readLabelProblems(require('../package.json').releaseLabel), []);
    });

    await test('release label: comments are ignored, and a missing workflow or guide is reported', async () => {
      write('# Catalase 1.2.3 notes\nname: Catalase ${{ needs.check.outputs.label }} # was Catalase 0.0.1-alpha\n', 'Current release: **0.0.02-Alpha**\n');
      assert.deepStrictEqual(readLabelProblems('0.0.02-Alpha', root), []);
      fs.rmSync(path.join(root, 'docs', 'INSTALLING.md'));
      assert.match(readLabelProblems('0.0.02-Alpha', root).join('\n'), /INSTALLING\.md not found/);
      fs.rmSync(path.join(root, '.github', 'workflows', 'release.yml'));
      assert.match(readLabelProblems('0.0.02-Alpha', root).join('\n'), /release\.yml not found/);
    });

    await test('release label: a hard-coded version in the workflow, or a stale guide, is reported', async () => {
      write('name: Catalase ${{ needs.check.outputs.label }}\n', 'Current release: **0.0.02-Alpha**\n');
      assert.deepStrictEqual(readLabelProblems('0.0.02-Alpha', root), []);
      write('name: Catalase 0.0.01-Alpha\n', 'Current release: **0.0.02-Alpha**\n');
      assert.match(readLabelProblems('0.0.02-Alpha', root).join('\n'), /hard-codes "Catalase 0\.0\.01-Alpha"/);
      write('name: Catalase ${{ needs.check.outputs.label }}\n', 'Current release: **0.0.01-Alpha**\n');
      assert.match(readLabelProblems('0.0.02-Alpha', root).join('\n'), /INSTALLING\.md does not mention/);
    });
  }

  // ---- check-workflows.js: actions pinned, permissions declared, checkout keeps no token
  {
    const { check, checkFile } = require('./check-workflows.js');
    const SHA = '11d5960a326750d5838078e36cf38b85af677262';
    const good = [
      'name: x', 'permissions:', '  contents: read', 'jobs:', '  a:', '    steps:',
      `      - uses: actions/checkout@${SHA} # v4.4.0`, '        with:', '          persist-credentials: false',
      '      - uses: ./local-action', '      - run: echo hi', '',
    ].join('\n');

    await test('workflows: the repo as committed passes the hardening rules', async () => {
      assert.deepStrictEqual(check(), []);
    });

    await test('workflows: a pinned action, a local action and a checkout without credentials pass', async () => {
      assert.deepStrictEqual(checkFile('ok.yml', good), []);
      assert.deepStrictEqual(checkFile('ok.yml', good.replace(/\n/g, '\r\n')), []);
    });

    await test('workflows: a tag instead of a SHA, no permissions, or a checkout that keeps its token is reported', async () => {
      assert.match(checkFile('a.yml', good.replace(SHA, 'v4')).join('\n'), /not pinned to a full commit SHA/);
      assert.match(checkFile('a.yml', good.replace('permissions:\n  contents: read\n', '')).join('\n'), /no top-level "permissions:"/);
      assert.match(checkFile('a.yml', good.replace('persist-credentials: false', 'persist-credentials: true')).join('\n'), /persist-credentials/);
      assert.match(checkFile('a.yml', good.replace('        with:\n          persist-credentials: false\n', '')).join('\n'), /persist-credentials/);
    });

    await test('workflows: persist-credentials on a later step does not satisfy an earlier checkout', async () => {
      const text = good.replace('        with:\n          persist-credentials: false\n', '')
        .replace('      - run: echo hi', '      - uses: actions/checkout@' + SHA + '\n        with:\n          persist-credentials: false');
      const problems = checkFile('a.yml', text);
      assert.strictEqual(problems.length, 1);
      assert.match(problems[0], /a\.yml:7/);
    });
  }

  // ---- check-packaged-app.js: what the packaging rules must not strip
  {
    const { checkPackagedApp } = require('./check-packaged-app.js');
    const pyrightPkg = JSON.stringify({ name: 'pyright', main: 'index.js', bin: { 'pyright-langserver': 'langserver.index.js' } });
    const texts = {
      'node_modules/ws/package.json': JSON.stringify({ name: 'ws', main: 'index.js' }),
      'node_modules/pyright/package.json': pyrightPkg,
      'main/main.js': "const a = require('./updater.js'); const ws = require('ws');",
      'main/updater.js': "const t = require('./teardown');",
      'main/teardown.js': 'module.exports = {};',
    };
    const good = () => ({
      // unpacked files are still listed in the archive header
      files: new Set([...Object.keys(texts), 'node_modules/ws/index.js', 'node_modules/pyright/index.js']),
      unpacked: new Set(['node_modules/pyright/package.json', 'node_modules/pyright/langserver.index.js']),
      readText: (p) => texts[p],
      resourceNames: ['ai-backend.exe'],
    });

    await test('packaged app: a complete app passes', async () => {
      assert.deepStrictEqual(checkPackagedApp(good()), []);
    });

    await test('packaged app: missing entry points, requires, pyright and backend are each reported', async () => {
      const a = good(); a.files.delete('node_modules/ws/index.js');
      assert.match(checkPackagedApp(a).join('\n'), /ws: entry point "index\.js" is not packaged/);
      const b = good(); b.files.delete('main/teardown.js');
      assert.match(checkPackagedApp(b).join('\n'), /requires "\.\/teardown", which is not packaged/);
      const c = good(); c.unpacked.clear();
      assert.match(checkPackagedApp(c).join('\n'), /pyright was not unpacked/);
      const d = good(); d.unpacked.delete('node_modules/pyright/langserver.index.js');
      assert.match(checkPackagedApp(d).join('\n'), /pyright bin "langserver\.index\.js" is not unpacked/);
      const e = good(); e.resourceNames = [];
      assert.match(checkPackagedApp(e).join('\n'), /ai-backend executable/);
    });
  }

  // ---- aiBackend.js: resuming the backend after an aborted shutdown
  {
    const { resumeAfterAbortedShutdown } = require('../main/aiBackend.js');
    const starting = () => ({ state: 'starting', detail: '' });

    await test('aiBackend: resume succeeds when the restart is under way', async () => {
      const result = await resumeAfterAbortedShutdown({ restart: async () => ({ ok: true }), getReadiness: starting });
      assert.strictEqual(result.ok, true);
    });

    await test('aiBackend: a restart the user already started is not an error', async () => {
      const result = await resumeAfterAbortedShutdown({ restart: async () => ({ ok: false, inProgress: true, error: 'x' }), getReadiness: starting });
      assert.strictEqual(result.inProgress, true);
    });

    await test('aiBackend: a refused restart, or a start that ended in "failed", is reported', async () => {
      await assert.rejects(resumeAfterAbortedShutdown({ restart: async () => ({ ok: false, error: 'locked' }), getReadiness: starting }), /locked/);
      await assert.rejects(
        resumeAfterAbortedShutdown({ restart: async () => ({ ok: true }), getReadiness: () => ({ state: 'failed', detail: 'ai-backend.exe is missing' }) }),
        /ai-backend\.exe is missing/,
      );
    });

    await test('aiBackend: a restart is refused while a shutdown is under way, and allowed after it is undone', async () => {
      const { stopBundledBackend, retryBackendStart } = require('../main/aiBackend.js');
      const readiness = require('../main/backendReadiness.js');
      const wasPackaged = fakeApp.isPackaged;
      fakeApp.isPackaged = false;
      try {
        await stopBundledBackend();
        const refused = await retryBackendStart();
        assert.strictEqual(refused.ok, false);
        assert.ok(!refused.inProgress);
        const resumed = await resumeAfterAbortedShutdown();
        assert.strictEqual(resumed.ok, true);
      } finally {
        readiness.shutdown();
        fakeApp.isPackaged = wasPackaged;
      }
    });

    await test('aiBackend: the real restart path runs in a dev run', async () => {
      const wasPackaged = fakeApp.isPackaged;
      fakeApp.isPackaged = false; // dev run: no process is spawned, readiness just starts polling
      const readiness = require('../main/backendReadiness.js');
      try {
        const result = await resumeAfterAbortedShutdown();
        assert.strictEqual(result.ok, true);
      } finally {
        readiness.shutdown(); // stop the polling timers this started
        fakeApp.isPackaged = wasPackaged;
      }
    });
  }

  // ---- previewServer.js: preview:start answers with a reason, not a bare null
  {
    const previewServer = require('../main/previewServer.js');

    await test('preview: startForWorkspace says why it did not start', async () => {
      assert.deepStrictEqual(await previewServer.startForWorkspace(null), { ok: false, reason: 'no-workspace' });
      const dir = fs.mkdtempSync(path.join(TMP, 'preview-'));
      try {
        const served = await previewServer.startForWorkspace(dir);
        assert.strictEqual(served.ok, true);
        assert.ok(served.port > 0);
        // a newer start replaces a start that is still binding
        const first = previewServer.startForWorkspace(dir);
        const second = previewServer.startForWorkspace(dir);
        assert.deepStrictEqual(await first, { ok: false, reason: 'superseded' });
        assert.strictEqual((await second).ok, true);
      } finally {
        previewServer.stop();
      }
    });
  }

  // ---- aiBackend.js: leftover PyInstaller extraction directories --------
  {
    const { removeMeiDirsIn } = require('../main/aiBackend.js');
    await test('aiBackend: removeMeiDirsIn clears _MEI directories, even half-extracted ones, and nothing else', async () => {
      const dir = path.join(TMP, 'backend-tmp-test');
      fs.mkdirSync(path.join(dir, '_MEIempty'), { recursive: true }); // killed before anything was extracted
      fs.mkdirSync(path.join(dir, '_MEIfull', 'tiktoken_cache'), { recursive: true });
      fs.writeFileSync(path.join(dir, '_MEIfull', 'llamacpp_worker.py'), '');
      fs.mkdirSync(path.join(dir, 'keep-me'));
      fs.writeFileSync(path.join(dir, '_MEI-not-a-dir'), '');
      assert.strictEqual(await removeMeiDirsIn(dir), 2);
      assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['_MEI-not-a-dir', 'keep-me']);
      assert.strictEqual(await removeMeiDirsIn(path.join(dir, 'missing')), 0);
      assert.strictEqual(await removeMeiDirsIn(null), 0);
    });
  }

  // Hung-backend watchdog: only a run of consecutive failures triggers recovery.
  {
    const { createWatchdog } = require('../main/backendWatchdog.js');
    const mk = (results, extra = {}) => {
      let i = 0; const hung = [];
      const wd = createWatchdog({
        check: async () => ({ healthy: results[Math.min(i++, results.length - 1)] }),
        onHung: async (n) => { hung.push(n); },
        threshold: 3, setIntervalFn: () => ({}), clearIntervalFn: () => {}, ...extra,
      });
      return { wd, hung };
    };
    await test('watchdog: recovers after N consecutive failed health checks', async () => {
      const { wd, hung } = mk([false]);
      await wd.tick(); await wd.tick(); assert.deepStrictEqual(hung, []);
      await wd.tick(); assert.deepStrictEqual(hung, [3]);
    });
    await test('watchdog: one healthy answer resets the failure count', async () => {
      const { wd, hung } = mk([false, false, true, false, false, true]);
      for (let k = 0; k < 6; k++) await wd.tick();
      assert.deepStrictEqual(hung, []);
    });
    await test('watchdog: a backend that is not answering but is using CPU is busy, not hung, until the busy limit', async () => {
      const busyLog = [];
      const { wd, hung } = mk([false], { isWorking: async () => true, busyThreshold: 5, onBusy: (n, why) => busyLog.push([n, why]) });
      for (let k = 0; k < 4; k++) await wd.tick();
      assert.deepStrictEqual(hung, [], 'busy for fewer ticks than the busy limit');
      assert.strictEqual(busyLog.length, 4);
      await wd.tick();
      assert.strictEqual(hung.length, 1, 'a runaway that never answers is still recovered');
    });
    await test('watchdog: a backend that is not answering and is idle is recovered at the normal threshold', async () => {
      const { wd, hung } = mk([false], { isWorking: async () => false, busyThreshold: 20 });
      for (let k = 0; k < 3; k++) await wd.tick();
      assert.strictEqual(hung.length, 1);
    });
    await test('watchdog: busy ticks do not add up toward the idle threshold, and an answer clears them', async () => {
      let working = true;
      const { wd, hung } = mk([false, false, false, true, false, false], { isWorking: async () => working, busyThreshold: 50 });
      for (let k = 0; k < 3; k++) await wd.tick(); // busy x3
      working = false;
      await wd.tick(); // healthy: everything resets
      await wd.tick(); await wd.tick(); // idle failures: 2 of 3
      assert.deepStrictEqual(hung, []);
    });
    await test('watchdog: the reason for the last failed probe is passed to the recovery', async () => {
      const seen = [];
      const wd = require('../main/backendWatchdog.js').createWatchdog({
        check: async () => ({ healthy: false, reason: 'no answer in 5000 ms' }),
        onHung: async (n, details) => { seen.push(details); },
        threshold: 2, setIntervalFn: () => ({}), clearIntervalFn: () => {},
      });
      await wd.tick(); await wd.tick();
      assert.strictEqual(seen[0].reason, 'no answer in 5000 ms');
    });
    await test('watchdog: does nothing while the backend is not supposed to be ready', async () => {
      const { wd, hung } = mk([false], { isActive: () => false });
      for (let k = 0; k < 6; k++) await wd.tick();
      assert.deepStrictEqual(hung, []);
    });
  }

  // ---- procTree.js: the backend's process tree (/proc) ----
  {
    const pt = require('../main/procTree.js');
    // "<pid> (<name>) S <ppid> <pgrp> <session> <tty> <tpgid> <flags> <minflt> <cminflt> <majflt> <cmajflt> <utime> <stime> ..."
    const stat = (pid, name, ppid, utime, stime) => `${pid} (${name}) S ${ppid} ${pid} ${pid} 0 -1 4194304 1000 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 100 1000 100`;
    const fakeProc = (rows) => {
      const files = new Map(rows.map(([pid, ...r]) => [`/proc/${pid}/stat`, stat(pid, ...r)]));
      return { readdir: () => [...rows.map((r) => String(r[0])), 'net', 'self'], readFile: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); } };
    };

    await test('procTree: a process name with spaces and brackets does not shift the fields', () => {
      assert.deepStrictEqual(pt.parseStat(stat(42, 'my (odd) name', 7, 11, 4)), { pid: 42, ppid: 7, ticks: 15 });
      assert.strictEqual(pt.parseStat('garbage'), null);
    });

    await test('procTree: descendants include grandchildren and exclude unrelated processes', () => {
      const table = pt.snapshot(fakeProc([[10, 'launcher', 1, 0, 0], [11, 'server', 10, 50, 10], [12, 'worker', 11, 5, 0], [99, 'other', 1, 999, 999]]));
      assert.deepStrictEqual(pt.descendantsOf(10, table), [11, 12]);
      assert.strictEqual(pt.treeTicks(10, table), 65, 'the launcher, server and worker, not the unrelated process');
      assert.strictEqual(pt.treeTicks(404, table), null);
    });

    await test('procTree: CPU sampler sees a busy server behind an idle launcher, and idleness', async () => {
      let rows = [[10, 'launcher', 1, 0, 0], [11, 'server', 10, 100, 0]];
      let pid = 10;
      const isWorking = pt.createCpuSampler({ getPid: () => pid, take: () => pt.snapshot(fakeProc(rows)) });
      assert.strictEqual(await isWorking(), false, 'the first sample has nothing to compare with');
      rows = [[10, 'launcher', 1, 0, 0], [11, 'server', 10, 400, 50]]; // +3.5 s of CPU, all in the child
      assert.strictEqual(await isWorking(), true);
      assert.strictEqual(await isWorking(), false, 'no further CPU used since the last sample');
      rows = [[10, 'launcher', 1, 0, 0], [11, 'server', 10, 401, 50]]; // +0.01 s: idle noise
      assert.strictEqual(await isWorking(), false);
      pid = null;
      assert.strictEqual(await isWorking(), false);
    });
  }

  Object.defineProperty(process, 'platform', realPlatform);
  fakeApp.isPackaged = false;

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${TAG} ${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed > 0 ? 1 : 0);
})();
