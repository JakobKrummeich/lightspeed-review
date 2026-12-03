import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_FILE_BYTES,
  readDiffBetween,
  readFileAtCommit,
  type DiffBetween,
} from "../src/git-file.ts";
import { parseDiff } from "../src/diff-extract.ts";
import { git, newRepo } from "./helpers/git-repo.ts";

function repoWithTwoCommits(): { repoRoot: string; first: string; second: string } {
  const repoRoot = newRepo("lsr-show-");
  mkdirSync(join(repoRoot, "src"));
  writeFileSync(join(repoRoot, "src", "app.tsx"), "const a = 1;\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "first");
  const first = git(repoRoot, "rev-parse", "HEAD");
  writeFileSync(join(repoRoot, "src", "app.tsx"), "const a = 2;\nconst b = 3;\n");
  writeFileSync(join(repoRoot, "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "second");
  return { repoRoot, first, second: git(repoRoot, "rev-parse", "HEAD") };
}

test("readFileAtCommit reads a path as it stood at a commit", () => {
  const { repoRoot, first, second } = repoWithTwoCommits();

  assert.equal(readFileAtCommit(repoRoot, first, "src/app.tsx"), "const a = 1;\n");
  assert.equal(readFileAtCommit(repoRoot, second, "src/app.tsx"), "const a = 2;\nconst b = 3;\n");
});

test("readFileAtCommit returns undefined for a path the commit does not have", () => {
  const { repoRoot, first } = repoWithTwoCommits();

  assert.equal(readFileAtCommit(repoRoot, first, "logo.png"), undefined);
  assert.equal(readFileAtCommit(repoRoot, first, "src/missing.ts"), undefined);
});

test("readFileAtCommit returns undefined for binary content", () => {
  const { repoRoot, second } = repoWithTwoCommits();

  assert.equal(readFileAtCommit(repoRoot, second, "logo.png"), undefined);
});

test("readFileAtCommit refuses anything that is not a commit id", () => {
  const { repoRoot } = repoWithTwoCommits();

  assert.equal(readFileAtCommit(repoRoot, "HEAD", "src/app.tsx"), undefined);
  assert.equal(readFileAtCommit(repoRoot, "--upload-pack=touch", "src/app.tsx"), undefined);
});

test("readDiffBetween returns one file's diff between two commits", () => {
  const { repoRoot, first, second } = repoWithTwoCommits();

  const read = readDiffBetween(repoRoot, first, second, ["src/app.tsx"]);

  assert.equal(read.state, "patch");
  assert.match(patchOf(read), /-const a = 1;/);
  assert.match(patchOf(read), /\+const b = 3;/);
});

test("readDiffBetween reads git's own patch past a configured external diff tool", () => {
  // With `diff.external` set, `git diff` prints the tool's output instead, and
  // that output was served as the file's approved form, replay and ledgered patch.
  const { repoRoot, first, second } = repoWithTwoCommits();
  git(repoRoot, "config", "diff.external", "echo external-tool");

  const patch = patchOf(readDiffBetween(repoRoot, first, second, ["src/app.tsx"]));

  assert.match(patch, /^diff --git a\/src\/app\.tsx b\/src\/app\.tsx$/m);
  assert.doesNotMatch(patch, /external-tool/);
});

test("readDiffBetween reads a plain patch past a reviewer's color.ui=always", () => {
  // `always` colors even a pipe: every header and hunk line came back wrapped
  // in ANSI escapes, so `parseDiff` found no file in the approved form or replay.
  const { repoRoot, first, second } = repoWithTwoCommits();
  git(repoRoot, "config", "color.ui", "always");

  const patch = patchOf(readDiffBetween(repoRoot, first, second, ["src/app.tsx"]));

  assert.ok(!patch.includes("\u001b["), `an escape code reached the patch: ${patch}`);
  assert.deepEqual(
    parseDiff(patch).map((file) => file.path),
    ["src/app.tsx"],
  );
});

test("readDiffBetween keeps a reviewer's diff.noprefix from renaming a top-level b/ file", () => {
  // Replay finds a file's response hunks by `parseDiff` path; under noprefix
  // `+++ b/real.txt` lost `b/` to the prefix strip and the edit went unseen.
  const repoRoot = newRepo("lsr-noprefix-");
  git(repoRoot, "config", "diff.noprefix", "true");
  mkdirSync(join(repoRoot, "b"));
  writeFileSync(join(repoRoot, "b", "real.txt"), "one\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "first");
  const first = git(repoRoot, "rev-parse", "HEAD");
  writeFileSync(join(repoRoot, "b", "real.txt"), "two\n");
  git(repoRoot, "commit", "-am", "second");
  const second = git(repoRoot, "rev-parse", "HEAD");

  const patch = patchOf(readDiffBetween(repoRoot, first, second, ["b/real.txt"]));

  assert.deepEqual(
    parseDiff(patch).map((file) => file.path),
    ["b/real.txt"],
  );
});

test("readDiffBetween keeps a blank context line's marker past diff.suppressBlankEmpty", () => {
  // An unmarked blank line is skipped by diff2html, so the replay numbered
  // every line below it one short.
  const repoRoot = newRepo("lsr-blank-");
  writeFileSync(join(repoRoot, "spaced.txt"), "a\n\nb\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "first");
  const first = git(repoRoot, "rev-parse", "HEAD");
  writeFileSync(join(repoRoot, "spaced.txt"), "a\n\nc\n");
  git(repoRoot, "commit", "-am", "second");
  const second = git(repoRoot, "rev-parse", "HEAD");
  git(repoRoot, "config", "diff.suppressBlankEmpty", "true");

  const patch = patchOf(readDiffBetween(repoRoot, first, second, ["spaced.txt"]));

  assert.match(patch, /^@@ -1,3 \+1,3 @@\n a\n \n-b\n\+c\n$/m);
});

test("readDiffBetween reports an untouched file as an empty diff, not a failure", () => {
  const { repoRoot, first, second } = repoWithTwoCommits();

  assert.deepEqual(readDiffBetween(repoRoot, first, second, ["src/missing.ts"]), {
    state: "patch",
    patch: "",
  });
});

test("readDiffBetween reads a bracketed path as its name, never as a glob over its siblings", () => {
  // `app/[id]/page.tsx` as a glob also matches `app/i/page.tsx`: the sibling's
  // edit was read as this file's, though this file never changed.
  const repoRoot = newRepo("lsr-glob-");
  mkdirSync(join(repoRoot, "app", "[id]"), { recursive: true });
  mkdirSync(join(repoRoot, "app", "i"));
  writeFileSync(join(repoRoot, "app", "[id]", "page.tsx"), "one\n");
  writeFileSync(join(repoRoot, "app", "i", "page.tsx"), "one\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "first");
  const first = git(repoRoot, "rev-parse", "HEAD");
  writeFileSync(join(repoRoot, "app", "i", "page.tsx"), "two\n");
  git(repoRoot, "commit", "-am", "sibling only");
  const second = git(repoRoot, "rev-parse", "HEAD");
  writeFileSync(join(repoRoot, "app", "[id]", "page.tsx"), "two\n");
  writeFileSync(join(repoRoot, "app", "i", "page.tsx"), "three\n");
  git(repoRoot, "commit", "-am", "both");
  const third = git(repoRoot, "rev-parse", "HEAD");

  assert.deepEqual(readDiffBetween(repoRoot, first, second, ["app/[id]/page.tsx"]), {
    state: "patch",
    patch: "",
  });
  const own = patchOf(readDiffBetween(repoRoot, second, third, ["app/[id]/page.tsx"]));
  assert.match(own, /^diff --git a\/app\/\[id\]\/page\.tsx /m);
  assert.doesNotMatch(own, /app\/i\//);
});

test("a patch too large for the read buffer is reported as oversize, not as a lost commit", () => {
  // Both commits are right there: calling this "unreachable" would tell the
  // reviewer git had lost one of them, when the only problem was the size.
  const repoRoot = newRepo("lsr-huge-");
  writeFileSync(join(repoRoot, "big.txt"), "first\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "first");
  const first = git(repoRoot, "rev-parse", "HEAD");
  writeFileSync(join(repoRoot, "big.txt"), `${"a line of replacement text\n".repeat(120_000)}`);
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "second");

  const read = readDiffBetween(repoRoot, first, git(repoRoot, "rev-parse", "HEAD"), ["big.txt"]);

  assert.deepEqual(read, { state: "oversize" });
  assert.ok(MAX_FILE_BYTES > 0, "the buffer this outgrew is the file cap");
});

test("readDiffBetween reports an unreachable commit as unreachable", () => {
  const { repoRoot, first } = repoWithTwoCommits();

  assert.deepEqual(readDiffBetween(repoRoot, first, "0".repeat(40), ["src/app.tsx"]), {
    state: "unreachable",
  });
  assert.deepEqual(readDiffBetween(repoRoot, "HEAD", first, ["src/app.tsx"]), {
    state: "unreachable",
  });
});

function patchOf(read: DiffBetween): string {
  assert.equal(read.state, "patch");
  return read.state === "patch" ? read.patch : "";
}
