import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Runner } from '../src/github.ts';
import type { RawCommit, RawPullRequest } from '../src/model.ts';

export type Check = [name: string, status: string, conclusion?: string | null, startedAt?: string | null];
export function pr(number: number, over: Partial<RawPullRequest> = {}, checks: Check[] = [['test', 'COMPLETED', 'SUCCESS']]): RawPullRequest {
  return {
    number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, state: 'OPEN', isDraft: false, mergeStateStatus: 'BLOCKED',
    reviewDecision: null, headRefOid: `${number}`.padEnd(40, 'a'), author: { login: 'dev' }, autoMergeRequest: null, mergeCommit: null,
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks.map(([name, status, conclusion, startedAt]) => ({ __typename: 'CheckRun', name, status, conclusion: conclusion ?? null, ...startedAt ? { startedAt } : {} })) } } } }] },
    ...over,
  };
}

/** A branch head commit with check runs; `run` sets the Actions run id in each check's details URL. */
export function commit(oid: string, checks: Check[] = [['test', 'COMPLETED', 'SUCCESS']], run = 900): RawCommit {
  return {
    oid: oid.padEnd(40, '0'), messageHeadline: `commit ${oid}`,
    statusCheckRollup: { contexts: { nodes: checks.map(([name, status, conclusion, startedAt]) => ({ __typename: 'CheckRun', name, status, conclusion: conclusion ?? null, ...startedAt ? { startedAt } : {}, detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/1` })) } },
  };
}

/**
 * A GitHub Actions job as the rollup returns it. It carries three different identifiers: the check run's node id (`id`),
 * and the workflow run and the job in its details link. Only the node id answers a step-count request.
 */
export interface Job { id: string; name: string; conclusion: string | null; run: number; job: number; status?: string }

/** The check rollup of a head commit whose checks are these jobs: a branch head takes it as `statusCheckRollup`. */
export const rollup = (list: Job[]) => ({ contexts: { nodes: list.map(j => ({
  __typename: 'CheckRun', id: j.id, name: j.name, status: j.status ?? 'COMPLETED', conclusion: j.conclusion,
  detailsUrl: `https://github.com/o/r/actions/runs/${j.run}/job/${j.job}`,
})) } });
/** The same for a pull request: `pr(n, { commits: jobsOf(list) })`. */
export const jobsOf = (list: Job[]): RawPullRequest['commits'] => ({ nodes: [{ commit: { statusCheckRollup: rollup(list) } }] });

/**
 * The checks of a pull request whose jobs GitHub refused to start, in the shape it reports them: the workflow ran once
 * for the push and once for the pull request, and in each run one matrix job ended FAILURE and its fail-fast sibling
 * CANCELLED, neither running a step.
 */
export const REFUSED_JOBS: Job[] = [
  { id: 'CR_ubuntu_pull', name: 'test (ubuntu-24.04)', conclusion: 'CANCELLED', run: 7702, job: 880021 },
  { id: 'CR_ubuntu_push', name: 'test (ubuntu-24.04)', conclusion: 'CANCELLED', run: 7701, job: 880011 },
  { id: 'CR_windows_pull', name: 'test (windows-latest)', conclusion: 'FAILURE', run: 7702, job: 880022 },
  { id: 'CR_windows_push', name: 'test (windows-latest)', conclusion: 'FAILURE', run: 7701, job: 880012 },
];
export const running = (list: Job[]): Job[] => list.map(j => ({ ...j, status: 'IN_PROGRESS', conclusion: null }));

/** A fake `gh api graphql`: serves the current PR table for the aliases and open list the query asks for. */
export class FakeGitHub {
  prs = new Map<number, RawPullRequest>();
  /** Branch name to head commit. */
  branches = new Map<string, RawCommit>();
  /** Branch name to the number of its open PR. */
  heads = new Map<string, number>();
  /** Steps each check run executed, by its node id. An id not listed here comes back as a null node. */
  steps = new Map<string, number>();
  calls: string[][] = [];
  logs = new Map<number, string | Error>();
  fail?: string;
  /** Holds every request until it settles, to act while a poll is in flight. */
  hold?: Promise<void>;
  /** Fails only the step-count request; the repository request still answers. */
  failSteps?: string;
  set(...items: RawPullRequest[]) { for (const p of items) this.prs.set(p.number, p); }
  run: Runner = async args => {
    this.calls.push(args);
    await this.hold;
    if (this.fail) throw new Error(this.fail);
    if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) {
      const log = this.logs.get(Number(args[2]));
      if (log instanceof Error) throw log;
      return log ?? '';
    }
    const query = args[args.indexOf('-f') + 1];
    const ids = /nodes\(ids: \[(.*?)\]\)/.exec(query)?.[1];
    if (ids !== undefined) {
      if (this.failSteps) throw new Error(this.failSteps);
      return JSON.stringify({ data: { nodes: (JSON.parse(`[${ids}]`) as string[]).map(id => (this.steps.has(id) ? { id, steps: { totalCount: this.steps.get(id) } } : null)) } });
    }
    // external: GitHub GraphQL rejects unused fragment definitions.
    if (query.includes('fragment F ') && !query.includes('...F')) throw new Error('gh: Fragment F was defined, but not used');
    const repository: Record<string, unknown> = {};
    for (const [, n] of query.matchAll(/p(\d+): pullRequest/g)) repository[`p${n}`] = this.prs.get(Number(n)) ?? null;
    if (query.includes('open: pullRequests')) repository.open = { nodes: [...this.prs.values()].filter(p => p.state === 'OPEN') };
    for (const [, alias, name] of query.matchAll(/(b\d+): ref\(qualifiedName: "refs\/heads\/([^"]+)"\)/g)) {
      const head = this.branches.get(name);
      repository[alias] = head ? { target: head } : null;
    }
    const head = /head: pullRequests\(headRefName: "([^"]+)"/.exec(query)?.[1];
    if (head) {
      const n = this.heads.get(head);
      repository.head = { nodes: n ? [{ number: n, headRepository: { nameWithOwner: 'o/r' } }] : [] };
    }
    return JSON.stringify({ data: { repository } });
  };
}

export const tempDir = () => mkdtempSync(join(tmpdir(), 'gitwatch-'));

/** Runs git in `cwd` and returns its trimmed output. */
export const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/**
 * A GitHub-like setup with real git: a bare `origin`, the agent's main checkout `main` (on `main`, tracking origin/main) and a
 * second clone that plays the squash merge landing on origin. `merge()` pushes that commit.
 */
export function gitWorld() {
  const root = tempDir();
  const { main, other, origin } = worldPaths(root);
  worldTemplate ??= buildWorld();
  cpSync(worldTemplate, root, { recursive: true });
  for (const dir of [main, other]) {
    const config = join(dir, '.git', 'config');
    writeFileSync(config, readFileSync(config, 'utf8').replace(slashes(worldTemplate), slashes(root)));
  }
  const merge = () => { writeFileSync(join(other, 'merged.txt'), 'squash'); run(other, 'add', '.'); run(other, 'commit', '-qm', 'squash merge'); run(other, 'push', '-q', 'origin', 'main'); };
  return { root, origin, main, other, merge };
}

let worldTemplate: string | undefined;
const slashes = (path: string) => path.replaceAll('\\', '/');
const worldPaths = (root: string) => ({ origin: slashes(join(root, 'origin.git')), main: join(root, 'main'), other: join(root, 'other') });

/** Built once per test file: each test copies it instead of running a dozen git processes. */
function buildWorld() {
  const root = tempDir();
  const { main, other, origin } = worldPaths(root);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, main]);
  for (const dir of [main]) { run(dir, 'config', 'user.email', 't@example.com'); run(dir, 'config', 'user.name', 't'); }
  writeFileSync(join(main, 'a.txt'), '1'); run(main, 'add', '.'); run(main, 'commit', '-qm', 'base'); run(main, 'push', '-q', 'origin', 'main');
  run(main, 'remote', 'set-head', 'origin', 'main');
  execFileSync('git', ['clone', '-q', origin, other]);
  run(other, 'config', 'user.email', 't@example.com'); run(other, 'config', 'user.name', 't');
  return root;
}
