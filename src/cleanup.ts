import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { GitRunner } from './autowatch.ts';
import { isLoadedPackage } from './packages.ts';


const PROTECTED = new Set(['main', 'master', 'trunk', 'develop']);

// external: execFile includes git stderr after the command-failed line.
const lastLine = (error: unknown) => String((error as Error).message ?? error).split(/\r?\n/).filter(l => l.trim()).pop();


const STAYS_QUIET = /^kept [^:]+: (checked out in |.*contains modified or untracked files)/;

interface Worktree { path: string; branch?: string; main: boolean }

/** `git worktree list --porcelain`: blocks of `worktree <path>`, `HEAD <sha>`, `branch refs/heads/<name>`; the first is the main one. */
export function parseWorktrees(porcelain: string): Worktree[] {
  return porcelain.split(/\r?\n\r?\n/).filter(b => b.trim()).map((block, i) => {
    const lines = block.split(/\r?\n/);
    const path = lines.find(l => l.startsWith('worktree '))?.slice(9) ?? '';
    const branch = lines.find(l => l.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '');
    return { path, main: i === 0, ...branch ? { branch } : {} };
  });
}

/**
 * After a PR merged, removes its local branch `own` in `clone` when it still points exactly at its head commit (so every
 * commit it holds is in the merged PR), and the linked worktree that has it checked out. Another branch at that commit is
 * work just started on top of the PR. Without `own`, every branch at that commit goes. Git refuses to remove a worktree
 * with modified or untracked files, so uncommitted work is kept; a worktree whose folder is already gone is pruned; the main worktree's branch and long-lived branches are
 * kept too. Returns one line per branch found.
 */
export async function cleanMerged(git: GitRunner, clone: string, head: string, own?: string): Promise<string[]> {
  // external: A contributor PR head not fetched locally has no local branch to clean.
  try { await git(['rev-parse', '--verify', '--quiet', `${head}^{commit}`], clone); } catch { return []; }
  const refs = await git(['for-each-ref', '--points-at', head, '--format=%(refname:short)', 'refs/heads'], clone);
  const branches = refs.split(/\r?\n/).map(b => b.trim()).filter(b => b && !PROTECTED.has(b) && (!own || b === own));
  if (!branches.length) return [];
  const trees = parseWorktrees(await git(['worktree', 'list', '--porcelain'], clone));
  // external: A linked worktree may itself be removed during cleanup.
  const main = trees[0]?.path && existsSync(trees[0].path) ? trees[0].path : clone;
  const lines: string[] = [];
  for (const branch of branches) {
    const tree = trees.find(t => t.branch === branch);
    if (tree?.main) { lines.push(`kept ${branch}: checked out in ${tree.path}`); continue; }
    try {
      // external: Git can retain prunable worktree entries whose folders are already gone.
      if (tree) await git(existsSync(tree.path) ? ['worktree', 'remove', tree.path] : ['worktree', 'prune'], main);
      await git(['branch', '-D', branch], main);
      lines.push(`removed ${tree ? `worktree ${tree.path} and ` : ''}branch ${branch}`);
    } catch (error) {
      // external: execFile appends git stderr after the command-failed line.
      const reason = String((error as Error).message ?? error).split(/\r?\n/).filter(l => l.trim()).pop();
      lines.push(`kept ${branch}: ${reason}`);
    }
  }
  return lines;
}

/**
 * One local cleanup result, tied to the PR whose merge caused it. `left`: something stayed that only the agent can
 * fix, so the merge is worth a turn. A line without it is information the notice carries to the next turn.
 */
export interface CleanupLine { pr: number; text: string; left?: true }


async function defaultBranch(git: GitRunner, dir: string): Promise<string[]> {
  const ref = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir).catch(() => '');
  return ref.startsWith('origin/') ? [ref.slice('origin/'.length)] : ['main', 'master'];
}

/**
 * Brings the main checkout up to date with its upstream after a merge, only when that is plain: it is on the default
 * branch, has no uncommitted change to tracked files (git itself refuses to overwrite an untracked one) and the fast-forward is possible. Never stashes, resets or
 * merges. Returns the line to report, or undefined when it is already up to date; a skip is `left`.
 */
export async function fastForwardMain(git: GitRunner, main: string): Promise<{ text: string; left?: true } | undefined> {
  const skip = (why: string) => ({ text: `skipped fast-forward of ${main}: ${why}`, left: true as const });
  try {
    const branch = await git(['symbolic-ref', '--short', 'HEAD'], main).catch(() => '');
    if (!branch) return skip('HEAD is detached');
    const defaults = await defaultBranch(git, main);

    if (!defaults.includes(branch)) return { text: `skipped fast-forward of ${main}: it is on ${branch}, not ${defaults.join('/')}` };
    if (await git(['status', '--porcelain', '--untracked-files=no'], main)) return skip('it has uncommitted changes');
    const upstream = await git(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], main).catch(() => '');
    if (!upstream) return skip(`${branch} has no upstream`);
    await git(['fetch', '--quiet', upstream.slice(0, upstream.indexOf('/'))], main);
    const [ahead, behind] = (await git(['rev-list', '--left-right', '--count', `${branch}...${upstream}`], main)).split(/\s+/).map(Number);
    if (!behind) return undefined;
    if (ahead) return skip(`${branch} diverged from ${upstream} (${ahead} ahead, ${behind} behind)`);
    await git(['merge', '--ff-only', '--quiet', upstream], main);
    return { text: `fast-forwarded ${branch} in ${main} to ${await git(['rev-parse', '--short', 'HEAD'], main)} (${behind} commit${behind === 1 ? '' : 's'})` };
  } catch (error) { return skip(lastLine(error) ?? 'git failed'); }
}

/**
 * A main checkout left on a feature branch whose work is already in the default branch of origin is moved back to that
 * branch (so the fast-forward that follows can run) and the merged branch is removed. "Already in" is proven by the
 * branch tip being the head of a PR merged in this poll, or by every one of its commits having a patch-equivalent
 * commit in origin's default branch (`git cherry`, which sees a squash of one commit) and at least one existing: a
 * branch created a moment ago, with no commit of its own, is somebody's next work. Never with uncommitted changes to
 * tracked files, never when anything is unclear; the fast-forward then reports why it did not run. Returns the lines
 * to report, or undefined when nothing was done.
 */
export async function switchMergedBranch(git: GitRunner, main: string, heads: string[]): Promise<string[] | undefined> {
  try {
    const branch = await git(['symbolic-ref', '--short', 'HEAD'], main).catch(() => '');
    const defaults = await defaultBranch(git, main);
    const target = defaults[0];
    if (!branch || PROTECTED.has(branch) || defaults.includes(branch)) return undefined;
    if (await git(['status', '--porcelain', '--untracked-files=no'], main)) return undefined;
    const upstream = await git(['rev-parse', '--abbrev-ref', `${target}@{upstream}`], main).catch(() => '');
    if (!upstream) return undefined;
    await git(['fetch', '--quiet', upstream.slice(0, upstream.indexOf('/'))], main);
    const tip = await git(['rev-parse', branch], main);
    const resolved = await Promise.all(heads.map(h => git(['rev-parse', '--verify', '--quiet', `${h}^{commit}`], main).catch(() => '')));
    if (!resolved.includes(tip)) {
      const marks = (await git(['cherry', upstream, branch], main)).split(/\r?\n/).map(l => l.trim()[0]).filter(Boolean);
      if (!marks.length || marks.includes('+')) return undefined;
    }
    await git(['checkout', '--quiet', target], main);
    await git(['branch', '-D', branch], main);
    return [`switched ${main} from ${branch} to ${target}: its commits are in ${upstream}`, `removed branch ${branch}`];
  } catch { return undefined; }
}

/** Folders of the Pi packages the settings load: a merge into one of them is not live until Pi reloads. */
export interface CleanupOptions { packages?: string[] }

/**
 * The cleanup results for each merged event of a clone, then one fast-forward of its main checkout and, for a loaded
 * Pi package, a `reload needed` line. A line is `left` when something stayed undone that the agent must handle (a kept
 * branch or worktree, a skipped or failed fast-forward, a loaded package that is not live until Pi reloads). A clone
 * the agent already removed cannot be cleaned: that is `left`. Never throws.
 */
export async function cleanupLines(git: GitRunner, notice: { clone?: string; events: { kind: string; pr: number; head?: string; headBranch?: string }[] }, options: CleanupOptions = {}): Promise<CleanupLine[]> {
  if (!notice.clone) return [];
  const merged = notice.events.filter(e => e.kind === 'merged' && e.head);
  if (!merged.length) return [];
  const clone = existsSync(notice.clone) ? notice.clone : survivingMain(notice.clone);
  if (!clone) return merged.map(e => ({ pr: e.pr, text: `cleanup skipped: ${notice.clone} no longer exists, so its main checkout was not updated`, left: true as const }));
  // external: Removing a linked worktree can delete the folder identifying this clone.
  const main = await mainCheckout(git, clone);
  const lines: CleanupLine[] = [];

  const pr = merged[merged.length - 1].pr;
  for (const text of await switchMergedBranch(git, main, merged.map(e => e.head!)) ?? []) lines.push({ pr, text });
  for (const e of merged) {
    try {
      for (const text of await cleanMerged(git, clone, e.head!, e.headBranch)) lines.push({ pr: e.pr, text, ...text.startsWith('removed ') || STAYS_QUIET.test(text) ? {} : { left: true as const } });
    } catch (error) { lines.push({ pr: e.pr, text: `cleanup skipped: ${lastLine(error)}`, left: true }); }
  }

  const forward = await fastForwardMain(git, main);
  if (forward) lines.push({ pr, ...forward });
  if (isLoadedPackage(main, options.packages ?? [])) lines.push({ pr, text: `reload needed: ${main} is a loaded Pi package`, left: true });
  return lines;
}


function survivingMain(clone: string): string | undefined {
  const match = /^(.*?)[\\/]\.?worktrees[\\/][^\\/]+/.exec(clone);
  return match && existsSync(join(match[1], '.git')) ? match[1] : undefined;
}


async function mainCheckout(git: GitRunner, clone: string): Promise<string> {
  const first = parseWorktrees(await git(['worktree', 'list', '--porcelain'], clone).catch(() => ''))[0]?.path;
  return first && existsSync(first) ? first : clone;
}
