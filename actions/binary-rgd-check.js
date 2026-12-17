#!/usr/bin/env node
'use strict';
// Required check for binary .rgd branches (player / tester branches).
//
// Usage: node binary-rgd-check.js [<git-ref>]
//
// Fails (exit 1) if, in the tree at <git-ref> (default HEAD):
//   - any tracked *.rgd blob is not a Relic Chunky binary (e.g. it is
//     "# RGD Text Format" text or an unreadable/corrupt blob), or
//   - git's effective attributes enable a filter on any *.rgd path, or a
//     .gitattributes rule for *.rgd sets `filter` (for example filter=rgd).
//
// Needs only git + node, so it can run as a required branch-protection check
// on a binary branch while other branches use rgd-git text storage.

const { spawnSync } = require('child_process');

const ref = process.argv[2] || 'HEAD';
const MAX_LIST = Number(process.env.RGD_CHECK_MAX || 40);

function git(args, opts = {}) {
    const res = spawnSync('git', args, { maxBuffer: Infinity, ...opts });
    if (res.error) throw res.error;
    if (res.status !== 0) {
        const e = new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr ? res.stderr.toString() : ''}`);
        e.status = res.status;
        e.stdout = res.stdout;
        throw e;
    }
    return res.stdout;
}
const gitText = (args, opts = {}) => git(args, { encoding: 'utf8', ...opts });

// git grep exits 1 when nothing matched.
function grep(args) {
    try { return git(args); }
    catch (e) { if (e.status === 1) return Buffer.alloc(0); throw e; }
}

function nulList(buf) {
    if (!buf || !buf.length) return [];
    const prefix = `${ref}:`;
    return buf.toString('utf8').split('\0').filter(Boolean).map(p => p.startsWith(prefix) ? p.slice(prefix.length) : p);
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

function showList(label, paths) {
    console.log(`${label} (${paths.length}):`);
    for (const p of paths.slice(0, MAX_LIST)) console.log(`  ${p}`);
    if (paths.length > MAX_LIST) console.log(`  ... and ${paths.length - MAX_LIST} more`);
}

const resolved = gitText(['rev-parse', '--verify', `${ref}^{commit}`]).trim();
const refLabel = `${ref} (${resolved.slice(0, 12)})`;

// All tracked .rgd blobs. Case-insensitive so .RGD gets the same protection.
const tree = parseTree(git(['ls-tree', '-r', '-z', ref]));
const rgdPaths = tree
    .filter(e => e.type === 'blob' && e.path.toLowerCase().endsWith('.rgd'))
    .map(e => e.path);

// Binary RGDs start with the Relic Chunky magic. git grep -a reads binary
// blobs too and is fast over the .rgd pathspec. Anything that doesn't match
// is text, corrupt, or another non-binary format.
let nonBinary = [];
let textRgd = new Set();
if (rgdPaths.length) {
    const magicPaths = new Set(nulList(grep([
        'grep', '-a', '-l', '-m1', '-z', '-E', '^Relic Chunky', ref, '--', '*.rgd',
    ])));
    nonBinary = rgdPaths.filter(p => !magicPaths.has(p));
    if (nonBinary.length) {
        textRgd = new Set(nulList(grep([
            'grep', '-l', '-m1', '-z', '-e', '# RGD Text Format', ref, '--', '*.rgd',
        ])));
    }
}

// Attribute check 1: ask git for the effective `filter` attribute on every
// .rgd path in the tree (reads .gitattributes from the tree, not the local
// working directory / info/attributes).
let filterPaths = [];
if (rgdPaths.length) try {
    const input = Buffer.from(rgdPaths.join('\0') + '\0');
    const out = git(['check-attr', '-z', `--source=${ref}`, '--stdin', 'filter'], { input });
    const parts = out.toString('utf8').split('\0');
    const bad = [];
    for (let i = 0; i + 2 < parts.length; i += 3) {
        if (!parts[i] && !parts[i + 1] && !parts[i + 2]) break;
        const path = parts[i], attr = parts[i + 1], value = parts[i + 2];
        if (attr === 'filter' && value !== 'unspecified' && value !== 'unset') {
            bad.push(`${path} (filter=${value})`);
        }
    }
    filterPaths = bad;
} catch (e) {
    // Older git without check-attr --source: rely on the direct rule scan below.
    if (!/unknown option|usage:/.test(String(e.message))) throw e;
}

// Attribute check 2: directly catch an active *.rgd rule that sets filter,
// even if a later rule would unset it (fail closed, and catches rules on
// paths that do not exist yet). Comments such as "# never add filter=rgd"
// are ignored.
const filterRules = [];
for (const e of tree) {
    if (e.type !== 'blob' || !/(^|\/)\.gitattributes$/.test(e.path)) continue;
    const text = git(['cat-file', 'blob', e.sha]).toString('utf8');
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const tokens = line.split(/\s+/);
        const pattern = tokens[0];
        // Match the common forms that target .rgd files at any depth.
        if (!/(^|\/)\*\.rgd$/i.test(pattern) && !/^\*\.[rR][gG][dD]$/.test(pattern)) continue;
        let setsFilter = false;
        for (const tok of tokens.slice(1)) {
            if (tok === '-filter' || tok === '!filter') setsFilter = false;
            else if (tok === 'filter' || tok.startsWith('filter=')) setsFilter = true;
        }
        if (setsFilter) filterRules.push(`${e.path}: ${line}`);
    }
}

console.log(`Binary .rgd check: ${refLabel}`);
console.log(`  .rgd files: ${rgdPaths.length}`);
console.log(`  binary .rgd: ${rgdPaths.length - nonBinary.length}`);
console.log(`  non-binary .rgd: ${nonBinary.length}`);
console.log(`  filter attribute on .rgd paths: ${filterPaths.length}`);
console.log(`  .gitattributes rules setting filter on .rgd: ${filterRules.length}`);

let failed = false;
if (nonBinary.length) {
    failed = true;
    console.log(`\nFAIL: ${nonBinary.length} .rgd file(s) would not be binary Relic Chunky files:`);
    showList('  non-binary .rgd', nonBinary.map(p => textRgd.has(p) ? `${p}  [text storage]` : p));
    console.log('Fix: restore binary storage and remove filter=rgd from .gitattributes before merging into a binary branch.');
}
if (filterPaths.length) {
    failed = true;
    console.log(`\nFAIL: a git filter is active for ${filterPaths.length} .rgd path(s):`);
    showList('  filter=... on .rgd', filterPaths);
}
if (filterRules.length) {
    failed = true;
    console.log(`\nFAIL: .gitattributes sets a filter for .rgd:`);
    showList('  active rule', filterRules);
}
if (failed) {
    process.exitCode = 1;
} else {
    console.log('OK: every .rgd is binary and no .rgd filter is enabled.');
}
