#!/usr/bin/env node
'use strict';
// Mirror .rgd files from a binary-storage source repo into a separate git
// repo as readable text, one commit per push, so GitHub's compare view can
// render real .rgd diffs without putting text blobs in player branches.
//
// Usage:
//   node mirror-rgd.js --source <src-repo> --mirror <mirror-repo> \
//        --branch <branch-name> [--commit <source-sha>] [--before <old-sha>] [--seed]
//
// What it does:
//   - The mirror branch's tree contains text versions of every *.rgd file at
//     the source commit (and a tiny *.rgd text .gitattributes marker).
//   - On a normal push only the .rgd files changed between --before and
//     --commit are converted and patched into the parent mirror tree.
//   - Each mirror commit carries a `RGD-Mirror-Of: <source-sha>` trailer so a
//     later run can find the mirror parent for a source commit.
//   - If the parent is not known (first run / --seed), it snapshots all .rgd
//     files at the source commit as a root commit.
//
// The script only updates refs/heads/<branch> in the mirror repo; the caller
// (or workflow) pushes it. Prototype: see actions/README.md.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createDictionary, loadDictionaryText } = require('../lib/dictionary');
const { parseRgd } = require('../lib/reader');
const { rgdToText } = require('../lib/textFormat');

const dict = createDictionary();
loadDictionaryText(dict, require('../lib/rgd-dic'));

const isRgdBinary = buf => buf.subarray(0, 12).toString('latin1') === 'Relic Chunky';
const ZERO = /^0+$/;

function parseArgs(argv) {
    const opts = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--seed') { opts.seed = true; continue; }
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const val = argv[++i];
            if (val === undefined) throw new Error(`missing value for ${a}`);
            opts[key] = val;
            continue;
        }
        throw new Error(`unexpected argument ${a}`);
    }
    return opts;
}

function git(repo, args, opts = {}) {
    const res = spawnSync('git', ['-C', repo, ...args], { maxBuffer: Infinity, ...opts });
    if (res.error) throw res.error;
    if (res.status !== 0) {
        const stderr = res.stderr ? res.stderr.toString() : '';
        const e = new Error(`git ${args.join(' ')} failed (${res.status}): ${stderr.trim()}`);
        e.status = res.status;
        e.stdout = res.stdout;
        throw e;
    }
    return res.stdout;
}
const gitText = (repo, args, opts = {}) => git(repo, args, { encoding: 'utf8', ...opts }).trim();

function hasCommit(repo, sha) {
    if (!sha || ZERO.test(sha)) return false;
    return spawnSync('git', ['-C', repo, 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' }).status === 0;
}

function isZero(sha) { return !sha || ZERO.test(sha); }

function readCommit(repo, sha) {
    const raw = git(repo, ['cat-file', 'commit', sha]).toString('utf8');
    const sep = raw.indexOf('\n\n');
    const header = sep < 0 ? raw : raw.slice(0, sep);
    const message = sep < 0 ? '' : raw.slice(sep + 2);
    const info = { tree: null, parents: [], author: null, committer: null, message };
    for (const line of header.split('\n')) {
        if (line.startsWith('tree ')) info.tree = line.slice(5).trim();
        else if (line.startsWith('parent ')) info.parents.push(line.slice(7).trim());
        else if (line.startsWith('author ')) info.author = line.slice(7);
        else if (line.startsWith('committer ')) info.committer = line.slice(10);
    }
    return info;
}

function parseIdent(s) {
    if (!s) return null;
    const m = /^(.*?) <([^>]*)> (\d+ [+-]\d{4})$/.exec(s);
    if (!m) return null;
    return { name: m[1], email: m[2], date: `${m[3]}` };
}

function commitEnv(commit) {
    const env = { ...process.env };
    const a = parseIdent(commit.author);
    const c = parseIdent(commit.committer);
    if (a) {
        env.GIT_AUTHOR_NAME = a.name;
        env.GIT_AUTHOR_EMAIL = a.email;
        env.GIT_AUTHOR_DATE = a.date;
    }
    if (c) {
        env.GIT_COMMITTER_NAME = c.name;
        env.GIT_COMMITTER_EMAIL = c.email;
        env.GIT_COMMITTER_DATE = c.date;
    }
    return env;
}

function parseTree(buf) {
    const entries = [];
    for (const line of buf.toString('utf8').split('\0')) {
        if (!line) continue;
        const tab = line.indexOf('\t');
        if (tab < 0) continue;
        const [mode, type, sha] = line.slice(0, tab).split(' ');
        entries.push({ mode, type, sha, path: line.slice(tab + 1) });
    }
    return entries;
}

function convertToText(buf, label) {
    if (!isRgdBinary(buf)) return buf; // already text, or unknown format: keep bytes
    try {
        return Buffer.from(rgdToText(parseRgd(buf, dict), '-', null), 'utf8');
    } catch (e) {
        console.error(`warning: could not parse ${label} as RGD; mirroring original bytes (${e.message})`);
        return buf;
    }
}

// ── Mirror commit map ─────────────────────────────────────────────────────

function buildMap(mirror) {
    const map = new Map();
    let out;
    try {
        out = git(mirror, ['log', '--all', '--format=%H%n%B%x1e'], { encoding: 'utf8' });
    } catch {
        return map; // empty mirror repo
    }
    for (const rec of out.split('\x1e')) {
        const cleaned = rec.replace(/^\r?\n/, '');
        if (!cleaned.trim()) continue;
        const nl = cleaned.indexOf('\n');
        const hash = (nl < 0 ? cleaned : cleaned.slice(0, nl)).trim();
        const body = nl < 0 ? '' : cleaned.slice(nl + 1);
        if (!/^[0-9a-f]{40}$/.test(hash)) continue;
        const matches = [...body.matchAll(/^RGD-Mirror-Of: ([0-9a-f]{40})\s*$/gm)];
        if (!matches.length) continue;
        const src = matches[matches.length - 1][1];
        if (!map.has(src)) map.set(src, hash); // newest commit wins (git log order)
    }
    return map;
}

function mirrorTip(mirror, branch) {
    for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
        const res = spawnSync('git', ['-C', mirror, 'rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' });
        if (res.status === 0) return res.stdout.trim();
    }
    return null;
}

function sourceShaOfMirrorCommit(mirror, mirrorSha) {
    const body = git(mirror, ['log', '-1', '--format=%B', mirrorSha], { encoding: 'utf8' });
    const matches = [...body.matchAll(/^RGD-Mirror-Of: ([0-9a-f]{40})\s*$/gm)];
    return matches.length ? matches[matches.length - 1][1] : null;
}

// ── Object writing / tree building ────────────────────────────────────────

function looseObjectWriter(mirror) {
    const gitDir = gitText(mirror, ['rev-parse', '--absolute-git-dir']);
    let algo = 'sha1';
    try { algo = gitText(mirror, ['rev-parse', '--show-object-format']) || 'sha1'; } catch { /* old git */ }
    const zero = '0'.repeat(algo === 'sha256' ? 64 : 40);
    return {
        zero,
        write(buf) {
            const full = Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf]);
            const sha = crypto.createHash(algo).update(full).digest('hex');
            const dir = path.join(gitDir, 'objects', sha.slice(0, 2));
            const file = path.join(dir, sha.slice(2));
            if (!fs.existsSync(file)) {
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(file, zlib.deflateSync(full));
            }
            return sha;
        },
    };
}

function readBlobs(repo, shas) {
    if (!shas.length) return [];
    const input = Buffer.from(shas.join('\n') + '\n');
    const out = git(repo, ['cat-file', '--batch'], { input });
    const result = [];
    let pos = 0;
    for (const sha of shas) {
        const nl = out.indexOf(0x0a, pos);
        if (nl < 0) throw new Error(`cat-file --batch: truncated header for ${sha}`);
        const header = out.subarray(pos, nl).toString('utf8');
        pos = nl + 1;
        const fields = header.split(' ');
        if (fields[1] === 'missing') { result.push(null); continue; }
        if (fields[1] !== 'blob') throw new Error(`cat-file --batch: ${sha} is ${fields[1]}, not blob`);
        const size = Number(fields[2]);
        result.push(out.subarray(pos, pos + size));
        pos += size + 1; // trailing newline
    }
    return result;
}

function getEntries(repo, commit, paths) {
    // Return Map(path -> {mode, sha, type}) for the requested paths at commit.
    const out = new Map();
    if (!paths.length) return out;
    if (paths.length > 25) {
        const all = parseTree(git(repo, ['ls-tree', '-r', '-z', commit]));
        const wanted = new Set(paths);
        for (const e of all) if (wanted.has(e.path)) out.set(e.path, e);
        return out;
    }
    for (const p of paths) {
        const buf = git(repo, ['ls-tree', '-z', commit, '--', p]);
        for (const e of parseTree(buf)) out.set(e.path, e);
    }
    return out;
}

function indexRecords(updates, deletes, zero) {
    const parts = [];
    for (const { mode, sha, path: p } of updates) {
        parts.push(Buffer.from(`${mode} ${sha}\t`), Buffer.from(p, 'utf8'), Buffer.from('\0'));
    }
    for (const p of deletes) {
        parts.push(Buffer.from(`0 ${zero}\t`), Buffer.from(p, 'utf8'), Buffer.from('\0'));
    }
    return parts.length ? Buffer.concat(parts) : null;
}

function applyIndex(mirror, env, input) {
    if (input) git(mirror, ['update-index', '-z', '--index-info'], { env, input });
}

function buildRootTree(source, mirror, commit, env, writer) {
    git(mirror, ['read-tree', '--empty'], { env });
    const entries = parseTree(git(source, ['ls-tree', '-r', '-z', commit]))
        .filter(e => e.type === 'blob' && e.path.toLowerCase().endsWith('.rgd'));
    const blobs = readBlobs(source, entries.map(e => e.sha));
    const updates = [{
        mode: '100644',
        sha: writer.write(Buffer.from('*.rgd text\n')),
        path: '.gitattributes',
    }];
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const text = convertToText(blobs[i], e.path);
        updates.push({ mode: e.mode || '100644', sha: writer.write(text), path: e.path });
    }
    applyIndex(mirror, env, indexRecords(updates, [], writer.zero));
    return { tree: gitText(mirror, ['write-tree'], { env }), changed: entries.length };
}

function parseDiffTree(buf) {
    const parts = buf.toString('utf8').split('\0');
    const changes = [];
    for (let i = 0; i < parts.length;) {
        const status = parts[i++];
        if (!status) continue;
        const p = parts[i++];
        if (p === undefined) break;
        changes.push({ status, path: p });
    }
    return changes;
}

function buildDeltaTree(source, mirror, baseSource, commit, parentMirror, env, writer) {
    git(mirror, ['read-tree', parentMirror], { env });
    const diff = parseDiffTree(git(source, [
        'diff-tree', '-r', '-z', '--no-commit-id', '--no-renames', '--name-status', baseSource, commit,
    ])).filter(c => c.path.toLowerCase().endsWith('.rgd'));
    if (!diff.length) {
        return { tree: gitText(mirror, ['write-tree'], { env }), changed: 0 };
    }
    const addPaths = [];
    const deletes = [];
    for (const c of diff) {
        if (c.status === 'D') deletes.push(c.path);
        else addPaths.push(c.path);
    }
    const entries = getEntries(source, commit, addPaths);
    const blobEntries = [];
    for (const p of addPaths) {
        const e = entries.get(p);
        if (!e || e.type !== 'blob') { deletes.push(p); continue; }
        blobEntries.push(e);
    }
    const blobs = readBlobs(source, blobEntries.map(e => e.sha));
    const updates = [];
    for (let i = 0; i < blobEntries.length; i++) {
        const e = blobEntries[i];
        const text = convertToText(blobs[i], e.path);
        updates.push({ mode: e.mode, sha: writer.write(text), path: e.path });
    }
    applyIndex(mirror, env, indexRecords(updates, deletes, writer.zero));
    return {
        tree: gitText(mirror, ['write-tree'], { env }),
        changed: updates.length + deletes.length,
    };
}

// ── Main ──────────────────────────────────────────────────────────────────

function main() {
    const opts = parseArgs(process.argv.slice(2));
    const source = path.resolve(opts.source || '.');
    const mirror = path.resolve(opts.mirror || '');
    if (!opts.mirror || !fs.existsSync(mirror)) throw new Error('--mirror <existing-clone> is required');
    const branch = opts.branch || 'main';
    const commit = gitText(source, ['rev-parse', '--verify', `${opts.commit || 'HEAD'}^{commit}`]);
    const srcCommit = readCommit(source, commit);
    const map = buildMap(mirror);
    const writer = looseObjectWriter(mirror);

    let baseSource = null;
    let parentMirror = null;
    let seed = Boolean(opts.seed);

    if (!seed) {
        const before = opts.before && !isZero(opts.before) ? opts.before : '';
        if (before && hasCommit(source, before) && map.has(before)) {
            baseSource = before;
            parentMirror = map.get(before);
        }
        if (!parentMirror) {
            // New branch / unmirrored --before: try the source parent, else the
            // branch's own last mirrored tip.
            for (const p of srcCommit.parents) {
                if (!parentMirror && hasCommit(source, p) && map.has(p)) {
                    baseSource = p;
                    parentMirror = map.get(p);
                }
            }
        }
        if (!parentMirror) {
            const tip = mirrorTip(mirror, branch);
            if (tip) {
                const tipSrc = sourceShaOfMirrorCommit(mirror, tip);
                if (tipSrc && hasCommit(source, tipSrc)) {
                    // Diff from the last mirrored source commit to now.
                    baseSource = tipSrc;
                    parentMirror = tip;
                } else if (!isZero(before)) {
                    throw new Error(
                        `mirror branch ${branch} exists (${tip.slice(0, 12)}) but its source commit ` +
                        `cannot be resolved in the source clone; fetch more source history or seed with --before`);
                }
            }
        }
        // If a before commit was supplied and mapped, even if it is not a
        // literal parent (tree comparison works on any two commits), it was
        // handled in the first branch above. A present-but-unmapped --before
        // falls back to the branch tip or a root snapshot.
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgd-mirror-index-'));
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir, 'index') };
    try {
        let built;
        if (parentMirror) {
            built = buildDeltaTree(source, mirror, baseSource, commit, parentMirror, env, writer);
        } else {
            built = buildRootTree(source, mirror, commit, env, writer);
        }

        // Preserve source merge topology where both parents were mirrored;
        // otherwise parent is the previous mirror commit.
        const mirrorParents = [];
        if (parentMirror) {
            mirrorParents.push(parentMirror);
            for (const p of srcCommit.parents) {
                const mp = map.get(p);
                if (mp && !mirrorParents.includes(mp)) mirrorParents.push(mp);
            }
        }

        const rawMsg = srcCommit.message.replace(/\s+$/, '');
        const message = `${rawMsg || `Mirror of ${commit.slice(0, 12)}`}\n\nRGD-Mirror-Of: ${commit}\n`;
        const args = ['commit-tree', '--no-gpg-sign', built.tree];
        for (const p of mirrorParents) args.push('-p', p);
        const mirrorCommit = gitText(mirror, args, {
            env: { ...commitEnv(srcCommit), GIT_INDEX_FILE: env.GIT_INDEX_FILE },
            input: message,
        });
        git(mirror, ['update-ref', `refs/heads/${branch}`, mirrorCommit]);

        console.log(`mirror ${branch}: ${mirrorCommit}`);
        console.log(`  source: ${commit}`);
        console.log(`  base: ${baseSource || '(root snapshot)'}`);
        console.log(`  parent mirror commit(s): ${mirrorParents.join(' ') || '(none)'}`);
        console.log(`  .rgd files updated: ${built.changed}`);
        if (!parentMirror) {
            const count = built.changed;
            console.log(`  root snapshot: converted all ${count} .rgd files`);
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

try {
    main();
} catch (e) {
    console.error(`mirror-rgd: ${e.message}`);
    process.exitCode = 1;
}
