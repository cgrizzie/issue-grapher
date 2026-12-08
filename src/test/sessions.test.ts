// Run with `npm test`. Exercises reading session files and deciding where the graph follows a session to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GraphData, GraphEdge, EdgeType } from '../github';
import { activeSession, loadSessions, parseSession, resolveFocus, SessionFile, sessionViews } from '../sessions';

/** Graph of numbered items with `[source, target, type]` links. PRs are the numbers in `prs`. */
function graph(numbers: number[], links: [number, number, EdgeType][], prs: number[] = []): GraphData {
  const edges: GraphEdge[] = links.map(([s, t, type]) => ({ id: `${s}-${t}`, source: String(s), target: String(t), type }));
  return {
    nodes: numbers.map(n => ({
      id: String(n),
      number: n,
      kind: prs.includes(n) ? 'pr' : 'issue',
      title: `item ${n}`,
      state: 'open',
      url: '',
      assignees: [],
      labels: [],
      comments: 0,
      createdAt: '',
      updatedAt: '',
    })),
    edges,
  } as unknown as GraphData;
}

const session = (over: Partial<SessionFile>): SessionFile => ({
  v: 1,
  sessionId: 's1',
  repo: 'o/r',
  updatedAt: new Date().toISOString(),
  ...over,
});

// Epic 1 has sub-issues 2 and 3; 3 has sub-issue 4. Epic 10 has sub-issue 11. PR 20 closes 4.
const g = graph([1, 2, 3, 4, 10, 11, 20], [[1, 2, 'subissue'], [1, 3, 'subissue'], [3, 4, 'subissue'], [10, 11, 'subissue'], [20, 4, 'closes']], [20]);

test('an explicit epic wins over the issues', () => {
  assert.equal(resolveFocus(session({ epic: 10, issues: [2, 4] }), g), '10');
});

test('without an epic, the focus is the root of the issues, through any depth of sub-issues', () => {
  assert.equal(resolveFocus(session({ issues: [4] }), g), '1');
});

test('a PR leads to the epic of the issue it closes', () => {
  assert.equal(resolveFocus(session({ issues: [20] }), g), '1');
});

test('the root most of the issues sit under wins; a tie goes to the earlier issue', () => {
  assert.equal(resolveFocus(session({ issues: [11, 2, 4] }), g), '1');
  assert.equal(resolveFocus(session({ issues: [11, 2] }), g), '10');
});

test('an epic that is not loaded falls back to the issues, and nothing loaded gives no focus', () => {
  assert.equal(resolveFocus(session({ epic: 999, issues: [11] }), g), '10');
  assert.equal(resolveFocus(session({ issues: [999] }), g), null);
});

test('the active session is the one prompted most recently; never-prompted sessions are not active', () => {
  const a = session({ sessionId: 'a', lastPromptAt: '2026-12-07T10:00:00Z' });
  const b = session({ sessionId: 'b', lastPromptAt: '2026-12-07T11:00:00Z' });
  const c = session({ sessionId: 'c' });
  assert.equal(activeSession([a, b, c])?.sessionId, 'b');
  assert.equal(activeSession([c]), undefined);
});

test('views keep only this repo, list loaded items, and mark the active session even when it is on another repo', () => {
  const here = session({ sessionId: 'here', repo: 'O/R', issues: [4, 999], lastPromptAt: '2026-12-07T10:00:00Z' });
  const elsewhere = session({ sessionId: 'elsewhere', repo: 'x/y', issues: [4], lastPromptAt: '2026-12-07T11:00:00Z' });
  const views = sessionViews([here, elsewhere], 'o/r', g);
  assert.deepEqual(views.map(v => [v.id, v.active, v.focus, v.items]), [['here', false, '1', ['1', '4']]]);
});

test('parseSession rejects files without a session id or repo and drops bad issue numbers', () => {
  assert.equal(parseSession('not json'), undefined);
  assert.equal(parseSession('{"repo":"o/r"}'), undefined);
  const s = parseSession('{"sessionId":"s","repo":"o/r","issues":[3,"4",-1,5.5,6],"epic":"7","updatedAt":"2026-12-07T00:00:00Z"}');
  assert.deepEqual([s?.issues, s?.epic], [[3, 6], null]);
});

test('loadSessions skips stale and broken files, and a missing folder is empty', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sessions-'));
  const now = Date.parse('2026-12-07T12:00:00Z');
  await fs.writeFile(path.join(dir, 'fresh.json'), JSON.stringify(session({ sessionId: 'fresh', updatedAt: '2026-12-07T11:00:00Z' })));
  await fs.writeFile(path.join(dir, 'stale.json'), JSON.stringify(session({ sessionId: 'stale', updatedAt: '2026-12-01T00:00:00Z' })));
  // An old file the person prompted recently is still live.
  await fs.writeFile(
    path.join(dir, 'prompted.json'),
    JSON.stringify(session({ sessionId: 'prompted', updatedAt: '2026-12-01T00:00:00Z', lastPromptAt: '2026-12-07T11:30:00Z' })),
  );
  await fs.writeFile(path.join(dir, 'broken.json'), '{');
  await fs.writeFile(path.join(dir, 'notes.txt'), 'ignored');
  const got = await loadSessions(dir, now, 24 * 3600_000);
  assert.deepEqual(got.map(s => s.sessionId).sort(), ['fresh', 'prompted']);
  assert.deepEqual(await loadSessions(path.join(dir, 'missing'), now, 1), []);
  await fs.rm(dir, { recursive: true });
});

test('loose numbers count only when nothing stronger is known, and only open items', () => {
  const withClosed = graph([1, 2, 3, 4, 10, 11, 20], [[1, 2, 'subissue'], [1, 3, 'subissue'], [3, 4, 'subissue'], [10, 11, 'subissue'], [20, 4, 'closes']], [20]);
  (withClosed.nodes.find(n => n.id === '11') as { state: string }).state = 'completed';
  // Only loose evidence: the open one leads to its epic; the closed one is ignored.
  assert.equal(resolveFocus(session({ loose: [11, 4] }), withClosed), '1');
  assert.equal(resolveFocus(session({ loose: [11] }), withClosed), null);
  // Stronger evidence wins outright.
  assert.equal(resolveFocus(session({ issues: [11], loose: [4, 2] }), withClosed), '10');
  // Badges: open loose items only.
  const [v] = sessionViews([session({ loose: [11, 2, 999] })], 'o/r', withClosed);
  assert.deepEqual(v.items, ['1', '2']);
});
