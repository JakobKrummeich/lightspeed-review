# Git has no boundary module, so every user config key is a separate bug

- **Date:** 2026-12-04
- **Status:** Proposed — needs a human decision, no code was changed
- **Scope:** `src/diff-extract.ts`, `src/git-file.ts`, `src/git-state.ts`, `src/repo.ts`, `src/commands/live-elsewhere.ts` (the one caller of `quietGit` outside `git-state.ts`); new `src/git.ts`, `test/git-boundary.test.ts`; existing `test/git-file.test.ts`, `test/diff-extract.test.ts`, `test/git-state.test.ts`

## 1. Context

History at the time of writing: commits run from 2026-09-05 to 2026-12-03.
Commits touching `src`, `scripts`, `bin` or `test`, per month: **254 in
September**, 42 in October, 27 in November and 1 in December. The evidence
file's 90- and 180-day windows are therefore mostly the September build-out.
Most of their strongest pairs are a source module and its own test mirror
(`src/browser/dom ↔ test/browser/dom` 0.90, `src/commands ↔ test/commands`
0.84). Those are expected. File-level pairs between sibling source modules are
weak this time: none is above 8 co-changes, and the strongest is
`src/commands/open.ts ↔ src/turn-help.ts` at 0.73.

Both earlier proposals have landed. `src/browser/chrome.css` is an `@import`
list over 21 area files, guarded by `test/browser/stylesheet-boundary.test.ts`.
`src/api-contract.ts`, `callApi` and `cliHandlers` exist. Neither is superseded
here.

What the recent history shows is a defect cluster: one class of bug, fixed one
instance at a time.

| Signal (2026-11-20 → 2026-12-04 unless stated)                             | Number                               |
| -------------------------------------------------------------------------- | ------------------------------------ |
| Non-merge commits touching `src/`                                          | 6                                    |
| …that are `fix(…)`                                                         | **6 of 6**                           |
| …touching one of the four git-spawning files                               | **5 of 6**                           |
| Fixes of the class "user git config leaks into output the review parses"   | **6** in window (5 merged, 1 open)   |
| …including #102, 2026-11-14 → 2026-12-01                                   | **7 in ~3 weeks** (6 merged, 1 open) |
| `src/` files that spawn `git` with `execFileSync`                          | 4, with **7** call sites             |
| Separate runner shapes for those 7 calls                                   | 4 (see section 2)                    |
| Hostile config keys that still change a reader's answer on `main` (probed) | **6 of 16**                          |

The seven fixes, in order. Each one is one flag at one or two call sites, plus
its own fixture test:

| PR   | Date       | Config or trap                        | Sites fixed                      |
| ---- | ---------- | ------------------------------------- | -------------------------------- |
| #102 | 2026-11-14 | git's octal-quoted non-ASCII path     | `diff-extract.ts` (parser)       |
| #114 | 2026-11-24 | pathspec read as glob                 | `git-file.ts` `readDiffBetween`  |
| #117 | 2026-11-27 | `diff.external` / `GIT_EXTERNAL_DIFF` | `diff-extract.ts`, `git-file.ts` |
| #118 | 2026-11-28 | `diff.noprefix`                       | `diff-extract.ts`, `git-file.ts` |
| #120 | 2026-11-29 | `color.ui=always`                     | `git-file.ts` only               |
| #121 | 2026-12-01 | `log.showSignature`                   | `diff-extract.ts` only           |
| #122 | open       | `diff.suppressBlankEmpty`             | `diff-extract.ts`, `git-file.ts` |

The daily agent has already named the pattern in its own commit messages.
#120: _"this is the fifth bug of the same class … Two of those four fixes were
already in this function."_ #122: _"this is the seventh bug in the same
class."_ #117 deferred a fix: _"`--no-textconv`, which git-state.ts also
passes … needs an owner call."_ The class has been recognised, but there is
still no single place where it can be closed.

## 2. Finding

**Git is an external system that four modules call directly. No module owns
the boundary, so the policy "user config must not change what we parse"
exists as scattered, inconsistent flags with no single home.** A daily run can
only add one flag at a time, and nothing tells it which keys are still open.

### Where git is spawned (read from the code)

| File                      | Call site                                                                                                                      | Runner                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `src/diff-extract.ts:108` | private `git()`: `merge-base`, `rev-parse`, `log --no-show-signature`                                                          | utf8, stderr ignored, trims, empty → `undefined`                        |
| `src/diff-extract.ts:182` | `runGitDiff()`: `[...DIFF_ARGS, "--no-color", …]`                                                                              | utf8, **stderr piped** for `ReviewError.detail`, 512 MiB buffer, throws |
| `src/git-file.ts:24`      | `readFileAtCommit()`: `git show <sha>:<path>`                                                                                  | Buffer, `MAX_FILE_BYTES + 1`, any failure → `undefined`                 |
| `src/git-file.ts:81`      | `readDiffBetween()`: `--literal-pathspecs diff --no-ext-diff --no-color …`                                                     | Buffer, `MAX_FILE_BYTES + 1`, `ENOBUFS` → `oversize`                    |
| `src/git-state.ts:85`     | exported `quietGit()`: used by `branchState`, `isCommit`, `unpublishedCommits` and `src/commands/live-elsewhere.ts:67, 78, 91` | utf8, stderr ignored, any failure → `undefined`                         |
| `src/repo.ts:20`          | `readRemote()`: `remote get-url origin`                                                                                        | inline, utf8, failure → `undefined`                                     |
| `src/repo.ts:55`          | `findRepoRoot()`: `rev-parse --show-toplevel`                                                                                  | inline, utf8, throws `git_repo_not_found`                               |

`src/diff-extract.ts`'s `git()` and `src/git-state.ts`'s `quietGit()` are the
same function written twice, apart from the `.trim() || undefined`.

### The defensive flags disagree from site to site

The three patch-producing calls each carry their own defence:

| Defence                                   | `extractDiff` `DIFF_ARGS` | `readDiffBetween` | `git-state` `DIFF` (hashed, never parsed) |
| ----------------------------------------- | :-----------------------: | :---------------: | :---------------------------------------: |
| `--no-ext-diff`                           |             ✓             |         ✓         |                     ✓                     |
| `--no-color`                              |   ✓ (added at the call)   |     ✓ (#120)      |                     ✓                     |
| `--src-prefix=a/ --dst-prefix=b/`         |             ✓             |         ✓         |                     —                     |
| `--no-textconv`                           |           **—**           |       **—**       |                     ✓                     |
| `--full-index`                            |             ✓             |       **—**       |                     —                     |
| `--literal-pathspecs`                     |    — (no paths passed)    |         ✓         |                     —                     |
| `-c diff.suppressBlankEmpty=false` (#122) |          pending          |      pending      |                     —                     |

Each blank cell is either a decision nobody wrote down or a bug nobody has
found yet. With no single owner of this policy, there is nothing to tell the
two apart. Each site's reasoning lives in its own WHY-comment
(`diff-extract.ts:150-157`, `git-file.ts:47-58`), and the same rationale is
copied into both.

### Probe: the class is still open on `main`

I ran `extractDiff`, `readDiffBetween` and `readFileAtCommit` from `main`
(61ce774, git 2.43) against a fixture repo. I ran them once under an empty
`GIT_CONFIG_GLOBAL`, then once per hostile key. The fixture had a blank
context line, a non-ASCII path, `app/[id]/page.tsx` next to `app/i/page.tsx`,
and a `.gitattributes` textconv driver. Results:

| Key                                                                                                                                                                                                            | Changes a reader's answer?                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `color.ui=always`, `diff.noprefix`, `diff.external`, `diff.srcPrefix`, `diff.mnemonicPrefix`, `diff.renames=false`, `diff.algorithm`, `diff.relative`, `diff.interHunkContext`, `log.showSignature` (unsigned) | no: already defended, or no effect here                                                     |
| `diff.suppressBlankEmpty=true`                                                                                                                                                                                 | **yes**: blank context line loses its marker in both patches (#122, open)                   |
| `diff.up.textconv` + `.gitattributes`                                                                                                                                                                          | **yes**: `extractDiff` shows the converted text (#117 deferred: "needs an owner call")      |
| `diff.context=0`                                                                                                                                                                                               | **yes**: `extractDiff` hunks lose all context (`@@ -4 +4 @@`)                               |
| `core.quotePath=false`                                                                                                                                                                                         | **yes**: patch headers switch form; `parseDiff`'s path still matched in this fixture        |
| `diff.orderFile`                                                                                                                                                                                               | **yes**: file order of `extractDiff` changes                                                |
| `core.abbrev=40`                                                                                                                                                                                               | **yes**: `readDiffBetween`'s `index` line changes width (`extractDiff` pins `--full-index`) |

Not all of these are bugs. Whether a user's textconv or context width should
reach the reviewer is a product decision. That is the point: **today that
decision can only be made one key at a time, at each call site, by whichever
run happens to trip over it.** Once a decision is made it isn't written
anywhere, so `--no-textconv` is on one diff and off the other two.

I also checked that one global prefix closes the open set. Prefix
`--literal-pathspecs -c color.ui=never -c log.showSignature=false
-c diff.suppressBlankEmpty=false -c core.quotePath=true -c diff.context=3
-c core.abbrev=auto`, plus `--no-ext-diff --no-textconv -O/dev/null
--src-prefix=a/ --dst-prefix=b/` on the diff. The patch is then
**byte-identical** under a clean config and under a 9-key hostile config. It
also runs unchanged in front of every git command the repo uses: `rev-parse`
(all three forms), `remote`, `log`, `show <sha>:<path>`, `ls-files`,
`merge-base`, `rev-list --cherry-pick` and `diff HEAD --binary`. One trap was
found: `-c diff.orderFile=` with an empty value is fatal, so file order has to
be pinned with `-O/dev/null` on the diff instead.

### Blast radius

`extractDiff` is the entry point of every review. `readDiffBetween` feeds a
file's approved and last-round forms (`src/server/session-files.ts`,
`src/server/handlers-review.ts`), the between-rounds replay and the ledgered
`response_patch` (`src/server/ledger-log.ts`). `readFileAtCommit` feeds
full-file highlighting and `src/anchor-drift.ts`. Any user with one of the open
keys in `~/.gitconfig` sees the bug in every review, and it shows up as a
wrong line number or a missing file, not as an error. The cost is real:
seven fix PRs in under three weeks, six merged with their own fixture test and
CHANGELOG entry and one still open, on a repo whose total churn is otherwise
near zero. The probe shows there are more to come.

## 3. Proposal

### Target state

One module, **`src/git.ts`**, is the only file under `src/` that spawns git.
It holds three things, each a literal, findable name:

```ts
/**
 * Global options in front of every git command this repo runs. Each pins a
 * config key that changes the shape of output we parse: the user's config may
 * decide what git knows, never how its answer is spelled. One line per key,
 * each with the bug or decision that put it here.
 */
const PINNED_OPTIONS = [
  "--literal-pathspecs", // #114: `app/[id]/page.tsx` is a name, not a glob
  "-c",
  "color.ui=never", // #120
  "-c",
  "log.showSignature=false", // #121
  "-c",
  "diff.suppressBlankEmpty=false", // #122
];

/** What every patch this repo parses or hashes is asked with. */
export const PATCH_FLAGS = ["--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

/** git's stdout; throws what execFileSync throws. Callers map failure their way. */
export function runGit(
  cwd: string,
  args: string[],
  options?: { maxBuffer?: number; stderr?: "pipe" | "ignore" },
): Buffer;

/** git's answer, or `undefined` for any failure: "cannot vouch". */
export function quietGit(cwd: string, args: string[]): string | undefined;
```

Callers keep everything that is about **what** they ask for and **how** they
fail. `DIFF_ARGS` keeps `--histogram -M40% --full-index`, `readDiffBetween`
keeps `--find-renames`, and `git-state` keeps `--binary`. `runGitDiff` keeps
its `ReviewError`, `readDiffBetween` its `ENOBUFS` → `oversize`, and
`findRepoRoot` its `git_repo_not_found`. Only the **defence against user
config** moves, and it moves to one place.

**Grep test:** searching `diff.suppressBlankEmpty`, `color.ui` or any other
pinned key lands on exactly one line, in `src/git.ts`, next to the PR that put
it there. Today it lands on one, two or three call sites, and an absent hit
proves nothing. Searching `execFileSync("git"` lands on one function.

### Stepwise plan

Every step is one daily run and stays green on all gates. Steps 1–4 are pure
moves. Steps 5 and 7 change output only under a non-default user config, and
only at sites that lacked a defence other sites already had.

1. **Create `src/git.ts` with `runGit` and `quietGit`; port `src/repo.ts`.**
   Move `quietGit` verbatim from `git-state.ts:83` and re-export it there so
   `live-elsewhere.ts` keeps compiling. `runGit` starts with **no** pinned
   options: an empty `PINNED_OPTIONS` and the same `stdio`/`encoding` each call
   uses today. Port `readRemote` and `findRepoRoot`. ~50 lines.
2. **Port `src/git-state.ts` and `src/commands/live-elsewhere.ts`.** Point
   `live-elsewhere.ts` at `../git.ts` and drop the re-export. `DIFF` stays
   where it is for now.
3. **Port `src/diff-extract.ts`.** Its private `git()` becomes
   `quietGit(...)?.trim() || undefined`, and `runGitDiff` calls
   `runGit(…, { maxBuffer: 512 * 1024 * 1024, stderr: "pipe" })`. The
   `ReviewError` mapping and `firstLine()` stay put.
4. **Port `src/git-file.ts`** (`runGit` with `maxBuffer: MAX_FILE_BYTES + 1`,
   Buffer output). After this step the only `src/` importers of
   `node:child_process` are `src/git.ts` and the three non-git spawners.
   **Land fitness function A** (section 4) in the same run. It fails today on
   exactly the four git files, so it can't go in earlier.
5. **Move the defences into `src/git.ts`.** `PATCH_FLAGS` replaces the
   per-site copies in `DIFF_ARGS`, `readDiffBetween` and `git-state`'s `DIFF`.
   `--literal-pathspecs` and `--no-show-signature` become entries in
   `PINNED_OPTIONS` (the latter as `-c log.showSignature=false`), and so does
   #122's `-c` pin if it has merged by then. Each moved item keeps its PR
   number and one line of its WHY. The long rationale paragraphs at
   `diff-extract.ts:150-157` and `git-file.ts:47-58` move with their flags.
   Effects: `git-state`'s hashed diff gains `a/` `b/` prefixes, which are
   git's defaults, so the hash changes only under `diff.noprefix`. Every call
   gains `--literal-pathspecs`, and only `readDiffBetween` passes pathspecs.
   Every `log` gains the signature pin, and `diff-extract.ts` already had it.
6. **Land fitness function B** (section 4). Its `PINNED` rows are exactly the
   keys defended after step 5. Its `UNDECIDED` rows are the five open keys
   from the probe.
7. **One run per owner decision** on the `UNDECIDED` keys. Each is one line in
   `PINNED_OPTIONS` or `PATCH_FLAGS` plus a row moved from `UNDECIDED` to
   `PINNED` or `HONOURED`. Recommended answers, for the human to accept or
   overrule when merging this document:
   - `diff.context`: pin with `-c diff.context=3`. Hunk shape feeds anchoring
     and LLM grouping, and should not differ between users.
   - `diff.orderFile`: pin with `-O/dev/null` in `PATCH_FLAGS` (a `-c` with an
     empty value is fatal; verified).
   - `core.quotePath`: pin `true`. `parseDiff`'s `unquote()` (#102) was
     written for the quoted form.
   - `core.abbrev` on `readDiffBetween`: decide whether its `index` line is
     compared anywhere. If yes, add `--full-index` there as `DIFF_ARGS` does.
     If no, honour the user's setting.
   - **textconv**: an owner call, as #117 said. Pinning `--no-textconv` turns
     a deliberate `bun.lockb` text diff into a binary one. Honouring it lets a
     user's filter rewrite what the reviewer approves. Either answer is fine
     as long as it lives in one row.

If #122 merges before step 3 or 4, those steps carry its `-c` along unchanged.
If it is still open, it should rebase onto `PINNED_OPTIONS` after step 5 as a
one-line change.

## 4. Fitness function

**A. Only `src/git.ts` spawns git.** A dependency rule, not a text scan. It
runs dependency-cruiser's programmatic API, already a devDependency at
`^18.8.0`, inside `node:test`. That way it needs no edit to the protected
`.dependency-cruiser.mjs`. I verified this run: today it reports exactly
`src/diff-extract.ts`, `src/git-file.ts`, `src/git-state.ts` and
`src/repo.ts`.

```ts
// test/git-boundary.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { cruise } from "dependency-cruiser";

/** Who may spawn a process, and why. A new entry argues its case here. */
const MAY_SPAWN = [
  "^src/git\\.ts$", // the git boundary
  "^src/commands/server-lifecycle\\.ts$", // spawns the detached server (node)
  "^src/commands/open-browser\\.ts$", // spawns the user's browser
  "^src/llm/pi-models\\.ts$", // runs the user's `!command` API key
];

test("only src/git.ts spawns git: nothing else under src/ imports child_process", async () => {
  const result = await cruise(["src"], {
    validate: true,
    doNotFollow: { path: ["node_modules"] },
    ruleSet: {
      forbidden: [
        {
          name: "child-process-only-via-git-ts",
          severity: "error",
          from: { path: "^src/", pathNot: MAY_SPAWN },
          to: { dependencyTypes: ["core"], path: "child_process$" },
        },
      ],
    },
  });
  const spawners = result.output.summary.violations.map((v) => v.from);
  assert.deepEqual(spawners, [], "spawn git through src/git.ts's runGit/quietGit");
});
```

If the maintainers would rather keep dependency rules in one place, the same
`forbidden` entry can go into `.dependency-cruiser.mjs`, which `pnpm arch`
already runs. That file is protected, so the choice is a human's.

**B. User config cannot change what we parse.** This is a behavioural test
over every exported git reader. It writes each hostile key into a fixture
repo's local config, the way `test/git-file.test.ts:69` and
`test/diff-extract.test.ts:240` already do, and asserts the answer is
identical to the clean-config answer. The fixture is built **once**, so every
row is read against the same commit SHAs. Each row sets one key, reads, and
unsets it. The file isolates itself from the developer's own `~/.gitconfig`;
`node --test` runs each test file in its own process, so this is file-local.
The `UNDECIDED` values are the ones the section 2 probe showed change an
answer:

```ts
// A developer's diff.context=0 would otherwise already be in the "clean" answers.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

/**
 * One repo: main + feat, with a blank context line in f.txt, a non-ASCII
 * path, app/[id]/page.tsx beside app/i/page.tsx, `.gitattributes` holding
 * `f.txt diff=up`, and order.txt listing f.txt before app/i/page.tsx.
 */
const { repo, base, tip } = gitBoundaryFixture();

/** Keys pinned in src/git.ts. Each row must leave every reader's answer unchanged. */
const PINNED: Record<string, string> = {
  "color.ui": "always", // #120
  "diff.noprefix": "true", // #118
  "diff.external": "echo external", // #117
  "diff.suppressBlankEmpty": "true", // #122
  // log.showSignature needs a signed commit: diff-extract.test.ts:291 builds one
};
/** Keys deliberately left to the user, with the decision that left them. */
const HONOURED: Record<string, string> = {};
/** Keys seen to change an answer, not yet decided: docs/architecture/reviews/2026-12-04-git-boundary.md */
const UNDECIDED: Record<string, string> = {
  "diff.context": "0", // probed: extractDiff's hunks lose all context
  "diff.orderFile": "order.txt", // probed: extractDiff's file order changes
  "core.quotePath": "false", // probed: the non-ASCII path's headers change form
  "core.abbrev": "40", // probed: readDiffBetween's index line changes width
  "diff.up.textconv": "sh -c 'tr a-z A-Z < \"$0\"'", // probed: extractDiff shows the converted text
};

const READERS = {
  extractDiff: () => extractDiff(repo, "feat", "main"),
  readDiffBetween: () => readDiffBetween(repo, base, tip, ["f.txt", "app/[id]/page.tsx"]),
  readFileAtCommit: () => readFileAtCommit(repo, tip, "f.txt"),
  branchState: () => branchState(repo, "feat"),
  unpublishedCommits: () => unpublishedCommits(repo, { published: base, tip, base: "main" }),
};

/** Every reader's answer with `key` set in the fixture's local config, if given. */
const answers = (key?: string, value?: string) => {
  if (key) git(repo, "config", key, value ?? "");
  try {
    return Object.fromEntries(Object.entries(READERS).map(([name, read]) => [name, read()]));
  } finally {
    if (key) git(repo, "config", "--unset", key);
  }
};
const clean = answers();

for (const [key, value] of Object.entries(PINNED)) {
  test(`${key}=${value} changes no git reader's answer`, () => {
    assert.deepEqual(answers(key, value), clean);
  });
}
for (const [key, value] of Object.entries({ ...HONOURED, ...UNDECIDED })) {
  test(`${key}=${value} still changes some git reader's answer`, () => {
    assert.notDeepEqual(answers(key, value), clean, `${key} now pinned: move to PINNED`);
  });
}
```

A prototype of this harness was run against `main` (61ce774) for this review.
All five `UNDECIDED` rows change an answer. The textconv driver has to read
its file argument, because git runs it as `<cmd> <tempfile>`: a stdin-only
`tr a-z A-Z` makes `git diff` exit 128 with `fatal: unable to read files to
diff`, so `extractDiff` would throw instead of showing converted text.
`color.ui`, `diff.noprefix` and `diff.external` leave every answer unchanged,
and unsetting a key restores the clean answers. `diff.suppressBlankEmpty` still changes them, as expected until
#122 merges, which is why the test lands at step 6, after the pins move.

A future key is then **one row and one pin**, not a fixture test per call
site. The `UNDECIDED` table gives a daily run a finite to-do list, where today
every run has to rediscover the class. Every row is checked against the same
clean-config answers, so the tables cannot drift from the code: a key that
lands in `PINNED` without a matching line in `PINNED_OPTIONS`/`PATCH_FLAGS`
fails, and a key in `UNDECIDED` or `HONOURED` that some change silently pins
also fails until its row moves to `PINNED`.

Both tests run under `pnpm test`, which is already a gate.

## 5. Alternatives rejected

- **Keep fixing one key per daily run.** That is what has happened, seven
  times in under three weeks, and it works key by key. But each run fixes only the sites it thinks to check. #120 found
  `readDiffBetween` was "the only diff call in the repo without
  `--no-color`", and #117 found `--no-textconv` on one diff and not the
  other two. Nothing records which keys are settled. The probe found five more keys with no owner.
- **Isolate config entirely: `GIT_CONFIG_GLOBAL=/dev/null`,
  `GIT_CONFIG_NOSYSTEM=1` in the runner's env.** Rejected. It drops config the
  user needs: `safe.directory` (honoured only from system/global config, so a
  repo owned by another uid stops working), `includeIf`, `core.fsmonitor`, and
  the user's identity if a future command needs it. It also leaves the
  repo-local `.git/config` untouched, which is where textconv drivers and
  `.gitattributes` live, so it wouldn't even close the open textconv case.
  Pinning the keys that shape output is narrower and auditable.
- **Use plumbing (`diff-tree -p`, `cat-file`) instead of porcelain `diff`.**
  Plumbing ignores most `diff.*` UI config, but not all of it: prefixes,
  quotePath and abbrev still apply. Moving to plumbing would also rewrite
  `DIFF_ARGS`'s measured `--histogram -M40%` choices (`diff-extract.ts:131-149`),
  which is a behaviour change across every review, not a boundary move. A
  possible later step once the boundary exists.
- **A git library (`simple-git`, `isomorphic-git`).** A new dependency for
  seven calls. `simple-git` still shells out and inherits the same config, and
  `isomorphic-git` reimplements diff with different hunks. Either one moves
  the policy out of reach instead of into one file.
- **A per-command builder (`gitDiff({ … })`, `gitLog({ … })`).** It would
  hide the argument lists the WHY-comments explain behind an abstraction with
  one or two callers each. That fails the rent check, and the grep for
  `--histogram` would land in a builder instead of at the call that wants it.
  Two runners plus two literal lists is enough.
- **Do it in one commit.** Seven call sites, four files and their tests is
  past the daily diff limit. A half-ported state is safe overnight: unported
  sites keep working exactly as today, and fitness function A only lands once
  the last one is ported.

## 6. Non-goals

- **No product decision on the `UNDECIDED` keys.** Section 3 step 7
  recommends answers. A human accepts or overrules them, one row each.
- **No change to what is asked for.** `--histogram`, `-M40%`, `--full-index`,
  `--find-renames` and `--binary` stay where they are, as does every caller's
  failure mapping.
- **Not collapsing the existing per-key tests** in `test/git-file.test.ts` and
  `test/diff-extract.test.ts`. They pin real past bugs. Folding them into
  fitness function B's table is optional daily work afterwards.
- **Not the non-git spawners** (`server-lifecycle.ts`, `open-browser.ts`,
  `llm/pi-models.ts`). They are allow-listed with reasons and are otherwise
  out of scope.
- Secondary, for a future run: `docs/architecture/reviews/2026-10-09-cli-server-wire-contract.md`'s
  Status line reads `Implemented — …`, which is not one of the four values the
  daily agent matches on (`Adopted — implemented` is). That is a one-line fix
  for a human, and this proposal does not supersede it.
