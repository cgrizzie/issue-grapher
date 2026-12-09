// @ts-check
/* global cytoscape, acquireVsCodeApi */
(function () {
  const vscode = acquireVsCodeApi();
  // Surface any webview error in VS Code, so problems are visible rather than silent.
  window.addEventListener('error', e => vscode.postMessage({ type: 'webviewError', message: `${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})` }));
  window.addEventListener('unhandledrejection', e => vscode.postMessage({ type: 'webviewError', message: String(e.reason) }));
  const init = /** @type {{owner:string, repo:string, version:string, pins?:number[]}} */ (window.__INIT__);
  const FILTERS_VERSION = 4; // bump when defaults change
  const saved = vscode.getState() || {};
  const filters = Object.assign(
    {
      showClosed: true,
      prs: 'open', // 'all' | 'open' (only PRs linked to an open issue) | 'none'
      showIsolated: false,
      label: '',
      layout: 'breadthfirst',
      isolate: true,
      quiet: false, // hide titles until hovered
      follow: true, // focus the active coding-agent session's epic when it changes
      dock: 'auto', // where the details pane sits: 'auto' (by the panel's shape), 'right' or 'bottom'
      depth: 1,
      edges: { subissue: true, blocks: true, closes: true, mentions: false },
    },
    // Saved toggles from an older version are dropped so changed defaults take effect.
    saved.filtersVersion === FILTERS_VERSION ? saved.filters || {} : {},
  );
  const persist = () => vscode.setState({ owner: init.owner, repo: init.repo, filters, filtersVersion: FILTERS_VERSION });

  /** Pinned items (ids), saved per repository by the extension. */
  const pins = new Set((init.pins || []).map(String));
  /** The Pinned view (vs All): pinned items and what they link to. The default whenever something is pinned. */
  let pinnedView = pins.size > 0;

  /**
   * Coding-agent sessions working on this repo, from the extension: what each names and where to focus.
   * @type {{id:string, label:string, active:boolean, focus:string|null, items:string[]}[]}
   */
  let sessions = [];
  /** Item id -> labels of the sessions working on it. */
  let sessionsOn = new Map();
  /** The session + item last followed, so the graph moves only when the active session's epic changes. */
  let lastFollowed = null;

  /** @type {any} */ let data = null;
  /** @type {Map<string, any>} */ let byId = new Map();
  let searchTerm = '';
  let selectedId = null;
  /**
   * Focus mode: when a node is selected (and "Focus" is on) only it and its neighbourhood are shown,
   * laid out around it. `savedPos`/`pan`/`zoom` remember the full graph so it can be restored exactly.
   * `shown` is what the full graph was showing, so an update knows which saved positions are meaningful.
   * @type {null | {savedPos: Map<string, {x:number,y:number}>, shown: Set<string>, pan: any, zoom: number, stale: boolean}}
   */
  let focus = null;

  const $ = id => /** @type {HTMLInputElement} */ (document.getElementById(id));

  // ------------------------------------------------------------------ theme
  const css = getComputedStyle(document.body);
  const v = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  const theme = {
    fg: v('--vscode-editor-foreground', '#cccccc'),
    bg: v('--vscode-editor-background', '#1e1e1e'),
    muted: v('--vscode-descriptionForeground', '#9d9d9d'),
    focus: v('--vscode-focusBorder', '#007fd4'),
  };
  const STATE_COLOR = {
    open: '#2da44e',
    draft: '#8b949e',
    completed: '#8250df',
    closed: '#8250df',
    merged: '#8250df',
    not_planned: '#6e7781',
  };
  const PR_CLOSED_COLOR = '#cf222e';
  const EDGE_COLOR = { subissue: '#4493f8', blocks: '#e5534b', closes: '#a371f7', mentions: theme.muted };

  // White glyphs drawn inside nodes: issue = ring with a dot, PR = branch-and-merge mark.
  const svgUri = body =>
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 16 16" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round">${body}</svg>`);
  const ICON = {
    issue: svgUri('<circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="1.4" fill="#fff" stroke="none"/>'),
    pr: svgUri(
      '<circle cx="4" cy="3.5" r="1.6"/><circle cx="4" cy="12.5" r="1.6"/><circle cx="12" cy="12.5" r="1.6"/>' +
        '<path d="M4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.5M9 3l-1.5 1.5L9 6"/>',
    ),
  };
  const nodeColor = n => (n.kind === 'pr' && n.state === 'closed' ? PR_CLOSED_COLOR : STATE_COLOR[n.state] || '#888');
  const isDone = n => n.state !== 'open' && n.state !== 'draft';
  const labelOf = n => `${sessionsOn.has(n.id) ? '🤖 ' : ''}${pins.has(n.id) ? '📌 ' : ''}${n.kind === 'pr' ? 'PR ' : ''}#${n.number} ${n.title}`;

  // ------------------------------------------------------------------ cytoscape
  const cy = cytoscape({
    container: document.getElementById('cy'),
    wheelSensitivity: 0.25,
    minZoom: 0.05,
    maxZoom: 4,
    style: [
      {
        selector: 'node',
        style: {
          'background-color': 'data(color)',
          'background-image': 'data(icon)',
          'background-width': '62%',
          'background-height': '62%',
          'background-image-containment': 'over',
          shape: 'data(shape)',
          width: 'data(size)',
          height: 'data(size)',
          label: 'data(label)',
          color: theme.fg,
          'font-size': 11,
          // Cytoscape rejects quoted family names, which VS Code's font list uses on Windows and Linux ("Segoe UI").
          'font-family': v('--vscode-font-family', 'sans-serif').replace(/["']/g, ''),
          'text-valign': 'bottom',
          'text-margin-y': 4,
          'text-wrap': 'ellipsis',
          'text-max-width': '160px',
          'min-zoomed-font-size': 7,
          'text-events': 'yes', // clicking the title under a node selects it
          'text-outline-color': theme.bg,
          'text-outline-width': 2,
          'border-width': 0,
          'border-color': theme.focus,
        },
      },
      { selector: 'node.noicon', style: { 'background-image': 'none' } },
      { selector: 'node.done', style: { 'background-opacity': 0.65 } },
      { selector: 'node:selected', style: { 'border-width': 3, 'border-color': theme.focus } },
      { selector: 'node.match', style: { 'border-width': 3, 'border-color': '#d29922' } },
      // Quiet mode: titles hidden, except on the item under the pointer, the selected one and the focused one.
      { selector: 'node.quiet', style: { 'text-opacity': 0 } },
      { selector: 'node.quiet.hover, node.quiet:selected, node.quiet.root', style: { 'text-opacity': 1, 'z-index': 10 } },
      { selector: 'node.pinned', style: { 'underlay-color': '#d29922', 'underlay-opacity': 0.45, 'underlay-padding': 7, 'underlay-shape': 'ellipse' } },
      {
        selector: 'edge',
        style: {
          width: 1.5,
          'curve-style': 'bezier',
          'line-color': 'data(color)',
          'target-arrow-color': 'data(color)',
          'target-arrow-shape': 'triangle',
          'arrow-scale': 0.9,
          opacity: 0.85,
        },
      },
      { selector: 'edge[type = "subissue"]', style: { width: 2.5 } },
      { selector: 'edge[type = "blocks"]', style: { width: 2.5, 'target-arrow-shape': 'tee', 'arrow-scale': 1.2 } },
      { selector: 'edge[type = "closes"]', style: { 'line-style': 'dashed', width: 2 } },
      { selector: 'edge[type = "mentions"]', style: { 'line-style': 'dotted', opacity: 0.6 } },
      { selector: '.hidden', style: { display: 'none' } },
      { selector: '.off', style: { display: 'none' } },
      { selector: 'node.root', style: { 'border-width': 4, 'border-color': theme.focus, 'font-weight': 'bold' } },
      { selector: '.faded', style: { opacity: 0.12 } },
      { selector: 'edge.bent', style: { 'curve-style': 'unbundled-bezier', 'control-point-distances': 'data(bend)', 'control-point-weights': 0.5 } },
      { selector: 'node.context', style: { opacity: 0.45 } },
    ],
  });

  // Icons are only legible above ~16px on screen; below that they render as stray specks.
  let iconFrame = 0;
  function updateIcons() {
    cancelAnimationFrame(iconFrame);
    iconFrame = requestAnimationFrame(() => {
      const z = cy.zoom();
      cy.batch(() => cy.nodes().forEach(n => n.toggleClass('noicon', n.data('size') * z < 16)));
    });
  }
  cy.on('zoom', updateIcons);

  // ------------------------------------------------------------------ build / filter
  /**
   * `incremental`: the data is an update of what's shown. Items keep their places, items that newly
   * appear are put next to something they link to, and the view (including a focused one) stays put.
   */
  function render(newData, { keepPositions, incremental = false }) {
    const wasFocused = !!focus;
    const oldView = focus ? { pan: focus.pan, zoom: focus.zoom } : null;
    let oldPos = new Map();
    let shown = new Set();
    /** Where the focused view has its items now, so an update animates from there rather than from the full graph. */
    const focusPos = new Map();
    if (focus) {
      oldPos = new Map(focus.savedPos); // positions of the full graph, not the focused sub-layout
      shown = focus.shown;
      cy.nodes().not('.off').forEach(n => focusPos.set(n.id(), { ...n.position() }));
    } else if (keepPositions) {
      cy.nodes().forEach(n => oldPos.set(n.id(), { ...n.position() }));
      shown = new Set(visible().nodes().map(n => n.id()));
    }
    if (currentLayout) currentLayout.stop();
    focus = null;

    data = newData;
    byId = new Map(data.nodes.map(n => [n.id, n]));
    const degree = new Map();
    for (const e of data.edges) {
      degree.set(e.source, (degree.get(e.source) || 0) + 1);
      degree.set(e.target, (degree.get(e.target) || 0) + 1);
    }
    if (incremental) placeNewNodes(oldPos, shown);

    cy.batch(() => {
      cy.elements().remove();
      cy.add(
        data.nodes.map(n => ({
          group: 'nodes',
          data: {
            id: n.id,
            label: labelOf(n),
            color: nodeColor(n),
            shape: n.kind === 'pr' ? 'diamond' : 'ellipse',
            icon: ICON[n.kind],
            // Diamonds look smaller than circles of the same box size, so scale them up a little.
            size: (18 + Math.min(26, Math.sqrt(degree.get(n.id) || 0) * 6)) * (n.kind === 'pr' ? 1.3 : 1),
          },
          classes: [isDone(n) ? 'done' : '', pins.has(n.id) ? 'pinned' : '', filters.quiet ? 'quiet' : ''].join(' '),
          position: oldPos.get(n.id),
        })),
      );
      cy.add(data.edges.map(e => ({ group: 'edges', data: { ...e, color: EDGE_COLOR[e.type] } })));
    });

    populateLabels();
    updateIcons();
    const allKnown = incremental || (keepPositions && data.nodes.every(n => oldPos.has(n.id)));
    if (selectedId && !byId.has(selectedId)) selectedId = null;
    if (wasFocused && selectedId && filters.isolate) {
      applyFilters({ relayout: false });
      enterFocus(selectedId, { startPos: focusPos, keepView: incremental });
      focus.stale = !allKnown;
      focus.pan = oldView.pan;
      focus.zoom = oldView.zoom;
    } else {
      applyFilters({ relayout: !allKnown });
    }
    if (selectedId) {
      cy.getElementById(selectedId).select();
      showDetails(selectedId);
    } else hideDetails();
  }

  /**
   * Give items that weren't on screen before an update a spot beside something they link to, so an update
   * doesn't re-lay out (and scramble) the whole graph. Positions of items that were hidden mean nothing, so
   * those are placed afresh too. Anything with nothing to sit beside goes in a row under the graph.
   */
  function placeNewNodes(pos, shown) {
    for (const id of [...pos.keys()]) if (!shown.has(id)) pos.delete(id);
    const fresh = data.nodes.filter(n => !pos.has(n.id));
    if (!fresh.length || !pos.size) return;
    const stacked = new Map();
    // Two passes, so an item can sit beside another new item placed in the first.
    for (let pass = 0; pass < 2; pass++) {
      for (const n of fresh) {
        if (pos.has(n.id)) continue;
        const e = data.edges.find(e => (e.source === n.id && pos.has(e.target)) || (e.target === n.id && pos.has(e.source)));
        if (!e) continue;
        const anchor = e.source === n.id ? e.target : e.source;
        const k = (stacked.get(anchor) || 0) + 1;
        stacked.set(anchor, k);
        const a = pos.get(anchor);
        // PRs and items the anchor points at go to its right (further down the hierarchy), others to its left.
        const right = n.kind === 'pr' || e.source === anchor;
        const p = { x: a.x + (right ? 1 : -1) * HIER_COL, y: a.y + (k - 1) * HIER_ROW };
        // Step down past anything already there.
        const taken = () => [...pos.values()].some(q => Math.abs(q.x - p.x) < HIER_COL / 2 && Math.abs(q.y - p.y) < HIER_ROW * 0.8);
        while (taken()) p.y += HIER_ROW / 2;
        pos.set(n.id, p);
      }
    }
    const all = [...pos.values()];
    let x = Math.min(...all.map(p => p.x));
    const y = Math.max(...all.map(p => p.y)) + 2 * HIER_ROW;
    for (const n of fresh) {
      if (pos.has(n.id)) continue;
      pos.set(n.id, { x, y });
      x += HIER_COL * 0.8;
    }
  }

  function applyFilters({ relayout }) {
    if (!data) return;
    refreshPrFilter();
    if (focus && selectedId) {
      // Re-derive the focused view under the new filters; the full graph is re-laid out on exit.
      if (relayout) focus.stale = true;
      enterFocus(selectedId);
      return;
    }
    const labelMatch = n => !filters.label || n.labels.some(l => l.name === filters.label);

    cy.batch(() => {
      cy.elements().removeClass('hidden context');
      // 1. Node-level filters.
      const base = cy.nodes().filter(el => {
        const n = byId.get(el.id());
        return passesBase(n);
      });
      cy.nodes().not(base).addClass('hidden');
      // 2. Edge-type filters.
      cy.edges().forEach(e => {
        if (!filters.edges[e.data('type')] || e.source().hasClass('hidden') || e.target().hasClass('hidden')) e.addClass('hidden');
      });
      // 2b. Pinned view: pinned items plus whatever they link to directly.
      if (pinnedView && pins.size) {
        const pinned = cy.nodes().filter(el => pins.has(el.id()));
        const keep = pinned.union(pinned.connectedEdges().not('.hidden').connectedNodes());
        cy.nodes().not(keep).addClass('hidden');
        cy.edges().filter(e => e.source().hasClass('hidden') || e.target().hasClass('hidden')).addClass('hidden');
      }
      // 3. Label filter: matching nodes plus their direct neighbours (dimmed) for context.
      if (filters.label) {
        const matching = base.filter(el => labelMatch(byId.get(el.id())));
        const visibleEdges = matching.connectedEdges().not('.hidden');
        const keep = matching.union(visibleEdges.connectedNodes());
        cy.nodes().not(keep).addClass('hidden');
        keep.not(matching).addClass('context');
        cy.edges().not(visibleEdges).addClass('hidden');
      }
      // 4. Unlinked nodes.
      if (!filters.showIsolated) {
        cy.nodes().not('.hidden').forEach(n => {
          if (!pins.has(n.id()) && n.connectedEdges().not('.hidden').length === 0) n.addClass('hidden');
        });
      }
    });

    updateEmphasis();
    updateCounts();
    if (relayout) runLayout();
  }

  function visible() {
    return cy.elements().not('.hidden, .off');
  }

  /** Does this item pass the closed/PR toggles? (Label + unlinked filters don't apply inside focus mode.) */
  function passesBase(n) {
    if (pins.has(n.id)) return true; // pinned items always show
    return (filters.showClosed || !isDone(n)) && prAllowed(n);
  }

  /** PRs linked to an open issue by a link type that's switched on. Refreshed by refreshPrFilter(). */
  let prsOnOpenIssues = new Set();
  function refreshPrFilter() {
    prsOnOpenIssues = new Set();
    for (const e of data.edges) {
      if (!filters.edges[e.type]) continue;
      const a = byId.get(e.source);
      const b = byId.get(e.target);
      if (a.kind === 'pr' && b.kind === 'issue' && b.state === 'open') prsOnOpenIssues.add(a.id);
      if (b.kind === 'pr' && a.kind === 'issue' && a.state === 'open') prsOnOpenIssues.add(b.id);
    }
  }

  function prAllowed(n) {
    if (n.kind !== 'pr' || filters.prs === 'all') return true;
    return filters.prs === 'open' && prsOnOpenIssues.has(n.id);
  }

  let currentLayout = null;
  function runLayout() {
    if (focus) {
      focus.stale = true; // applied when the full graph comes back
      return;
    }
    if (currentLayout) currentLayout.stop();
    const eles = visible();
    if (eles.nodes().length === 0) return;
    const big = eles.nodes().length > 250;
    if (filters.layout === 'breadthfirst') {
      const pos = hierarchyPositions(eles);
      currentLayout = eles.layout({ name: 'preset', positions: n => pos.get(n.id()), animate: !big, animationDuration: 400, fit: true, padding: 30 });
      currentLayout.run();
      return;
    }
    const opts = {
      cose: {
        name: 'cose',
        animate: !big,
        animationDuration: 400,
        nodeRepulsion: () => 9000,
        idealEdgeLength: () => 70,
        nodeOverlap: 12,
        gravity: 0.6,
        numIter: big ? 600 : 1200,
        componentSpacing: 60,
        randomize: true,
        padding: 30,
      },
      concentric: {
        name: 'concentric',
        concentric: n => n.degree(false),
        levelWidth: () => 2,
        animate: !big,
        padding: 30,
      },
      grid: { name: 'grid', animate: !big, padding: 30, avoidOverlap: true },
    }[filters.layout];
    currentLayout = eles.layout(opts);
    currentLayout.run();
  }

  const HIER_COL = 280;
  const HIER_ROW = 56;

  /**
   * Hierarchy layout: a left-to-right tree in which pull requests always sit below issues.
   * Issues form the tree, grown from the top-level parents/blockers (see hierarchyRoots). Each PR then
   * sits one level below the deepest issue it links to, so no issue ever hangs off a PR; issues joined
   * only through a PR start trees of their own. PRs linked to no issue form their own small trees.
   * @returns {Map<string, {x:number, y:number}>}
   */
  function hierarchyPositions(eles) {
    const isPr = id => byId.get(id).kind === 'pr';
    const nodes = eles.nodes();
    const edges = eles.edges();
    const depth = new Map();
    const parent = new Map();
    const rel = new Map(); // relation to the parent, for ordering siblings
    const links = (n, within) =>
      n.connectedEdges().intersection(within).map(e => ({ other: (e.source().same(n) ? e.target() : e.source()).id(), type: e.data('type') }));
    /** Breadth-first from `roots` over `within`, giving each newly reached node a depth and a parent. */
    const grow = (roots, within) => {
      const queue = roots.map(r => r.id());
      queue.forEach(id => depth.set(id, 0));
      for (let i = 0; i < queue.length; i++) {
        const id = queue[i];
        for (const { other, type } of links(cy.getElementById(id), within)) {
          if (depth.has(other)) continue;
          depth.set(other, depth.get(id) + 1);
          parent.set(other, id);
          rel.set(other, type);
          queue.push(other);
        }
      }
    };

    // 1. Issues.
    const issueEdges = edges.filter(e => !isPr(e.source().id()) && !isPr(e.target().id()));
    grow(hierarchyRoots(nodes.filter(n => !isPr(n.id())).union(issueEdges)).toArray(), issueEdges);

    // 2. PRs, one level below the deepest placed item they link to. The first round can only anchor on
    //    issues; later rounds pick up PRs linked only to PRs placed before them.
    let pending = nodes.filter(n => isPr(n.id())).toArray();
    for (let placed = true; placed && pending.length; ) {
      const round = new Map();
      pending = pending.filter(pr => {
        let best = null;
        for (const { other, type } of links(pr, edges)) {
          const d = depth.get(other);
          if (d === undefined) continue;
          if (!best || d > best.d || (d === best.d && byId.get(other).number < byId.get(best.id).number)) best = { d, id: other, type };
        }
        if (best) round.set(pr.id(), best);
        return !best;
      });
      for (const [id, b] of round) {
        depth.set(id, b.d + 1);
        parent.set(id, b.id);
        rel.set(id, b.type);
      }
      placed = round.size > 0;
    }

    // 3. PRs that reach no issue: each group grows from its best-connected PR.
    if (pending.length) {
      const rest = cy.collection(pending);
      const restEdges = edges.filter(e => rest.has(e.source()) && rest.has(e.target()));
      const roots = rest.union(restEdges).components().map(c => c.nodes().max(n => n.connectedEdges().intersection(restEdges).length).ele);
      grow(roots, restEdges);
    }

    // Tidy tree: leaves take successive rows, a parent sits level with the middle of its children.
    const children = new Map();
    for (const [id, p] of parent) (children.get(p) || children.set(p, []).get(p)).push(id);
    const bySibling = (a, b) =>
      Number(isPr(a)) - Number(isPr(b)) || IN_ORDER[rel.get(a)] - IN_ORDER[rel.get(b)] || byId.get(a).number - byId.get(b).number;
    const size = new Map();
    const sizeOf = id => {
      if (!size.has(id)) size.set(id, (children.get(id) || []).reduce((s, c) => s + sizeOf(c), 1));
      return size.get(id);
    };
    const pos = new Map();
    let y = 0;
    const place = id => {
      const kids = (children.get(id) || []).sort(bySibling);
      const x = depth.get(id) * HIER_COL;
      if (!kids.length) {
        pos.set(id, { x, y });
        y += HIER_ROW;
        return;
      }
      kids.forEach(place);
      pos.set(id, { x, y: (pos.get(kids[0]).y + pos.get(kids[kids.length - 1]).y) / 2 });
    };
    const byNumber = (a, b) => byId.get(a).number - byId.get(b).number;
    const linked = (id, placed) => links(cy.getElementById(id), edges).some(l => placed.has(l.other));

    // Each connected group is laid out as one block, so links never cross between blocks and every PR
    // stays right of the issues it links to.
    const blocks = eles
      .components()
      .map(c => c.nodes().map(n => n.id()))
      .sort((a, b) => b.length - a.length || Math.min(...a.map(Number)) - Math.min(...b.map(Number)));
    for (const ids of blocks) {
      y = 0;
      const roots = ids.filter(id => !parent.has(id));
      // An issue whose only links are to PRs is a root with no children; it goes right after the tree holding those PRs.
      const childless = roots.filter(id => !children.has(id)).sort(byNumber);
      for (const id of roots.filter(id => children.has(id)).sort((a, b) => sizeOf(b) - sizeOf(a) || byNumber(a, b))) {
        place(id);
        for (const a of childless) if (!pos.has(a) && linked(a, pos)) place(a);
        y += HIER_ROW * 0.6; // gap between trees in a block
      }
      for (const a of childless) if (!pos.has(a)) place(a);
    }

    // Pack the blocks into columns, biggest first, so the whole graph roughly matches the panel's shape
    // instead of making one long strip.
    const dims = blocks.map(ids => {
      const ps = ids.map(id => pos.get(id));
      const x0 = Math.min(...ps.map(p => p.x));
      const y0 = Math.min(...ps.map(p => p.y));
      const w = Math.max(...ps.map(p => p.x)) - x0 + HIER_COL * 0.9;
      const h = Math.max(...ps.map(p => p.y)) - y0 + HIER_ROW * 1.6;
      return { ids, x0, y0, w, h };
    });
    const aspect = Math.min(4, Math.max(0.5, cy.width() / Math.max(1, cy.height())));
    const area = dims.reduce((s, d) => s + d.w * d.h, 0);
    const colHeight = Math.max(Math.max(0, ...dims.map(d => d.h)), Math.sqrt(area / aspect));
    let colX = 0;
    let colY = 0;
    let colW = 0;
    for (const d of dims) {
      if (colY > 0 && colY + d.h > colHeight) {
        colX += colW;
        colY = 0;
        colW = 0;
      }
      for (const id of d.ids) {
        const p = pos.get(id);
        pos.set(id, { x: p.x - d.x0 + colX, y: p.y - d.y0 + colY });
      }
      colY += d.h;
      colW = Math.max(colW, d.w);
    }
    return pos;
  }

  /** One or more roots per connected component: top-level parents/blockers, else the best-connected issue. */
  function hierarchyRoots(eles) {
    const structural = e => e.data('type') === 'subissue' || e.data('type') === 'blocks';
    let roots = cy.collection();
    eles.components().forEach(comp => {
      const edges = comp.edges();
      const nodes = comp.nodes();
      let r = nodes.filter(
        n =>
          byId.get(n.id()).kind === 'issue' &&
          edges.filter(e => structural(e) && e.target().same(n)).length === 0 &&
          edges.filter(e => structural(e) && e.source().same(n)).length > 0,
      );
      if (r.empty()) {
        const issues = nodes.filter(n => byId.get(n.id()).kind === 'issue');
        const pool = issues.empty() ? nodes : issues;
        r = pool.max(n => n.connectedEdges().intersection(edges).length).ele;
      }
      roots = roots.union(r);
    });
    return roots;
  }

  function searchMatches() {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return cy.collection();
    return visible()
      .nodes()
      .filter(el => {
        const n = byId.get(el.id());
        if (/^#?\d+$/.test(q)) return String(n.number) === q.replace('#', '');
        if (q.startsWith('@')) {
          const u = q.slice(1);
          return (n.author || '').toLowerCase().includes(u) || n.assignees.some(a => a.toLowerCase().includes(u));
        }
        return n.title.toLowerCase().includes(q) || n.labels.some(l => l.name.toLowerCase().includes(q));
      });
  }

  /**
   * Single place that decides what is dimmed. Precedence: search > selection (when not in focus
   * mode, where everything shown is already relevant) > nothing. Hover is handled on top of this.
   */
  function updateEmphasis() {
    cy.elements().removeClass('faded match');
    const matches = searchMatches();
    if (matches.length) {
      visible().not(matches).not(matches.connectedEdges()).addClass('faded');
      matches.addClass('match');
    } else if (selectedId && !focus) {
      const el = cy.getElementById(selectedId);
      visible().not(el.closedNeighborhood()).addClass('faded');
    }
    return matches;
  }

  /** Run one viewport animation at a time; overlapping ones fight each other (and can wedge the renderer). */
  function animateView(opts, duration = 300) {
    cy.stop(true, false);
    cy.animate(opts, { duration });
  }

  // ------------------------------------------------------------------ selection + focus mode
  /**
   * Focused-view spacing. Levels (hops from the selected item) run left to right in a wide panel and
   * top to bottom in a tall one; `gap` is between levels, `sub` between the rows a long level wraps
   * into, and `step` between neighbouring items within a level.
   */
  const FOCUS_SPACING = {
    across: { gap: 340, sub: 250, step: 58 },
    down: { gap: 130, sub: 72, step: 190 },
  };
  /** Room around each item for its title, which sits under it and is cut at 160px. */
  const ITEM_BOX = { left: 85, right: 85, top: 24, bottom: 36 };
  const FIT_PAD = 24;
  const IN_ORDER = { subissue: 0, blocks: 1, closes: 2, mentions: 3 };

  /**
   * Positions for the focused view with levels laid out `down` or across, each level wrapping after
   * `wrap` items. Items are ordered within a level by where their parent sits, then by how they're
   * linked, then by number.
   */
  function focusPositions(id, col, parentOf, relOf, down, wrap) {
    const sp = down ? FOCUS_SPACING.down : FOCUS_SPACING.across;
    const at = new Map([[id, { a: 0, b: 0 }]]); // a: along the levels, b: across them
    const levels = new Map();
    for (const [nid, c] of col) if (c !== 0) (levels.get(c) || levels.set(c, []).get(c)).push(nid);
    const keys = [...levels.keys()].sort((x, y) => Math.abs(x) - Math.abs(y));
    const edge = { '-1': 0, '1': 0 }; // how far out each side currently extends
    /** How far down its run each item sits, for bending the edge to it (see enterFocus). */
    const bend = new Map();
    for (const c of keys) {
      const ids = levels.get(c).sort(
        (x, y) =>
          at.get(parentOf.get(x)).b - at.get(parentOf.get(y)).b ||
          IN_ORDER[relOf.get(x)] - IN_ORDER[relOf.get(y)] ||
          byId.get(x).number - byId.get(y).number,
      );
      const side = Math.sign(c);
      // A level longer than `wrap` folds into several rows. Consecutive items (siblings, since they're
      // ordered by parent) fill a short run along the level before moving across, so each parent's
      // items stay together instead of spreading over every row.
      const rows = Math.ceil(ids.length / wrap);
      const across = Math.ceil(ids.length / rows);
      const start = edge[side] + sp.gap;
      ids.forEach((nid, i) => {
        const k = Math.floor(i / rows);
        const r = i % rows;
        at.set(nid, { a: side * (start + r * sp.sub), b: (k - (across - 1) / 2) * sp.step });
        if (r > 0) bend.set(nid, r);
      });
      edge[side] = start + (rows - 1) * sp.sub;
    }
    const pos = new Map();
    for (const [nid, p] of at) pos.set(nid, down ? { x: p.b, y: p.a } : { x: p.a, y: p.b });
    return { pos, bend };
  }

  /** The zoom and pan that fit `pos` (titles included) in the graph area below the focus bar. */
  function fitView(pos) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of pos.values()) {
      x0 = Math.min(x0, p.x - ITEM_BOX.left);
      x1 = Math.max(x1, p.x + ITEM_BOX.right);
      y0 = Math.min(y0, p.y - ITEM_BOX.top);
      y1 = Math.max(y1, p.y + ITEM_BOX.bottom);
    }
    const top = focusBar.offsetHeight ? focusBar.offsetHeight + 16 : 48; // the focus bar floats over the top
    const w = Math.max(1, cy.width() - 2 * FIT_PAD);
    const h = Math.max(1, cy.height() - top - FIT_PAD);
    // Capped, so an item with one or two links isn't blown up.
    const zoom = Math.max(0.15, Math.min(1.3, w / (x1 - x0), h / (y1 - y0)));
    const pan = { x: FIT_PAD + w / 2 - ((x0 + x1) / 2) * zoom, y: top + h / 2 - ((y0 + y1) / 2) * zoom };
    return { zoom, pan };
  }

  /**
   * Try levels across and down, wrapping long levels at different lengths, and keep whichever lets the
   * items be drawn biggest. Ties go to the direction that matches the panel's shape, then to fewer wraps.
   */
  function bestFocusLayout(id, col, parentOf, relOf) {
    const counts = new Map();
    for (const c of col.values()) counts.set(c, (counts.get(c) || 0) + 1);
    const most = Math.max(1, ...[...counts].filter(([c]) => c !== 0).map(([, n]) => n));
    const tall = cy.height() > cy.width();
    let best = null;
    for (const down of tall ? [true, false] : [false, true]) {
      for (let wrap = most; wrap >= 1; wrap--) {
        // Wrapping only helps until each level is a single row/column again.
        if (wrap < most && Math.ceil(most / wrap) === Math.ceil(most / (wrap + 1))) continue;
        const { pos, bend } = focusPositions(id, col, parentOf, relOf, down, wrap);
        const view = fitView(pos);
        if (!best || view.zoom > best.zoom + 0.01) best = { pos, bend, ...view };
      }
    }
    return best;
  }

  /**
   * Show only `id` and everything within `filters.depth` hops of it, laid out in levels (see bestFocusLayout):
   * things pointing at it (parent, blocked by, closed by, mentioned by) before it (left, or above),
   * things it points at (sub-issues, blocks, closes, mentions) after it (right, or below).
   * `startPos`: where to animate items from (an update re-entering focus passes the focused positions).
   * `keepView`: leave pan and zoom as they are instead of centring on the item.
   */
  function enterFocus(id, { startPos = null, keepView = false } = {}) {
    const root = cy.getElementById(id);
    if (!root.length) return;
    if (currentLayout) currentLayout.stop();
    cy.stop(true, false);
    refreshPrFilter();
    if (!focus) {
      const savedPos = new Map();
      cy.nodes().forEach(n => savedPos.set(n.id(), { ...n.position() }));
      const shown = new Set(visible().nodes().map(n => n.id()));
      focus = { savedPos, shown, pan: { ...cy.pan() }, zoom: cy.zoom(), stale: false };
    }
    if (startPos) {
      cy.batch(() =>
        cy.nodes().forEach(n => {
          const p = startPos.get(n.id());
          if (p) n.position(p);
        }),
      );
    }

    // BFS outward, assigning each node a column.
    const col = new Map([[id, 0]]);
    const parentOf = new Map();
    const relOf = new Map();
    let frontier = [root];
    for (let d = 0; d < filters.depth; d++) {
      const next = [];
      for (const node of frontier) {
        const c = col.get(node.id());
        node.connectedEdges().forEach(e => {
          if (!filters.edges[e.data('type')]) return;
          const incoming = e.target().same(node);
          const other = incoming ? e.source() : e.target();
          if (col.has(other.id()) || !passesBase(byId.get(other.id()))) return;
          col.set(other.id(), c === 0 ? c + (incoming ? -1 : 1) : c + Math.sign(c));
          parentOf.set(other.id(), node.id());
          relOf.set(other.id(), e.data('type'));
          next.push(other);
        });
      }
      frontier = next;
    }

    const { pos, bend, zoom, pan } = bestFocusLayout(id, col, parentOf, relOf);

    const keepNodes = cy.nodes().filter(n => col.has(n.id()));
    const keepEdges = keepNodes.edgesWith(keepNodes).filter(e => filters.edges[e.data('type')]);
    cy.batch(() => {
      cy.elements().addClass('off').removeClass('root context faded match bent');
      keepNodes.union(keepEdges).removeClass('off hidden');
      root.addClass('root');
      // Items further down a wrapped run sit in line with the ones above them, so a straight edge from
      // their parent would run through those and read as a chain. Bow it out, more for each step down.
      keepEdges.forEach(e => {
        const child = parentOf.get(e.target().id()) === e.source().id() ? e.target().id() : parentOf.get(e.source().id()) === e.target().id() ? e.source().id() : null;
        const r = child && bend.get(child);
        if (r) e.addClass('bent').data('bend', 30 * r);
      });
    });

    currentLayout = keepNodes.layout({
      name: 'preset',
      positions: n => pos.get(n.id()),
      animate: true,
      animationDuration: 350,
      fit: false,
      ...(keepView ? {} : { zoom, pan }),
    });
    currentLayout.run();

    const b = byId.get(id);
    focusBar.querySelector('.what').textContent = `Focused on #${b.number} · ${keepNodes.length - 1} linked item${keepNodes.length === 2 ? '' : 's'}${filters.depth > 1 ? ` within ${filters.depth} hops` : ''}`;
    focusBar.classList.remove('hidden');
    updateEmphasis();
    updateCounts();
  }

  function exitFocus(opts = {}) {
    if (!focus) return;
    if (currentLayout) currentLayout.stop();
    cy.stop(true, false);
    const f = focus;
    focus = null;
    focusBar.classList.add('hidden');
    cy.batch(() => {
      cy.elements().removeClass('off root bent');
      cy.nodes().forEach(n => {
        const p = f.savedPos.get(n.id());
        if (p) n.position(p);
      });
    });
    applyFilters({ relayout: f.stale });
    if (!f.stale) {
      cy.pan(f.pan);
      cy.zoom(f.zoom);
      cy.pan(f.pan);
      // Keep the previously selected node in view if there still is one.
      // (selectNode() does its own centring when it calls us.)
      if (selectedId && !opts.quiet) animateView({ center: { eles: cy.getElementById(selectedId) } });
    }
  }

  // ------------------------------------------------------------------ back
  /**
   * Views to go back to: what was selected, whether it was focused, and the full graph's pan and zoom.
   * Every change of selection records one; panning and zooming alone don't.
   * @type {{selectedId: string|null, focused: boolean, pan: any, zoom: number}[]}
   */
  const history = [];
  const MAX_HISTORY = 50;

  function remember() {
    history.push({
      selectedId,
      focused: !!focus,
      pan: { ...(focus ? focus.pan : cy.pan()) },
      zoom: focus ? focus.zoom : cy.zoom(),
    });
    if (history.length > MAX_HISTORY) history.shift();
    updateBack();
  }

  function goBack() {
    let s;
    do s = history.pop();
    while (s && s.selectedId && !byId.has(s.selectedId)); // skip items an update removed
    updateBack();
    if (!s) return;
    if (s.selectedId) selectNode(s.selectedId, { record: false, view: s.focused ? null : s });
    else {
      clearSelection({ record: false });
      animateView({ pan: s.pan, zoom: s.zoom });
    }
  }

  function updateBack() {
    $('back').disabled = history.length === 0;
  }

  /**
   * `record: false` when going back, so it doesn't add to the history.
   * `view`: pan and zoom to restore instead of centring on the item (unfocused views only).
   */
  function selectNode(id, { record = true, view = null } = {}) {
    const el = cy.getElementById(id);
    if (!el.length) return;
    if (record && id !== selectedId) remember();
    selectedId = id;
    tooltip.classList.add('hidden'); // the node is about to move out from under the pointer
    cy.nodes().unselect();
    el.select();
    showDetails(id);
    // Items hidden by the filters have no position in the full layout, so they're always shown in
    // the focused view (which lays them out) rather than revealed at a meaningless spot.
    if (filters.isolate || el.hasClass('hidden')) {
      enterFocus(id);
      return;
    }
    if (focus) exitFocus({ quiet: true });
    updateEmphasis();
    if (view) {
      animateView({ zoom: view.zoom, pan: view.pan });
      return;
    }
    const zoom = Math.max(cy.zoom(), 1);
    const p = el.position();
    animateView({ zoom, pan: { x: cy.width() / 2 - p.x * zoom, y: cy.height() / 2 - p.y * zoom } });
  }

  function clearSelection({ record = true } = {}) {
    if (record && selectedId) remember();
    selectedId = null;
    cy.nodes().unselect();
    hideDetails();
    if (focus) exitFocus();
    else updateEmphasis();
  }

  /** "synced 14:05" in the footer, or "sync failed" (with the reason on hover) after a failed background poll. */
  let syncNote = { text: '', title: '' };
  const when = iso => {
    const d = new Date(iso);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString()} ${time}`;
  };

  function updateCounts() {
    const vn = visible().nodes().length;
    const ve = visible().edges().length;
    const counts = document.getElementById('counts');
    counts.textContent =
      (data ? `${vn} shown of ${data.nodes.length} items · ${ve} links · ` : '') +
      (pins.size ? `${pins.size} pinned · ` : '') +
      (followedLabel() ? `following ${followedLabel()} · ` : '') +
      (syncNote.text ? `${syncNote.text} · ` : '') +
      `v${init.version}`;
    counts.title = syncNote.title;
  }

  // ------------------------------------------------------------------ panes
  const main = /** @type {HTMLElement} */ (document.querySelector('main'));
  /** Dock the details pane at the bottom of a tall panel and on the right of a wide one, unless the person chose. */
  function applyDock() {
    const bottom = filters.dock === 'bottom' || (filters.dock === 'auto' && main.clientHeight > main.clientWidth);
    if (bottom === main.classList.contains('stacked')) return false;
    main.classList.toggle('stacked', bottom);
    return true;
  }
  /** After the panes change size: let the graph take its new size, and refit a focused view to it. */
  function relayoutPanes() {
    applyDock();
    if (selectedId) showDetails(selectedId); // redraws the dock button for the new side
    cy.resize();
    if (focus && selectedId) enterFocus(selectedId);
  }
  let resizeTimer;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(relayoutPanes, 120);
  }).observe(main);
  applyDock();

  // ------------------------------------------------------------------ details panel
  const details = document.getElementById('details');
  const focusBar = document.getElementById('focusBar');
  const esc = s =>
    String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function relationGroups(id) {
    const out = {};
    const push = (k, otherId) => (out[k] = out[k] || []).push(otherId);
    for (const e of data.edges) {
      if (e.source === id) {
        push({ subissue: 'Sub-issues', blocks: 'Blocks', closes: 'Closes', mentions: 'Mentions' }[e.type], e.target);
      } else if (e.target === id) {
        push({ subissue: 'Parent', blocks: 'Blocked by', closes: 'Closed by', mentions: 'Mentioned by' }[e.type], e.source);
      }
    }
    return out;
  }

  function stateLabel(n) {
    if (n.kind === 'pr') return { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' }[n.state] || n.state;
    return { open: 'Open', completed: 'Closed', closed: 'Closed', not_planned: 'Not planned' }[n.state] || n.state;
  }

  function showDetails(id) {
    const n = byId.get(id);
    if (!n) return;
    selectedId = id;
    const groups = relationGroups(id);
    const order = ['Parent', 'Sub-issues', 'Blocked by', 'Blocks', 'Closed by', 'Closes', 'Mentioned by', 'Mentions'];
    const rel = order
      .filter(k => groups[k])
      .map(k => {
        const items = groups[k]
          .map(oid => byId.get(oid))
          .sort((a, b) => a.number - b.number)
          .map(
            o => `<li><a href="#" data-goto="${esc(o.id)}"><i class="dot ${esc(o.state)}${
              o.kind === 'pr' && o.state === 'closed' ? ' pr-closed' : ''
            }"></i>${o.kind === 'pr' ? '<span class="pr-tag">PR</span>' : ''}#${o.number}</a> ${esc(o.title)}</li>`,
          )
          .join('');
        return `<section><h4>${k} <span class="muted">${groups[k].length}</span></h4><ul class="rel">${items}</ul></section>`;
      })
      .join('');
    const labels = n.labels
      .map(l => `<span class="chip" style="--chip:${esc(l.color)}">${esc(l.name)}</span>`)
      .join('');

    const bottom = main.classList.contains('stacked');
    details.innerHTML = `
      <button class="close" title="Close" data-action="close">×</button>
      <button class="dock" title="Move these details to the ${bottom ? 'right' : 'bottom'}" data-action="dock">${bottom ? '⇥' : '⤓'}</button>
      <div class="head">
      <div class="kind">${n.kind === 'pr' ? 'Pull request' : 'Issue'} #${n.number}</div>
      <h3>${esc(n.title)}</h3>
      <div class="meta">
        <span class="badge" style="--badge:${nodeColor(n)}">${stateLabel(n)}</span>
        ${n.author ? `<span>by @${esc(n.author)}</span>` : ''}
      </div>
      ${labels ? `<div class="labels">${labels}</div>` : ''}
      <dl>
        ${n.assignees.length ? `<dt>Assignees</dt><dd>${n.assignees.map(a => '@' + esc(a)).join(', ')}</dd>` : ''}
        ${n.milestone ? `<dt>Milestone</dt><dd>${esc(n.milestone)}</dd>` : ''}
        ${sessionsOn.has(n.id) ? `<dt>Sessions</dt><dd>🤖 ${sessionsOn.get(n.id).map(esc).join(', ')}</dd>` : ''}
        <dt>Updated</dt><dd>${new Date(n.updatedAt).toLocaleString()}</dd>
        <dt>Comments</dt><dd>${n.comments}</dd>
      </dl>
      <div class="actions">
        <button data-action="open">Open on GitHub</button>
        <button class="secondary" data-action="copy">Copy link</button>
        <button class="secondary" data-action="pin" title="Pin or unpin (P)">${pins.has(n.id) ? 'Unpin' : '📌 Pin'}</button>
      </div>
      </div>
      <div class="rels">${rel || '<p class="muted">No linked issues or pull requests.</p>'}</div>
    `;
    details.classList.remove('hidden');
    cy.resize();
  }

  function hideDetails() {
    selectedId = null;
    details.classList.add('hidden');
    cy.resize();
  }

  details.addEventListener('click', ev => {
    const t = /** @type {HTMLElement} */ (ev.target).closest('[data-action],[data-goto]');
    if (!t || !selectedId) return;
    ev.preventDefault();
    const n = byId.get(selectedId);
    const action = t.getAttribute('data-action');
    if (action === 'close') clearSelection(); else if (action === 'open') vscode.postMessage({ type: 'openUrl', url: n.url });
    else if (action === 'copy') vscode.postMessage({ type: 'copy', text: n.url });
    else if (action === 'pin') togglePin(n.id);
    else if (action === 'dock') {
      filters.dock = main.classList.contains('stacked') ? 'right' : 'bottom';
      persist();
      relayoutPanes();
    }
    else if (t.hasAttribute('data-goto')) selectNode(t.getAttribute('data-goto'));
  });

  // ------------------------------------------------------------------ interactions
  const tooltip = document.createElement('div');
  tooltip.className = 'tooltip hidden';
  document.body.appendChild(tooltip);

  cy.on('tap', 'node', ev => {
    if (searchTerm) clearSearch();
    selectNode(ev.target.id());
  });
  // Zoomed out, nodes can be a few pixels wide; treat a near-miss as a click on the closest node
  // instead of "clicked empty space" (which would deselect).
  const HIT_SLOP = 16; // screen px beyond the node's edge
  function nodeNear(rp) {
    let best = null;
    let bestD = Infinity;
    visible().nodes().forEach(n => {
      const p = n.renderedPosition();
      const d = Math.hypot(p.x - rp.x, p.y - rp.y) - n.renderedOuterWidth() / 2;
      if (d < bestD) {
        bestD = d;
        best = n;
      }
    });
    return bestD <= HIT_SLOP ? best : null;
  }
  // Taps on empty space or on an edge (edges converge densely around busy nodes, so they
  // swallow clicks meant for the node) go to the nearest node if there is one close by.
  cy.on('tap', ev => {
    if (ev.target !== cy && !ev.target.isEdge()) return;
    const near = nodeNear(ev.renderedPosition);
    if (near) {
      if (searchTerm) clearSearch();
      // Defer: Cytoscape unselects everything after a background tap, which would undo this.
      setTimeout(() => selectNode(near.id()), 0);
    } else if (ev.target === cy) clearSelection();
  });
  cy.on('dbltap', 'node', ev => vscode.postMessage({ type: 'openUrl', url: byId.get(ev.target.id()).url }));
  cy.on('mouseover', 'node', ev => {
    const node = ev.target;
    const n = byId.get(node.id());
    tooltip.innerHTML = `<b>${n.kind === 'pr' ? 'PR ' : ''}#${n.number}</b> ${esc(n.title)}<br><span class="muted">${
      n.kind === 'pr' ? 'PR' : 'Issue'
    } · ${stateLabel(n)}${n.labels.length ? ' · ' + n.labels.map(l => esc(l.name)).join(', ') : ''}</span>`;
    tooltip.classList.remove('hidden');
    node.addClass('hover');
    // Hover preview only when nothing else is driving the emphasis.
    if (!searchTerm && !selectedId) visible().not(node.closedNeighborhood()).addClass('faded');
  });
  cy.on('mousemove', 'node', ev => {
    const e = ev.originalEvent;
    tooltip.style.left = `${e.clientX + 14}px`;
    tooltip.style.top = `${e.clientY + 14}px`;
  });
  cy.on('mouseout', 'node', ev => {
    tooltip.classList.add('hidden');
    ev.target.removeClass('hover');
    if (!searchTerm && !selectedId) cy.elements().removeClass('faded');
  });

  /** Quiet mode hides item titles; hovering an item shows its title. */
  function setQuiet(on) {
    filters.quiet = on;
    $('quiet').checked = on;
    persist();
    cy.batch(() => cy.nodes().toggleClass('quiet', on));
  }

  // ------------------------------------------------------------------ pins
  function togglePin(id) {
    if (pins.has(id)) pins.delete(id);
    else pins.add(id);
    vscode.postMessage({ type: 'pins', pins: [...pins].map(Number) });
    const el = cy.getElementById(id);
    el.data('label', labelOf(byId.get(id)));
    el.toggleClass('pinned', pins.has(id));
    if (!pins.size) pinnedView = false;
    syncPinnedToggle();
    if (selectedId === id) showDetails(id);
    // The pinned view's contents changed. (Focus mode re-lays it out when the full graph comes back.)
    if (pinnedView || !pins.size) applyFilters({ relayout: true });
    else updateCounts();
  }

  /** The Pinned | All switch: the current view is highlighted; Pinned is off until something is pinned. */
  function syncPinnedToggle() {
    $('viewPinned').classList.toggle('active', pinnedView);
    $('viewAll').classList.toggle('active', !pinnedView);
    $('viewPinned').setAttribute('aria-pressed', String(pinnedView));
    $('viewAll').setAttribute('aria-pressed', String(!pinnedView));
    $('viewPinned').disabled = pins.size === 0;
    $('viewPinned').title = pins.size
      ? `Your ${pins.size} pinned item${pins.size === 1 ? '' : 's'} and what they link to`
      : 'Pin items (from the details panel, or press P) to show just them and what they link to';
  }

  function setView(pinned) {
    // Leave a focused item first: switching views is about the whole picture.
    if (focus) clearSelection();
    if (pinned === pinnedView) return;
    pinnedView = pinned;
    syncPinnedToggle();
    applyFilters({ relayout: true });
  }

  // ------------------------------------------------------------------ sessions
  function applySessions(next) {
    sessions = next;
    sessionsOn = new Map();
    for (const s of sessions) for (const id of s.items) (sessionsOn.get(id) || sessionsOn.set(id, []).get(id)).push(s.label);
    if (data) {
      cy.batch(() => cy.nodes().forEach(el => el.data('label', labelOf(byId.get(el.id())))));
      if (selectedId) showDetails(selectedId);
    }
    updateCounts();
    follow();
  }

  /** The active session, when the graph is following it and it names something loaded. */
  function followed() {
    if (!filters.follow || !data) return null;
    return sessions.find(s => s.active && s.focus && byId.has(s.focus)) || null;
  }
  const followedLabel = () => followed()?.label || '';

  /** A follow is waiting for the graph to be visible: a hidden or zero-size panel can't lay out the focus. */
  let pendingFollow = false;
  const panelShown = () => !document.hidden && $('cy').clientWidth > 0 && $('cy').clientHeight > 0;

  /** Tell the extension's log why the graph did or didn't follow, once per change of reason. */
  let lastNote = '';
  function note(message) {
    if (message === lastNote) return;
    lastNote = message;
    vscode.postMessage({ type: 'log', message });
  }

  /** Focus the active session's epic, but only when that's changed since last time, so browsing isn't undone. */
  function follow() {
    if (!data) return;
    if (!filters.follow) return note('not following: Follow session is off');
    const s = sessions.find(x => x.active);
    if (!s) return note('not following: the active session is on another repository, or none has been prompted');
    if (!s.focus || !byId.has(s.focus)) return note(`not following "${s.label}": nothing it names is loaded in this graph`);
    const key = `${s.id}:${s.focus}`;
    if (key === lastFollowed) return;
    if (!panelShown()) {
      pendingFollow = true;
      return note(`will follow "${s.label}" to #${byId.get(s.focus).number} once the graph is visible`);
    }
    pendingFollow = false;
    lastFollowed = key;
    if (searchTerm) clearSearch();
    cy.resize(); // the panel may have changed size while hidden
    if (selectedId !== s.focus) selectNode(s.focus);
    note(`following "${s.label}": focused #${byId.get(s.focus).number}`);
  }
  window.addEventListener('resize', () => pendingFollow && follow());
  document.addEventListener('visibilitychange', () => pendingFollow && follow());

  // ------------------------------------------------------------------ toolbar
  $('showClosed').checked = filters.showClosed;
  $('prs').value = filters.prs;
  $('showIsolated').checked = filters.showIsolated;
  syncPinnedToggle();
  $('viewPinned').addEventListener('click', () => setView(true));
  $('viewAll').addEventListener('click', () => setView(false));
  $('layout').value = filters.layout;
  $('isolate').checked = filters.isolate;
  $('quiet').checked = filters.quiet;
  $('follow').checked = filters.follow;
  $('follow').addEventListener('change', () => {
    filters.follow = $('follow').checked;
    persist();
    lastFollowed = null; // turning it on jumps to the active session straight away
    updateCounts();
    follow();
  });
  $('quiet').addEventListener('change', () => setQuiet($('quiet').checked));
  $('depth').value = String(filters.depth);
  $('depth').disabled = !filters.isolate;
  document.querySelectorAll('[data-edge]').forEach(el => {
    /** @type {HTMLInputElement} */ (el).checked = filters.edges[el.getAttribute('data-edge')] !== false;
  });

  $('prs').addEventListener('change', () => {
    filters.prs = $('prs').value;
    persist();
    applyFilters({ relayout: true });
  });
  for (const key of ['showClosed', 'showIsolated']) {
    $(key).addEventListener('change', () => {
      filters[key] = $(key).checked;
      persist();
      applyFilters({ relayout: true });
    });
  }
  document.querySelectorAll('[data-edge]').forEach(el =>
    el.addEventListener('change', () => {
      filters.edges[el.getAttribute('data-edge')] = /** @type {HTMLInputElement} */ (el).checked;
      persist();
      applyFilters({ relayout: true });
    }),
  );
  $('labelFilter').addEventListener('change', () => {
    filters.label = $('labelFilter').value;
    persist();
    applyFilters({ relayout: true });
  });
  $('layout').addEventListener('change', () => {
    filters.layout = $('layout').value;
    persist();
    runLayout();
  });
  $('isolate').addEventListener('change', () => {
    filters.isolate = $('isolate').checked;
    $('depth').disabled = !filters.isolate;
    persist();
    if (!selectedId) return;
    if (filters.isolate) enterFocus(selectedId);
    else {
      exitFocus({ quiet: true });
      selectNode(selectedId);
    }
  });
  $('depth').addEventListener('change', () => {
    filters.depth = Number($('depth').value);
    persist();
    if (focus && selectedId) enterFocus(selectedId);
  });
  $('showAll').addEventListener('click', () => clearSelection());
  $('back').addEventListener('click', () => goBack());
  // The mouse's back button.
  window.addEventListener('mouseup', ev => {
    if (ev.button === 3) {
      ev.preventDefault();
      goBack();
    }
  });
  window.addEventListener('keydown', ev => {
    if (ev.altKey && ev.key === 'ArrowLeft') {
      ev.preventDefault();
      goBack();
      return;
    }
    const typing = ev.target instanceof Element && ev.target.matches('input, select, textarea');
    if ((ev.key === 'p' || ev.key === 'P') && !typing && !ev.ctrlKey && !ev.metaKey && !ev.altKey && selectedId) {
      togglePin(selectedId);
      return;
    }
    if ((ev.key === 'q' || ev.key === 'Q') && !typing && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      setQuiet(!filters.quiet);
      return;
    }
    // The search box handles its own Escape (clears the search).
    if (ev.key === 'Escape' && /** @type {HTMLElement} */ (ev.target).id !== 'search' && selectedId) clearSelection();
  });
  $('fit').addEventListener('click', () => animateView({ fit: { eles: visible(), padding: 30 } }, 250));
  $('refresh').addEventListener('click', ev => vscode.postMessage({ type: 'refresh', full: ev.shiftKey }));

  let searchTimer;
  function clearSearch() {
    $('search').value = searchTerm = '';
    updateEmphasis();
  }
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTerm = $('search').value;
      // Searching is about the whole graph, so leave any focused view first.
      if (searchTerm.trim() && selectedId) clearSelection();
      updateEmphasis();
    }, 120);
  });
  $('search').addEventListener('keydown', ev => {
    if (ev.key === 'Enter') {
      clearTimeout(searchTimer);
      searchTerm = $('search').value;
      const q = searchTerm.trim();
      if (q && selectedId) clearSelection();
      const m = updateEmphasis();
      let target = m.length === 1 ? m.id() : null;
      if (!target && /^#?\d+$/.test(q) && byId.has(q.replace('#', ''))) target = q.replace('#', ''); // hidden by filters
      if (target) {
        clearSearch();
        selectNode(target);
      } else if (m.length) animateView({ fit: { eles: m, padding: 60 } }, 250);
    } else if (ev.key === 'Escape') {
      clearSearch();
    }
  });

  function populateLabels() {
    const sel = $('labelFilter');
    const counts = new Map();
    for (const n of data.nodes) for (const l of n.labels) counts.set(l.name, (counts.get(l.name) || 0) + 1);
    const names = [...counts.keys()].sort((a, b) => a.localeCompare(b));
    if (filters.label && !counts.has(filters.label)) filters.label = '';
    sel.innerHTML =
      '<option value="">All labels</option>' +
      names.map(nm => `<option value="${esc(nm)}">${esc(nm)} (${counts.get(nm)})</option>`).join('');
    sel.value = filters.label;
  }

  // ------------------------------------------------------------------ status + messages
  const status = document.getElementById('status');
  function setStatus(text, kind = 'info') {
    status.className = `status ${kind}`;
    status.textContent = text;
    status.style.display = text ? '' : 'none';
  }

  function dataNotes(cached) {
    const notes = [];
    if (cached) notes.push(`Showing cached data from ${new Date(data.fetchedAt).toLocaleString()} — refreshing…`);
    if (data.truncated) notes.push('Only the most recently updated items were loaded (see the issueGraph.maxItems setting).');
    if (data.unsupported.length) notes.push(`This server doesn't support: ${data.unsupported.join(', ')}.`);
    if (pinnedView && pins.size && !data.nodes.some(n => pins.has(n.id)))
      notes.push('None of the pinned items are loaded (see the issueGraph.maxItems setting). Click “All” to see the full graph.');
    else if (!cached && visible().nodes().length === 0 && data.nodes.length > 0)
      notes.push('No linked items match the current filters — try enabling “Closed” or “Unlinked”.');
    return notes.join(' ');
  }

  window.addEventListener('message', ev => {
    const msg = ev.data;
    switch (msg.type) {
      case 'loading':
        setStatus(data ? `Refreshing — ${msg.message}` : msg.message, 'loading');
        break;
      case 'error':
        setStatus(`⚠ ${msg.message}`, 'error');
        break;
      case 'data': {
        syncNote = { text: `${msg.cached ? 'cached' : 'synced'} ${when(msg.data.fetchedAt)}`, title: '' };
        render(msg.data, { keepPositions: !!data, incremental: !!msg.updated && !!data });
        setStatus(dataNotes(msg.cached), msg.cached ? 'loading' : 'info');
        break;
      }
      case 'sessions':
        applySessions(msg.sessions);
        break;
      case 'synced':
        // Nothing changed. Drop any "refreshing…" note but keep the standing ones.
        syncNote = { text: `synced ${when(msg.at)}`, title: '' };
        updateCounts();
        if (data) setStatus(dataNotes(false), 'info');
        break;
      case 'syncError':
        syncNote = { text: 'sync failed', title: msg.message };
        updateCounts();
        break;
    }
  });

  persist();
  setStatus(`Loading ${init.owner}/${init.repo}…`, 'loading');
  vscode.postMessage({ type: 'ready' });
})();
