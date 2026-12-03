import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as JSON5 from 'json5';

/**
 * A throwaway git repository for end-to-end GitMerger tests. Every commit gets
 * its own, strictly increasing author date, so date-based (legacy) base
 * selection is deterministic.
 */
export class TestRepo {
  readonly root: string;
  private clock = Date.parse('2026-01-01T00:00:00Z');

  constructor() {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'json-merge-repo-'));
    this.git('init', '-q');
    this.git('config', 'user.name', 'Test User');
    this.git('config', 'user.email', 'testuser@test.com');
    this.git('config', 'commit.gpgsign', 'false');
    this.git('checkout', '-q', '-b', 'main');
  }

  git(...args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  }

  /**
   * Commit files on a branch (created from `from` when it does not exist yet).
   * A value of `null` deletes the file; a string is written as is; anything
   * else is written as JSON. Returns the new commit's hash and leaves `main`
   * checked out.
   */
  commit(
    branch: string,
    files: Record<string, any>,
    message: string,
    from = 'main',
  ): string {
    this.clock += 60_000;
    const current = this.git('symbolic-ref', '--short', 'HEAD').trim();
    if (branch === current) {
      // Already checked out (possibly an unborn branch).
    } else if (this.git('branch', '--list', branch).trim().length > 0) {
      this.git('checkout', '-q', branch);
    } else {
      this.git('checkout', '-q', '-b', branch, from);
    }
    for (const [file, value] of Object.entries(files)) {
      const absolute = path.join(this.root, file);
      if (value === null) {
        this.git('rm', '-q', file);
        continue;
      }
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(
        absolute,
        typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      );
      this.git('add', file);
    }
    this.git(
      'commit',
      '-q',
      '--allow-empty',
      `--date=${new Date(this.clock).toISOString()}`,
      '-m',
      message,
    );
    const hash = this.git('rev-parse', 'HEAD').trim();
    this.git('checkout', '-q', 'main');
    return hash;
  }

  /** Read a JSON file from a ref (default: the working tree). */
  read(file: string, ref?: string): any {
    return JSON5.parse(this.raw(file, ref));
  }

  raw(file: string, ref?: string): string {
    return ref
      ? this.git('show', `${ref}:${file}`)
      : fs.readFileSync(path.join(this.root, file), 'utf8');
  }

  exists(file: string, ref = 'main'): boolean {
    try {
      this.git('cat-file', '-e', `${ref}:${file}`);
      return true;
    } catch {
      return false;
    }
  }

  head(ref = 'main'): string {
    return this.git('rev-parse', ref).trim();
  }

  message(ref = 'main'): string {
    return this.git('show', '-s', '--format=%B', ref);
  }

  /** Files changed by a commit. */
  changedFiles(ref = 'main'): string[] {
    return this.git('show', '--name-only', '--format=', ref)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  remove(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

/** Options shared by end-to-end tests: local branches, no Theme Check. */
export const localOptions = {
  runLocallyOnly: true,
  exitIfNoExistingDeployment: false,
  checkJsonValidity: false,
  createCommit: true,
  preferred: 'theirs' as const,
  // A formatter that does not depend on the test machine's Prettier config.
  formatter: async (json: string) =>
    JSON.stringify(JSON.parse(json), null, 2) + '\n',
  logger: () => undefined,
};
