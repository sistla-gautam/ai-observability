import {
  $, el, money, count, percent, plural, shortDay, duration, span, signedMoney, cents, modelName, modelColor, setColorOrder, table, barList, showTooltip, hideTooltip, drawDaily, renderDaily, fill, waitsTable, toolsTable,
} from './ui.js';

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const filters = $('filters');
const compare = $('compare');
const DEFAULT_COMPARE = 'claude-sonnet-5-6';
let report;
let latestLoad = 0;

const hours = (hour) => `${String(hour).padStart(2, '0')}:00`;

function drawBusy() {
  const cells = report.busy.flatMap(({ day, hours: counts }) => counts.map((requests, hour) => ({ day, hour, requests })));
  const max = Math.max(...cells.map((c) => c.requests));
  if (!max) return $('busy').replaceChildren(el('p', { class: 'empty' }, 'Nothing in this period.'));
  const busiest = cells.find((c) => c.requests === max);
  const grid = el('div', { class: 'heat', role: 'img', 'aria-label': 'Requests by weekday and hour. The table below holds the numbers.' });
  report.busy.forEach(({ day, hours: counts }) => {
    grid.append(el('span', { class: 'heat-day' }, day));
    counts.forEach((requests, hour) => {
      const cell = el('span', { class: 'heat-cell' });
      // A visible first step, so one request does not look like none.
      if (requests) cell.style.background = `color-mix(in oklab, var(--s1) ${15 + (requests / max) * 85}%, var(--surface))`;
      cell.addEventListener('pointerenter', () => showTooltip(cell, [
        el('div', { class: 'heading' }, `${day} ${hours(hour)} to ${hours((hour + 1) % 24)}`), el('strong', {}, plural(requests, 'request')),
      ]));
      cell.addEventListener('pointerleave', hideTooltip);
      grid.append(cell);
    });
  });
  grid.append(el('span'), ...[0, 6, 12, 18].map((hour) => el('span', { class: 'heat-hour' }, hours(hour))));
  $('busy').replaceChildren(
    el('p', {}, `Busiest: ${busiest.day} from ${hours(busiest.hour)}, with ${plural(busiest.requests, 'request')}.`), grid);
}

function renderWeek() {
  const { current, previous } = report.week;
  const change = previous.cost ? (current.cost - previous.cost) / previous.cost : null;
  const against = change === null ? 'Nothing was used in the seven days before.'
    : Math.abs(change) < 0.01 ? 'About the same as the seven days before.'
    : `${change > 0 ? 'Up' : 'Down'} from ${money(previous.cost)} in the seven days before.`;
  const lines = [
    [`${money(current.cost)} over ${plural(current.sessions, 'session')} and ${plural(current.prompts, 'typed prompt')}.`, against].join(' '),
    current.projects.length
      ? `Most went to ${current.projects.map((p) => `${p.name} (${money(p.cost)})`).join(', ')}.` : '',
    `${plural(current.commits, 'commit')} and ${plural(current.pullRequests, 'pull request')}, ` +
      `against ${count(previous.commits)} and ${count(previous.pullRequests)} the week before.`,
    current.topSession
      ? `The most expensive session was “${current.topSession.title ?? 'Untitled'}”, at ${money(current.topSession.cost)}.` : '',
  ];
  $('week').replaceChildren(
    el('p', { class: 'hint' }, `${shortDay(current.from)} to ${shortDay(current.to)}, whatever period is chosen above`),
    ...lines.filter(Boolean).map((line) => el('p', {}, line)));
}

function renderBudgets() {
  $('budgets').replaceChildren(...(report.budgets.length ? report.budgets.map((b) => {
    const share = b.usedUsd / b.monthlyUsd;
    const fill = el('div', { class: `fill ${share >= 1 ? 'over' : share >= 0.8 ? 'near' : ''}` });
    fill.style.width = `${Math.min(1, share) * 100}%`;
    const remove = el('button', { type: 'button', class: 'link', 'aria-label': `Remove budget for ${b.name}` }, 'Remove');
    remove.addEventListener('click', () => saveBudget(b.project, null));
    const state = share >= 1 ? 'Limit reached. ' : share >= 0.8 ? 'Near the limit. ' : '';
    return el('div', { class: 'bar-row' },
      el('span', { class: 'name' }, b.name),
      el('span', { class: 'amount' }, `${money(b.usedUsd)} of ${money(b.monthlyUsd)}`),
      el('div', { class: 'track' }, fill),
      el('span', { class: 'hint' }, `${state}At this pace the month ends at ${money(b.projectedUsd)}.`), remove);
  }) : [el('p', { class: 'empty' }, 'No budget set. With one, a desktop notification appears at 80% and at 100%.')]));
}

async function saveBudget(project, monthlyUsd) {
  $('budget-error').hidden = true;
  try {
    const response = await fetch('/api/budget', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project, monthlyUsd }),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    $('budget-form').elements.limit.value = '';
    await load();
  } catch (error) {
    $('budget-error').textContent = `Could not save the budget: ${error.message}`;
    $('budget-error').hidden = false;
  }
}

function render() {
  const { total, models, daily } = report;
  const tile = (label, value, detail) => el('div', { class: 'tile' },
    el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), el('div', { class: 'detail' }, detail));
  $('tiles').replaceChildren(
    tile('Cost at API prices', money(total.cost), `${shortDay(report.range.from)} to ${shortDay(report.range.to)}`),
    tile('Sessions', count(total.sessions), plural(total.requests, 'request')),
    tile('Saved by caching', money(total.cacheSavings), `${percent(total.cacheReadShare)} of prompt tokens read from cache`),
    tile('Spent by subagents', money(total.subagentCost), `${percent(total.cost ? total.subagentCost / total.cost : 0)} of cost`));

  $('note').textContent =
    'Costs are what this usage would be at Anthropic API list prices, not what a subscription charges. ' +
    (total.backgroundRequests
      ? `Includes ${money(total.backgroundCost)} for ${plural(total.backgroundRequests, 'background request')} reported by telemetry.`
      : 'Background requests that Claude Code leaves out of its transcripts are not counted.') +
    (total.unpricedRequests
      ? ` ${plural(total.unpricedRequests, 'request')} had no known price and count as $0.` : '');

  const { activity } = report;
  $('activity-card').hidden = !activity;
  if (activity) {
    $('activity').replaceChildren(...[
      ['Lines added', count(activity.linesAdded)],
      ['Lines removed', count(activity.linesRemoved)],
      ['Commits', count(activity.commits)],
      ['Pull requests', count(activity.pullRequests)],
      ['Edits you accepted', count(activity.editsAccepted)],
      ['Edits you rejected', count(activity.editsRejected)],
      ['Edits decided by rules', count(activity.editsAutomatic)],
      ['Your active time', duration(activity.userSeconds)],
      ['Agent active time', duration(activity.agentSeconds)],
    ].map(([label, value]) => el('div', {}, el('dt', {}, label), el('dd', {}, value))));
  }

  renderDaily(daily);
  const number = 'number';
  fill('parts', barList(report.parts.filter((p) => p.cost > 0).sort((a, b) => b.cost - a.cost)));
  fill('models', barList(models.map((m) => ({
    name: `${modelName(m.model)} (${plural(m.requests, 'request')})`, cost: m.cost, color: modelColor(m.model),
    ...(m.priced ? {} : { amount: `${money(m.cost)}, price unknown for some` }),
  }))));
  const bySessions = (items) =>
    barList(items.map((i) => ({ name: `${i.name} (${plural(i.sessions, 'session')})`, cost: i.cost })));
  fill('projects', bySessions(report.projects));
  fill('apps', bySessions(report.apps));
  renderWeek();
  renderBudgets();
  drawBusy();

  const { cache } = report;
  fill('cache', cache.cost ? [
    ...barList([
      { name: 'New content', cost: cache.newContent },
      { name: 'Written again after a pause', cost: cache.afterPause },
      { name: 'Written again for another reason', cost: cache.otherReason },
    ]),
    el('p', { class: 'hint' }, 'The cache expires after five minutes or an hour without use. Coming back later stores the whole conversation again. Other reasons include changing the model or tools partway.'),
    el('div', { class: 'scroll' }, table([
      { label: 'Session', className: 'wide', value: (s) => s.title ?? 'Untitled' },
      { label: 'Written again', className: number, value: (s) => money(s.afterPause + s.otherReason) },
      { label: 'All cache writes', className: number, value: (s) => money(s.cost) },
    ], cache.sessions.slice(0, 5))),
  ] : []);

  const { comparison } = report;
  fill('comparison', comparison?.projects.length ? [table([
    { label: 'Project', className: 'wide', value: (p) => p.name },
    { label: 'Actual', className: number, value: (p) => money(p.cost) },
    { label: modelName(comparison.model), className: number, value: (p) => money(p.other) },
    { label: 'Difference', className: number, value: (p) => signedMoney(p.other - p.cost) },
  ], [...comparison.projects, {
    name: 'Total',
    cost: comparison.projects.reduce((n, p) => n + p.cost, 0),
    other: comparison.projects.reduce((n, p) => n + p.other, 0),
  }])] : []);

  const { labelling } = report;
  const labelled = report.work.some((w) => w.label);
  fill('work', [
    ...(labelled ? barList(report.work.map((w) => ({
      name: `${w.label ?? 'Not labelled'} (${plural(w.prompts, 'prompt')})`, cost: w.cost,
      ...(w.label ? {} : { color: 'var(--other)' }),
    })).sort((a, b) => b.cost - a.cost)) : []),
    el('p', { class: 'hint' }, labelling.on
      ? `Labels come from Claude Haiku and can be wrong. Labelling has cost ${money(labelling.costUsd)} at API prices.` +
        (labelling.waiting ? ` ${plural(labelling.waiting, 'prompt')} not labelled yet.` : '')
      : 'Labelling is off. To turn it on, run: npm run labels on. It sends the text of your prompts to Claude Haiku and saves only the label.'),
  ]);
  const outcomeNames = {
    commit: 'Made a commit or pull request', 'no commit': 'No commit', 'no work expected': 'Questions, research or planning',
  };
  fill('outcomes', total.sessions ? [
    ...barList(report.outcomes.map((o) => ({ name: `${outcomeNames[o.outcome]} (${plural(o.sessions, 'session')})`, cost: o.cost }))),
    el('p', { class: 'hint' }, 'No commit does not mean no result: the work may be in a folder without git, or still going.' +
      (labelled ? '' : ' Questions and research are told apart once prompts are labelled.')),
  ] : []);

  const orDash = (value) => (value === null ? '–' : money(value));
  fill('per-result', report.perResult.length ? [table([
    { label: 'Project', className: 'wide', value: (p) => p.name },
    { label: 'Cost', className: number, value: (p) => money(p.cost) },
    { label: 'Commits', className: number, value: (p) => count(p.commits) },
    { label: 'Per commit', className: number, value: (p) => orDash(p.perCommit) },
    { label: 'Pull requests', className: number, value: (p) => count(p.pullRequests) },
    { label: 'Per pull request', className: number, value: (p) => orDash(p.perPullRequest) },
    { label: 'Per 100 lines', className: number, value: (p) => orDash(p.per100Lines) },
  ], report.perResult)] : []);
  const weeks = report.rework.filter((w) => w.prompts || w.refused || w.interrupted).reverse();
  fill('rework', weeks.length ? [table([
    { label: 'Week from', value: (w) => shortDay(w.week) },
    { label: 'Typed prompts', className: number, value: (w) => count(w.prompts) },
    { label: 'Actions you refused', className: number, value: (w) => count(w.refused) },
    { label: 'Times you interrupted', className: number, value: (w) => count(w.interrupted) },
    { label: 'Asked again', className: number, value: (w) => (w.labelled ? count(w.repeated) : '–') },
  ], weeks), el('p', { class: 'hint' }, 'Asked again counts prompts that repeat an earlier request, as judged by Claude Haiku when it labels them.')] : []);

  const connected = report.servers.filter((s) => s.calls);
  const unused = report.servers.filter((s) => !s.calls);
  fill('servers', connected.length ? [table([
    { label: 'Server', className: 'wide', value: (s) => s.name },
    { label: 'Calls', className: number, value: (s) => count(s.calls) },
    { label: 'Failed or refused', className: number, value: (s) => count(s.problems) },
    { label: 'Sessions with it', className: number, value: (s) => count(s.sessions) },
  ], connected)] : []);
  $('unused').textContent = unused.length ? `Connected but not used: ${unused.map((s) => s.name).join(', ')}.` : '';

  $('waits').replaceChildren(report.waits.length ? waitsTable(report.waits) : el('p', { class: 'empty' }, 'Needs telemetry. Nothing measured in this period.'));

  fill('growth', report.growth.length ? [
    ...barList(report.growth.map((g) => ({ name: `Requests ${g.name} (${count(g.requests)})`, cost: g.costPerRequest, amount: cents(g.costPerRequest) }))),
    el('p', { class: 'hint' }, 'Average cost of a request by how far into its session it came. Subagents are left out.'),
  ] : []);
  $('busy-table').replaceChildren(table([
    { label: 'Hour', value: (hour) => hours(hour) },
    ...report.busy.map(({ day, hours: counts }) => ({ label: day, className: number, value: (hour) => count(counts[hour]) })),
  ], [...Array(24).keys()].filter((hour) => report.busy.some((d) => d.hours[hour]))));

  fill('tools', report.tools.length ? [toolsTable(report.tools)] : []);
  fill('sessions', report.sessions.length ? [table([
    { label: 'Session', className: 'wide', value: (s) => s.title ?? 'Untitled' },
    { label: 'Projects', value: (s) => s.projects.join(', ') },
    { label: 'Last active', value: (s) => new Date(s.lastActive).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone }) },
    { label: 'Length', className: number, value: (s) => span(s.seconds) },
    { label: 'Requests', className: number, value: (s) => count(s.requests) },
    { label: 'Compacted', className: number, value: (s) => count(s.compactions) },
    { label: 'Commits', className: number, value: (s) => count(s.commits) },
    { label: 'Pull requests', className: number, value: (s) => count(s.pullRequests) },
    { label: 'Subagents', className: number, value: (s) => money(s.subagentCost) },
    { label: 'Cost', className: number, value: (s) => money(s.cost) },
  ], report.sessions)] : []);
}

function fillModels() {
  if (compare.options.length) return;
  compare.replaceChildren(...report.pricedModels.map((m) => el('option', { value: m }, modelName(m))));
  compare.value = DEFAULT_COMPARE;
}

function fillProjects(select) {
  const names = report.allProjects.map((path) => path.split('/').pop() || path);
  const chosen = select.value;
  select.replaceChildren(el('option', { value: '' }, 'All projects'), ...report.allProjects.map((path, i) =>
    // Two folders can share a name; show the whole path when they do.
    el('option', { value: path }, names.filter((n) => n === names[i]).length > 1 ? path : names[i])));
  select.value = chosen;
}

async function load() {
  const id = ++latestLoad;
  $('report').classList.add('loading');
  try {
    const query = new URLSearchParams({
      days: filters.elements.days.value, project: filters.elements.project.value, tz: timeZone,
      compare: compare.value || DEFAULT_COMPARE,
    });
    const response = await fetch(`/api/report?${query}`);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    // A slower answer to an earlier filter must not replace a newer one.
    if (id !== latestLoad) return;
    report = body;
    setColorOrder(report.allModels);
    $('message').hidden = true;
    $('report').hidden = false;
    fillProjects(filters.elements.project);
    fillProjects($('budget-form').elements.project);
    fillModels();
    render();
  } catch (error) {
    if (id !== latestLoad) return;
    $('message').textContent = `Could not load usage: ${error.message}`;
    $('message').hidden = false;
  } finally {
    if (id === latestLoad) $('report').classList.remove('loading');
  }
}

filters.addEventListener('change', load);
compare.addEventListener('change', load);
$('budget-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const { project, limit } = event.target.elements;
  saveBudget(project.value, Number(limit.value));
});
addEventListener('resize', () => report && drawDaily(report.daily));
load();
