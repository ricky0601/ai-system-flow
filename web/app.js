// Every value in the analysis comes from an agent that read untrusted code, so
// data is only ever inserted with textContent or attributes, never as HTML.
// innerHTML is used solely for the constant icon paths below.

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
};

const LANES = [
  { label: 'Entry', kinds: ['entrypoint'] },
  { label: 'Interface', kinds: ['ui', 'api'] },
  { label: 'Logic', kinds: ['service', 'module', 'worker', 'job'] },
  { label: 'Data', kinds: ['datastore', 'queue', 'config'] },
  { label: 'External and platform', kinds: ['external', 'infrastructure'] },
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

const plural = (count, word, many = `${word}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? word : many}`;
const componentName = (id) => (id ? state.components.get(id)?.name ?? id : 'Unknown component');

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
}

function citationMark(id, { onClick, open = false } = {}) {
  const evidence = state.data.evidence[id];
  const label = evidence ? `${evidence.file}:${evidence.line}` : id;
  const content = [el('span', { class: 'cite-sign', 'aria-hidden': 'true' }, '§'), el('span', { class: 'cite-path' }, label)];
  if (!onClick) return el('span', { class: 'cite' }, content);
  return el('button', { type: 'button', class: 'cite', 'aria-expanded': String(open), onclick: onClick }, content);
}

function inferredMark() {
  return el('span', { class: 'inferred-mark' }, 'Inferred');
}

function codeBlock(id) {
  const evidence = state.data.evidence[id];
  if (!evidence) return el('p', { class: 'muted' }, `Evidence ${id} is missing from this analysis`);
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

function closeDrawer({ keepSelection = false } = {}) {
  const drawer = $('drawer');
  drawer.classList.remove('is-open');
  drawer.inert = true;
  document.body.classList.remove('drawer-open');
  if (!keepSelection && state.selection) {
    state.selection = null;
    applyHighlight();
  }
}

function section(title, ...content) {
  return el('section', { class: 'drawer-section' }, el('h3', { class: 'section-label' }, title), ...content);
}

function connectionRow(dep, direction) {
  const other = direction === 'out' ? dep.to : dep.from;
  return el('li', {}, el('button', { type: 'button', class: 'row-button', onclick: () => selectDependency(dep) },
    el('span', { class: 'row-main' }, el('span', { class: 'row-arrow', 'aria-hidden': 'true' }, direction === 'out' ? '→' : '←'), componentName(other)),
    el('span', { class: 'row-meta' }, dep.status === 'inferred' ? 'inferred' : dep.kind.replace('_', ' '))));
}

function showComponentDetails(component) {
  const deps = state.data.dependencies;
  const outgoing = deps.filter((dep) => dep.from === component.id);
  const incoming = deps.filter((dep) => dep.to === component.id);
  openDrawer({
    eyebrow: component.kind,
    title: component.name,
    body: [
      component.description && el('p', { class: 'drawer-lead' }, component.description),
      el('p', { class: 'mono-meta' }, component.id),
      section(`Calls and uses · ${outgoing.length}`, outgoing.length ? el('ul', { class: 'rows' }, outgoing.map((dep) => connectionRow(dep, 'out'))) : el('p', { class: 'muted' }, 'No outgoing connections')),
      section(`Used by · ${incoming.length}`, incoming.length ? el('ul', { class: 'rows' }, incoming.map((dep) => connectionRow(dep, 'in'))) : el('p', { class: 'muted' }, 'No incoming connections')),
      section(`Files · ${component.files.length}`, component.files.length ? el('ul', { class: 'file-list' }, component.files.map((file) => el('li', {}, file))) : el('p', { class: 'muted' }, 'No files listed')),
    ],
  });
}

function showDependencyDetails(dep) {
  openDrawer({
    eyebrow: dep.kind.replace('_', ' '),
    title: `${componentName(dep.from)} → ${componentName(dep.to)}`,
    body: [
      dep.label && el('p', { class: 'drawer-lead' }, dep.label),
      dep.status === 'inferred'
        ? el('p', { class: 'note' }, inferredMark(), ' The agent found no line of code that shows this connection directly')
        : section(`Evidence · ${dep.evidence.length}`, dep.evidence.map(codeBlock)),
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
  const lanes = LANES.map((lane) => ({ ...lane, nodes: [] }));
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
  const root = svg('svg', { class: 'graph', role: 'group', 'aria-label': 'Architecture map' });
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
    const group = svg('g', { class: `node kind-${component.kind}`, transform: `translate(${p.x},${p.y})`, tabindex: 0, role: 'button', 'aria-label': `${component.name}, ${component.kind}` });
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
    meta.textContent = `${component.kind} · ${plural(component.files.length, 'file')}`;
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
  if (count) count.textContent = state.search ? plural(nodes.size, 'match', 'matches') : '';
}

function selectComponent(id) {
  const component = state.components.get(id);
  if (!component) return;
  state.selection = { type: 'component', id };
  applyHighlight();
  showComponentDetails(component);
}

function selectDependency(dep) {
  const index = state.data.dependencies.indexOf(dep);
  state.selection = { type: 'dependency', index };
  applyHighlight();
  showDependencyDetails(dep);
}

function clearMapFocus() {
  state.selection = null;
  closeDrawer({ keepSelection: true });
  applyHighlight();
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

function fitToBox(box, maxScale = 1) {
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
  if (!components.length) return el('section', { class: 'empty' }, el('h1', {}, 'No components found'), el('p', {}, 'The agent did not identify any architecture components in the analyzed files'));
  if (!state.graph) buildGraph();

  const inferred = dependencies.filter((dep) => dep.status === 'inferred').length;
  const summaryText = el('p', { class: 'summary-text is-clamped', id: 'summary-text' }, overview || 'No overview was produced');
  const toggle = el('button', { type: 'button', class: 'text-button', hidden: true, onclick: () => {
    const clamped = summaryText.classList.toggle('is-clamped');
    toggle.textContent = clamped ? 'More' : 'Less';
  } }, 'More');

  const summary = el('div', { class: 'map-summary' },
    el('div', { class: 'summary-copy' }, summaryText,
      el('div', { class: 'summary-links' }, toggle,
        warnings.length > 0 && el('a', { class: 'summary-warning', href: '#coverage' }, plural(warnings.length, 'analysis warning')))),
    el('dl', { class: 'summary-stats' },
      el('div', {}, el('dt', {}, 'Components'), el('dd', {}, String(components.length))),
      el('div', {}, el('dt', {}, 'Connections'), el('dd', {}, String(dependencies.length))),
      el('div', {}, el('dt', {}, 'Inferred'), el('dd', { class: inferred ? 'is-inferred' : '' }, String(inferred))),
      el('div', {}, el('dt', {}, 'Workflows'), el('dd', {}, el('a', { href: '#workflows' }, String(flows.length))))));

  const searchInput = el('input', {
    type: 'search', name: 'component-search', class: 'search-input', placeholder: 'Find a component', value: state.search, 'aria-label': 'Find a component',
    oninput: (event) => {
      state.search = event.target.value.trim();
      if (state.search) {
        state.selection = null;
        state.flowFocus = null;
        closeDrawer({ keepSelection: true });
        renderFocusBanner();
      }
      applyHighlight();
    },
    onkeydown: (event) => {
      if (event.key === 'Enter') {
        const { nodes } = focusSets();
        const first = [...nodes][0];
        if (first) {
          fitToNodes([...nodes]);
          selectComponent(first);
        }
      } else if (event.key === 'Escape') {
        event.target.value = '';
        state.search = '';
        applyHighlight();
      }
    },
  });

  const canvas = el('div', { class: 'map-canvas', tabindex: 0, 'aria-label': 'Architecture map. Drag to pan, hold Ctrl or Command and scroll to zoom, press 0 to fit' },
    state.graph.root,
    el('div', { class: 'map-overlay map-search' }, icon('search'), searchInput, el('span', { class: 'search-count', id: 'search-count' })),
    el('div', { class: 'map-overlay map-banner', id: 'map-banner' }),
    el('div', { class: 'map-overlay map-legend' },
      el('span', {}, el('i', { class: 'legend-line' }), 'Cited in code'),
      el('span', {}, el('i', { class: 'legend-line is-inferred' }), 'Inferred')),
    el('div', { class: 'map-overlay map-zoom' },
      el('button', { type: 'button', class: 'icon-button', 'aria-label': 'Zoom out', onclick: () => zoomCenter(1 / 1.2) }, icon('minus')),
      el('span', { class: 'zoom-level', id: 'zoom-level' }, '100%'),
      el('button', { type: 'button', class: 'icon-button', 'aria-label': 'Zoom in', onclick: () => zoomCenter(1.2) }, icon('plus')),
      el('button', { type: 'button', class: 'icon-button', 'aria-label': 'Fit map to screen', title: 'Fit (0)', onclick: () => { state.viewTouched = false; fitAll(); } }, icon('fit'))));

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
    applyHighlight();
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
    el('span', { class: 'banner-label' }, 'Workflow'),
    el('a', { href: `#workflows/${encodeURIComponent(flow.id)}` }, flow.title),
    el('button', { type: 'button', class: 'icon-button', 'aria-label': 'Stop highlighting this workflow', onclick: () => {
      state.flowFocus = null;
      renderFocusBanner();
      applyHighlight();
    } }, icon('close')));
}

function flowStats(flow) {
  const inferred = flow.steps.filter((step) => step.status !== 'verified').length;
  return inferred ? `${plural(flow.steps.length, 'step')} · ${inferred} inferred` : `${plural(flow.steps.length, 'step')} · all cited`;
}

function renderWorkflows() {
  const { flows } = state.data;
  if (!flows.length) return el('section', { class: 'empty' }, el('h1', {}, 'No workflows found'), el('p', {}, 'The agent did not identify a workflow that starts from a concrete entrypoint'));
  const flow = flows.find((f) => f.id === state.flowId) ?? flows[0];
  const index = flows.indexOf(flow);

  const list = el('nav', { class: 'flow-index', 'aria-label': 'Workflows' },
    el('h2', { class: 'section-label' }, `Workflows · ${flows.length}`),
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
            : el('span', { class: 'route-component is-unknown' }, 'Unknown component'),
          component && el('span', { class: 'route-kind' }, component.kind)),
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
      el('p', { class: 'flow-eyebrow' }, `Workflow ${index + 1} of ${flows.length}`),
      el('h1', { class: 'flow-title' }, flow.title),
      flow.trigger && el('p', { class: 'flow-trigger' }, el('span', { class: 'muted' }, 'Starts from'), el('code', {}, flow.trigger)),
      flow.summary && el('p', { class: 'flow-summary' }, flow.summary),
      el('div', { class: 'flow-actions' },
        el('button', { type: 'button', class: 'button', onclick: () => {
          state.flowFocus = flow.id;
          state.selection = null;
          state.search = '';
          location.hash = '#map';
        } }, icon('map'), 'Show on map'),
        el('span', { class: 'muted' }, flowStats(flow)))),
    steps,
    flow.gaps.length > 0 && el('aside', { class: 'gaps' },
      el('h2', { class: 'gaps-title' }, 'Outside this folder'),
      el('p', { class: 'muted' }, 'Parts of this workflow that the analyzed files cannot confirm'),
      el('ul', {}, flow.gaps.map((gap) => el('li', {}, gap)))));

  return el('section', { class: 'flows-view' }, list, detail);
}

function folderGroups(files) {
  const groups = new Map();
  for (const file of files) {
    const dirs = file.path.split('/').slice(0, -1);
    const key = dirs.slice(0, 3).join('/') || 'Project root';
    const group = groups.get(key) ?? { key, bytes: 0, files: 0 };
    group.bytes += file.bytes;
    group.files += 1;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.bytes - a.bytes);
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

function runPanel(metrics) {
  if (!metrics) return null;
  const tokens = (n) => n.toLocaleString('en-US');
  const row = (label, value) => el('li', {}, el('span', {}, label), el('span', { class: 'num' }, value));
  return el('section', { class: 'panel' },
    el('h2', { class: 'panel-title' }, 'Last run'),
    el('ul', { class: 'reason-list' },
      row('Duration', formatDuration(metrics.durationMs)),
      row('Agent calls', `${metrics.agentCalls} new · ${metrics.reusedCalls} reused`),
      row('Input tokens', tokens(metrics.usage.inputTokens)),
      row('Cached input', tokens(metrics.usage.cachedInputTokens)),
      row('Output tokens', tokens(metrics.usage.outputTokens))));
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
      el('h1', {}, 'Coverage'),
      el('p', { class: 'muted' }, 'What the agent read from this folder, and what it left out')),
    el('div', { class: 'stats' },
      stat('Files analyzed', coverage.totals.files.toLocaleString('en-US'), formatBytes(coverage.totals.bytes)),
      stat('Paths skipped', coverage.totals.skipped.toLocaleString('en-US'), plural(reasons.size, 'reason')),
      stat('Cited facts', cited.toLocaleString('en-US'), `from ${plural(coverage.batches, 'agent batch', 'agent batches')}`),
      stat('Secrets redacted', coverage.redactions.toLocaleString('en-US'), coverage.redactions ? 'replaced before sending' : 'none found')),
    el('div', { class: 'coverage-grid' },
      el('section', { class: 'panel' },
        el('h2', { class: 'panel-title' }, 'Where the text came from'),
        el('ol', { class: 'bars' }, top.map((group) => el('li', { class: 'bar-row' },
          el('span', { class: 'bar-label' }, group.key),
          el('span', { class: 'bar-track', 'aria-hidden': 'true' }, el('span', { class: 'bar-fill', style: `width:${Math.max(2, (group.bytes / max) * 100).toFixed(1)}%` })),
          el('span', { class: 'bar-value' }, formatBytes(group.bytes)),
          el('span', { class: 'bar-count' }, plural(group.files, 'file'))))),
        rest.length > 0 && el('p', { class: 'muted bars-more' }, `${plural(rest.length, 'more folder')} · ${formatBytes(rest.reduce((sum, group) => sum + group.bytes, 0))}`)),
      el('div', { class: 'coverage-side' },
        runPanel(metrics),
        el('section', { class: 'panel' },
          el('h2', { class: 'panel-title' }, 'Skipped'),
          reasons.size
            ? el('ul', { class: 'reason-list' }, [...reasons].sort((a, b) => b[1] - a[1]).map(([reason, count]) => el('li', {}, el('span', {}, reason), el('span', { class: 'num' }, String(count)))))
            : el('p', { class: 'muted' }, 'Nothing was skipped')),
        warnings.length > 0 && el('section', { class: 'panel' },
          el('h2', { class: 'panel-title' }, plural(warnings.length, 'Analysis warning')),
          el('ul', { class: 'warning-list' }, warnings.map((warning) => el('li', {}, warning)))))),
    el('section', { class: 'panel files-panel' },
      el('div', { class: 'files-toolbar' },
        el('div', { class: 'segmented', role: 'group', 'aria-label': 'File list' },
          el('button', { type: 'button', 'aria-pressed': String(showingAnalyzed), onclick: () => { state.fileList = 'analyzed'; render({ keepScroll: true }); } }, `Analyzed · ${coverage.files.length}`),
          el('button', { type: 'button', 'aria-pressed': String(!showingAnalyzed), onclick: () => { state.fileList = 'skipped'; render({ keepScroll: true }); } }, `Skipped · ${coverage.skipped.length}`)),
        el('label', { class: 'filter' }, icon('search'), el('input', {
          type: 'search', name: 'path-filter', placeholder: 'Filter paths', value: state.fileFilter, 'aria-label': 'Filter paths', id: 'file-filter',
          oninput: (event) => {
            state.fileFilter = event.target.value;
            render({ keepScroll: true, refocus: 'file-filter' });
          },
        }))),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'table' },
          el('thead', {}, el('tr', {}, showingAnalyzed
            ? [el('th', {}, 'Path'), el('th', { class: 'num' }, 'Lines'), el('th', { class: 'num' }, 'Size')]
            : [el('th', {}, 'Path'), el('th', {}, 'Reason')])),
          el('tbody', {}, showingAnalyzed
            ? analyzedRows.map((file) => el('tr', {}, el('td', { class: 'path' }, file.path), el('td', { class: 'num' }, file.lines.toLocaleString('en-US')), el('td', { class: 'num' }, formatBytes(file.bytes))))
            : skippedRows.map((item) => el('tr', {}, el('td', { class: 'path' }, item.path), el('td', {}, item.reason)))))),
      (showingAnalyzed ? analyzedRows : skippedRows).length === 0 && el('p', { class: 'muted table-empty' }, 'No paths match this filter')));
}

// ---------- Shell ----------

const TABS = [
  ['map', 'Map'],
  ['workflows', 'Workflows'],
  ['coverage', 'Coverage'],
];

function parseHash() {
  const [tab, arg] = location.hash.slice(1).split('/');
  state.tab = TABS.some(([id]) => id === tab) ? tab : 'map';
  if (state.tab === 'workflows' && arg) state.flowId = decodeURIComponent(arg);
}

function render({ keepScroll = false, refocus = null } = {}) {
  const main = $('main');
  const scroll = main.scrollTop;
  $('tabs').replaceChildren(...TABS.map(([id, label]) => el('a', {
    href: `#${id}`,
    class: id === state.tab ? 'tab is-active' : 'tab',
    'aria-current': id === state.tab ? 'page' : null,
  }, label, id === 'workflows' && el('span', { class: 'tab-count' }, String(state.data.flows.length)))));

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
    $('main').replaceChildren(el('section', { class: 'empty' }, el('h1', {}, 'Could not load the analysis'), el('p', {}, error.message)));
    return;
  }
  const { project, generatedAt, coverage, components } = state.data;
  state.components = new Map(components.map((component) => [component.id, component]));
  document.title = `${project.name} · Flowvellum`;
  $('project').replaceChildren(
    el('span', { class: 'project-name' }, project.name),
    el('span', { class: 'project-meta' }, `${plural(coverage.totals.files, 'file')} · ${formatDate(generatedAt)}`));
  $('drawer-close').append(icon('close', 18));
  $('drawer-close').addEventListener('click', () => closeDrawer());
  $('scrim').addEventListener('click', () => closeDrawer());
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.body.classList.contains('drawer-open')) closeDrawer();
  });
  window.addEventListener('hashchange', () => {
    const previous = state.tab;
    parseHash();
    if (previous !== state.tab) closeDrawer({ keepSelection: state.tab === 'map' });
    render();
    if (previous !== state.tab) $('main').scrollTop = 0;
  });
  parseHash();
  render();
}

main();
