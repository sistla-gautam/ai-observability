import {
  $, barList, count, drawDaily, duration, el, fill, modelColor, modelName, money, percent, plural, renderDaily,
  setColorOrder, table, toolsTable, waitsTable,
} from './ui.js';

const filters = $('filters');
const number = 'number';
const TOOL_NAMES = { cursor: 'Cursor', copilot: 'GitHub Copilot', copilot_activity: 'GitHub Copilot activity' };
const PROBLEMS = {
  domain: 'That Google account does not belong to this company. Choose your work account.',
  blocked: 'Your access was removed. Ask an admin.',
  expired: 'That sign-in took too long or was started in another browser. Try again.',
  google: 'Google did not complete the sign-in. Try again.',
};
let me;
let report;
let latestLoad = 0;

class SignedOut extends Error {}

async function call(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const answer = await response.json();
  if (response.status === 401) throw new SignedOut();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

function show(error) {
  if (error instanceof SignedOut) {
    $('app').hidden = true;
    $('sign-in').hidden = false;
    return;
  }
  $('message').textContent = error.message;
  $('message').hidden = false;
}

/** Runs something a person asked for, and says so if it fails. */
async function attempt(work) {
  $('message').hidden = true;
  try {
    await work();
  } catch (error) {
    show(error);
  }
}

const day = (time) => (time ? new Date(time).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Never');
const used = (charge) => (charge ? money(charge.used) : '–');

function button(label, name, work, danger = false) {
  const node = el('button', { type: 'button', class: danger ? 'link danger' : 'link', 'aria-label': `${label}: ${name}` }, label);
  node.addEventListener('click', () => attempt(work));
  return node;
}

function renderReport() {
  const { total, activity } = report;
  setColorOrder(report.allModels);
  const tile = (label, value, detail) => el('div', { class: 'tile' },
    el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), el('div', { class: 'detail' }, detail));
  $('tiles').replaceChildren(
    tile('Claude Code', money(total.cost), 'At API list prices'),
    // Kept apart on purpose: these are amounts charged, not list prices.
    ...report.otherTools.filter((t) => t.total).map((t) =>
      tile(TOOL_NAMES[t.source], money(t.total.used), `${money(t.total.charged)} charged beyond the plan`)),
    tile('Sessions', count(total.sessions), plural(total.requests, 'request')),
    tile('Saved by caching', money(total.cacheSavings), `${percent(total.cacheReadShare)} of prompt tokens read from cache`));
  $('note').textContent = `${report.range.from} to ${report.range.to}. Tools are not added together, because each counts cost its own way.` +
    (total.unpricedRequests ? ` ${plural(total.unpricedRequests, 'request')} had no known price and count as $0.` : '');

  renderDaily(report.daily);
  fill('people', report.people.length ? [table([
    { label: 'Person', className: 'wide', value: (p) => p.name },
    { label: 'Claude Code', className: number, value: (p) => money(p.cost) },
    ...report.otherTools.filter((t) => t.total).map((t) => ({
      label: TOOL_NAMES[t.source], className: number, value: (p) => used(p[t.source]),
    })),
    { label: 'Sessions', className: number, value: (p) => count(p.sessions) },
    { label: 'Prompts', className: number, value: (p) => count(p.prompts) },
    { label: 'Commits', className: number, value: (p) => count(p.commits) },
    { label: 'Pull requests', className: number, value: (p) => count(p.pullRequests) },
  ], report.people)] : []);
  fill('projects', report.projects.length ? [table([
    { label: 'Project', className: 'wide', value: (p) => p.name },
    { label: 'Cost', className: number, value: (p) => money(p.cost) },
    { label: 'People', className: number, value: (p) => count(p.people) },
    { label: 'Sessions', className: number, value: (p) => count(p.sessions) },
    { label: 'Commits', className: number, value: (p) => count(p.commits) },
    { label: 'Per commit', className: number, value: (p) => (p.commits ? money(p.cost / p.commits) : '–') },
    { label: 'Pull requests', className: number, value: (p) => count(p.pullRequests) },
    { label: 'Lines changed', className: number, value: (p) => count(p.lines) },
  ], report.projects)] : []);
  fill('parts', barList(report.parts.filter((p) => p.cost > 0).sort((a, b) => b.cost - a.cost)));
  fill('models', barList(report.models.map((m) => ({
    name: `${modelName(m.model)} (${plural(m.requests, 'request')})`, cost: m.cost, color: modelColor(m.model),
    ...(m.priced ? {} : { amount: `${money(m.cost)}, price unknown for some` }),
  }))));
  fill('apps', barList(report.apps.map((a) => ({ name: `${a.name} (${plural(a.sessions, 'session')})`, cost: a.cost }))));
  fill('waits', report.waits.length ? [waitsTable(report.waits)] : []);
  fill('tools', report.tools.length ? [toolsTable(report.tools, 'Refused by the person')] : []);
  $('activity').replaceChildren(...[
    ['Prompts', activity.prompts], ['Commits', activity.commits], ['Pull requests', activity.pullRequests],
    ['Lines added', activity.linesAdded], ['Lines removed', activity.linesRemoved], ['Times compacted', activity.compactions],
  ].map(([label, value]) => el('div', {}, el('dt', {}, label), el('dd', {}, count(value)))));

  $('other-tools').replaceChildren(...report.otherTools.filter((t) => t.total).flatMap((t) => [
    el('h2', {}, TOOL_NAMES[t.source]),
    el('p', { class: 'note' }, t.source === 'cursor'
      ? 'From Cursor\'s Admin API. "Used" is the model cost Cursor reports. "Charged" is what it billed.'
      : 'From GitHub\'s billing API, in whole UTC days. "Used" is before what the plan includes. "Charged" is after.'),
    el('section', { class: 'card' }, el('h3', {}, 'By model'), el('div', { class: 'scroll' }, table([
      { label: 'Model', className: 'wide', value: (m) => m.model },
      { label: 'Tokens', className: number, value: (m) => count(m.tokens) },
      { label: 'Used', className: number, value: (m) => money(m.used) },
      { label: 'Charged', className: number, value: (m) => money(m.charged) },
    ], t.models)),
    ...(t.unmatched.length ? [el('p', { class: 'hint' }, `Includes usage nobody here is matched to: ${t.unmatched.join(', ')}.`)] : [])),
  ]), ...(report.copilotActivity.length ? [el('section', { class: 'card' }, el('h3', {}, 'Copilot activity'), el('div', { class: 'scroll' }, table([
    { label: 'Person', className: 'wide', value: (c) => c.name },
    { label: 'Prompts', className: number, value: (c) => count(c.prompts) },
    { label: 'Suggestions', className: number, value: (c) => count(c.suggestions) },
    { label: 'Accepted', className: number, value: (c) => count(c.accepted) },
    { label: 'Lines added', className: number, value: (c) => count(c.linesAdded) },
  ], report.copilotActivity)))] : []));

  const project = filters.elements.project;
  const chosen = project.value;
  const names = report.allProjects.map((p) => p.name);
  project.replaceChildren(el('option', { value: '*' }, 'All projects'), ...report.allProjects.map((p) =>
    // Two repositories can share a name; show where each is when they do.
    el('option', { value: p.path }, names.filter((n) => n === p.name).length > 1 ? p.path : p.name)));
  project.value = chosen;
  if (project.selectedIndex < 0) project.value = '*';
}

async function loadReport() {
  const id = ++latestLoad;
  $('usage').classList.add('loading');
  try {
    const { days, person, project } = filters.elements;
    const query = new URLSearchParams({ days: days.value });
    if (person.value) query.set('person', person.value);
    if (project.value !== '*') query.set('project', project.value);
    const body = await call(`/api/report?${query}`);
    // A slower answer to an earlier filter must not replace a newer one.
    if (id !== latestLoad) return;
    report = body;
    renderReport();
  } finally {
    if (id === latestLoad) $('usage').classList.remove('loading');
  }
}

async function loadMe() {
  me = await call('/api/me');
  $('title').textContent = `${me.company}: AI usage`;
  $('admin-tab').hidden = $('person-filter').hidden = $('people-card').hidden = !me.admin;
  $('stored').replaceChildren(
    el('p', {}, `Signed in as ${me.name} (${me.email}).`),
    el('p', {}, 'Stored: the time, model, app, repository, token counts and duration of each request; counts of prompts, tool calls, compactions, commits, pull requests and lines; and what Cursor and Copilot report about you, if your company uses them.'),
    el('p', {}, 'Never stored: prompts, replies, code, commands, file names or session titles.'),
    el('p', {}, `Besides you, admins can see it: ${me.admins.join(', ') || 'none yet'}. It is deleted after ${plural(me.retentionDays, 'day')}, and an admin can delete it sooner.`),
    el('a', { class: 'button', href: '/api/me/data' }, 'Download everything about you'));
  fill('laptops', me.laptops.length ? [table([
    { label: 'Laptop', className: 'wide', value: (l) => l.machine },
    { label: 'Connected', value: (l) => day(l.createdAt) },
    { label: 'Last sent', value: (l) => day(l.lastUsed) },
    { label: '', className: number, value: (l) => button('Disconnect', l.machine, async () => {
      await call('/api/me/disconnect', { id: l.id });
      await loadMe();
    }) },
  ], me.laptops)] : [el('p', { class: 'empty' }, 'No laptop connected yet.')]);
  $('how-to-connect').replaceChildren(
    el('p', { class: 'hint' }, 'To connect a laptop, run these two commands on it. They need Node 18 or later.'),
    el('pre', {}, `curl -fsSo aiobs.mjs ${me.publicUrl}/aiobs.mjs\nnode aiobs.mjs login ${me.publicUrl}`));
}

async function loadAdmin() {
  const admin = await call('/api/admin');
  const access = (change) => async () => {
    await call('/api/admin/access', change);
    await loadAdmin();
  };
  $('access').replaceChildren(table([
    { label: 'Person', className: 'wide', value: (p) => `${p.name} (${p.email})` },
    { label: 'Access', value: (p) => (p.blocked ? 'Cut off' : p.admin ? 'Admin' : 'Own usage') },
    { label: 'Laptops', className: number, value: (p) => count(p.laptops) },
    { label: 'Last sent', value: (p) => day(p.lastUsed) },
    { label: '', className: number, value: (p) => el('span', { class: 'actions' }, ...(p.id === me.id ? ['You'] : [
      ...(p.fixedAdmin ? [] : [
        ...(p.blocked ? [] : [button(p.admin ? 'Remove admin' : 'Make admin', p.name, access({ id: p.id, admin: !p.admin }))]),
        button(p.blocked ? 'Allow again' : 'Cut off', p.name, access({ id: p.id, blocked: !p.blocked })),
      ]),
      button('Delete data', p.name, async () => {
        if (!confirm(`Delete ${p.name} and all their usage? Totals will drop, and this cannot be undone.`)) return;
        await call('/api/admin/erase', { id: p.id });
        await loadAdmin();
        await fillPeople();
      }, true),
    ])) },
  ], admin.people));

  const silent = admin.people.filter((p) => !p.lastUsed && !p.blocked);
  $('not-sending').replaceChildren(
    ...(admin.notSignedIn.length ? [el('p', {}, `Never signed in: ${admin.notSignedIn.join(', ')}.`)] : []),
    ...(silent.length ? [el('p', {}, `Signed in, but nothing received: ${silent.map((p) => p.name).join(', ')}.`)] : []),
    ...(admin.notSignedIn.length || silent.length ? [] : [el('p', { class: 'empty' },
      admin.expected.length ? 'Everyone on your list is sending.' : 'Everyone who signed in is sending. List who you expect to see who is missing.')]));
  $('expected-form').elements.emails.value = admin.expected.join('\n');

  $('sources').replaceChildren(...admin.sources.map((s) => el('p', {}, `${TOOL_NAMES[s.name]}: `,
    !s.on ? 'not set up in the settings file.'
      : s.error ? `last fetch failed (${s.error}). ` + (s.fetchedAt ? `Last worked ${day(s.fetchedAt)}.` : 'It has not worked yet.')
      : s.fetchedAt ? `fetched ${new Date(s.fetchedAt).toLocaleString('en-GB')}.` : 'waiting for the first fetch.')));
  const names = [...admin.unmatchedGithub.map((login) => ({ login, person: '' })), ...admin.githubNames];
  $('github').replaceChildren(...(names.length ? [table([
    { label: 'GitHub name', className: 'wide', value: (g) => g.login },
    { label: 'Person', value: (g) => {
      const select = el('select', { 'aria-label': `Person for ${g.login}` },
        el('option', { value: '' }, 'Not matched'), ...admin.people.map((p) => el('option', { value: p.id }, p.name)));
      select.value = g.person;
      select.addEventListener('change', () => attempt(async () => {
        await call('/api/admin/github', { login: g.login, person: select.value || null });
        await loadAdmin();
      }));
      return select;
    } },
  ], names)] : []));
}

async function fillPeople() {
  const { people } = await call('/api/admin');
  const select = filters.elements.person;
  const chosen = select.value;
  select.replaceChildren(el('option', { value: '' }, 'Everyone'), ...people.map((p) => el('option', { value: p.id }, p.name)));
  select.value = chosen;
  if (select.selectedIndex < 0) select.value = '';
}

const PAGES = { usage: loadReport, me: loadMe, admin: loadAdmin };
for (const tab of document.querySelectorAll('[data-page]')) {
  tab.addEventListener('click', () => attempt(async () => {
    for (const other of document.querySelectorAll('[data-page]')) {
      if (other === tab) other.setAttribute('aria-current', 'page');
      else other.removeAttribute('aria-current');
      $(other.dataset.page).hidden = other !== tab;
    }
    filters.hidden = tab.dataset.page !== 'usage';
    await PAGES[tab.dataset.page]();
  }));
}
$('sign-out').addEventListener('click', () => attempt(async () => {
  await call('/api/sign-out', {});
  location.assign('/');
}));
$('expected-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const emails = event.target.elements.emails.value.split(/[\s,;]+/).filter(Boolean);
  attempt(async () => {
    await call('/api/admin/expected', { emails });
    await loadAdmin();
  });
});
filters.addEventListener('change', () => attempt(loadReport));
addEventListener('resize', () => report && !$('usage').hidden && drawDaily(report.daily));

const problem = PROBLEMS[new URLSearchParams(location.search).get('problem')];
if (problem) {
  $('problem').textContent = problem;
  $('problem').hidden = false;
  history.replaceState(null, '', '/');
}
await attempt(async () => {
  await loadMe();
  $('app').hidden = false;
  if (me.admin) await fillPeople();
  await loadReport();
});
