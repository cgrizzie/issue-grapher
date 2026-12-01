// Run with `npm test`. Exercises the GitHub data layer against a fake GraphQL endpoint.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { canUpdate, fetchIssueGraph, FetchOptions, updateIssueGraph } from '../github';

interface FakeItem {
  number: number;
  kind: 'issue' | 'pr';
  updatedAt: string;
  state?: string;
  body?: string;
  parent?: number;
  subIssues?: number[];
  closes?: number[];
}

let db: FakeItem[] = [];
let requests: { kind: string; pageSize?: number; cursor?: string | null; numbers?: number[] }[] = [];

function raw(i: FakeItem) {
  const ref = (n: number) => ({ number: n, repository: { nameWithOwner: 'o/r' } });
  return {
    __typename: i.kind === 'pr' ? 'PullRequest' : 'Issue',
    number: i.number,
    title: `item ${i.number}`,
    state: i.state ?? 'OPEN',
    stateReason: null,
    isDraft: false,
    url: `https://github.com/o/r/issues/${i.number}`,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: i.updatedAt,
    body: i.body ?? '',
    author: { login: 'a' },
    assignees: { nodes: [] },
    labels: { nodes: [] },
    milestone: null,
    comments: { totalCount: 0 },
    parent: i.parent ? ref(i.parent) : null,
    subIssues: { nodes: (i.subIssues ?? []).map(ref) },
    blockedBy: { nodes: [] },
    timelineItems: { nodes: [] },
    closingIssuesReferences: { nodes: (i.closes ?? []).map(ref) },
  };
}

beforeEach(() => {
  requests = [];
  (globalThis as any).fetch = async (_url: string, init: { body: string }) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes('issueOrPullRequest(')) {
      // Lookups by number: unknown numbers come back null with a NOT_FOUND error, as GitHub does.
      const numbers = [...query.matchAll(/issueOrPullRequest\(number: (\d+)\)/g)].map(m => Number(m[1]));
      requests.push({ kind: 'byNumber', numbers });
      const repository: Record<string, unknown> = {};
      const errors = [];
      for (const n of numbers) {
        const item = db.find(i => i.number === n);
        repository[`n${n}`] = item ? raw(item) : null;
        if (!item) errors.push({ type: 'NOT_FOUND', message: `Could not resolve to an issue or pull request with the number of ${n}.` });
      }
      return new Response(JSON.stringify({ data: { repository }, ...(errors.length ? { errors } : {}) }), { status: 200 });
    }
    const kind = query.includes('pullRequests(') ? 'pr' : 'issue';
    requests.push({ kind, pageSize: variables.pageSize, cursor: variables.cursor });
    const states: string[] | null = variables.states;
    const all = db
      .filter(i => i.kind === kind && (!states || states.includes(i.state ?? 'OPEN')))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const start = variables.cursor ? Number(variables.cursor) : 0;
    const page = all.slice(start, start + variables.pageSize);
    const conn = {
      totalCount: all.length,
      pageInfo: { hasNextPage: start + page.length < all.length, endCursor: String(start + page.length) },
      nodes: page.map(raw),
    };
    const repository = kind === 'pr' ? { pullRequests: conn } : { issues: conn };
    return new Response(JSON.stringify({ data: { repository } }), { status: 200 });
  };
});

const opts = (over: Partial<FetchOptions> = {}): FetchOptions => ({
  owner: 'o',
  repo: 'r',
  token: 't',
  maxItems: 400,
  includePullRequests: true,
  onlyOpen: false,
  ...over,
});

const t = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, '0')}:00Z`;

test('an update fetches only the items changed since the newest one held, and merges them', async () => {
  db = [];
  const older = (n: number) => new Date(Date.UTC(2026, 9, 1) + n * 60_000).toISOString().replace('.000', '');
  for (let n = 1; n <= 120; n++) db.push({ number: n, kind: 'issue', updatedAt: older(n) });
  db.push({ number: 200, kind: 'pr', updatedAt: t(0), closes: [1] });
  const first = await fetchIssueGraph(opts());
  assert.equal(first.nodes.length, 121);
  assert.deepEqual(first.edges.map(e => e.id), ['closes:200->1']);

  // Issue 5 becomes a sub-issue of 4; a new PR closes 7; nothing else changes.
  db.find(i => i.number === 5)!.parent = 4;
  db.find(i => i.number === 5)!.updatedAt = t(5);
  db.push({ number: 201, kind: 'pr', updatedAt: t(6), closes: [7] });
  requests = [];

  const { data, changed } = await updateIssueGraph(first, opts());
  assert.equal(changed, 2);
  // One small page per kind, rather than paging through all 120 issues.
  assert.deepEqual(requests.map(r => r.kind), ['issue', 'pr']);
  assert.equal(data.nodes.length, 122);
  assert.deepEqual(data.edges.map(e => e.id).sort(), ['closes:200->1', 'closes:201->7', 'subissue:4->5']);
});

test('an update replaces the links an item no longer asserts', async () => {
  db = [
    { number: 1, kind: 'issue', updatedAt: t(0) },
    { number: 2, kind: 'issue', updatedAt: t(0), body: 'see #1' },
  ];
  const first = await fetchIssueGraph(opts());
  assert.deepEqual(first.edges.map(e => e.id), ['mentions:2->1']);

  db[1].body = 'nothing';
  db[1].updatedAt = t(3);
  const { data } = await updateIssueGraph(first, opts());
  assert.deepEqual(data.edges, []);
});

test('with states=open, an update drops items closed since the last sync', async () => {
  db = [
    { number: 1, kind: 'issue', updatedAt: t(0) },
    { number: 2, kind: 'issue', updatedAt: t(0), body: 'see #1' },
  ];
  const first = await fetchIssueGraph(opts({ onlyOpen: true }));
  assert.equal(first.nodes.length, 2);

  db[0].state = 'CLOSED';
  db[0].updatedAt = t(4);
  const { data } = await updateIssueGraph(first, opts({ onlyOpen: true }));
  assert.deepEqual(data.nodes.map(n => n.number), [2]);
  assert.deepEqual(data.edges, []);
});

test('an update keeps the newest maxItems of each kind', async () => {
  db = [1, 2, 3].map(n => ({ number: n, kind: 'issue' as const, updatedAt: t(n) }));
  const first = await fetchIssueGraph(opts({ maxItems: 3 }));
  db.push({ number: 4, kind: 'issue', updatedAt: t(9) });
  const { data } = await updateIssueGraph(first, opts({ maxItems: 3 }));
  assert.deepEqual(data.nodes.map(n => n.number).sort(), [2, 3, 4]);
  assert.equal(data.truncated, true);
});

test('data fetched under other settings, or cached by an older version, needs a full fetch', async () => {
  db = [{ number: 1, kind: 'issue', updatedAt: t(0) }];
  const data = await fetchIssueGraph(opts());
  assert.equal(canUpdate(data, opts()), true);
  assert.equal(canUpdate(data, opts({ maxItems: 50 })), false);
  assert.equal(canUpdate(data, opts({ onlyOpen: true })), false);
  const { links, scope, ...older } = data;
  assert.equal(canUpdate(older as any, opts()), false);
  assert.equal(canUpdate(undefined, opts()), false);
  // Fetched by a version that chose the window by recency alone.
  const { window: _w, ...oldScope } = data.scope;
  assert.equal(canUpdate({ ...data, scope: oldScope as any }, opts()), false);
});

test('the window fills with open items first, then the most recently updated closed ones', async () => {
  // Two idle open issues, four busier closed ones; room for three.
  db = [
    { number: 1, kind: 'issue', updatedAt: t(1) },
    { number: 2, kind: 'issue', updatedAt: t(2) },
    ...[3, 4, 5, 6].map(n => ({ number: n, kind: 'issue' as const, updatedAt: t(10 + n), state: 'CLOSED' })),
    { number: 7, kind: 'pr', updatedAt: t(1) },
    { number: 8, kind: 'pr', updatedAt: t(30), state: 'MERGED' },
  ];
  const first = await fetchIssueGraph(opts({ maxItems: 3 }));
  assert.deepEqual(first.nodes.map(n => n.number).sort((a, b) => a - b), [1, 2, 6, 7, 8]);
  assert.equal(first.truncated, true);

  // A closed issue updated later doesn't push out an open one; it replaces the older closed one.
  db.push({ number: 9, kind: 'issue', updatedAt: t(40), state: 'CLOSED' });
  const { data } = await updateIssueGraph(first, opts({ maxItems: 3 }));
  assert.deepEqual(data.nodes.filter(n => n.kind === 'issue').map(n => n.number).sort((a, b) => a - b), [1, 2, 9]);
});

test('when open items fill the window, no closed ones are fetched', async () => {
  db = [
    { number: 1, kind: 'issue', updatedAt: t(1) },
    { number: 2, kind: 'issue', updatedAt: t(2) },
    { number: 3, kind: 'issue', updatedAt: t(30), state: 'CLOSED' },
  ];
  requests = [];
  const data = await fetchIssueGraph(opts({ maxItems: 2, includePullRequests: false }));
  assert.deepEqual(data.nodes.map(n => n.number).sort(), [1, 2]);
  assert.equal(requests.length, 1);
  assert.equal(data.truncated, true);
});

test('items outside the window that open items depend on are fetched by number', async () => {
  // Room for two issues: the open epic #1 and open #2. Its closed sub-issues #3 and #4 are outside the window,
  // as is the old merged PR #9 that closes #3. #4's parent link to #1 comes back with it.
  db = [
    { number: 1, kind: 'issue', updatedAt: t(1), subIssues: [2, 3, 4] },
    { number: 2, kind: 'issue', updatedAt: t(2), parent: 1 },
    { number: 3, kind: 'issue', updatedAt: t(30), state: 'CLOSED', parent: 1 },
    { number: 4, kind: 'issue', updatedAt: t(31), state: 'CLOSED', parent: 1 },
    { number: 5, kind: 'issue', updatedAt: t(32), state: 'CLOSED' },
    { number: 9, kind: 'pr', updatedAt: t(0), state: 'MERGED', closes: [3] },
  ];
  const data = await fetchIssueGraph(opts({ maxItems: 2, includePullRequests: false }));
  assert.deepEqual(data.nodes.map(n => n.number).sort(), [1, 2, 3, 4]);
  assert.deepEqual(data.outside?.sort(), ['3', '4']);
  assert.deepEqual(data.edges.map(e => e.id).sort(), ['subissue:1->2', 'subissue:1->3', 'subissue:1->4']);
  assert.deepEqual(requests.filter(r => r.kind === 'byNumber').map(r => r.numbers), [[3, 4]]);
});

test('links asserted only by closed items pull nothing in', async () => {
  // A merged PR in the window closes a closed issue that is outside it.
  db = [
    { number: 1, kind: 'issue', updatedAt: t(1) },
    { number: 2, kind: 'issue', updatedAt: t(0), state: 'CLOSED' },
    { number: 9, kind: 'pr', updatedAt: t(5), state: 'MERGED', closes: [2] },
  ];
  const data = await fetchIssueGraph(opts({ maxItems: 1 }));
  assert.deepEqual(data.nodes.map(n => n.number).sort(), [1, 9]);
  assert.equal(requests.some(r => r.kind === 'byNumber'), false);
});

test('numbers that do not resolve are remembered and not looked up again', async () => {
  db = [{ number: 1, kind: 'issue', updatedAt: t(1), parent: 77 }];
  const first = await fetchIssueGraph(opts());
  assert.deepEqual(first.unresolved, ['77']);
  assert.deepEqual(first.nodes.map(n => n.number), [1]);

  requests = [];
  await updateIssueGraph(first, opts());
  assert.equal(requests.some(r => r.kind === 'byNumber'), false);
});

test('an update records the newest change it saw, even from an item it left out', async () => {
  // The window holds one open issue; a busier closed issue is fetched by the update and then left out.
  db = [
    { number: 1, kind: 'issue', updatedAt: t(1) },
    { number: 2, kind: 'issue', updatedAt: t(0), state: 'CLOSED' },
  ];
  const first = await fetchIssueGraph(opts({ maxItems: 1, includePullRequests: false }));
  db[1].updatedAt = t(20);
  const { data } = await updateIssueGraph(first, opts({ maxItems: 1, includePullRequests: false }));
  assert.deepEqual(data.nodes.map(n => n.number), [1]);
  assert.equal(data.seen?.issue, t(20));
});
