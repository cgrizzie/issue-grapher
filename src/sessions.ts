import { promises as fs } from 'fs';
import * as path from 'path';
import { GraphData } from './github';

/**
 * A coding-agent session (such as Claude Code) announces what it's working on by writing one JSON file
 * per session into the sessions folder. Hooks in the agent write and update the file; the extension only
 * reads it. Unknown fields are ignored, so writers can add their own.
 */
export interface SessionFile {
  v: 1;
  sessionId: string;
  /** `owner/repo` of the issues below. */
  repo: string;
  /** Short name shown in the graph, such as the branch or worktree. */
  label?: string;
  /** The epic the session was told it's on. Wins over anything inferred from `issues`. */
  epic?: number | null;
  /** Issues and PRs the session is working on, strongest evidence first. */
  issues?: number[];
  /**
   * Weaker evidence, such as bare numbers in prompts ("merge 9554"), which may not be items at all.
   * Used only when `epic` and `issues` give nothing, and only open items count.
   */
  loose?: number[];
  /** When the person last sent the session a prompt (ISO). The most recent one is the active session. */
  lastPromptAt?: string;
  updatedAt: string;
}

/** What a graph panel needs about one session, resolved against that panel's graph. */
export interface SessionView {
  id: string;
  label: string;
  active: boolean;
  /** The item to focus when following this session: its epic, or null when nothing it names is loaded. */
  focus: string | null;
  /** Items in the graph that the session names, including `focus`. */
  items: string[];
}

export function parseSession(text: string): SessionFile | undefined {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || typeof raw.sessionId !== 'string' || typeof raw.repo !== 'string') return undefined;
  const nums = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n) && n > 0) : []);
  return {
    v: 1,
    sessionId: raw.sessionId,
    repo: raw.repo,
    label: typeof raw.label === 'string' && raw.label ? raw.label : undefined,
    epic: Number.isInteger(raw.epic) && raw.epic > 0 ? raw.epic : null,
    issues: nums(raw.issues),
    loose: nums(raw.loose),
    lastPromptAt: typeof raw.lastPromptAt === 'string' ? raw.lastPromptAt : undefined,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
  };
}

const lastSeen = (s: SessionFile) => Math.max(Date.parse(s.updatedAt) || 0, Date.parse(s.lastPromptAt ?? '') || 0);

/** Reads every `*.json` in `dir`, skipping unreadable files and sessions not heard from within `maxAgeMs`. */
export async function loadSessions(dir: string, now: number, maxAgeMs: number): Promise<SessionFile[]> {
  let names: string[];
  try {
    names = (await fs.readdir(dir)).filter(n => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: SessionFile[] = [];
  for (const name of names) {
    try {
      const s = parseSession(await fs.readFile(path.join(dir, name), 'utf8'));
      if (s && now - lastSeen(s) <= maxAgeMs) out.push(s);
    } catch {
      // Removed between readdir and readFile, or mid-write; the next change event picks it up.
    }
  }
  return out;
}

/** The session the person prompted most recently, if any has been prompted. */
export function activeSession(sessions: SessionFile[]): SessionFile | undefined {
  let best: SessionFile | undefined;
  let bestAt = 0;
  for (const s of sessions) {
    const at = Date.parse(s.lastPromptAt ?? '') || 0;
    if (at > bestAt) {
      best = s;
      bestAt = at;
    }
  }
  return best;
}

/** The top of the sub-issue tree `id` sits in (itself when it has no parent). PRs climb through an issue they close. */
export function rootOf(id: string, graph: GraphData): string {
  const parentOf = new Map<string, string>();
  const closes = new Map<string, string>();
  for (const e of graph.edges) {
    if (e.type === 'subissue') parentOf.set(e.target, e.source);
    else if (e.type === 'closes' && !closes.has(e.source)) closes.set(e.source, e.target);
  }
  let cur = closes.get(id) ?? id;
  const seen = new Set<string>();
  while (parentOf.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = parentOf.get(cur)!;
  }
  return cur;
}

/**
 * Where to focus for a session: its explicit epic when that's loaded; otherwise the root that most of
 * its issues sit under, ties going to the root of the earlier (stronger) issue.
 */
export function resolveFocus(s: SessionFile, graph: GraphData): string | null {
  const ids = new Set(graph.nodes.map(n => n.id));
  if (s.epic && ids.has(String(s.epic))) return String(s.epic);
  const strong = (s.issues ?? []).filter(n => ids.has(String(n)));
  return majorityRoot(strong.length ? strong : looseItems(s, graph).map(Number), graph);
}

/** The session's loose numbers that are open items in the graph. */
function looseItems(s: SessionFile, graph: GraphData): string[] {
  const open = new Set(graph.nodes.filter(n => n.state === 'open' || n.state === 'draft').map(n => n.id));
  return (s.loose ?? []).map(String).filter(id => open.has(id));
}

/** The root most of `numbers` sit under; a tie goes to the root of the earlier number. */
function majorityRoot(numbers: number[], graph: GraphData): string | null {
  const ids = new Set(graph.nodes.map(n => n.id));
  const votes = new Map<string, { n: number; first: number }>();
  numbers.forEach((num, i) => {
    if (!ids.has(String(num))) return;
    const r = rootOf(String(num), graph);
    const v = votes.get(r) ?? { n: 0, first: i };
    v.n++;
    votes.set(r, v);
  });
  let best: string | null = null;
  for (const [r, v] of votes) {
    const b = best === null ? undefined : votes.get(best)!;
    if (!b || v.n > b.n || (v.n === b.n && v.first < b.first)) best = r;
  }
  return best;
}

/** The sessions on `repo` (`owner/repo`, any case), resolved against `graph`. */
export function sessionViews(sessions: SessionFile[], repo: string, graph: GraphData | undefined): SessionView[] {
  const mine = sessions.filter(s => s.repo.toLowerCase() === repo.toLowerCase());
  const active = activeSession(sessions);
  const ids = new Set(graph?.nodes.map(n => n.id) ?? []);
  return mine.map(s => {
    const focus = graph ? resolveFocus(s, graph) : null;
    const named = [...(s.epic ? [s.epic] : []), ...(s.issues ?? [])].map(String);
    const items = [...new Set([...named, ...(graph ? looseItems(s, graph) : [])])].filter(id => ids.has(id));
    if (focus && !items.includes(focus)) items.unshift(focus);
    return { id: s.sessionId, label: s.label ?? s.sessionId.slice(0, 8), active: s === active, focus, items };
  });
}
