# rgd-git

Store Relic Chunky `.rgd` game data (Dawn of War attribute files) in git as
readable text, while the files on disk stay the real, byte-identical binaries.

Commit history, pull requests and GitHub Desktop then show normal line diffs:

```diff
   modifier_01 : "modifiers\\health_maximum_modifier.lua" {
-    value: float = 750.0
+    value: float = 1000.0
```

## How it works

rgd-git is a git [clean/smudge filter](https://git-scm.com/docs/gitattributes#_filter),
the same mechanism Git LFS uses:

- `git add` converts each `.rgd` to text, and the text is what git stores.
- `git checkout` converts the text back and writes the binary to disk.

There's one file per asset and no sidecars. Tools and the game read the
binary as always. Anything that shows git's stored content sees text:
GitHub, GitHub Desktop, commit views in editors, `git log -p`, `git show`.

## Install (once per machine)

Git never runs code from a repository, so each machine needs this one step.
After it, every repo that opts in just works: clone, pull and commit as usual.

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/install.ps1 | iex
```

Linux and macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/install.sh | sh
```

If Node.js is installed, the script fetches the small JavaScript version
(about 300 KB). Otherwise it downloads the standalone executable from the
[latest release](https://github.com/CannibalToast/RGD-Git/releases/latest)
(about 100 MB, bundles its own Node.js). Both register the filter for every
repo on the machine. Re-run the script to update.

On Windows the installer also puts an `rgd-git` command shim on the user PATH,
so `rgd-git doctor` and `rgd-git update` work from any folder after opening a
new terminal. It looks for Dawn of War through its Steam/GOG registry entries
and Steam library folders; when it finds `<game>\UltimateApocalypse_THB_test`,
it writes UA's normal rule to that clone's `.gitattributes`:

```gitattributes
*.rgd -text filter=rgd diff=rgd
```

That keeps GitHub history readable while rgd-git converts clones and
checkouts back to byte-identical binaries on machines where it is installed.
A deliberate binary opt-out, `*.rgd -text -filter diff=rgd`, is still
supported for player clones without rgd-git, but GitHub then shows binary
diffs: textconv is local-only and GitHub never runs it.

## Updating (0.1.3 & Above)

```sh
rgd-git update
```

Checks the latest GitHub release and replaces the install in place — the
standalone executable swaps itself, a Node.js install re-fetches the source
into its own directory. It compares versions first and skips the download
entirely when you're already current; `--force` overrides that. New files only
land after a verified download, so a failed update never breaks the working
install. `rgd-git version` prints what you have.

If rgd-git runs from a repo checkout instead of an install, `update` just tells
you to `git pull`.

**Note:** `rgd-git update` exists in v0.1.3 and later. Older installs can't
self-update — re-run the install script once, then `update` works from then on.

You can also download an executable from the release yourself and
double-click it. It is unsigned, so Windows SmartScreen may ask you to
confirm.

To enable a single repo instead of every repo, run `rgd-git setup` inside it.
Setup is safe to re-run. It also repairs `.rgd` files that were checked out
as text before rgd-git was installed.

## Enable a repo (once per repo)

`rgd-git setup` writes the needed `*.rgd` line to `.gitattributes` itself and
ends by verifying the filter actually works. To convert files already tracked,
commit one renormalize. This is forward-only: working-tree binaries are not
rewritten, old commits are untouched, and files already stored as text produce
no diff. Scope it to affected files when only a few binary blobs slipped in,
or use `.` as a catch-all:

```sh
git add --renormalize path/to/file.rgd  # or: git add --renormalize .
git commit -m "Store .rgd files as text via rgd-git"
```

`rgd-git doctor` audits the whole chain later if anything seems off.

Commits from before this one stay binary in history. Locally, `git log -p`
still shows them as text through the textconv driver that setup installs.
GitHub never runs textconv, so only commits made after the renormalize are
readable in GitHub's web history.

## What you'll see

| Where | Committed changes | Uncommitted changes |
| --- | --- | --- |
| GitHub web, pull requests | Text diff | n/a |
| GitHub Desktop, editor commit views | Text diff | Binary |
| `git diff`, `git log -p` | Text diff | Text diff |

The table assumes the normal `filter=rgd` mode. In the deliberate `-filter`
binary mode, only local git commands can use textconv; GitHub and other
server-side commit views still show binary files.

Uncommitted changes show as binary in GUI panels because they compare git's
text against the binary on disk without running the filter.

For a compact key-level summary in the terminal, opt in to the diff driver:

```sh
git config diff.rgd.command '"<path to rgd-git>" diff'
```

```md
RGD diff: attrib/ebps/races/space_marines/unit.rgd
[CHANGED] modifiers.modifier_01.value: 750 -> 1000
```

## Merges

Edits to different keys on two branches merge automatically. If both
branches change the same key, the `.rgd` is left on disk as text with
conflict markers:

1. Edit the markers out and `git add` the file. Adding it with markers still
   present is refused.
2. After committing, restore the binary with
   `rm file.rgd && git checkout -- file.rgd`.

## Guarantees

- **Byte-identical checkouts.** Before storing text, `clean` rebuilds the
  binary from it and compares. If the bytes differ, or the file can't be
  parsed at all, the original binary is stored unchanged. A tiny fraction of
  real files hit this, for example floats stored as negative NaN. Checked
  against 66,681 real Dawn of War `.rgd` files: all came back byte-identical,
  and 13 were stored as binary.
- **No silent failures.** `filter.rgd.required` makes git stop with an error
  if the filter can't run, instead of storing or checking out the wrong
  content.

## Limits

- **Per-machine install.** Without rgd-git, a clone gets text in its `.rgd`
  files. Running setup afterwards repairs them.
- **Archives contain text.** GitHub's "Download ZIP" and release archives
  skip filters, so build releases from a checkout.
- **Speed.** Bulk operations run through one long-lived filter process
  (`filter.rgd.process`) instead of forking per file; a first checkout of
  10,000 files still takes minutes, day-to-day commits are unaffected.

## Troubleshooting

**`rgd-git` is not recognized after installing.** Almost always a stale
terminal: PATH broadcasts only reach processes started *after* the install.
Close every terminal and your editor too (editor terminals inherit the
editor's own environment), open a new one, and retry.

If it still fails, run the standalone diagnostic — it checks every link in
the chain (install payload, PATH, Node, execution, git filter config) and
prints the fix for whatever is broken.

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/doctor.ps1 | iex
```

Linux and macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/doctor.sh | sh
```

It is safe even when rgd-git is missing from PATH entirely — that is the
case it is built for. On a working install, `rgd-git doctor` audits the
per-repo filter chain instead.

## Development

```sh
node test/rgd-git.test.js                         # contract test
node build.js                                     # standalone executable in build/ (Node >= 26.9)
RGD_GIT=build/rgd-git node test/rgd-git.test.js   # test the executable
```

`lib/` holds the RGD parser, writer and text format from
[rgd-suite](https://github.com/CannibalToast/rgd-suite), plus its hash
dictionary (`lib/rgd-dic.js`). Both tools produce identical text, so they can
be used on the same repo.

## License

MIT
