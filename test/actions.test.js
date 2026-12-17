'use strict';
// Self-check for actions/binary-rgd-check.js and actions/mirror-rgd.js.
// Run: node test/actions.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { createDictionary } = require('../lib/dictionary');
const { buildRgd, createTable, createEntry } = require('../lib/writer');
const { RgdDataType } = require('../lib/types');
const { parseRgd } = require('../lib/reader');
const { rgdToText } = require('../lib/textFormat');

const ROOT = path.join(__dirname, '..');
const CHECK = path.join(ROOT, 'actions', 'binary-rgd-check.js');
const MIRROR = path.join(ROOT, 'actions', 'mirror-rgd.js');

const dict = createDictionary();
function makeRgd(health, speed, name = 'test_unit') {
    const root = createTable('');
    const mod = createTable('modifiers\\health_maximum_modifier.lua');
    mod.entries.push(createEntry('value', RgdDataType.Float, health, dict));
    mod.entries.push(createEntry('exclusive', RgdDataType.Bool, false, dict));
    root.entries.push(createEntry('modifier_01', RgdDataType.Table, mod, dict));
    root.entries.push(createEntry('speed', RgdDataType.Float, speed, dict));
    root.entries.push(createEntry('ui_name', RgdDataType.String, name, dict));
    return buildRgd(root, dict, 1);
}
const toText = buf => Buffer.from(rgdToText(parseRgd(buf, dict), '-', null), 'utf8');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rgd-actions-'));
// Keep the test independent of any rgd-git filter registered globally on this machine.
const emptyCfg = path.join(tmp, 'empty.gitconfig');
fs.writeFileSync(emptyCfg, '');
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: emptyCfg, GIT_CONFIG_NOSYSTEM: '1' };
const git = (repo, ...args) => execFileSync('git', [
    '-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args,
], { stdio: 'pipe', env: ENV }).toString().trim();
const node = (args, opts = {}) => {
    const res = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: Infinity, env: ENV, ...opts });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
};

try {
    // ── Required binary check ────────────────────────────────────────────
    const checkRepo = path.join(tmp, 'check');
    git(tmp, 'init', '-q', '-b', 'main', checkRepo);
    const check = ref => node([CHECK, ref], { cwd: checkRepo });
    const binA = makeRgd(1000, 5);
    fs.mkdirSync(path.join(checkRepo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(checkRepo, '.gitattributes'), '*.rgd -text -filter diff=rgd\n');
    fs.writeFileSync(path.join(checkRepo, 'data', 'a.rgd'), binA);
    git(checkRepo, 'add', '.');
    git(checkRepo, 'commit', '-qm', 'binary');
    let r = check('HEAD');
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /OK: every \.rgd is binary/);

    // Text storage + filter=rgd must fail both checks.
    fs.writeFileSync(path.join(checkRepo, 'data', 'a.rgd'), toText(binA));
    fs.writeFileSync(path.join(checkRepo, '.gitattributes'), '*.rgd -text filter=rgd diff=rgd\n');
    git(checkRepo, 'commit', '-qam', 'text storage');
    r = check('HEAD');
    assert.strictEqual(r.status, 1, 'text .rgd + filter must fail');
    assert.match(r.out, /non-binary \.rgd: 1/);
    assert.match(r.out, /\[text storage\]/);
    assert.match(r.out, /filter attribute on \.rgd paths: 1/);
    assert.match(r.out, /\.gitattributes rules setting filter on \.rgd: 1/);

    // Binary content again, but a filter rule is still active: must fail.
    fs.writeFileSync(path.join(checkRepo, 'data', 'a.rgd'), binA);
    git(checkRepo, 'commit', '-qam', 'binary with filter rule');
    r = check('HEAD');
    assert.strictEqual(r.status, 1, 'filter=rgd alone must fail');
    assert.match(r.out, /non-binary \.rgd: 0/);
    assert.match(r.out, /filter attribute on \.rgd paths: 1/);

    // A comment mentioning filter=rgd plus -filter is the UA binary rule: pass.
    fs.writeFileSync(path.join(checkRepo, '.gitattributes'),
        '# never add filter=rgd here\n*.rgd -text -filter diff=rgd\n');
    git(checkRepo, 'commit', '-qam', 'binary opt-out');
    r = check('HEAD');
    assert.strictEqual(r.status, 0, r.out);

    // ── Text mirror ──────────────────────────────────────────────────────
    const src = path.join(tmp, 'src');
    const mirror = path.join(tmp, 'mirror');
    const bare = path.join(tmp, 'mirror.git');
    git(tmp, 'init', '-q', '--bare', bare);
    git(tmp, 'init', '-q', '-b', 'main', src);
    git(tmp, 'init', '-q', '-b', 'main', mirror);
    git(mirror, 'remote', 'add', 'origin', bare);

    fs.mkdirSync(path.join(src, 'data'), { recursive: true });
    fs.writeFileSync(path.join(src, '.gitattributes'), '*.rgd -text -filter diff=rgd\n');
    const binB = makeRgd(10, 2, 'b_unit');
    fs.writeFileSync(path.join(src, 'data', 'a.rgd'), binA);
    fs.writeFileSync(path.join(src, 'data', 'b.rgd'), binB);
    fs.writeFileSync(path.join(src, 'README.md'), 'source\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'initial');
    const c0 = git(src, 'rev-parse', 'HEAD');

    // Seed mirror main with full text snapshot (root commit).
    r = node([MIRROR, '--source', src, '--mirror', mirror, '--branch', 'main', '--commit', c0]);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /root snapshot: converted all 2 \.rgd files/);
    const m0 = git(mirror, 'rev-parse', 'refs/heads/main');
    assert.strictEqual(git(mirror, 'rev-list', '--parents', '-n', '1', m0).trim(), m0, 'root mirror commit has no parent');
    assert.match(git(mirror, 'show', `${m0}:data/a.rgd`), /^# RGD Text Format/);
    assert.strictEqual(git(mirror, 'show', `${m0}:.gitattributes`), '*.rgd text');

    // Normal push to main: only changed .rgd is converted, parent is m0.
    fs.writeFileSync(path.join(src, 'data', 'a.rgd'), makeRgd(1500, 5));
    fs.writeFileSync(path.join(src, 'README.md'), 'source 2\n');
    git(src, 'commit', '-qam', 'health 1500');
    const c1 = git(src, 'rev-parse', 'HEAD');
    r = node([MIRROR, '--source', src, '--mirror', mirror, '--branch', 'main', '--commit', c1, '--before', c0]);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /\.rgd files updated: 1/);
    const m1 = git(mirror, 'rev-parse', 'refs/heads/main');
    assert.strictEqual(git(mirror, 'rev-list', '--parents', '-n', '1', m1).trim(), `${m1} ${m0}`);
    const diffMain = git(mirror, 'diff', m0, m1);
    assert.match(diffMain, /data\/a\.rgd/);
    assert.match(diffMain, /-\s+value: float = 1000\.0\n\+\s+value: float = 1500\.0/);

    // New feature branch cut from c0: first push has --before 0000, the script
    // resolves the mapped source parent c0 and creates a child of m0.
    git(src, 'checkout', '-q', '-b', 'feature', c0);
    const binB2 = makeRgd(10, 9, 'b_unit');
    fs.writeFileSync(path.join(src, 'data', 'b.rgd'), binB2);
    fs.writeFileSync(path.join(src, 'data', 'new.rgd'), makeRgd(2500, 7, 'new_unit'));
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'feature tweaks');
    const c2 = git(src, 'rev-parse', 'HEAD');
    r = node([MIRROR, '--source', src, '--mirror', mirror, '--branch', 'feature', '--commit', c2,
        '--before', '0000000000000000000000000000000000000000']);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /\.rgd files updated: 2/);
    const m2 = git(mirror, 'rev-parse', 'refs/heads/feature');
    assert.strictEqual(git(mirror, 'rev-list', '--parents', '-n', '1', m2).trim(), `${m2} ${m0}`);

    // Three-dot compare in the mirror (what GitHub's compare page renders)
    // shows the PR's readable .rgd changes only.
    const compare = git(mirror, 'diff', 'main...feature');
    assert.match(compare, /data\/b\.rgd/);
    assert.match(compare, /-\s+speed: float = 2\.0\n\+\s+speed: float = 9\.0/);
    assert.match(compare, /data\/new\.rgd/);
    assert.ok(!compare.includes('1500.0'), 'compare excludes unrelated main-only changes');

    // Next push on feature builds on its own mirror tip.
    git(src, 'checkout', '-q', 'feature');
    fs.writeFileSync(path.join(src, 'data', 'b.rgd'), makeRgd(10, 11, 'b_unit'));
    git(src, 'commit', '-qam', 'speed 11');
    const c3 = git(src, 'rev-parse', 'HEAD');
    r = node([MIRROR, '--source', src, '--mirror', mirror, '--branch', 'feature', '--commit', c3, '--before', c2]);
    assert.strictEqual(r.status, 0, r.out);
    const m3 = git(mirror, 'rev-parse', 'refs/heads/feature');
    assert.strictEqual(git(mirror, 'rev-list', '--parents', '-n', '1', m3).trim(), `${m3} ${m2}`);
    assert.match(git(mirror, 'show', `${m3}:data/b.rgd`), /speed: float = 11\.0/);
    assert.match(git(mirror, 'show', `${m3}:data/new.rgd`), /value: float = 2500\.0/);

    // A source commit with no .rgd change still advances the mirror branch
    // with an unchanged tree, keeping mappings current.
    fs.writeFileSync(path.join(src, 'README.md'), 'source 3\n');
    git(src, 'commit', '-qam', 'no rgd change');
    const c4 = git(src, 'rev-parse', 'HEAD');
    r = node([MIRROR, '--source', src, '--mirror', mirror, '--branch', 'feature', '--commit', c4, '--before', c3]);
    assert.strictEqual(r.status, 0, r.out);
    const m4 = git(mirror, 'rev-parse', 'refs/heads/feature');
    assert.strictEqual(git(mirror, 'rev-parse', `${m4}^{tree}`), git(mirror, 'rev-parse', `${m3}^{tree}`));

    // --seed forces a root snapshot of the chosen commit regardless of mapped
    // parents (used for first-time bootstrap on a shared base commit).
    r = node([MIRROR, '--source', src, '--mirror', mirror, '--branch', 'seeded', '--commit', c2, '--seed']);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /root snapshot: converted all 3 \.rgd files/);
    const ms = git(mirror, 'rev-parse', 'refs/heads/seeded');
    assert.strictEqual(git(mirror, 'rev-list', '--parents', '-n', '1', ms).trim(), ms, 'seeded commit is a root');
    assert.match(git(mirror, 'show', `${ms}:data/new.rgd`), /^# RGD Text Format/);

    // Mirror branches push to a normal remote, and missing text .rgd is
    // visible in the mirror's commit history.
    git(mirror, 'push', '-q', 'origin', 'refs/heads/main:refs/heads/main', 'refs/heads/feature:refs/heads/feature');
    assert.strictEqual(git(bare, 'rev-parse', 'refs/heads/feature'), m4);

    // Source working tree remains binary throughout (the mirror never touches it).
    assert.ok(fs.readFileSync(path.join(src, 'data', 'b.rgd')).subarray(0, 12).toString('latin1') === 'Relic Chunky');

    console.log('actions tests passed');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
