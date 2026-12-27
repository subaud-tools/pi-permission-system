import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  parseUnifiedConfigText,
  type UnifiedConfigLoadResult,
} from "./config-loader";
import { getProjectConfigPath } from "./config-paths";

/** Far above any real config or git pointer file. */
const MAX_FILE_BYTES = 1024 * 1024;

/** The checkouts a directory belongs to, read from git's own files. */
export interface RepoTops {
  /** The repo's top and, in a linked worktree, its main checkout's top. */
  readonly tops: readonly string[];
  /**
   * The project config of each top that is not the directory itself, then any
   * git file that could not be read, which {@link readRepoConfig} reports.
   */
  readonly files: readonly string[];
}

/**
 * Find the top of the repo `cwd` is in and, from a linked worktree, the top of
 * its main checkout. The nearest repo is the only one: a nested repo or a
 * submodule does not reach the repo around it.
 *
 * Starts no program and never throws. No repo, a bare repo's worktree and a
 * worktree whose main checkout is gone each leave out what is not there.
 */
export function findRepoTops(cwd: string): RepoTops {
  const start = cwd ? realpathOrUndefined(cwd) : undefined;
  if (start === undefined) return { tops: [], files: [] };
  const unreadable: string[] = [];
  const top = nearestRepoTop(start, unreadable);
  const main = top === undefined ? undefined : mainCheckoutOf(top, unreadable);
  const tops = [...new Set([top, main])].filter((dir) => dir !== undefined);
  const above = tops.filter((dir) => dir !== start);
  return { tops, files: [...above.map(getProjectConfigPath), ...unreadable] };
}

/**
 * Load one of {@link RepoTops.files}. A file that is there but cannot be used
 * is an issue naming it, and only one that is absent is an empty config.
 */
export function readRepoConfig(path: string): UnifiedConfigLoadResult {
  if (isAbsent(path)) return { config: {}, issues: [] };
  try {
    const { config, issues } = parseUnifiedConfigText(
      readRegularFile(path),
      path,
    );
    return {
      config,
      issues: issues.map((issue) =>
        issue.includes(path) ? issue : `${path}: ${issue}`,
      ),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: {},
      issues: [`Failed to read config at '${path}': ${message}`],
    };
  }
}

/**
 * What {@link readRepoConfig} would find at `path`, without reading it: absent,
 * a link to nothing, out of reach, or this very file. The change time tells a
 * file whose permissions changed.
 */
export function repoFileStamp(path: string): string {
  try {
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats === undefined) return isAbsent(path) ? "absent" : "dangling";
    const { dev, ino, size, mtimeMs, ctimeMs } = stats;
    return [dev, ino, size, mtimeMs, ctimeMs].join(":");
  } catch {
    return "unreachable";
  }
}

/** Whether nothing is at `path`; an entry that cannot be looked at is there. */
export function isAbsent(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/**
 * Read a regular file, or throw. Opened without blocking, so a pipe is refused
 * rather than waited on.
 */
function readRegularFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error("not a regular file");
    if (stats.size > MAX_FILE_BYTES) throw new Error("larger than 1 MiB");
    return readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
}

/**
 * The nearest directory with a `.git` file, or a `.git` directory with a
 * `HEAD`: git passes one without. A `.git` that is neither is unreadable.
 */
function nearestRepoTop(
  start: string,
  unreadable: string[],
): string | undefined {
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    const stats = statOrUndefined(dotGit);
    if (stats?.isFile()) return dir;
    if (stats?.isDirectory()) {
      if (!isAbsent(join(dotGit, "HEAD"))) return dir;
    } else if (stats) {
      unreadable.push(dotGit);
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * The main checkout behind a linked worktree: its `.git` file names a git
 * directory whose `commondir` names the main checkout's `.git`. A submodule
 * has no `commondir`, and a bare repo's common directory is not a `.git`.
 */
function mainCheckoutOf(top: string, unreadable: string[]): string | undefined {
  const read = (path: string): string => {
    if (isAbsent(path)) return "";
    try {
      return readRegularFile(path).trimEnd();
    } catch {
      unreadable.push(path);
      return "";
    }
  };
  const dotGit = join(top, ".git");
  if (statOrUndefined(dotGit)?.isDirectory()) return undefined;
  const gitDir = /^gitdir: (.+)/.exec(read(dotGit))?.[1];
  if (gitDir === undefined) return undefined;
  const worktreeDir = resolve(top, gitDir);
  const pointer = read(join(worktreeDir, "commondir"));
  const commonDir = resolve(worktreeDir, pointer);
  return pointer && basename(commonDir) === ".git"
    ? realpathOrUndefined(dirname(commonDir))
    : undefined;
}

function statOrUndefined(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function realpathOrUndefined(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}
