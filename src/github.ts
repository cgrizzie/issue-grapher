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

export interface GraphData {
  repo: string;
  fetchedAt: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Relationship kinds the server didn't support (e.g. older GHES without sub-issues). */
  unsupported: string[];
  /** True if maxItems cut the result short. */
  truncated: boolean;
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

function issueQuery(f: Features): string {
  return `
query($owner: String!, $name: String!, $cursor: String, $states: [IssueState!], $pageSize: Int!) {
  repository(owner: $owner, name: $name) {
    issues(first: $pageSize, after: $cursor, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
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
        }
      }
    }
  }
}`;
}

const PR_QUERY = `
query($owner: String!, $name: String!, $cursor: String, $states: [PullRequestState!], $pageSize: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: $pageSize, after: $cursor, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title state isDraft url createdAt updatedAt body
        author { login }
        assignees(first: 10) { nodes { login } }
        labels(first: 20) { nodes { name color } }
        milestone { title }
        comments { totalCount }
        closingIssuesReferences(first: 50) { nodes { ${REF} } }
      }
    }
  }
}`;

class GraphQLError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
  }
}

async function gql<T>(opts: FetchOptions, query: string, variables: Record<string, unknown>): Promise<T> {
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
  if (json.errors?.length) {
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
    items.push(...conn.nodes.filter(Boolean));
    opts.onProgress?.(`Loaded ${items.length} of ${Math.min(total, max)} ${label}…`);
    if (!conn.pageInfo.hasNextPage || items.length >= max) {
      return { items, truncated: conn.pageInfo.hasNextPage && items.length >= max };
    }
    cursor = conn.pageInfo.endCursor;
  }
}

/** Fetch issues, automatically dropping relationship fields the server doesn't know about. */
async function fetchIssues(opts: FetchOptions, features: Features, unsupported: string[]) {
  const vars = { owner: opts.owner, name: opts.repo, states: opts.onlyOpen ? ['OPEN'] : null };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Timeline items make issue pages heavy; 50 per page keeps us well under GitHub's node limit.
      return await paginate<any>(opts, issueQuery(features), vars, d => d.repository.issues, opts.maxItems, 'issues', 50);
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

export async function fetchIssueGraph(opts: FetchOptions): Promise<GraphData> {
  const full = `${opts.owner}/${opts.repo}`.toLowerCase();
  const host = opts.apiUrl ? new URL(opts.apiUrl).hostname.replace(/^api\./, '') : 'github.com';
  const unsupported: string[] = [];
  const features: Features = { subIssues: true, dependencies: true };

  opts.onProgress?.('Loading issues…');
  const issues = await fetchIssues(opts, features, unsupported);

  let prs: { items: any[]; truncated: boolean } = { items: [], truncated: false };
  if (opts.includePullRequests) {
    opts.onProgress?.('Loading pull requests…');
    prs = await paginate<any>(
      opts,
      PR_QUERY,
      { owner: opts.owner, name: opts.repo, states: opts.onlyOpen ? ['OPEN'] : null },
      d => d.repository.pullRequests,
      opts.maxItems,
      'pull requests',
      100,
    );
  }

  const nodes = new Map<number, GraphNode>();
  const common = (n: any) => ({
    id: String(n.number),
    number: n.number,
    title: n.title,
    url: n.url,
    author: n.author?.login,
    assignees: (n.assignees?.nodes ?? []).map((a: any) => a.login),
    labels: (n.labels?.nodes ?? []).map((l: any) => ({ name: l.name, color: `#${l.color}` })),
    milestone: n.milestone?.title,
    comments: n.comments?.totalCount ?? 0,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
  });
  for (const i of issues.items) {
    const state: NodeState =
      i.state === 'OPEN' ? 'open' : i.stateReason === 'NOT_PLANNED' ? 'not_planned' : i.stateReason === 'COMPLETED' ? 'completed' : 'closed';
    nodes.set(i.number, { ...common(i), kind: 'issue', state });
  }
  for (const p of prs.items) {
    const state: NodeState = p.state === 'MERGED' ? 'merged' : p.state === 'CLOSED' ? 'closed' : p.isDraft ? 'draft' : 'open';
    nodes.set(p.number, { ...common(p), kind: 'pr', state });
  }

  // Edge collection: keep only the strongest relation per unordered pair.
  const edges = new Map<string, GraphEdge>();
  const sameRepo = (r: Ref | null | undefined) => !!r && (!r.repository || r.repository.nameWithOwner.toLowerCase() === full);
  const addEdge = (source: number, target: number, type: EdgeType) => {
    if (source === target || !nodes.has(source) || !nodes.has(target)) return;
    const key = source < target ? `${source}-${target}` : `${target}-${source}`;
    const existing = edges.get(key);
    if (existing && EDGE_STRENGTH[existing.type] >= EDGE_STRENGTH[type]) return;
    edges.set(key, { id: `${type}:${source}->${target}`, source: String(source), target: String(target), type });
  };

  for (const i of issues.items) {
    if (sameRepo(i.parent)) addEdge(i.parent.number, i.number, 'subissue');
    for (const c of i.subIssues?.nodes ?? []) if (sameRepo(c)) addEdge(i.number, c.number, 'subissue');
    for (const b of i.blockedBy?.nodes ?? []) if (sameRepo(b)) addEdge(b.number, i.number, 'blocks');
    for (const t of i.timelineItems?.nodes ?? []) {
      if (!t) continue;
      if (t.__typename === 'CrossReferencedEvent' && sameRepo(t.source) && t.source.number) {
        const src = t.source.number;
        const closing = t.willCloseTarget && nodes.get(src)?.kind === 'pr';
        addEdge(src, i.number, closing ? 'closes' : 'mentions');
      } else if (t.__typename === 'ConnectedEvent' && sameRepo(t.subject) && t.subject.number) {
        addEdge(t.subject.number, i.number, nodes.get(t.subject.number)?.kind === 'pr' ? 'closes' : 'mentions');
      }
    }
  }
  for (const p of prs.items) {
    for (const c of p.closingIssuesReferences?.nodes ?? []) if (sameRepo(c)) addEdge(p.number, c.number, 'closes');
  }
  for (const n of [...issues.items, ...prs.items]) {
    for (const ref of parseReferences(n.body, opts.owner, opts.repo, host)) {
      const isPr = nodes.get(n.number)?.kind === 'pr';
      addEdge(n.number, ref.number, ref.closing && isPr ? 'closes' : 'mentions');
    }
  }

  return {
    repo: `${opts.owner}/${opts.repo}`,
    fetchedAt: new Date().toISOString(),
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    unsupported,
    truncated: issues.truncated || prs.truncated,
  };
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
