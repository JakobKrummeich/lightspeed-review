import { execFileSync } from "node:child_process";

/**
 * Whole files feed browser highlighting beyond the diff. Past this size the
 * diff still renders, just without full-file context.
 */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Commit-ish arguments are checked rather than trusted: they end up on a command line. */
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;

/**
 * Undefined for whatever git cannot produce (added, deleted, renamed, binary,
 * too big): all normal outcomes, none throws; the caller falls back to the diff alone.
 */
export function readFileAtCommit(
  repoRoot: string,
  commit: string,
  path: string,
): string | undefined {
  if (!COMMIT_PATTERN.test(commit)) return undefined;
  let contents: Buffer;
  try {
    contents = execFileSync("git", ["show", `${commit}:${path}`], {
      cwd: repoRoot,
      maxBuffer: MAX_FILE_BYTES + 1,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
  if (contents.length > MAX_FILE_BYTES) return undefined;
  // A NUL byte means binary content, which has no lines to highlight.
  if (contents.includes(0)) return undefined;
  return contents.toString("utf8");
}

/**
 * Three answers, never folded: a patch (possibly empty), `oversize` (git answered,
 * too big for the buffer), `unreachable` (rebase/force-push/no repo). `oversize`
 * is why this is not `string | undefined` — reported as unknowable it would tell
 * the reviewer their commit went missing when the only problem was size.
 */
export type DiffBetween =
  { state: "patch"; patch: string } | { state: "oversize" } | { state: "unreachable" };

/**
 * Renames are followed, which is why a caller passes every name the file has
 * had rather than only today's. The paths are file names, never patterns:
 * without `--literal-pathspecs`, git reads `app/[id]/page.tsx` as a glob that
 * also matches `app/i/page.tsx`, and a sibling's edit was served as this
 * file's: in its approved form, its replay and its ledgered response patch.
 * `--no-ext-diff` for the same three: a configured external diff tool's output
 * is not a patch. `--src-prefix=a/ --dst-prefix=b/`: replay reads the patch
 * with `parseDiff`, which strips exactly those, so `diff.noprefix` turned
 * `b/real.txt` into `real.txt` and its response hunks were never found.
 * `--no-color`: `color.ui=always` colors even a pipe, and an escape-wrapped
 * header is no file to `parseDiff`. `-c diff.suppressBlankEmpty=false`: that
 * config drops a blank context line's ` ` marker, and diff2html, skipping the
 * empty line, numbered every line below it one short.
 */
export function readDiffBetween(
  repoRoot: string,
  from: string,
  to: string,
  paths: string[],
): DiffBetween {
  if (!COMMIT_PATTERN.test(from) || !COMMIT_PATTERN.test(to)) return { state: "unreachable" };
  try {
    const args = [
      "-c",
      "diff.suppressBlankEmpty=false",
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--find-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      from,
      to,
      "--",
      ...paths,
    ];
    const patch = execFileSync("git", args, {
      cwd: repoRoot,
      maxBuffer: MAX_FILE_BYTES + 1,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { state: "patch", patch: patch.toString("utf8") };
  } catch (error) {
    return overlong(error) ? { state: "oversize" } : { state: "unreachable" };
  }
}

/**
 * Patch outgrew the buffer vs git failed: Node reports the former as `ENOBUFS`
 * with partial output. The salvaged half is dropped — a patch past
 * `MAX_FILE_BYTES` is not renderable anyway.
 */
function overlong(error: unknown): boolean {
  return (error as { code?: string }).code === "ENOBUFS";
}
