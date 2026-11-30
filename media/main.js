// @ts-check
/* global cytoscape, acquireVsCodeApi */
(function () {
  const vscode = acquireVsCodeApi();
  // Surface any webview error in VS Code, so problems are visible rather than silent.
  window.addEventListener('error', e => vscode.postMessage({ type: 'webviewError', message: `${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})` }));
  window.addEventListener('unhandledrejection', e => vscode.postMessage({ type: 'webviewError', message: String(e.reason) }));
  const init = /** @type {{owner:string, repo:string}} */ (window.__INIT__);
  const FILTERS_VERSION = 3; // bump when defaults change
  const saved = vscode.getState() || {};
  const filters = Object.assign(
    {
      showClosed: true,
      showPRs: true,
      showIsolated: false,
      label: '',
      layout: 'breadthfirst',
      isolate: true,
      depth: 1,
      edges: { subissue: true, blocks: true, closes: true, mentions: false },
    },
    // Saved toggles from an older version are dropped so changed defaults take effect.
    saved.filtersVersion === FILTERS_VERSION ? saved.filters || {} : {},
  );
  const persist = () => vscode.setState({ owner: init.owner, repo: init.repo, filters, filtersVersion: FILTERS_VERSION });

  /** @type {any} */ let data = null;
  /** @type {Map<string, any>} */ let byId = new Map();
  let searchTerm = '';
  let selectedId = null;
  /**
   * Focus mode: when a node is selected (and "Focus" is on) only it and its neighbourhood are shown,
   * laid out around it. `savedPos`/`pan`/`zoom` remember the full graph so it can be restored exactly.
   * @type {null | {savedPos: Map<string, {x:number,y:number}>, pan: any, zoom: number, stale: boolean}}
   */
  let focus = null;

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
          'font-family': v('--vscode-font-family', 'sans-serif'),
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
  function render(newData, { keepPositions }) {
    const wasFocused = !!focus;
    const oldView = focus ? { pan: focus.pan, zoom: focus.zoom } : null;
    let oldPos = new Map();
    if (focus) oldPos = focus.savedPos; // positions of the full graph, not the focused sub-layout
    else if (keepPositions) cy.nodes().forEach(n => oldPos.set(n.id(), { ...n.position() }));
    if (currentLayout) currentLayout.stop();
    focus = null;

    data = newData;
    byId = new Map(data.nodes.map(n => [n.id, n]));
    const degree = new Map();
    for (const e of data.edges) {
      degree.set(e.source, (degree.get(e.source) || 0) + 1);
      degree.set(e.target, (degree.get(e.target) || 0) + 1);
    }

    cy.batch(() => {
      cy.elements().remove();
      cy.add(
        data.nodes.map(n => ({
          group: 'nodes',
          data: {
            id: n.id,
            label: `${n.kind === 'pr' ? 'PR ' : ''}#${n.number} ${n.title}`,
            color: nodeColor(n),
            shape: n.kind === 'pr' ? 'diamond' : 'ellipse',
            icon: ICON[n.kind],
            // Diamonds look smaller than circles of the same box size, so scale them up a little.
            size: (18 + Math.min(26, Math.sqrt(degree.get(n.id) || 0) * 6)) * (n.kind === 'pr' ? 1.3 : 1),
          },
          classes: isDone(n) ? 'done' : '',
          position: oldPos.get(n.id),
        })),
      );
      cy.add(data.edges.map(e => ({ group: 'edges', data: { ...e, color: EDGE_COLOR[e.type] } })));
    });

    populateLabels();
    updateIcons();
    const allKnown = keepPositions && data.nodes.every(n => oldPos.has(n.id));
    if (selectedId && !byId.has(selectedId)) selectedId = null;
    if (wasFocused && selectedId && filters.isolate) {
      applyFilters({ relayout: false });
      enterFocus(selectedId);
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

  function applyFilters({ relayout }) {
    if (!data) return;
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
        return (filters.showClosed || !isDone(n)) && (filters.showPRs || n.kind !== 'pr');
      });
      cy.nodes().not(base).addClass('hidden');
      // 2. Edge-type filters.
      cy.edges().forEach(e => {
        if (!filters.edges[e.data('type')] || e.source().hasClass('hidden') || e.target().hasClass('hidden')) e.addClass('hidden');
      });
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
          if (n.connectedEdges().not('.hidden').length === 0) n.addClass('hidden');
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
    return (filters.showClosed || !isDone(n)) && (filters.showPRs || n.kind !== 'pr');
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
      breadthfirst: {
        name: 'breadthfirst',
        // Undirected BFS from hand-picked roots, so PRs hang off the issue they close
        // instead of becoming roots themselves.
        directed: false,
        roots: hierarchyRoots(eles),
        spacingFactor: 1.25,
        avoidOverlap: true,
        animate: !big,
        padding: 30,
        // Flow left → right: each depth is a column, so labels don't collide.
        transform: (_node, pos) => ({ x: pos.y * 2.2, y: pos.x * 0.7 }),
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
  const COL_W = 340;
  const ROW_H = 58;
  const IN_ORDER = { subissue: 0, blocks: 1, closes: 2, mentions: 3 };

  /**
   * Show only `id` and everything within `filters.depth` hops of it, laid out as columns:
   * things pointing at it (parent, blocked by, closed by, mentioned by) on the left,
   * things it points at (sub-issues, blocks, closes, mentions) on the right.
   */
  function enterFocus(id) {
    const root = cy.getElementById(id);
    if (!root.length) return;
    if (currentLayout) currentLayout.stop();
    cy.stop(true, false);
    if (!focus) {
      const savedPos = new Map();
      cy.nodes().forEach(n => savedPos.set(n.id(), { ...n.position() }));
      focus = { savedPos, pan: { ...cy.pan() }, zoom: cy.zoom(), stale: false };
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

    // Rows: order each column by its parent's row, then relation type, then number.
    const pos = new Map([[id, { x: 0, y: 0 }]]);
    const columns = new Map();
    for (const [nid, c] of col) if (c !== 0) (columns.get(c) || columns.set(c, []).get(c)).push(nid);
    const keys = [...columns.keys()].sort((a, b) => Math.abs(a) - Math.abs(b));
    // Long columns wrap into side-by-side sub-columns so a big epic stays readable.
    const MAX_ROWS = 14;
    const SUB_W = 250;
    const edgeX = { '-1': 0, '1': 0 }; // how far out each side currently extends
    for (const c of keys) {
      const ids = columns.get(c).sort(
        (a, b) =>
          pos.get(parentOf.get(a)).y - pos.get(parentOf.get(b)).y ||
          IN_ORDER[relOf.get(a)] - IN_ORDER[relOf.get(b)] ||
          byId.get(a).number - byId.get(b).number,
      );
      const side = Math.sign(c);
      const subCols = Math.ceil(ids.length / MAX_ROWS);
      const rows = Math.ceil(ids.length / subCols);
      const start = edgeX[side] + COL_W;
      ids.forEach((nid, i) => {
        const sc = Math.floor(i / rows);
        const r = i % rows;
        const inCol = Math.min(rows, ids.length - sc * rows);
        pos.set(nid, { x: side * (start + sc * SUB_W), y: (r - (inCol - 1) / 2) * ROW_H });
      });
      edgeX[side] = start + (subCols - 1) * SUB_W;
    }

    const keepNodes = cy.nodes().filter(n => col.has(n.id()));
    const keepEdges = keepNodes.edgesWith(keepNodes).filter(e => filters.edges[e.data('type')]);
    cy.batch(() => {
      cy.elements().addClass('off').removeClass('root context faded match');
      keepNodes.union(keepEdges).removeClass('off hidden');
      root.addClass('root');
    });

    // Centre the selected item and zoom so its whole neighbourhood fits around it
    // (capped, so a node with one or two links isn't blown up).
    let dx = 0;
    let dy = 0;
    for (const p of pos.values()) {
      dx = Math.max(dx, Math.abs(p.x));
      dy = Math.max(dy, Math.abs(p.y));
    }
    const zoom = Math.max(0.15, Math.min(1.3, (cy.width() / 2 - 30) / (dx + 110), (cy.height() / 2 - 30) / (dy + 45)));
    currentLayout = keepNodes.layout({
      name: 'preset',
      positions: n => pos.get(n.id()),
      animate: true,
      animationDuration: 350,
      fit: false,
      zoom,
      pan: { x: cy.width() / 2, y: cy.height() / 2 },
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
      cy.elements().removeClass('off root');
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

  function selectNode(id) {
    const el = cy.getElementById(id);
    if (!el.length) return;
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
    const zoom = Math.max(cy.zoom(), 1);
    const p = el.position();
    animateView({ zoom, pan: { x: cy.width() / 2 - p.x * zoom, y: cy.height() / 2 - p.y * zoom } });
  }

  function clearSelection() {
    selectedId = null;
    cy.nodes().unselect();
    hideDetails();
    if (focus) exitFocus();
    else updateEmphasis();
  }

  function updateCounts() {
    const vn = visible().nodes().length;
    const ve = visible().edges().length;
    document.getElementById('counts').textContent =
      (data ? `${vn} shown of ${data.nodes.length} items · ${ve} links · ` : '') + `v${init.version}`;
  }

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
        return `<h4>${k} <span class="muted">${groups[k].length}</span></h4><ul class="rel">${items}</ul>`;
      })
      .join('');
    const labels = n.labels
      .map(l => `<span class="chip" style="--chip:${esc(l.color)}">${esc(l.name)}</span>`)
      .join('');

    details.innerHTML = `
      <button class="close" title="Close" data-action="close">×</button>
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
        <dt>Updated</dt><dd>${new Date(n.updatedAt).toLocaleString()}</dd>
        <dt>Comments</dt><dd>${n.comments}</dd>
      </dl>
      <div class="actions">
        <button data-action="open">Open on GitHub</button>
        <button class="secondary" data-action="copy">Copy link</button>
      </div>
      ${rel || '<p class="muted">No linked issues or pull requests.</p>'}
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
    // Hover preview only when nothing else is driving the emphasis.
    if (!searchTerm && !selectedId) visible().not(node.closedNeighborhood()).addClass('faded');
  });
  cy.on('mousemove', 'node', ev => {
    const e = ev.originalEvent;
    tooltip.style.left = `${e.clientX + 14}px`;
    tooltip.style.top = `${e.clientY + 14}px`;
  });
  cy.on('mouseout', 'node', () => {
    tooltip.classList.add('hidden');
    if (!searchTerm && !selectedId) cy.elements().removeClass('faded');
  });

  // ------------------------------------------------------------------ toolbar
  const $ = id => /** @type {HTMLInputElement} */ (document.getElementById(id));
  $('showClosed').checked = filters.showClosed;
  $('showPRs').checked = filters.showPRs;
  $('showIsolated').checked = filters.showIsolated;
  $('layout').value = filters.layout;
  $('isolate').checked = filters.isolate;
  $('depth').value = String(filters.depth);
  $('depth').disabled = !filters.isolate;
  document.querySelectorAll('[data-edge]').forEach(el => {
    /** @type {HTMLInputElement} */ (el).checked = filters.edges[el.getAttribute('data-edge')] !== false;
  });

  for (const key of ['showClosed', 'showPRs', 'showIsolated']) {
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
  window.addEventListener('keydown', ev => {
    // The search box handles its own Escape (clears the search).
    if (ev.key === 'Escape' && /** @type {HTMLElement} */ (ev.target).id !== 'search' && selectedId) clearSelection();
  });
  $('fit').addEventListener('click', () => animateView({ fit: { eles: visible(), padding: 30 } }, 250));
  $('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));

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
        render(msg.data, { keepPositions: !!data });
        const notes = [];
        if (msg.cached) notes.push(`Showing cached data from ${new Date(msg.data.fetchedAt).toLocaleString()} — refreshing…`);
        if (msg.data.truncated) notes.push('Only the most recently updated items were loaded (see the issueGraph.maxItems setting).');
        if (msg.data.unsupported.length) notes.push(`This server doesn't support: ${msg.data.unsupported.join(', ')}.`);
        if (!msg.cached && visible().nodes().length === 0 && msg.data.nodes.length > 0)
          notes.push('No linked items match the current filters — try enabling “Closed” or “Unlinked”.');
        setStatus(notes.join(' '), msg.cached ? 'loading' : 'info');
        break;
      }
    }
  });

  persist();
  setStatus(`Loading ${init.owner}/${init.repo}…`, 'loading');
  vscode.postMessage({ type: 'ready' });
})();
