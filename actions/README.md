# UA prototype: binary required check + readable text mirror

These are side prototypes of Mojo's two proposals. They do not touch the live
UA branches and do not replace rgd-git's filters on developer machines.

## Files

- `binary-rgd-check.js` — dependency-free required check. Fails if any tracked
  `.rgd` at a ref is not a binary `Relic Chunky` file (e.g. text storage), if a
  git `filter` attribute is active on any `.rgd` path, or if an active
  `.gitattributes` `*.rgd` rule sets `filter`. Comments like
  `# never add filter=rgd here` are ignored.
- `mirror-rgd.js` — mirrors a binary-storage source repo's `.rgd` files into a
  separate repo as readable text, one commit per push, preserving branch names
  and source commit metadata. Each mirror commit ends with
  `RGD-Mirror-Of: <source-sha>` so later pushes can find their parent mirror
  commit.
- `ua-rgd-binary-check.yml` — workflow template for the UA repo.
- `ua-rgd-text-mirror.yml` — workflow template: syncs the mirror on push and
  posts/updates a PR comment linking to the mirror's compare page.
- `../test/actions.test.js` — self-check for both scripts.

Both workflow templates pin RGD-Git at `4cbd6228d6b26432f82f8cd6e1566cf8366dd62b`
(the commit that added these actions); bump that ref if the scripts change.

## Try it locally

```sh
node test/actions.test.js
```

Checked against the live UA refs too:

- `origin/Landshark12PlayerCast` (binary): passes.
- `origin/ApexAI` after the revert (`7aa050346`): passes.
- `a07d5d093` (text storage + `filter=rgd`): fails, listing text `.rgd` files
  and the active `filter=rgd` rule.

## Required binary check

The workflow runs on every PR and push. On `pull_request`, the default checkout
is the merge commit, so the check inspects the exact tree that would land on the
binary branch. Mark `Require binary .rgd` as a required status check on
`Landshark12PlayerCast` (and any other binary branch) in branch protection.

## Text mirror: how it behaves

- Each push converts **only the `.rgd` files that changed** between the pushed
  `before` and `after` commits into text and patches them into the parent
  mirror tree; `.rgd` files that did not change reuse the parent mirror blob.
- A mirror commit is created for every push (including pushes with no `.rgd`
  changes, with an unchanged tree) so source-commit → mirror-commit mapping
  stays current.
- The mirror repo stores only `.rgd` text files plus a root `.gitattributes`
  (`*.rgd text`). Non-`.rgd` files are not mirrored.
- Merge commits include both mirrored parents when both were mirrored, so
  GitHub's three-dot `compare/base...head` matches the source PR's diff.
- The mirror commit uses the source commit's author/committer/date/message plus
  the `RGD-Mirror-Of` trailer.
- A PR comment says:
  `Readable .rgd diff for this PR (text mirror): <mirror compare URL>`
  and is updated in place on later pushes.

### First-time bootstrap for the current UA branches

A normal push needs its parent source commit already mapped in the mirror.
Bootstrap once with a shared source commit (e.g. the current merge-base of
`Landshark12PlayerCast` and `ApexAI`):

```sh
# one-time root snapshot of the shared common commit's .rgd tree
node rgd-git/actions/mirror-rgd.js --source UA --mirror mirror \
  --branch Landshark12PlayerCast --commit "$COMMON" --seed

# attach each current branch tip to that root (diff COMMON -> tip)
node rgd-git/actions/mirror-rgd.js --source UA --mirror mirror \
  --branch Landshark12PlayerCast --commit "$LANDSHARK_TIP" --before "$COMMON"
node rgd-git/actions/mirror-rgd.js --source UA --mirror mirror \
  --branch ApexAI --commit "$APEXAI_TIP" --before "$COMMON"

git -C mirror push origin 'refs/heads/*:refs/heads/*'
```

The seed converts the full `.rgd` tree once (~12,741 files / ~1.0 GB of text at
current UA size, largest file ~1.2 MB; packed text compresses well). After
that, pushes only convert changed `.rgd` files. Subsequent pushes are automatic
through the workflow.

### Prototype caveats

- If a branch has no mapped parent, the script snapshots the full `.rgd` tree
  as a new root. That branch's compare page may then have no shared mirror
  ancestor with other branches until bootstrap is rerun with a shared base.
- The workflow template uses a plain mirror `git push`; force-pushing a source
  branch would be rejected unless the mirror push step uses `--force-with-lease`.
- Fork PRs are not mirrored or commented (their head branch is not pushed to
  the source repo).
- The PR comment job can post slightly before the push mirror job finishes on
  a new commit, so the compare link can briefly show the previous mirror state
  (never a broken game checkout).
- Unparseable `.rgd` blobs are mirrored as their original bytes so the mirror
  never invents data.
- The mirror repo needs a default branch to exist before the first checkout,
  and a secret `RGD_MIRROR_TOKEN` with `contents: write` on the mirror repo.
