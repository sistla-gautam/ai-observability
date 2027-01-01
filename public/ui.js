// Shared by the personal and the team dashboard.

const $ = (id) => document.getElementById(id);

/** Text always goes in as text nodes: titles and project names are not trusted HTML. */
function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function colored(className, color) {
  const node = el('span', { class: className });
  node.style.background = color;
  return node;
}

const money = (value) =>
  value > 0 && value < 0.01 ? '<$0.01' : value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const count = (value) => value.toLocaleString('en-US');
const percent = (value) => (value > 0 && value < 0.01 ? '<1%' : `${Math.round(value * 100)}%`);
const plural = (value, word) => `${count(value)} ${word}${value === 1 ? '' : 's'}`;
const shortDay = (day) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

function duration(seconds) {
  const minutes = Math.round(seconds / 60);
  if (seconds > 0 && minutes === 0) return '<1 min';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** From the first request to the last, which can be days for a session that was picked up again. */
const span = (seconds) => (seconds < 86_400 ? duration(seconds) : plural(Math.round(seconds / 86_400), 'day'));
const signedMoney = (value) => (Math.abs(value) < 0.005 ? '$0.00' : `${value > 0 ? '+' : '−'}${money(Math.abs(value))}`);
const cents = (value) => `$${value.toFixed(3)}`;

/** `claude-opus-5-6` -> `Opus 5.6` */
function modelName(model) {
  const match = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/);
  if (!match) return model;
  const [, family, major, minor] = match;
  return `${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}`;
}

let colorOrder = [];

/** A model keeps its colour whatever the filters show. Past eight, models share a neutral. */
function setColorOrder(models) {
  colorOrder = models;
}

function modelColor(model) {
  const index = colorOrder.indexOf(model);
  return index >= 0 && index < 8 ? `var(--s${index + 1})` : 'var(--other)';
}

function table(columns, rows) {
  const cell = (tag, column, content) => el(tag, column.className ? { class: column.className } : {}, content);
  return el('table', {},
    el('thead', {}, el('tr', {}, ...columns.map((c) => cell('th', c, c.label)))),
    el('tbody', {}, ...rows.map((row) => el('tr', {}, ...columns.map((c) => cell('td', c, c.value(row)))))));
}

function barList(rows) {
  const max = Math.max(...rows.map((r) => r.cost));
  return rows.map((row) => {
    const fill = el('div', { class: 'fill' });
    fill.style.width = `${max ? (row.cost / max) * 100 : 0}%`;
    if (row.color) fill.style.background = row.color;
    return el('div', { class: 'bar-row' },
      el('span', { class: 'name' }, row.name),
      el('span', { class: 'amount' }, row.amount ?? money(row.cost)),
      el('div', { class: 'track' }, fill));
  });
}

function dayTooltip(day) {
  const models = Object.entries(day.models).sort((a, b) => b[1] - a[1]);
  return [
    el('div', { class: 'heading' }, shortDay(day.day)),
    el('strong', {}, money(day.cost)),
    ...models.map(([model, cost]) =>
      el('div', {}, colored('key', modelColor(model)), el('strong', {}, money(cost)), ` ${modelName(model)}`)),
  ];
}

function showTooltip(target, content) {
  const tooltip = $('tooltip');
  tooltip.replaceChildren(...content);
  tooltip.hidden = false;
  const anchor = target.getBoundingClientRect();
  const { width, height } = tooltip.getBoundingClientRect();
  const right = anchor.right + 8;
  tooltip.style.left = `${Math.max(8, right + width > innerWidth - 8 ? anchor.left - width - 8 : right)}px`;
  tooltip.style.top = `${Math.max(8, Math.min(anchor.top, innerHeight - height - 8))}px`;
}

const hideTooltip = () => { $('tooltip').hidden = true; };

function niceStep(max) {
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map((n) => n * power).find((step) => step >= rough);
}

function drawDaily(daily) {
  hideTooltip();
  const max = Math.max(...daily.map((d) => d.cost));
  if (!max) return $('daily').replaceChildren(el('p', { class: 'empty' }, 'No cost in this period.'));

  const width = Math.max(280, $('daily').clientWidth);
  const left = 48, plot = 200, top = 10;
  const step = niceStep(max);
  const ceiling = Math.ceil(max / step - 1e-9) * step;
  const y = (value) => top + plot - (value / ceiling) * plot;
  const slot = (width - left) / daily.length;
  const bar = Math.min(24, Math.max(1, slot - 2));
  const chart = svg('svg', { height: top + plot + 24, role: 'group', 'aria-label': 'Cost per day, stacked by model' });

  for (let i = 0; i <= Math.round(ceiling / step); i++) {
    const at = y(i * step);
    const label = `$${(i * step).toFixed(step < 1 ? 2 : 0)}`;
    chart.append(
      svg('line', { x1: left, x2: width, y1: at, y2: at, class: i ? 'grid' : 'baseline' }),
      svg('text', { x: left - 8, y: at + 4, 'text-anchor': 'end' }, label));
  }

  const labelEvery = Math.ceil(56 / slot);
  daily.forEach((day, i) => {
    const x = left + i * slot + (slot - bar) / 2;
    const group = svg('g', {
      class: 'day', tabindex: 0, role: 'img', 'aria-label': `${shortDay(day.day)}: ${money(day.cost)}`,
    });
    group.append(svg('rect', { class: 'hit', x: left + i * slot, y: top, width: slot, height: plot }));
    const parts = colorOrder.filter((m) => day.models[m] > 0);
    let base = 0;
    parts.forEach((model, n) => {
      const bottom = y(base) - (n ? 2 : 0);
      base += day.models[model];
      const height = Math.max(0.5, bottom - y(base));
      const r = n === parts.length - 1 ? Math.min(4, bar / 2, height) : 0;
      const path = svg('path', {
        d: `M${x},${bottom}v${r - height}q0,${-r} ${r},${-r}h${bar - 2 * r}q${r},0 ${r},${r}v${height - r}z`,
      });
      path.style.fill = modelColor(model);
      group.append(path);
    });
    group.addEventListener('pointerenter', () => showTooltip(group, dayTooltip(day)));
    group.addEventListener('pointerleave', hideTooltip);
    group.addEventListener('focus', () => showTooltip(group, dayTooltip(day)));
    group.addEventListener('blur', hideTooltip);
    chart.append(group);
    // Counted back from the last day, so today is always labelled.
    if ((daily.length - 1 - i) % labelEvery === 0) {
      const last = i === daily.length - 1 && daily.length > 1;
      chart.append(svg('text', {
        x: last ? width : left + (i + 0.5) * slot, y: top + plot + 18, 'text-anchor': last ? 'end' : 'middle',
      }, shortDay(day.day)));
    }
  });
  $('daily').replaceChildren(chart);
}

/** The legend, chart and table of cost per day. */
function renderDaily(daily) {
  const used = colorOrder.filter((m) => daily.some((d) => d.models[m] > 0));
  $('legend').replaceChildren(...(used.length > 1
    ? used.map((m) => el('span', {}, colored('swatch', modelColor(m)), modelName(m))) : []));
  drawDaily(daily);
  $('daily-table').replaceChildren(table([
    { label: 'Day', value: (d) => shortDay(d.day) },
    ...used.map((m) => ({ label: modelName(m), className: 'number', value: (d) => money(d.models[m] ?? 0) })),
    { label: 'Total', className: 'number', value: (d) => money(d.cost) },
  ], daily.filter((d) => d.cost).reverse()));
}

/** Puts content in a card, or says that there is none. */
const fill = (id, nodes) => $(id).replaceChildren(
  ...(nodes.length ? nodes : [el('p', { class: 'empty' }, 'Nothing in this period.')]));

/** Seconds a person waited, such as `4.2 s`. */
const wait = (seconds) => (seconds < 60 ? `${seconds.toFixed(1)} s` : duration(seconds));

const waitsTable = (waits) => table([
  { label: 'Model', className: 'wide', value: (w) => modelName(w.model) },
  { label: 'Requests', className: 'number', value: (w) => count(w.requests) },
  { label: 'Typical', className: 'number', value: (w) => wait(w.typical) },
  { label: 'Slowest 5%', className: 'number', value: (w) => `over ${wait(w.slow)}` },
  { label: 'Slowest', className: 'number', value: (w) => wait(w.slowest) },
], waits);

const toolsTable = (tools, refusedLabel = 'Refused by you') => table([
  { label: 'Tool', className: 'wide', value: (t) => t.name },
  { label: 'Calls', className: 'number', value: (t) => count(t.calls) },
  { label: 'Failed', className: 'number', value: (t) => (t.failed ? `${count(t.failed)} (${percent(t.failed / t.calls)})` : '0') },
  { label: refusedLabel, className: 'number', value: (t) => count(t.refusedByUser) },
  { label: 'Refused by a rule', className: 'number', value: (t) => count(t.refusedByRule) },
], tools.slice(0, 12));

export {
  $, el, colored, money, count, percent, plural, shortDay, duration, span, signedMoney, cents, modelName, modelColor,
  setColorOrder, table, barList, showTooltip, hideTooltip, drawDaily, renderDaily, fill, waitsTable, toolsTable,
};
