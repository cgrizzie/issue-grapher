// GitHub data layer. Deliberately free of any `vscode` import so it can be tested with plain Node.

export type NodeKind = 'issue' | 'pr';
export type NodeState = 'open' | 'closed' | 'completed' | 'not_planned' | 'merged' | 'draft';
export type EdgeType = 'subissue' | 'blocks' | 'closes' | 'mentions';

export interface GraphNode {
  id: string;
  number: number;
  kind: NodeKind;
  title: string;
  state: NodeState;
  url: string;
  author?: string;
  assignees: string[];
  labels: { name: string; color: string }[];
  milestone?: string;
  comments: number;
  createdAt: string;
  updatedAt: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: EdgeType;
}

/** A link asserted by one item's own fields (its parent, body, timeline...). */
export interface RawLink {
  source: number;
  target: number;
  type: EdgeType;
}

/** The options a graph was fetched with. An incremental update is only valid under the same scope. */
export interface FetchScope {
  maxItems: number;
  includePullRequests: boolean;
  onlyOpen: boolean;
  apiUrl?: string;
  /** How the window of items is chosen. Data chosen another way (by an older version) needs a full fetch. */
  window: typeof WINDOW;
}

/** The items loaded are the open ones first, then the most recently updated closed ones. */
const WINDOW = 'open-first';

export interface GraphData {
  repo: string;
  /** When the graph was last synced with GitHub (full fetch or incremental update). */
  fetchedAt: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Links each item contributes, keyed by item id. `edges` is derived from these, so an updated item's links can be replaced. */
  links: Record<string, RawLink[]>;
  scope: FetchScope;
  /** Relationship kinds the server didn't support (e.g. older GHES without sub-issues). */
  unsupported: string[];
  /** True if maxItems cut the result short. */
  truncated: boolean;
  /**
   * Ids of items outside the window, loaded because an open item in it depends on them (its parent,
   * sub-issues, blockers or closing PRs, or the issue an open PR closes).
   */
  outside?: string[];
  /** Numbers looked up by link that GitHub didn't return (deleted, transferred) or that were left out; not retried. */
  unresolved?: string[];
  /** The newest `updatedAt` seen per kind, including items fetched and then left out. Updates fetch from here. */
  seen?: Partial<Record<NodeKind, string>>;
}

export interface FetchOptions {
  owner: string;
  repo: string;
  token: string;
  maxItems: number;
  includePullRequests: boolean;
  onlyOpen: boolean;
  apiUrl?: string; // defaults to https://api.github.com/graphql
  onProgress?: (msg: string) => void;
  signal?: AbortSignal;
}

interface Ref {
  number: number;
  repository?: { nameWithOwner: string };
}

interface Features {
  subIssues: boolean;
  dependencies: boolean;
}

const REF = 'number repository { nameWithOwner }';

function issueFields(f: Features): string {
  return `
        number title state stateReason url createdAt updatedAt body
        author { login }
        assignees(first: 10) { nodes { login } }
        labels(first: 20) { nodes { name color } }
        milestone { title }
        comments { totalCount }
        ${f.subIssues ? `parent { ${REF} } subIssues(first: 100) { nodes { ${REF} } }` : ''}
        ${f.dependencies ? `blockedBy(first: 50) { nodes { ${REF} } }` : ''}
        timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
          nodes {
            __typename
            ... on CrossReferencedEvent {
              willCloseTarget
              source { __typename ... on Issue { ${REF} } ... on PullRequest { ${REF} } }
            }
            ... on ConnectedEvent {
              subject { __typename ... on Issue { ${REF} } ... on PullRequest { ${REF} } }
            }
          }
        }`;
}

function issueQuery(f: Features): string {
  return `
query($owner: String!, $name: String!, $cursor: String, $states: [IssueState!], $pageSize: Int!) {
  repository(owner: $owner, name: $name) {
    issues(first: $pageSize, after: $cursor, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ${issueFields(f)} }
    }
  }
}`;
}

const PR_FIELDS = `
        number title state isDraft url createdAt updatedAt body
        author { login }
        assignees(first: 10) { nodes { login } }
        labels(first: 20) { nodes { name color } }
        milestone { title }
        comments { totalCount }
        closingIssuesReferences(first: 50) { nodes { ${REF} } }`;

const PR_QUERY = `
query($owner: String!, $name: String!, $cursor: String, $states: [PullRequestState!], $pageSize: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: $pageSize, after: $cursor, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ${PR_FIELDS} }
    }
  }
}`;

/** Specific issues or PRs by number, in one request. */
function byNumberQuery(f: Features, numbers: number[]): string {
  const items = numbers
    .map(n => `n${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { ${issueFields(f)} } ... on PullRequest { ${PR_FIELDS} } }`)
    .join('\n');
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${items} } }`;
}

class GraphQLError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
  }
}

/** `notFoundOk`: return partial data when the only errors are lookups that found nothing (asked-for numbers that don't exist). */
async function gql<T>(opts: FetchOptions, query: string, variables: Record<string, unknown>, notFoundOk = false): Promise<T> {
  const res = await fetch(opts.apiUrl ?? 'https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `bearer ${opts.token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'vscode-github-issue-graph',
      // Harmless on servers where these are GA; enables them where still behind a preview flag.
      'GraphQL-Features': 'sub_issues,issue_types',
    },
    body: JSON.stringify({ query, variables }),
    signal: opts.signal,
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new GraphQLError(`GitHub returned HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
  }
  if (!res.ok && !json?.data) {
    throw new GraphQLError(json?.message ?? `GitHub returned HTTP ${res.status}`, res.status);
  }
  const onlyNotFound = notFoundOk && json.data && json.errors?.every((e: any) => e.type === 'NOT_FOUND');
  if (json.errors?.length && !onlyNotFound) {
    throw new GraphQLError(json.errors.map((e: any) => e.message).join('; '), res.status);
  }
  return json.data as T;
}

/** Pages through a connection until done or `max` items have been collected. */
async function paginate<N>(
  opts: FetchOptions,
  query: string,
  vars: Record<string, unknown>,
  pick: (data: any) => { totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: N[] },
  max: number,
  label: string,
  pageSize: number,
  /** Stop at the first item updated before this ISO time. Pages are ordered newest-updated first. */
  since?: string,
): Promise<{ items: N[]; truncated: boolean }> {
  const items: N[] = [];
  let cursor: string | null = null;
  let total = 0;
  for (;;) {
    const data = await gql<any>(opts, query, { ...vars, cursor, pageSize: Math.min(pageSize, max - items.length) });
    if (!data.repository) {
      throw new GraphQLError(`Repository ${opts.owner}/${opts.repo} not found or not accessible.`);
    }
    const conn = pick(data);
    total = conn.totalCount;
    const page = conn.nodes.filter(Boolean);
    const fresh = since ? page.filter((n: any) => n.updatedAt >= since) : page;
    items.push(...fresh);
    if (!since) opts.onProgress?.(`Loaded ${items.length} of ${Math.min(total, max)} ${label}…`);
    if (fresh.length < page.length) return { items, truncated: false };
    if (!conn.pageInfo.hasNextPage || items.length >= max) {
      return { items, truncated: conn.pageInfo.hasNextPage && items.length >= max };
    }
    cursor = conn.pageInfo.endCursor;
  }
}

/** Fetch issues, automatically dropping relationship fields the server doesn't know about. */
/** One query over a connection: `states` null for every state, `since` to fetch only items updated since then. */
interface Slice {
  states: string[] | null;
  max: number;
  label: string;
  since?: string;
}

/**
 * Fill the `maxItems` window with open items first (most recently updated first), then use any room left
 * for the most recently updated closed ones. So an idle open epic isn't pushed out by busy closed items.
 */
async function openFirst(
  opts: FetchOptions,
  kind: string,
  closedStates: string[],
  fetch: (slice: Slice) => Promise<{ items: any[]; truncated: boolean }>,
): Promise<{ items: any[]; truncated: boolean }> {
  const open = await fetch({ states: ['OPEN'], max: opts.maxItems, label: `open ${kind}` });
  if (opts.onlyOpen) return open;
  const room = opts.maxItems - open.items.length;
  if (room <= 0) return { items: open.items, truncated: true }; // closed items were left out entirely
  const closed = await fetch({ states: closedStates, max: room, label: `closed ${kind}` });
  return { items: [...open.items, ...closed.items], truncated: closed.truncated };
}

async function fetchIssues(opts: FetchOptions, features: Features, unsupported: string[], slice: Slice) {
  const vars = { owner: opts.owner, name: opts.repo, states: slice.states };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Timeline items make issue pages heavy; 50 per page keeps us well under GitHub's node limit.
      // Updates usually find a handful of items, so they use small pages.
      const pageSize = slice.since ? 20 : 50;
      return await paginate<any>(opts, issueQuery(features), vars, d => d.repository.issues, slice.max, slice.label, pageSize, slice.since);
    } catch (e) {
      const msg = String((e as Error).message);
      let changed = false;
      if (features.subIssues && /subIssues|'parent'/.test(msg)) {
        features.subIssues = false;
        unsupported.push('sub-issues');
        changed = true;
      }
      if (features.dependencies && /blockedBy/.test(msg)) {
        features.dependencies = false;
        unsupported.push('blocked-by dependencies');
        changed = true;
      }
      if (!changed) throw e;
    }
  }
  throw new Error('Unable to build a compatible issue query for this server.');
}

// ---------------------------------------------------------------------------------------------
// Reference parsing for issue/PR bodies.

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+/i;

/**
 * Extract issue numbers referenced in markdown text that point at the same repository.
 * Handles `#12`, `owner/repo#12` and full github URLs; ignores code spans/blocks.
 */
export function parseReferences(
  text: string | null | undefined,
  owner: string,
  repo: string,
  host = 'github.com',
): { number: number; closing: boolean }[] {
  if (!text) return [];
  const stripped = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
  const full = `${owner}/${repo}`.toLowerCase();
  const out = new Map<number, boolean>();
  const add = (n: number, index: number) => {
    if (!Number.isFinite(n) || n <= 0) return;
    const before = stripped.slice(Math.max(0, index - 20), index);
    const closing = new RegExp(CLOSING.source + '$', 'i').test(before);
    out.set(n, (out.get(n) ?? false) || closing);
  };

  const hostRe = host.replace(/\./g, '\\.');
  const urlRe = new RegExp(`https?://${hostRe}/([\\w.-]+)/([\\w.-]+)/(?:issues|pull)/(\\d+)`, 'gi');
  for (const m of stripped.matchAll(urlRe)) {
    if (`${m[1]}/${m[2]}`.toLowerCase() === full) add(Number(m[3]), m.index!);
  }
  const withoutUrls = stripped.replace(urlRe, u => ' '.repeat(u.length));
  const shortRe = /(^|[^\w/&#])(?:([\w.-]+)\/([\w.-]+))?#(\d+)\b/g;
  for (const m of withoutUrls.matchAll(shortRe)) {
    if (m[2] && `${m[2]}/${m[3]}`.toLowerCase() !== full) continue;
    add(Number(m[4]), m.index! + m[1].length);
  }
  return [...out].map(([number, closing]) => ({ number, closing }));
}

// ---------------------------------------------------------------------------------------------

const EDGE_STRENGTH: Record<EdgeType, number> = { subissue: 4, blocks: 3, closes: 2, mentions: 1 };

function scopeOf(opts: FetchOptions): FetchScope {
  return { maxItems: opts.maxItems, includePullRequests: opts.includePullRequests, onlyOpen: opts.onlyOpen, apiUrl: opts.apiUrl, window: WINDOW };
}

/** Can `data` be brought up to date incrementally under `opts`, or does it need a full fetch? */
export function canUpdate(data: GraphData | undefined, opts: FetchOptions): data is GraphData {
  if (!data?.links || !data.scope) return false; // cached by a version without per-item links
  const a = data.scope;
  const b = scopeOf(opts);
  return a.window === b.window && a.maxItems === b.maxItems && a.includePullRequests === b.includePullRequests && a.onlyOpen === b.onlyOpen && a.apiUrl === b.apiUrl;
}

interface RepoContext {
  owner: string;
  repo: string;
  full: string; // lower-cased owner/repo
  host: string;
}

function contextOf(opts: FetchOptions): RepoContext {
  return {
    owner: opts.owner,
    repo: opts.repo,
    full: `${opts.owner}/${opts.repo}`.toLowerCase(),
    host: opts.apiUrl ? new URL(opts.apiUrl).hostname.replace(/^api\./, '') : 'github.com',
  };
}

function toNode(n: any, kind: NodeKind): GraphNode {
  const state: NodeState =
    kind === 'pr'
      ? n.state === 'MERGED' ? 'merged' : n.state === 'CLOSED' ? 'closed' : n.isDraft ? 'draft' : 'open'
      : n.state === 'OPEN' ? 'open' : n.stateReason === 'NOT_PLANNED' ? 'not_planned' : n.stateReason === 'COMPLETED' ? 'completed' : 'closed';
  return {
    id: String(n.number),
    number: n.number,
    kind,
    title: n.title,
    state,
    url: n.url,
    author: n.author?.login,
    assignees: (n.assignees?.nodes ?? []).map((a: any) => a.login),
    labels: (n.labels?.nodes ?? []).map((l: any) => ({ name: l.name, color: `#${l.color}` })),
    milestone: n.milestone?.title,
    comments: n.comments?.totalCount ?? 0,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
  };
}

/** The links one raw issue or PR asserts through its own fields. Both ends need not be loaded. */
export function linksOf(n: any, kind: NodeKind, ctx: RepoContext): RawLink[] {
  const out: RawLink[] = [];
  const add = (source: number, target: number, type: EdgeType) => {
    if (source && target && source !== target) out.push({ source, target, type });
  };
  const sameRepo = (r: Ref | null | undefined) => !!r && (!r.repository || r.repository.nameWithOwner.toLowerCase() === ctx.full);

  if (kind === 'issue') {
    if (sameRepo(n.parent)) add(n.parent.number, n.number, 'subissue');
    for (const c of n.subIssues?.nodes ?? []) if (sameRepo(c)) add(n.number, c.number, 'subissue');
    for (const b of n.blockedBy?.nodes ?? []) if (sameRepo(b)) add(b.number, n.number, 'blocks');
    for (const t of n.timelineItems?.nodes ?? []) {
      if (!t) continue;
      if (t.__typename === 'CrossReferencedEvent' && sameRepo(t.source)) {
        const closing = t.willCloseTarget && t.source.__typename === 'PullRequest';
        add(t.source.number, n.number, closing ? 'closes' : 'mentions');
      } else if (t.__typename === 'ConnectedEvent' && sameRepo(t.subject)) {
        add(t.subject.number, n.number, t.subject.__typename === 'PullRequest' ? 'closes' : 'mentions');
      }
    }
  } else {
    for (const c of n.closingIssuesReferences?.nodes ?? []) if (sameRepo(c)) add(n.number, c.number, 'closes');
  }
  for (const ref of parseReferences(n.body, ctx.owner, ctx.repo, ctx.host)) {
    add(n.number, ref.number, ref.closing && kind === 'pr' ? 'closes' : 'mentions');
  }
  return out;
}

/** Edges between loaded items, keeping only the strongest relation per unordered pair. */
export function assembleEdges(nodes: GraphNode[], links: Record<string, RawLink[]>): GraphEdge[] {
  const loaded = new Set(nodes.map(n => n.number));
  const edges = new Map<string, GraphEdge>();
  for (const n of nodes) {
    for (const { source, target, type } of links[n.id] ?? []) {
      if (!loaded.has(source) || !loaded.has(target)) continue;
      const key = source < target ? `${source}-${target}` : `${target}-${source}`;
      const existing = edges.get(key);
      if (existing && EDGE_STRENGTH[existing.type] >= EDGE_STRENGTH[type]) continue;
      edges.set(key, { id: `${type}:${source}->${target}`, source: String(source), target: String(target), type });
    }
  }
  return [...edges.values()];
}

export async function fetchIssueGraph(opts: FetchOptions): Promise<GraphData> {
  const unsupported: string[] = [];
  const features: Features = { subIssues: true, dependencies: true };

  opts.onProgress?.('Loading issues and pull requests…');
  // Issues and PRs load side by side.
  const [issues, prs] = await Promise.all([
    openFirst(opts, 'issues', ['CLOSED'], slice => fetchIssues(opts, features, unsupported, slice)),
    opts.includePullRequests
      ? openFirst(opts, 'pull requests', ['CLOSED', 'MERGED'], slice => fetchPullRequests(opts, slice))
      : Promise.resolve({ items: [] as any[], truncated: false }),
  ]);

  const empty: GraphData = {
    repo: `${opts.owner}/${opts.repo}`,
    fetchedAt: '',
    nodes: [],
    edges: [],
    links: {},
    scope: scopeOf(opts),
    unsupported,
    truncated: issues.truncated || prs.truncated,
  };
  return fillOutside(mergeItems(empty, issues.items, prs.items, opts), opts, features);
}

function fetchPullRequests(opts: FetchOptions, slice: Slice) {
  return paginate<any>(
    opts,
    PR_QUERY,
    { owner: opts.owner, name: opts.repo, states: slice.states },
    d => d.repository.pullRequests,
    slice.max,
    slice.label,
    slice.since ? 25 : 100,
    slice.since,
  );
}

/**
 * Bring `prev` up to date by fetching only the issues and PRs updated since the newest one it holds.
 * Items deleted or transferred away since are not detected; a full fetch removes them.
 */
export async function updateIssueGraph(prev: GraphData, opts: FetchOptions): Promise<{ data: GraphData; changed: number }> {
  const features: Features = {
    subIssues: !prev.unsupported.includes('sub-issues'),
    dependencies: !prev.unsupported.includes('blocked-by dependencies'),
  };
  const unsupported = [...prev.unsupported];
  // GitHub's own timestamps, so the client clock doesn't matter. `>=` re-fetches the newest item; harmless.
  const newest = (kind: NodeKind) =>
    prev.seen?.[kind] || prev.nodes.filter(n => n.kind === kind).reduce((m, n) => (n.updatedAt > m ? n.updatedAt : m), '') || prev.fetchedAt;

  // Every state: an update must see items closed or reopened since the last sync.
  const changedSince = (kind: NodeKind, label: string): Slice => ({ states: null, max: opts.maxItems, label, since: newest(kind) });
  const issues = await fetchIssues(opts, features, unsupported, changedSince('issue', 'issues'));
  const prs = opts.includePullRequests ? await fetchPullRequests(opts, changedSince('pr', 'pull requests')) : { items: [] };
  const known = new Map(prev.nodes.map(n => [n.id, n.updatedAt]));
  const changed = [...issues.items, ...prs.items].filter(n => known.get(String(n.number)) !== n.updatedAt).length;
  const merged = mergeItems({ ...prev, unsupported }, issues.items, prs.items, opts);
  const data = await fillOutside(merged, opts, features);
  return { data, changed: changed + data.nodes.filter(n => !merged.nodes.some(m => m.id === n.id)).length };
}

const isOpen = (n: GraphNode) => n.state === 'open' || n.state === 'draft';

/** Merge raw issues and PRs into a graph, replacing the nodes and links of items already in it. */
export function mergeItems(prev: GraphData, rawIssues: any[], rawPrs: any[], opts: FetchOptions): GraphData {
  const ctx = contextOf(opts);
  const nodes = new Map(prev.nodes.map(n => [n.id, n]));
  const links = { ...prev.links };
  for (const [raws, kind] of [[rawIssues, 'issue'], [rawPrs, 'pr']] as const) {
    for (const raw of raws) {
      const node = toNode(raw, kind);
      nodes.set(node.id, node);
      links[node.id] = linksOf(raw, kind, ctx);
    }
  }

  const seen = { ...prev.seen };
  for (const [raws, kind] of [[rawIssues, 'issue'], [rawPrs, 'pr']] as const) {
    for (const raw of raws) if (raw.updatedAt > (seen[kind] ?? '')) seen[kind] = raw.updatedAt;
  }

  // Keep the same window a full fetch would: open items only if asked, and maxItems of each kind, open first.
  let truncated = prev.truncated;
  const window: GraphNode[] = [];
  for (const kind of ['issue', 'pr'] as const) {
    const ofKind = [...nodes.values()]
      .filter(n => n.kind === kind && (!opts.onlyOpen || isOpen(n)))
      .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    if (ofKind.length > opts.maxItems) truncated = true;
    window.push(...ofKind.slice(0, opts.maxItems));
  }
  // Plus the items outside it that open items in it depend on, where we have them.
  const inWindow = new Set(window.map(n => n.id));
  const needed = neededOutside(window, links);
  const outside = [...nodes.values()].filter(n => !inWindow.has(n.id) && needed.has(n.id) && (!opts.onlyOpen || isOpen(n)));
  const keep = [...window, ...outside];
  const kept = new Set(keep.map(n => n.id));
  for (const id of Object.keys(links)) if (!kept.has(id)) delete links[id];

  return {
    ...prev,
    fetchedAt: new Date().toISOString(),
    nodes: keep,
    edges: assembleEdges(keep, links),
    links,
    scope: scopeOf(opts),
    truncated,
    outside: outside.map(n => n.id),
    // An item that has turned up (an update fetched it) is no longer unresolved.
    unresolved: (prev.unresolved ?? []).filter(id => !nodes.has(id)),
    seen,
  };
}

const DEPENDS_ON: EdgeType[] = ['subissue', 'blocks', 'closes'];

/**
 * Ids outside the window that open items in it depend on: the other end of every sub-issue, blocks and
 * closes link an open item asserts. Links asserted by closed items (say, a merged PR and the closed issue
 * it fixed) don't pull anything in.
 */
function neededOutside(window: GraphNode[], links: Record<string, RawLink[]>): Set<string> {
  const inWindow = new Set(window.map(n => n.id));
  const needed = new Set<string>();
  for (const n of window) {
    if (!isOpen(n)) continue;
    for (const l of links[n.id] ?? []) {
      if (!DEPENDS_ON.includes(l.type)) continue;
      for (const end of [String(l.source), String(l.target)]) if (!inWindow.has(end)) needed.add(end);
    }
  }
  return needed;
}

/** Items fetched by number per request, and how many of those requests run at once. */
const BY_NUMBER_BATCH = 20;
const BY_NUMBER_PARALLEL = 4;

/** Fetch the items outside the window that open items depend on and that `data` doesn't hold yet. */
async function fillOutside(data: GraphData, opts: FetchOptions, features: Features): Promise<GraphData> {
  const inWindow = new Set(data.nodes.map(n => n.id));
  for (const id of data.outside ?? []) inWindow.delete(id);
  const window = data.nodes.filter(n => inWindow.has(n.id));
  const held = new Set(data.nodes.map(n => n.id));
  const skip = new Set(data.unresolved ?? []);
  const missing = [...neededOutside(window, data.links)].filter(id => !held.has(id) && !skip.has(id)).map(Number).slice(0, opts.maxItems);
  if (!missing.length) return data;

  const rawIssues: any[] = [];
  const rawPrs: any[] = [];
  const batches: number[][] = [];
  for (let i = 0; i < missing.length; i += BY_NUMBER_BATCH) batches.push(missing.slice(i, i + BY_NUMBER_BATCH));
  let done = 0;
  const worker = async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      const res = await gql<any>(opts, byNumberQuery(features, batch), { owner: opts.owner, name: opts.repo }, true);
      for (const item of Object.values<any>(res.repository ?? {})) {
        if (item?.__typename === 'Issue') rawIssues.push(item);
        else if (item?.__typename === 'PullRequest') rawPrs.push(item);
      }
      done += batch.length;
      opts.onProgress?.(`Loaded ${done} of ${missing.length} linked items outside the window…`);
    }
  };
  await Promise.all(Array.from({ length: BY_NUMBER_PARALLEL }, worker));
  // Watermarks aren't advanced by these: they were picked by number, not as the newest changes.
  const merged = mergeItems({ ...data, seen: data.seen }, rawIssues, rawPrs, opts);
  const result = { ...merged, seen: data.seen };
  const nowHeld = new Set(result.nodes.map(n => n.id));
  result.unresolved = [...(result.unresolved ?? []), ...missing.map(String).filter(id => !nowHeld.has(id))];
  return result;
}

/** Parse "owner/repo", "https://github.com/owner/repo(.git)", "git@github.com:owner/repo.git". */
export function parseRepoSpec(spec: string): { owner: string; repo: string } | undefined {
  const s = spec.trim().replace(/\.git$/, '').replace(/\/$/, '');
  const m =
    s.match(/^[\w.-]+:\/\/(?:[^@/]+@)?[^/]+\/([\w.-]+)\/([\w.-]+)$/) ?? // https://host/owner/repo, ssh://git@host/owner/repo
    s.match(/^[^@\s]+@[^:\s]+:([\w.-]+)\/([\w.-]+)$/) ?? // git@host:owner/repo
    s.match(/^([\w.-]+)\/([\w.-]+)$/); // owner/repo
  return m ? { owner: m[1], repo: m[2] } : undefined;
}
