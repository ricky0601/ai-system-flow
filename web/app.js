// Every value in the analysis comes from an agent that read untrusted code, so
// data is only ever inserted with textContent or attributes, never as HTML.
// innerHTML is used solely for the constant icon paths below.

import { createTranslator } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  fit: '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  map: '<path d="M14.1 5.55a2 2 0 0 0 1.8 0l3.65-1.83A1 1 0 0 1 21 4.62v12.76a1 1 0 0 1-.55.9l-4.55 2.27a2 2 0 0 1-1.8 0l-4.2-2.1a2 2 0 0 0-1.8 0l-3.65 1.83A1 1 0 0 1 3 19.38V6.62a1 1 0 0 1 .55-.9l4.55-2.27a2 2 0 0 1 1.8 0zM15 5.76v15M9 3.24v15"/>',
  arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  back: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
};

const LANES = [
  { kinds: ['entrypoint'] },
  { kinds: ['ui', 'api'] },
  { kinds: ['service', 'module', 'worker', 'job'] },
  { kinds: ['datastore', 'queue', 'config'] },
  { kinds: ['external', 'infrastructure'] },
];
const NODE_W = 216;
const NODE_H = 60;
const LANE_GAP = 112;
const ROW_GAP = 16;
const LANE_TOP = 56;
const PAD = 32;

const state = {
  data: null,
  components: new Map(),
  tab: 'map',
  flowId: null,
  selection: null,
  // Map selection read from the URL (#map/node/<id> or #map/link/<index>), so
  // browser back and forward walk through what was looked at.
  route: null,
  hover: null,
  flowFocus: null,
  search: '',
  view: { x: 0, y: 0, k: 1 },
  viewTouched: false,
  graph: null,
  openEvidence: new Set(),
  fileList: 'analyzed',
  fileFilter: '',
};

const $ = (id) => document.getElementById(id);
let t = createTranslator('en');

// ---------- DOM helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    // CSSOM is allowed by the page's CSP; a style attribute would be blocked.
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === '') continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function icon(name, size = 16) {
  const node = svg('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'icon', 'aria-hidden': 'true' });
  node.innerHTML = ICONS[name];
  return node;
}

const num = (n) => n.toLocaleString(t.locale);
const componentName = (id) => (id ? state.components.get(id)?.name ?? id : t('unknownComponent'));

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(t.locale, { dateStyle: 'medium', timeStyle: 'short' });
}

function citationMark(id, { onClick, open = false } = {}) {
  const evidence = state.data.evidence[id];
  const label = evidence ? `${evidence.file}:${evidence.line}` : id;
  const content = [el('span', { class: 'cite-sign', 'aria-hidden': 'true' }, '§'), el('span', { class: 'cite-path' }, label)];
  if (!onClick) return el('span', { class: 'cite' }, content);
  return el('button', { type: 'button', class: 'cite', 'aria-expanded': String(open), onclick: onClick }, content);
}

function inferredMark() {
  return el('span', { class: 'inferred-mark' }, t('inferred'));
}

function codeBlock(id) {
  const evidence = state.data.evidence[id];
  if (!evidence) return el('p', { class: 'muted' }, t('missingEvidence', id));
  const lines = evidence.snippet.lines.map((line, index) => {
    const number = evidence.snippet.start + index;
    return el('div', { class: number === evidence.line ? 'code-line is-cited' : 'code-line' },
      el('span', { class: 'code-ln' }, String(number)),
      el('span', { class: 'code-text' }, line || ' '));
  });
  return el('figure', { class: 'code' },
    el('figcaption', { class: 'code-head' }, el('span', { class: 'cite-sign', 'aria-hidden': 'true' }, '§'), el('span', {}, `${evidence.file}:${evidence.line}`)),
    el('div', { class: 'code-body' }, lines));
}

// ---------- Drawer ----------

function openDrawer({ eyebrow, title, body }) {
  $('drawer-eyebrow').textContent = eyebrow ?? '';
  $('drawer-title').textContent = title;
  $('drawer-body').replaceChildren(...body.flat().filter(Boolean));
  $('drawer-body').scrollTop = 0;
  const drawer = $('drawer');
  drawer.inert = false;
  drawer.classList.add('is-open');
  document.body.classList.add('drawer-open');
}

function hidePanel() {
  const drawer = $('drawer');
  drawer.classList.remove('is-open');
  drawer.inert = true;
  document.body.classList.remove('drawer-open');
}

// What the user asks for when closing. On the map the selection lives in the
// URL, so closing is a navigation that back can undo.
function closeDrawer() {
  if (state.tab === 'map' && state.route) return navigate('#map', { chain: false });
  hidePanel();
  if (state.selection) {
    state.selection = null;
    applyHighlight();
  }
}

function section(title, ...content) {
  return el('section', { class: 'drawer-section' }, el('h3', { class: 'section-label' }, title), ...content);
}

function connectionRow(dep, direction) {
  const other = direction === 'out' ? dep.to : dep.from;
  return el('li', { class: 'row' },
    el('button', { type: 'button', class: 'row-button', onclick: () => selectComponent(other) },
      el('span', { class: 'row-main' }, el('span', { class: 'row-arrow', 'aria-hidden': 'true' }, direction === 'out' ? '→' : '←'), componentName(other)),
      el('span', { class: 'row-meta' }, dep.status === 'inferred' ? t('inferred') : t.relation(dep.kind))),
    el('button', {
      type: 'button',
      class: dep.status === 'inferred' ? 'row-detail is-inferred' : 'row-detail',
      'aria-label': t('connectionDetails', componentName(other)),
      title: t('connectionDetails', componentName(other)),
      onclick: () => selectDependency(dep),
    }, '§'));
}

function showComponentDetails(component) {
  const deps = state.data.dependencies;
  const outgoing = deps.filter((dep) => dep.from === component.id);
  const incoming = deps.filter((dep) => dep.to === component.id);
  openDrawer({
    eyebrow: t.kind(component.kind),
    title: component.name,
    body: [
      component.description && el('p', { class: 'drawer-lead' }, component.description),
      el('p', { class: 'mono-meta' }, component.id),
      section(t('callsAndUses', outgoing.length), outgoing.length ? el('ul', { class: 'rows' }, outgoing.map((dep) => connectionRow(dep, 'out'))) : el('p', { class: 'muted' }, t('noOutgoing'))),
      section(t('usedBy', incoming.length), incoming.length ? el('ul', { class: 'rows' }, incoming.map((dep) => connectionRow(dep, 'in'))) : el('p', { class: 'muted' }, t('noIncoming'))),
      section(t('filesSection', component.files.length), component.files.length ? el('ul', { class: 'file-list' }, component.files.map((file) => el('li', {}, file))) : el('p', { class: 'muted' }, t('noFiles'))),
    ],
  });
}

function showDependencyDetails(dep) {
  openDrawer({
    eyebrow: t.relation(dep.kind),
    title: `${componentName(dep.from)} → ${componentName(dep.to)}`,
    body: [
      dep.label && el('p', { class: 'drawer-lead' }, dep.label),
      dep.status === 'inferred'
        ? el('p', { class: 'note' }, inferredMark(), t('inferredNote'))
        : section(t('evidenceSection', dep.evidence.length), dep.evidence.map(codeBlock)),
      el('div', { class: 'drawer-actions' },
        el('button', { type: 'button', class: 'button', onclick: () => selectComponent(dep.from) }, componentName(dep.from)),
        el('button', { type: 'button', class: 'button', onclick: () => selectComponent(dep.to) }, componentName(dep.to))),
    ],
  });
}

// ---------- Map layout ----------

let measureContext = null;
function textWidth(text, font) {
  measureContext ??= document.createElement('canvas').getContext('2d');
  measureContext.font = font;
  return measureContext.measureText(text).width;
}

function wrapLabel(text, maxWidth, font, maxLines = 2) {
  const words = text.split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (textWidth(candidate, font) <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] += '…';
  }
  return lines.map((line) => {
    if (textWidth(line, font) <= maxWidth) return line;
    let cut = line.replace(/…$/, '');
    while (cut.length > 1 && textWidth(`${cut}…`, font) > maxWidth) cut = cut.slice(0, -1);
    return `${cut}…`;
  });
}

function computeLayout(components, dependencies) {
  const laneIndex = (kind) => {
    const index = LANES.findIndex((lane) => lane.kinds.includes(kind));
    return index === -1 ? 2 : index;
  };
  const lanes = LANES.map((lane, index) => ({ ...lane, label: t.lane(index), nodes: [] }));
  for (const component of components) lanes[laneIndex(component.kind)].nodes.push(component.id);
  const used = lanes.filter((lane) => lane.nodes.length > 0);
  const column = new Map();
  used.forEach((lane, index) => lane.nodes.forEach((id) => column.set(id, index)));

  const neighbors = new Map(components.map((component) => [component.id, []]));
  for (const dep of dependencies) {
    if (dep.from === dep.to || !neighbors.has(dep.from) || !neighbors.has(dep.to)) continue;
    neighbors.get(dep.from).push(dep.to);
    neighbors.get(dep.to).push(dep.from);
  }

  // Barycenter sweeps keep connected nodes on similar rows across lanes.
  for (const lane of used) {
    lane.nodes.sort((a, b) => neighbors.get(b).length - neighbors.get(a).length || componentName(a).localeCompare(componentName(b)));
  }
  const row = new Map();
  used.forEach((lane) => lane.nodes.forEach((id, index) => row.set(id, index)));
  for (let sweep = 0; sweep < 8; sweep += 1) {
    for (const lane of sweep % 2 === 0 ? used : [...used].reverse()) {
      const score = new Map(lane.nodes.map((id) => {
        const across = neighbors.get(id).filter((other) => column.get(other) !== column.get(id));
        return [id, across.length ? across.reduce((sum, other) => sum + row.get(other), 0) / across.length : row.get(id)];
      }));
      lane.nodes.sort((a, b) => score.get(a) - score.get(b));
      lane.nodes.forEach((id, index) => row.set(id, index));
    }
  }

  const position = new Map();
  used.forEach((lane, col) => lane.nodes.forEach((id, index) => {
    position.set(id, { x: PAD + col * (NODE_W + LANE_GAP), y: PAD + LANE_TOP + index * (NODE_H + ROW_GAP), col });
  }));
  const tallest = Math.max(1, ...used.map((lane) => lane.nodes.length));
  return {
    lanes: used,
    position,
    width: PAD * 2 + used.length * NODE_W + Math.max(0, used.length - 1) * LANE_GAP,
    height: PAD * 2 + LANE_TOP + tallest * (NODE_H + ROW_GAP) - ROW_GAP,
  };
}

function edgePath(a, b, selfLoop) {
  if (selfLoop) {
    const x = a.x + NODE_W;
    return `M${x},${a.y + 18} C${x + 40},${a.y + 4} ${x + 40},${a.y + NODE_H - 4} ${x},${a.y + NODE_H - 18}`;
  }
  const ay = a.y + NODE_H / 2;
  const by = b.y + NODE_H / 2;
  if (b.col > a.col) {
    const x1 = a.x + NODE_W, x2 = b.x, c = Math.max(48, (x2 - x1) / 2);
    return `M${x1},${ay} C${x1 + c},${ay} ${x2 - c},${by} ${x2},${by}`;
  }
  if (b.col < a.col) {
    const x1 = a.x, x2 = b.x + NODE_W, c = Math.max(48, (x1 - x2) / 2);
    return `M${x1},${ay} C${x1 - c},${ay} ${x2 + c},${by} ${x2},${by}`;
  }
  const x = a.x + NODE_W;
  const bulge = 32 + Math.min(48, Math.abs(by - ay) / 6);
  return `M${x},${ay} C${x + bulge},${ay} ${x + bulge},${by} ${x},${by}`;
}

function buildGraph() {
  const { components, dependencies } = state.data;
  const layout = computeLayout(components, dependencies);
  const root = svg('svg', { class: 'graph', role: 'group', 'aria-label': t('mapLabel') });
  const defs = svg('defs');
  for (const name of ['arrow', 'arrow-on', 'arrow-inferred']) {
    const marker = svg('marker', { id: name, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
    marker.append(svg('path', { d: 'M1,1 L9,5 L1,9', class: `marker ${name}` }));
    defs.append(marker);
  }
  const viewport = svg('g', { class: 'viewport' });
  root.append(defs, viewport);

  layout.lanes.forEach((lane, col) => {
    const x = PAD + col * (NODE_W + LANE_GAP) - LANE_GAP / 2 + 8;
    viewport.append(svg('rect', { class: col % 2 ? 'lane lane-alt' : 'lane', x, y: PAD - 8, width: NODE_W + LANE_GAP - 16, height: layout.height - PAD + 8, rx: 16 }));
    const label = svg('text', { class: 'lane-label', x: PAD + col * (NODE_W + LANE_GAP), y: PAD + 20 });
    label.textContent = `${lane.label} · ${lane.nodes.length}`;
    viewport.append(label);
  });

  const edges = [];
  const edgeLayer = svg('g', { class: 'edges' });
  dependencies.forEach((dep, index) => {
    const a = layout.position.get(dep.from);
    const b = layout.position.get(dep.to);
    if (!a || !b) return;
    const d = edgePath(a, b, dep.from === dep.to);
    const group = svg('g', { class: `edge ${dep.status}`, 'data-index': index });
    const title = svg('title');
    title.textContent = `${componentName(dep.from)} → ${componentName(dep.to)}${dep.label ? `: ${dep.label}` : ''}`;
    group.append(title, svg('path', { d, class: 'edge-line' }), svg('path', { d, class: 'edge-hit' }));
    edgeLayer.append(group);
    edges.push({ dep, element: group });
  });
  viewport.append(edgeLayer);

  const fontFamily = getComputedStyle(document.body).fontFamily;
  const nameFont = `500 13px ${fontFamily}`;
  const nodes = new Map();
  const nodeLayer = svg('g', { class: 'nodes' });
  for (const component of components) {
    const p = layout.position.get(component.id);
    const group = svg('g', { class: `node kind-${component.kind}`, transform: `translate(${p.x},${p.y})`, tabindex: 0, role: 'button', 'aria-label': `${component.name}, ${t.kind(component.kind)}` });
    const title = svg('title');
    title.textContent = component.description ? `${component.name}\n${component.description}` : component.name;
    const lines = wrapLabel(component.name, NODE_W - 28, nameFont);
    const name = svg('text', { class: 'node-name', x: 14, y: lines.length > 1 ? 21 : 26 });
    lines.forEach((line, index) => {
      const span = svg('tspan', { x: 14, dy: index === 0 ? 0 : 16 });
      span.textContent = line;
      name.append(span);
    });
    const meta = svg('text', { class: 'node-meta', x: 14, y: lines.length > 1 ? 52 : 44 });
    meta.textContent = `${t.kind(component.kind)} · ${t('files', component.files.length)}`;
    group.append(title, svg('rect', { class: 'node-box', width: NODE_W, height: NODE_H, rx: 10 }), name, meta);
    group.dataset.id = component.id;
    nodeLayer.append(group);
    nodes.set(component.id, group);
  }
  viewport.append(nodeLayer);

  root.addEventListener('click', (event) => {
    const node = event.target.closest('.node');
    const edge = event.target.closest('.edge');
    if (node) selectComponent(node.dataset.id);
    else if (edge) selectDependency(state.data.dependencies[Number(edge.dataset.index)]);
    else clearMapFocus();
  });
  root.addEventListener('keydown', (event) => {
    const node = event.target.closest?.('.node');
    if (node && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      selectComponent(node.dataset.id);
    }
  });
  root.addEventListener('pointerover', (event) => {
    const node = event.target.closest('.node');
    const id = node?.dataset.id ?? null;
    if (id !== state.hover) {
      state.hover = id;
      applyHighlight();
    }
  });
  root.addEventListener('pointerleave', () => {
    state.hover = null;
    applyHighlight();
  });

  state.graph = { root, viewport, layout, nodes, edges };
}

// ---------- Map interaction ----------

function focusSets() {
  const { dependencies, flows } = state.data;
  const nodes = new Set();
  const edges = new Set();
  const selection = state.selection;
  const subject = selection ?? (state.hover ? { type: 'component', id: state.hover } : null);

  if (subject?.type === 'component') {
    nodes.add(subject.id);
    dependencies.forEach((dep, index) => {
      if (dep.from === subject.id || dep.to === subject.id) {
        edges.add(index);
        nodes.add(dep.from);
        nodes.add(dep.to);
      }
    });
  } else if (subject?.type === 'dependency') {
    edges.add(subject.index);
    nodes.add(dependencies[subject.index].from);
    nodes.add(dependencies[subject.index].to);
  } else if (state.flowFocus) {
    const flow = flows.find((f) => f.id === state.flowFocus);
    const ids = flow ? flow.steps.map((step) => step.component).filter(Boolean) : [];
    ids.forEach((id) => nodes.add(id));
    for (let i = 1; i < ids.length; i += 1) {
      dependencies.forEach((dep, index) => {
        if ((dep.from === ids[i - 1] && dep.to === ids[i]) || (dep.from === ids[i] && dep.to === ids[i - 1])) edges.add(index);
      });
    }
  } else if (state.search) {
    const query = state.search.toLowerCase();
    for (const component of state.data.components) {
      if (`${component.name} ${component.id} ${component.files.join(' ')}`.toLowerCase().includes(query)) nodes.add(component.id);
    }
    return { nodes, edges, active: true };
  }
  return { nodes, edges, active: nodes.size > 0 || edges.size > 0 };
}

function applyHighlight() {
  if (!state.graph) return;
  const { nodes, edges, active } = focusSets();
  const { root } = state.graph;
  root.classList.toggle('has-focus', active);
  for (const [id, element] of state.graph.nodes) {
    element.classList.toggle('is-on', nodes.has(id));
    element.classList.toggle('is-selected', state.selection?.type === 'component' && state.selection.id === id);
  }
  state.graph.edges.forEach(({ element }) => {
    const index = Number(element.dataset.index);
    element.classList.toggle('is-on', edges.has(index));
    element.classList.toggle('is-selected', state.selection?.type === 'dependency' && state.selection.index === index);
  });
  const count = $('search-count');
  if (count) count.textContent = state.search ? t('matches', nodes.size) : '';
}

// Set before a navigation we start, then stored on the new history entry:
// how many selections deep the user is, which decides if Back is shown.
let pendingDepth = null;

function navigate(hash, { chain }) {
  if (location.hash === hash) return;
  pendingDepth = chain ? (history.state?.depth ?? 0) + 1 : 0;
  location.hash = hash;
}

function selectComponent(id) {
  const component = state.components.get(id);
  if (!component) return;
  if (state.tab === 'map') return navigate(`#map/node/${encodeURIComponent(id)}`, { chain: Boolean(state.route) });
  state.selection = { type: 'component', id };
  showComponentDetails(component);
}

function selectDependency(dep) {
  const index = state.data.dependencies.indexOf(dep);
  if (index < 0) return;
  if (state.tab === 'map') return navigate(`#map/link/${index}`, { chain: Boolean(state.route) });
  state.selection = { type: 'dependency', index };
  showDependencyDetails(dep);
}

function clearMapFocus() {
  if (state.route) navigate('#map', { chain: false });
}

// Drops the selection without adding a history entry, for when another map
// control (search) takes over the highlight.
function dropSelection() {
  state.selection = null;
  state.route = null;
  hidePanel();
  if (location.hash !== '#map') history.replaceState(null, '', '#map');
}

function applyRoute({ animate = true } = {}) {
  const route = state.route;
  const dep = route?.type === 'dependency' ? state.data.dependencies[route.index] : null;
  const component = route?.type === 'component' ? state.components.get(route.id) : null;
  const backButton = $('drawer-back');
  const focusWasInPanel = $('drawer').contains(document.activeElement);
  if (!component && !dep) {
    state.selection = null;
    hidePanel();
  } else {
    state.selection = component ? { type: 'component', id: component.id } : { type: 'dependency', index: route.index };
    if (component) showComponentDetails(component);
    else showDependencyDetails(dep);
    if (focusWasInPanel) $('drawer-title').focus({ preventScroll: true });
  }
  backButton.hidden = !state.selection || !(history.state?.depth > 0);
  applyHighlight();
  if (state.selection) revealSelection({ animate });
}

function applyView() {
  if (!state.graph) return;
  const { x, y, k } = state.view;
  state.graph.viewport.setAttribute('transform', `translate(${x},${y}) scale(${k})`);
  const zoom = $('zoom-level');
  if (zoom) zoom.textContent = `${Math.round(k * 100)}%`;
}

function canvasSize() {
  const canvas = document.querySelector('.map-canvas');
  return canvas ? { width: canvas.clientWidth, height: canvas.clientHeight } : null;
}

// Below this scale node labels become unreadable, so large maps are shown
// readable and panned instead of shrunk to fit.
const MIN_FIT_SCALE = 0.85;

let viewAnimation = 0;
const cancelViewAnimation = () => { viewAnimation += 1; };

function animateView(target) {
  const token = ++viewAnimation;
  const from = { ...state.view };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    state.view = target;
    return applyView();
  }
  const start = performance.now();
  const step = (now) => {
    if (token !== viewAnimation) return;
    const p = Math.min(1, (now - start) / 280);
    const e = 1 - (1 - p) ** 3;
    state.view = { x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e };
    applyView();
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// The part of the canvas not covered by the search box, the bottom controls,
// or the open detail panel (right side on wide screens, bottom sheet on narrow).
function visibleArea() {
  const canvas = document.querySelector('.map-canvas');
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const area = { x0: 24, y0: 72, x1: rect.width - 24, y1: rect.height - 64, cramped: false };
  const drawer = $('drawer');
  if (drawer.classList.contains('is-open')) {
    if (matchMedia('(max-width: 800px)').matches) {
      const top = window.innerHeight - drawer.offsetHeight - rect.top - 16;
      if (top - area.y0 > 120) area.y1 = Math.min(area.y1, top);
      // The sheet leaves no room for a map: park the selection right under the
      // search box so it is in place once the sheet is closed.
      else area.cramped = true;
    } else {
      const left = window.innerWidth - 12 - drawer.offsetWidth - rect.left - 24;
      if (left - area.x0 > 240) area.x1 = Math.min(area.x1, left);
    }
  }
  return area;
}

// Brings the selection and its direct connections into the visible area.
// Leaves the view alone when they are already visible, never zooms in, and
// zooms out no further than READABLE_SCALE unless the user already has.
const READABLE_SCALE = 0.6;
function revealSelection({ animate = true } = {}) {
  const area = visibleArea();
  const selection = state.selection;
  if (!area || !selection || !state.graph) return;
  const { dependencies } = state.data;
  const anchor = selection.type === 'component' ? selection.id : dependencies[selection.index].from;
  const ids = new Set([anchor]);
  if (selection.type === 'component') {
    for (const dep of dependencies) {
      if (dep.from === anchor) ids.add(dep.to);
      if (dep.to === anchor) ids.add(dep.from);
    }
  } else {
    ids.add(dependencies[selection.index].to);
  }
  const points = [...ids].map((id) => state.graph.layout.position.get(id)).filter(Boolean);
  if (!points.length) return;
  const pad = 16;
  const box = {
    x: Math.min(...points.map((p) => p.x)) - pad,
    y: Math.min(...points.map((p) => p.y)) - pad,
    x2: Math.max(...points.map((p) => p.x + NODE_W)) + pad,
    y2: Math.max(...points.map((p) => p.y + NODE_H)) + pad,
  };
  const { x, y, k } = state.view;
  const a = state.graph.layout.position.get(anchor);
  if (area.cramped) {
    const target = { k, x: (area.x0 + area.x1) / 2 - (a.x + NODE_W / 2) * k, y: area.y0 - a.y * k };
    state.viewTouched = true;
    return animate ? animateView(target) : (cancelViewAnimation(), (state.view = target), applyView());
  }
  const inside = box.x * k + x >= area.x0 && box.x2 * k + x <= area.x1 && box.y * k + y >= area.y0 && box.y2 * k + y <= area.y1;
  if (inside) return;

  const width = area.x1 - area.x0;
  const height = area.y1 - area.y0;
  const fit = Math.min(width / (box.x2 - box.x), height / (box.y2 - box.y));
  const nextK = Math.min(k, Math.max(Math.min(k, READABLE_SCALE), fit));
  let nextX = area.x0 + (width - (box.x2 - box.x) * nextK) / 2 - box.x * nextK;
  let nextY = area.y0 + (height - (box.y2 - box.y) * nextK) / 2 - box.y * nextK;
  // When everything cannot fit, keep at least the selected component in view.
  nextX = Math.min(Math.max(nextX, area.x0 - a.x * nextK), area.x1 - (a.x + NODE_W) * nextK);
  nextY = Math.min(Math.max(nextY, area.y0 - a.y * nextK), area.y1 - (a.y + NODE_H) * nextK);
  const target = { x: nextX, y: nextY, k: nextK };
  state.viewTouched = true;
  if (animate) animateView(target);
  else {
    cancelViewAnimation();
    state.view = target;
    applyView();
  }
}

function fitToBox(box, maxScale = 1) {
  cancelViewAnimation();
  const size = canvasSize();
  if (!size || !size.width) return;
  const top = 64;
  const fit = Math.min((size.width - 48) / box.width, (size.height - top - 24) / box.height);
  const k = Math.min(maxScale, Math.max(Math.min(MIN_FIT_SCALE, maxScale), fit));
  const fitsWidth = box.width * k <= size.width - 48;
  state.view = {
    k,
    x: fitsWidth ? (size.width - box.width * k) / 2 - box.x * k : 24 - box.x * k,
    y: top + Math.max(0, (size.height - top - 24 - box.height * k) / 2) - box.y * k,
  };
  applyView();
}

function fitAll() {
  const { width, height } = state.graph.layout;
  fitToBox({ x: 0, y: 0, width, height });
}

function fitToNodes(ids) {
  const points = ids.map((id) => state.graph.layout.position.get(id)).filter(Boolean);
  if (!points.length) return fitAll();
  const minX = Math.min(...points.map((p) => p.x)) - 32;
  const minY = Math.min(...points.map((p) => p.y)) - 32;
  const maxX = Math.max(...points.map((p) => p.x + NODE_W)) + 32;
  const maxY = Math.max(...points.map((p) => p.y + NODE_H)) + 32;
  fitToBox({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, 1.1);
}

function zoomAt(px, py, factor) {
  cancelViewAnimation();
  const { x, y, k } = state.view;
  const next = Math.min(2.5, Math.max(0.2, k * factor));
  state.view = { k: next, x: px - (px - x) * (next / k), y: py - (py - y) * (next / k) };
  state.viewTouched = true;
  applyView();
}

function zoomCenter(factor) {
  const size = canvasSize();
  if (size) zoomAt(size.width / 2, size.height / 2, factor);
}

function attachPanZoom(canvas) {
  const pointers = new Map();
  let drag = null;
  let pinch = null;
  let suppressClick = false;

  canvas.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.map-overlay')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    cancelViewAnimation();
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 1) {
      drag = { x: event.clientX, y: event.clientY, vx: state.view.x, vy: state.view.y, moving: false, id: event.pointerId };
    } else if (pointers.size === 2) {
      const [p1, p2] = [...pointers.values()];
      pinch = { distance: Math.hypot(p1.x - p2.x, p1.y - p2.y), k: state.view.k };
      drag = null;
    }
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch && pointers.size === 2) {
      const [p1, p2] = [...pointers.values()];
      const rect = canvas.getBoundingClientRect();
      const factor = (pinch.k * Math.hypot(p1.x - p2.x, p1.y - p2.y) / pinch.distance) / state.view.k;
      zoomAt((p1.x + p2.x) / 2 - rect.left, (p1.y + p2.y) / 2 - rect.top, factor);
      suppressClick = true;
      return;
    }
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moving && Math.hypot(dx, dy) > 4) {
      drag.moving = true;
      canvas.setPointerCapture(drag.id);
      canvas.classList.add('is-panning');
    }
    if (drag.moving) {
      state.view.x = drag.vx + dx;
      state.view.y = drag.vy + dy;
      state.viewTouched = true;
      applyView();
    }
  });
  const end = (event) => {
    pointers.delete(event.pointerId);
    if (drag?.moving) suppressClick = true;
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) {
      drag = null;
      canvas.classList.remove('is-panning');
    }
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('click', (event) => {
    if (suppressClick) {
      event.stopPropagation();
      suppressClick = false;
    }
  }, true);

  canvas.addEventListener('wheel', (event) => {
    if (event.target.closest('.map-overlay')) return;
    event.preventDefault();
    cancelViewAnimation();
    const rect = canvas.getBoundingClientRect();
    if (event.ctrlKey || event.metaKey) {
      zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * 0.01));
    } else {
      state.view.x -= event.deltaX;
      state.view.y -= event.deltaY;
      state.viewTouched = true;
      applyView();
    }
  }, { passive: false });

  canvas.addEventListener('keydown', (event) => {
    if (event.target.closest('input')) return;
    if (event.key === '+' || event.key === '=') zoomCenter(1.2);
    else if (event.key === '-') zoomCenter(1 / 1.2);
    else if (event.key === '0') fitAll();
    else return;
    event.preventDefault();
  });

  new ResizeObserver(() => {
    if (!state.viewTouched && state.tab === 'map') fitAll();
  }).observe(canvas);
}

// ---------- Views ----------

function renderMap() {
  const { overview, components, dependencies, warnings, flows } = state.data;
  if (!components.length) return el('section', { class: 'empty' }, el('h1', {}, t('noComponentsTitle')), el('p', {}, t('noComponentsBody')));
  if (!state.graph) buildGraph();

  const inferred = dependencies.filter((dep) => dep.status === 'inferred').length;
  const summaryText = el('p', { class: 'summary-text is-clamped', id: 'summary-text' }, overview || t('noOverview'));
  const toggle = el('button', { type: 'button', class: 'text-button', hidden: true, onclick: () => {
    const clamped = summaryText.classList.toggle('is-clamped');
    toggle.textContent = clamped ? t('more') : t('less');
  } }, t('more'));

  const summary = el('div', { class: 'map-summary' },
    el('div', { class: 'summary-copy' }, summaryText,
      el('div', { class: 'summary-links' }, toggle,
        warnings.length > 0 && el('a', { class: 'summary-warning', href: '#coverage' }, t('warnings', warnings.length)))),
    el('dl', { class: 'summary-stats' },
      el('div', {}, el('dt', {}, t('statComponents')), el('dd', {}, String(components.length))),
      el('div', {}, el('dt', {}, t('statConnections')), el('dd', {}, String(dependencies.length))),
      el('div', {}, el('dt', {}, t('statInferred')), el('dd', { class: inferred ? 'is-inferred' : '' }, String(inferred))),
      el('div', {}, el('dt', {}, t('statWorkflows')), el('dd', {}, el('a', { href: '#workflows' }, String(flows.length))))));

  const searchInput = el('input', {
    type: 'search', name: 'component-search', class: 'search-input', placeholder: t('findComponent'), value: state.search, 'aria-label': t('findComponent'),
    oninput: (event) => {
      state.search = event.target.value.trim();
      if (state.search) {
        dropSelection();
        state.flowFocus = null;
        renderFocusBanner();
      }
      applyHighlight();
    },
    onkeydown: (event) => {
      if (event.key === 'Enter') {
        const { nodes } = focusSets();
        const first = [...nodes][0];
        if (first) selectComponent(first);
      } else if (event.key === 'Escape') {
        event.target.value = '';
        state.search = '';
        applyHighlight();
      }
    },
  });

  const canvas = el('div', { class: 'map-canvas', tabindex: 0, 'aria-label': t('canvasLabel') },
    state.graph.root,
    el('div', { class: 'map-overlay map-search' }, icon('search'), searchInput, el('span', { class: 'search-count', id: 'search-count' })),
    el('div', { class: 'map-overlay map-banner', id: 'map-banner' }),
    el('div', { class: 'map-overlay map-legend' },
      el('span', {}, el('i', { class: 'legend-line' }), t('citedInCode')),
      el('span', {}, el('i', { class: 'legend-line is-inferred' }), t('inferredByAgent'))),
    el('div', { class: 'map-overlay map-zoom' },
      el('button', { type: 'button', class: 'icon-button', 'aria-label': t('zoomOut'), onclick: () => zoomCenter(1 / 1.2) }, icon('minus')),
      el('span', { class: 'zoom-level', id: 'zoom-level' }, '100%'),
      el('button', { type: 'button', class: 'icon-button', 'aria-label': t('zoomIn'), onclick: () => zoomCenter(1.2) }, icon('plus')),
      el('button', { type: 'button', class: 'icon-button', 'aria-label': t('fit'), title: t('fitTitle'), onclick: () => { state.viewTouched = false; fitAll(); } }, icon('fit'))));

  attachPanZoom(canvas);
  requestAnimationFrame(() => {
    toggle.hidden = summaryText.scrollHeight <= summaryText.clientHeight + 1;
    if (state.flowFocus) {
      const flow = state.data.flows.find((f) => f.id === state.flowFocus);
      fitToNodes(flow ? flow.steps.map((step) => step.component).filter(Boolean) : []);
    } else if (!state.viewTouched) {
      fitAll();
    } else {
      applyView();
    }
    renderFocusBanner();
    applyRoute({ animate: false });
  });
  return el('section', { class: 'map-view' }, summary, canvas);
}

function renderFocusBanner() {
  const banner = $('map-banner');
  if (!banner) return;
  const flow = state.flowFocus && state.data.flows.find((f) => f.id === state.flowFocus);
  banner.hidden = !flow;
  if (!flow) return banner.replaceChildren();
  banner.replaceChildren(
    el('span', { class: 'banner-label' }, t('bannerWorkflow')),
    el('a', { href: `#workflows/${encodeURIComponent(flow.id)}` }, flow.title),
    el('button', { type: 'button', class: 'icon-button', 'aria-label': t('stopHighlight'), onclick: () => {
      state.flowFocus = null;
      renderFocusBanner();
      applyHighlight();
    } }, icon('close')));
}

function flowStats(flow) {
  const inferred = flow.steps.filter((step) => step.status !== 'verified').length;
  return t('flowStats', flow.steps.length, inferred);
}

function renderWorkflows() {
  const { flows } = state.data;
  if (!flows.length) return el('section', { class: 'empty' }, el('h1', {}, t('noWorkflowsTitle')), el('p', {}, t('noWorkflowsBody')));
  const flow = flows.find((f) => f.id === state.flowId) ?? flows[0];
  const index = flows.indexOf(flow);

  const list = el('nav', { class: 'flow-index', 'aria-label': t.tab('workflows') },
    el('h2', { class: 'section-label' }, t('workflowsCount', flows.length)),
    el('ol', {}, flows.map((f, i) => el('li', {},
      el('a', { href: `#workflows/${encodeURIComponent(f.id)}`, class: f.id === flow.id ? 'flow-link is-active' : 'flow-link', 'aria-current': f.id === flow.id ? 'page' : null },
        el('span', { class: 'flow-link-num' }, String(i + 1).padStart(2, '0')),
        el('span', { class: 'flow-link-body' },
          el('span', { class: 'flow-link-title' }, f.title),
          f.trigger && el('span', { class: 'flow-link-trigger' }, f.trigger),
          el('span', { class: `flow-link-meta${f.status === 'verified' ? '' : ' has-inferred'}` }, flowStats(f))))))));

  const steps = el('ol', { class: 'route' }, flow.steps.map((step, i) => {
    const key = `${flow.id}:${i}`;
    const component = step.component && state.components.get(step.component);
    const evidence = step.evidence.map((id) => {
      const openKey = `${key}:${id}`;
      const open = state.openEvidence.has(openKey);
      return { id, open, openKey };
    });
    return el('li', { class: `route-step${step.status === 'verified' ? '' : ' is-inferred'}` },
      el('span', { class: 'route-dot', 'aria-hidden': 'true' }, String(i + 1)),
      el('div', { class: 'route-body' },
        el('div', { class: 'route-head' },
          component
            ? el('button', { type: 'button', class: 'route-component', onclick: () => selectComponent(component.id) }, component.name)
            : el('span', { class: 'route-component is-unknown' }, t('unknownComponent')),
          component && el('span', { class: 'route-kind' }, t.kind(component.kind))),
        el('p', { class: 'route-action' }, step.action),
        el('div', { class: 'route-cites' },
          step.status === 'verified'
            ? evidence.map(({ id, open, openKey }) => citationMark(id, { open, onClick: () => {
              if (state.openEvidence.has(openKey)) state.openEvidence.delete(openKey);
              else state.openEvidence.add(openKey);
              render({ keepScroll: true });
            } }))
            : inferredMark()),
        evidence.filter((item) => item.open).map((item) => codeBlock(item.id))));
  }));

  const detail = el('article', { class: 'flow-detail' },
    el('header', { class: 'flow-head' },
      el('p', { class: 'flow-eyebrow' }, t('workflowOf', index + 1, flows.length)),
      el('h1', { class: 'flow-title' }, flow.title),
      flow.trigger && el('p', { class: 'flow-trigger' }, el('span', { class: 'muted' }, t('startsFrom')), el('code', {}, flow.trigger)),
      flow.summary && el('p', { class: 'flow-summary' }, flow.summary),
      el('div', { class: 'flow-actions' },
        el('button', { type: 'button', class: 'button', onclick: () => {
          state.flowFocus = flow.id;
          state.selection = null;
          state.search = '';
          location.hash = '#map';
        } }, icon('map'), t('showOnMap')),
        el('span', { class: 'muted' }, flowStats(flow)))),
    steps,
    flow.gaps.length > 0 && el('aside', { class: 'gaps' },
      el('h2', { class: 'gaps-title' }, t('outsideTitle')),
      el('p', { class: 'muted' }, t('outsideBody')),
      el('ul', {}, flow.gaps.map((gap) => el('li', {}, gap)))));

  return el('section', { class: 'flows-view' }, list, detail);
}

function folderGroups(files) {
  const groups = new Map();
  for (const file of files) {
    const dirs = file.path.split('/').slice(0, -1);
    const key = dirs.slice(0, 3).join('/') || t('projectRoot');
    const group = groups.get(key) ?? { key, bytes: 0, files: 0 };
    group.bytes += file.bytes;
    group.files += 1;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.bytes - a.bytes);
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return t('duration', Math.floor(seconds / 60), seconds % 60);
}

function runPanel(metrics) {
  if (!metrics) return null;
  const tokens = num;
  const row = (label, value) => el('li', {}, el('span', {}, label), el('span', { class: 'num' }, value));
  return el('section', { class: 'panel' },
    el('h2', { class: 'panel-title' }, t('lastRun')),
    el('ul', { class: 'reason-list' },
      row(t('runDuration'), formatDuration(metrics.durationMs)),
      row(t('agentCalls'), t('agentCallsValue', metrics.agentCalls, metrics.reusedCalls)),
      row(t('inputTokens'), tokens(metrics.usage.inputTokens)),
      row(t('cachedInput'), tokens(metrics.usage.cachedInputTokens)),
      row(t('outputTokens'), tokens(metrics.usage.outputTokens))));
}

function renderCoverage() {
  const { coverage, warnings, metrics } = state.data;
  const groups = folderGroups(coverage.files);
  const top = groups.slice(0, 10);
  const rest = groups.slice(10);
  const max = Math.max(1, ...top.map((group) => group.bytes));
  const reasons = new Map();
  for (const item of coverage.skipped) reasons.set(item.reason, (reasons.get(item.reason) ?? 0) + 1);
  const cited = coverage.extracted.relations + coverage.extracted.entrypoints;

  const stat = (label, value, note) => el('div', { class: 'stat' }, el('p', { class: 'stat-label' }, label), el('p', { class: 'stat-value' }, value), note && el('p', { class: 'stat-note' }, note));

  const filter = state.fileFilter.toLowerCase();
  const analyzedRows = coverage.files.filter((file) => file.path.toLowerCase().includes(filter));
  const skippedRows = coverage.skipped.filter((item) => `${item.path} ${item.reason}`.toLowerCase().includes(filter));
  const showingAnalyzed = state.fileList === 'analyzed';

  return el('section', { class: 'coverage-view' },
    el('header', { class: 'page-head' },
      el('h1', {}, t('coverageTitle')),
      el('p', { class: 'muted' }, t('coverageBody'))),
    el('div', { class: 'stats' },
      stat(t('filesAnalyzed'), num(coverage.totals.files), formatBytes(coverage.totals.bytes)),
      stat(t('pathsSkipped'), num(coverage.totals.skipped), t('reasons', reasons.size)),
      stat(t('citedFacts'), num(cited), t('fromBatches', coverage.batches)),
      stat(t('secretsRedacted'), num(coverage.redactions), coverage.redactions ? t('replacedBeforeSending') : t('noneFound'))),
    el('div', { class: 'coverage-grid' },
      el('section', { class: 'panel' },
        el('h2', { class: 'panel-title' }, t('whereFrom')),
        el('ol', { class: 'bars' }, top.map((group) => el('li', { class: 'bar-row' },
          el('span', { class: 'bar-label' }, group.key),
          el('span', { class: 'bar-track', 'aria-hidden': 'true' }, el('span', { class: 'bar-fill', style: `width:${Math.max(2, (group.bytes / max) * 100).toFixed(1)}%` })),
          el('span', { class: 'bar-value' }, formatBytes(group.bytes)),
          el('span', { class: 'bar-count' }, t('files', group.files))))),
        rest.length > 0 && el('p', { class: 'muted bars-more' }, t('moreFolders', rest.length, formatBytes(rest.reduce((sum, group) => sum + group.bytes, 0))))),
      el('div', { class: 'coverage-side' },
        runPanel(metrics),
        el('section', { class: 'panel' },
          el('h2', { class: 'panel-title' }, t('skippedTitle')),
          reasons.size
            ? el('ul', { class: 'reason-list' }, [...reasons].sort((a, b) => b[1] - a[1]).map(([reason, count]) => el('li', {}, el('span', {}, t.reason(reason)), el('span', { class: 'num' }, String(count)))))
            : el('p', { class: 'muted' }, t('nothingSkipped'))),
        warnings.length > 0 && el('section', { class: 'panel' },
          el('h2', { class: 'panel-title' }, t('analysisWarnings', warnings.length)),
          el('ul', { class: 'warning-list' }, warnings.map((warning) => el('li', {}, warning)))))),
    el('section', { class: 'panel files-panel' },
      el('div', { class: 'files-toolbar' },
        el('div', { class: 'segmented', role: 'group', 'aria-label': t('fileList') },
          el('button', { type: 'button', 'aria-pressed': String(showingAnalyzed), onclick: () => { state.fileList = 'analyzed'; render({ keepScroll: true }); } }, t('analyzedTab', coverage.files.length)),
          el('button', { type: 'button', 'aria-pressed': String(!showingAnalyzed), onclick: () => { state.fileList = 'skipped'; render({ keepScroll: true }); } }, t('skippedTab', coverage.skipped.length))),
        el('label', { class: 'filter' }, icon('search'), el('input', {
          type: 'search', name: 'path-filter', placeholder: t('filterPaths'), value: state.fileFilter, 'aria-label': t('filterPaths'), id: 'file-filter',
          oninput: (event) => {
            state.fileFilter = event.target.value;
            render({ keepScroll: true, refocus: 'file-filter' });
          },
        }))),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'table' },
          el('thead', {}, el('tr', {}, showingAnalyzed
            ? [el('th', {}, t('colPath')), el('th', { class: 'num' }, t('colLines')), el('th', { class: 'num' }, t('colSize'))]
            : [el('th', {}, t('colPath')), el('th', {}, t('colReason'))])),
          el('tbody', {}, showingAnalyzed
            ? analyzedRows.map((file) => el('tr', {}, el('td', { class: 'path' }, file.path), el('td', { class: 'num' }, num(file.lines)), el('td', { class: 'num' }, formatBytes(file.bytes))))
            : skippedRows.map((item) => el('tr', {}, el('td', { class: 'path' }, item.path), el('td', {}, t.reason(item.reason))))))),
      (showingAnalyzed ? analyzedRows : skippedRows).length === 0 && el('p', { class: 'muted table-empty' }, t('noMatches'))));
}

// ---------- Shell ----------

const TABS = ['map', 'workflows', 'coverage'];

function parseHash() {
  const [tab, arg, ...rest] = location.hash.slice(1).split('/');
  state.tab = TABS.includes(tab) ? tab : 'map';
  if (state.tab === 'workflows' && arg) state.flowId = decodeURIComponent(arg);
  state.route = null;
  if (state.tab === 'map' && rest[0]) {
    if (arg === 'node') state.route = { type: 'component', id: decodeURIComponent(rest[0]) };
    else if (arg === 'link' && /^\d+$/.test(rest[0])) state.route = { type: 'dependency', index: Number(rest[0]) };
  }
}

function render({ keepScroll = false, refocus = null } = {}) {
  const main = $('main');
  const scroll = main.scrollTop;
  $('tabs').replaceChildren(...TABS.map((id) => el('a', {
    href: `#${id}`,
    class: id === state.tab ? 'tab is-active' : 'tab',
    'aria-current': id === state.tab ? 'page' : null,
  }, t.tab(id), id === 'workflows' && el('span', { class: 'tab-count' }, String(state.data.flows.length)))));

  main.dataset.view = state.tab;
  const view = state.tab === 'map' ? renderMap() : state.tab === 'workflows' ? renderWorkflows() : renderCoverage();
  main.replaceChildren(view);
  if (keepScroll) main.scrollTop = scroll;
  if (refocus) {
    const input = $(refocus);
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }
}

async function main() {
  try {
    const response = await fetch('/api/analysis');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.data = await response.json();
  } catch (error) {
    $('main').replaceChildren(el('section', { class: 'empty' }, el('h1', {}, t('loadFailed')), el('p', {}, error.message)));
    return;
  }
  const { project, generatedAt, coverage, components } = state.data;
  const language = state.data.language === 'ko' ? 'ko' : 'en';
  t = createTranslator(language);
  document.documentElement.lang = language;
  $('tabs').setAttribute('aria-label', t('views'));
  $('drawer-close').setAttribute('aria-label', t('closeDetails'));
  document.querySelector('.brand').setAttribute('aria-label', t('brandHome'));
  state.components = new Map(components.map((component) => [component.id, component]));
  document.title = `${project.name} · ai-system-flow`;
  $('project').replaceChildren(
    el('span', { class: 'project-name' }, project.name),
    el('span', { class: 'project-meta' }, `${t('files', coverage.totals.files)} · ${formatDate(generatedAt)}`));
  $('drawer-close').append(icon('close', 18));
  $('drawer-back').append(icon('back', 18));
  $('drawer-back').setAttribute('aria-label', t('back'));
  $('drawer-back').title = t('back');
  $('drawer-back').addEventListener('click', () => history.back());
  $('drawer-close').addEventListener('click', () => closeDrawer());
  $('scrim').addEventListener('click', () => closeDrawer());
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.body.classList.contains('drawer-open')) closeDrawer();
  });
  window.addEventListener('hashchange', () => {
    if (pendingDepth !== null) {
      history.replaceState({ depth: pendingDepth }, '');
      pendingDepth = null;
    }
    const previous = state.tab;
    parseHash();
    if (previous === 'map' && state.tab === 'map' && state.graph) return applyRoute();
    if (previous !== state.tab) {
      hidePanel();
      state.selection = null;
    }
    render();
    if (previous !== state.tab) $('main').scrollTop = 0;
  });
  parseHash();
  render();
}

main();
