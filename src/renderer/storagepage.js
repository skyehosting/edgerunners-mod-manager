'use strict';
/* global api, $, $$, h, icon, run, toast, modal, confirmBox, plural, fmtSize, ago, state, store, debounce, clickSelect, paintSelection, rowKeys, keepFocus, withModal, showModal, snapshotHooks, pageChangeHooks, awayMods, afterModRows, confirmDependents, renderMods, ACTIVE, passesModFilters, modCatOf, SORTS */

/*
 * Freeing space (the Storage side of the Downloads page): what each mod takes, and the mods put away,
 * which take none and can be got back as they were. The work is done by core/putAway.js and
 * core/getBack.js; this page shows it and asks. A file its site no longer has is asked about one by one.
 */
const st = { view: null, tab: 'here', sel: new Set(), loading: false, again: false };

const sizeText = n => (n ? fmtSize(n) : '0 B'); // (fmtSize shows a dash for none)
const awayJob = id => [...state.jobs.values()].find(j => j.getBack === id && ACTIVE.includes(j.status));
const storageShown = () => $('#page-downloads').classList.contains('is-storage');

// ---------------------------------------------------------------- the page

function setStorageMode(on) {
  $('#page-downloads').classList.toggle('is-storage', on);
  $$('#dl-mode .seg-btn').forEach(b => { const me = (b.dataset.mode === 'storage') === on; b.classList.toggle('active', me); b.setAttribute('aria-pressed', String(me)); });
  $('#storage-view').hidden = !on;
  if (on) loadStorage();
}

async function loadStorage() {
  if (st.loading) { st.again = true; return; }
  st.loading = true;
  try {
    do {
      st.again = false;
      const v = await run(api.storage());
      if (v) { st.view = v; renderStorage(); }
    } while (st.again);
  } finally {
    st.loading = false;
  }
}

/** The rows listed now: on this PC, largest first; or put away, latest first. */
function storageRows() {
  const q = $('#st-search').value.trim().toLowerCase();
  const match = r => !q || `${r.name} ${r.modName || ''}`.toLowerCase().includes(q);
  if (st.tab === 'away') return awayMods().filter(match).sort((a, b) => (b.at || 0) - (a.at || 0));
  return (st.view?.rows || []).filter(match).sort((a, b) => (b.archive + b.installed) - (a.archive + a.installed));
}

function renderStorage() {
  const v = st.view;
  if (!v) return;
  const sum = k => v.rows.reduce((n, r) => n + r[k], 0);
  const dl = sum('archive') + v.keptHere;
  const inst = sum('installed');
  const mods = v.rows.filter(r => r.kind === 'mod').length;
  $('#st-total').textContent = `${sizeText(dl + inst)} used by ${plural(mods, 'mod')}`;
  $('#st-free').textContent = v.free === null ? '' : `${fmtSize(v.free)} free on this drive`;
  $('#st-bar-dl').style.width = `${dl + inst ? (dl / (dl + inst)) * 100 : 0}%`;
  $('#st-bar-in').style.width = `${dl + inst ? (inst / (dl + inst)) * 100 : 0}%`;
  $('#st-dl').textContent = `Downloads ${sizeText(dl)}`;
  $('#st-in').textContent = `Installed mods ${sizeText(inst)}`;
  const away = awayMods();
  $('#st-n-here').textContent = String(v.rows.length);
  $('#st-n-away').textContent = String(away.length);
  $$('#st-tabs .seg-btn').forEach(b => { const me = b.dataset.t === st.tab; b.classList.toggle('active', me); b.setAttribute('aria-pressed', String(me)); });
  $('#st-table').classList.toggle('is-away', st.tab === 'away');
  $('#st-h-a').textContent = 'Download';
  $('#st-h-b').textContent = st.tab === 'away' ? '' : 'Installed';

  const rows = storageRows();
  const ids = rows.map(r => r.id);
  const known = new Set([...v.rows.map(r => r.id), ...away.map(a => a.id)]);
  for (const id of [...st.sel]) if (!known.has(id) || !ids.includes(id)) st.sel.delete(id);
  const tbody = $('#st-table tbody');
  keepFocus(tbody, () => tbody.replaceChildren(...rows.map(r => storageRow(r, ids))), null);
  $('#st-empty').hidden = rows.length > 0;
  $('#st-card').classList.toggle('is-empty', !rows.length);
  const searching = !!$('#st-search').value.trim();
  $('#st-empty-title').textContent = searching ? 'No matching mods' : st.tab === 'away' ? 'Nothing is put away' : 'No mods here yet';
  $('#st-empty-text').textContent = searching ? 'Try another search.' : st.tab === 'away' ? 'Tick mods under On this PC and choose Free up space. They wait here until you want them back.' : 'Mods you download show here with the space they take.';
  $('#st-all-back').hidden = st.tab !== 'away' || !away.some(a => !awayJob(a.id));
  paintStorageSel();
}

function paintStorageSel() {
  paintSelection($('#st-table tbody'), st.sel, $('#st-all'), storageRows().map(r => r.id), $('#st-bulk'), $('#st-sel-count'), $('#st-toolbar'));
  const away = st.tab === 'away';
  $('#st-bulk-free').hidden = away;
  $('#st-bulk-back').hidden = !away;
  $('#st-bulk-forget').hidden = !away;
}

function storageRow(r, ids) {
  const away = st.tab === 'away';
  const pick = ev => { clickSelect(st.sel, ids, r.id, ev, 'lastStClick'); paintStorageSel(); };
  const open = () => (away ? getModsBack([r.id]) : freeUpSpace([r.id]));
  const sub = away ? awayText(r) : [r.version ? `v${r.version}` : '', r.source, r.kind === 'download' ? 'not installed' : r.enabled ? '' : 'off', r.kind === 'mod' && !r.hasArchive ? 'download removed' : ''].filter(Boolean).join(' · ');
  return h('tr', {
    class: `row${away ? ' is-away' : ''}`, tabindex: '0', dataset: { id: r.id, key: `st:${r.id}` }, 'aria-selected': 'false',
    // A plain click ticks it as well as Ctrl: there is nothing else to open here.
    onclick: ev => { if (ev.target.closest('input,button')) return; if (ev.shiftKey) pick(ev); else pick({ ctrlKey: true }); },
    onkeydown: ev => rowKeys(ev, st.sel, r.id, open, paintStorageSel),
  },
  h('td', {}, h('input', { type: 'checkbox', tabindex: '-1', 'aria-label': `Select ${r.name}`, onchange: ev => { if (ev.target.checked) st.sel.add(r.id); else st.sel.delete(r.id); state.lastStClick = r.id; paintStorageSel(); } })),
  h('td', { title: r.name }, h('div', { class: 'cell-name' }, h('span', { class: 'name' }, r.name),
    h('span', { class: 'subname', title: sub }, sub, r.again ? null : h('span', { class: 'st-only' }, " · can't be downloaded again")))),
  h('td', { class: 'num dim' }, away ? (r.size ? fmtSize(r.size) : '—') : r.archive ? fmtSize(r.archive) : '—'),
  h('td', { class: `num ${away ? 'actions' : 'dim'}` }, away ? backButton(r) : r.installed ? fmtSize(r.installed) : '—'));
}

/** "v1.8 · on in Default and Photo mode · put away 2 days ago" */
function awayText(a) {
  const on = a.profiles.length > 2 ? `on in ${a.profiles.length} profiles` : a.profiles.length ? `on in ${a.profiles.join(' and ')}` : a.installed ? 'off' : 'not installed';
  return [a.version ? `v${a.version}` : '', on, a.at ? `put away ${ago(a.at)}` : '', a.missing ? 'its file is gone' : ''].filter(Boolean).join(' · ');
}

function backButton(a) {
  const job = awayJob(a.id);
  if (job) return h('span', { class: 'status' }, job.status === 'downloading' ? 'Downloading' : job.status === 'waiting' ? 'Needs a click' : 'Queued');
  return h('button', { class: 'btn btn-sm', dataset: { key: `back:${a.id}` }, title: a.missing || `Get ${a.name} back as it was`, onclick: ev => { ev.stopPropagation(); getModsBack([a.id]); } },
    icon(a.missing ? 'alert' : 'rotate'), h('span', {}, a.missing ? 'Options' : 'Get back'));
}

// ---------------------------------------------------------------- freeing space

const SITE_CHECK_MAX = 200;

/** "A can't be downloaded any more," or, with no answer, "The site gave no answer about A," */
function goneText(gone) {
  const who = gone.length === 1 ? gone[0].name : `${gone.length} of these`;
  return gone.every(r => r.unsure) ? `The site gave no answer about ${who},` : `${who} can't be downloaded any more (or the site gave no answer),`;
}

/** Ask what to free for these mods, then do it. */
async function freeUpSpace(ids) {
  const v = await run(api.storage());
  if (!v) return;
  const rows = v.rows.filter(r => ids.includes(r.id));
  if (!rows.length) return;
  // Before a download goes: does its site still have that file? (One request per mod, so not for a very long list.)
  const toAsk = rows.filter(r => r.again);
  const asked = toAsk.length <= SITE_CHECK_MAX;
  let gone = [];
  if (toAsk.length && asked) {
    if (toAsk.length > 3) toast(`Checking that ${plural(toAsk.length, 'file')} can be downloaded again…`);
    const c = await run(api.checkBack(toAsk.map(r => r.id), { site: true }));
    if (!c) return;
    const sure = new Set(c.items.filter(i => i.state === 'exact').map(i => i.id));
    gone = toAsk.filter(r => !sure.has(r.id));
    for (const r of gone) { r.again = false; r.unsure = c.items.find(i => i.id === r.id)?.state === 'error'; }
  }
  const own = rows.filter(r => !r.again && !gone.includes(r));
  const mods = rows.filter(r => r.kind === 'mod');
  const total = (list, k) => list.reduce((n, r) => n + r[k], 0);
  // A mod from a local file keeps its download; without one, its installed copy is the only one and stays too.
  const size = (what, withOwn) => {
    const list = withOwn ? rows : rows.filter(r => r.again);
    if (what === 'downloads') return total(list.filter(r => r.kind === 'mod'), 'archive');
    return total(list, 'archive') + total(rows.filter(r => withOwn || r.again || r.hasArchive), 'installed');
  };
  const canDownloads = mods.some(r => r.hasArchive);
  const radio = (value, checked, disabled) => h('input', { type: 'radio', name: 'st-what', value, checked, disabled });
  const down = radio('downloads', false, !canDownloads);
  const away = radio('away', true, false);
  const local = h('input', { type: 'checkbox' });
  const nDown = h('span', { class: 'st-frees' });
  const nAway = h('span', { class: 'st-frees' });
  const paint = () => {
    nDown.textContent = canDownloads ? `frees ${sizeText(size('downloads', local.checked))}` : 'already removed';
    nAway.textContent = `frees ${sizeText(size('away', local.checked))}`;
  };
  local.addEventListener('change', paint);
  paint();
  const one = rows.length === 1;
  const clicks = v.clicks ? rows.filter(r => r.source === 'Nexus').length : 0;
  const ok = await modal({
    title: one ? `Free up space: ${rows[0].name}` : `Free up space: ${plural(rows.length, 'mod')}`,
    body: h('div', { class: 'st-free' },
      h('label', { class: 'st-opt' }, away, h('span', {}, h('b', {}, one ? 'Put it away' : 'Put them away'), ' · ', nAway,
        h('span', { class: 'st-note' }, `${one ? 'It leaves' : 'They leave'} the game and this PC. Version, profiles, order and choices are remembered, so you can get ${one ? 'it' : 'them'} back as ${one ? 'it was' : 'they were'}.`))),
      h('label', { class: 'st-opt' }, down, h('span', {}, h('b', {}, one ? 'Remove the download only' : 'Remove the downloads only'), ' · ', nDown,
        h('span', { class: 'st-note' }, `${one ? 'The mod stays' : 'The mods stay'} installed and ${one ? 'keeps' : 'keep'} working.`))),
      own.length + gone.length ? h('div', { class: 'banner banner-warn st-own' }, icon('alert'), h('div', {},
        gone.length ? h('span', { class: 'st-gone' }, `${goneText(gone)} so ${gone.length === 1 ? 'it is' : 'they are'} not deleted from this PC.`) : null,
        own.length ? h('span', {}, `${own.length === 1 ? `${own[0].name} came` : `${own.length} of these came`} from a file on your PC and can't be downloaded again, so ${own.length === 1 ? 'its file is' : 'their files are'} kept.`) : null,
        h('label', { class: 'check' }, local, h('span', {}, `Delete ${own.length + gone.length === 1 ? 'it' : 'them'} too. This can't be undone.`)))) : null,
      asked ? null : h('p', { class: 'hint' }, `Not checked: whether all ${toAsk.length} files can still be downloaded. For ${SITE_CHECK_MAX} or fewer at a time, the app checks first.`),
      clicks ? h('p', { class: 'hint' }, `Without Nexus Premium, getting ${one ? 'it' : 'these'} back takes ${plural(clicks, 'click')} on Nexus, one per file.`) : null),
    buttons: [{ label: 'Cancel', value: false, safe: true }, { label: 'Free up space', value: true, kind: 'btn-primary' }],
  });
  if (!ok) return;
  const opts = { deleteLocal: local.checked, keep: gone.map(r => r.id) };
  if (away.checked && !(await confirmDependents(mods.filter(r => r.enabled).map(r => r.id)))) return;
  const r = await run(away.checked ? api.putAway(ids, opts) : api.removeDownloads(ids, opts));
  if (!r) return;
  st.sel.clear();
  ids.forEach(id => state.modSel.delete(id));
  const parts = [`Freed ${sizeText(r.freed)}`];
  if (r.kept.length) parts.push(`${plural(r.kept.length, 'mod')} kept: nowhere to download ${r.kept.length === 1 ? 'it' : 'them'} from again`);
  if (r.errors.length) parts.push(r.errors[0]);
  toast(parts.join(' · '), r.errors.length ? 'error' : r.kept.length ? 'warn' : 'success');
  if (storageShown()) loadStorage();
}

// ---------------------------------------------------------------- getting mods back

async function getModsBack(ids) {
  ids = ids.filter(id => !awayJob(id));
  if (!ids.length) return;
  if (ids.length > 3) toast(`Checking ${plural(ids.length, 'file')}…`);
  const r = await run(api.checkBack(ids));
  if (!r) return;
  const fine = r.items.filter(i => ['ready', 'exact'].includes(i.state));
  const ask = r.items.filter(i => !fine.includes(i));
  // What the site still has comes at once; only the rest waits for an answer.
  if (fine.length) await startBack(fine.map(i => ({ id: i.id, action: i.state })));
  if (!ask.length) return;
  const choices = await missingFiles(ask, fine.length);
  if (!choices) return;
  const retry = choices.filter(c => c.action === 'retry').map(c => c.id);
  const rest = choices.filter(c => !['retry', 'skip'].includes(c.action));
  if (rest.length) await startBack(rest);
  if (retry.length) await getModsBack(retry);
}

async function startBack(choices) {
  const r = await run(api.getBack(choices));
  if (!r) return;
  const parts = [];
  if (r.queued) parts.push(`${plural(r.queued, 'mod')} downloading`);
  if (r.installing) parts.push(`${plural(r.installing, 'mod')} installing`);
  if (r.forgotten) parts.push(`${plural(r.forgotten, 'mod')} forgotten`);
  if (parts.length) toast(parts.join(' · '), 'success');
  for (const e of r.errors) toast(e, 'error');
}

/** One question per file that cannot come back as it was; nothing is chosen beforehand. The choices, or null. */
function missingFiles(items, others) {
  return withModal(() => new Promise(resolve => {
    const chosen = new Map();
    const left = h('span', { class: 'foot-note', role: 'status' });
    const go = h('button', { class: 'btn btn-primary', onclick: () => close([...chosen.values()]) }, 'Continue');
    const paint = () => {
      const n = items.length - chosen.size;
      left.textContent = n ? `${n} still to choose` : '';
      go.disabled = n > 0;
    };
    const rowOf = i => {
      const set = c => { chosen.set(i.id, { id: i.id, ...c }); paint(); };
      const opt = (label, note, choice, extra = null) => {
        const input = h('input', { type: 'radio', name: `miss-${i.id}`, onchange: () => (typeof choice === 'function' ? choice(input) : set(choice)) });
        return h('div', {}, h('label', { class: 'st-opt' }, input, h('span', {}, h('b', {}, label), note ? h('span', { class: 'st-frees' }, ` · ${note}`) : null)), extra);
      };
      const fileText = f => [f.version ? `v${f.version}` : f.name, f.size ? fmtSize(f.size) : ''].filter(Boolean).join(', ');
      const list = h('select', { class: 'st-files', hidden: true, 'aria-label': `File of ${i.name}`, onchange: () => { if (list.value) set({ action: 'file', fileId: Number(list.value) }); } },
        h('option', { value: '' }, 'Choose a file…'), ...i.files.map(f => h('option', { value: String(f.fileId) }, [f.name, f.version ? `v${f.version}` : '', f.size ? fmtSize(f.size) : '', f.category === 'ARCHIVED' ? 'archived' : ''].filter(Boolean).join(' · '))));
      const pcName = h('span', { class: 'st-note', hidden: true });
      const fromPc = async input => {
        const r = await run(api.pickFile(`${i.name}: its archive`, [{ name: 'Mod archives', extensions: ['zip', '7z', 'rar'] }]));
        if (!r?.[0]) { input.checked = false; chosen.delete(i.id); pcName.hidden = true; paint(); return; }
        const same = await run(api.sameArchive(i.id, r[0]));
        pcName.textContent = `${r[0].split(/[\\/]/).pop()}${same ? ': the same file you had' : ': not the same file you had (another size). Continue uses it anyway.'}`;
        pcName.hidden = false;
        set({ action: 'pc', path: r[0], other: !same });
      };
      const error = i.state === 'error';
      const why = i.state === 'local' ? 'It came from a file on your PC, and that file was deleted.' : i.reason;
      const options = [
        error ? opt('Try again', '', { action: 'retry' }) : null,
        i.newer ? opt('Get the newer version', fileText(i.newer), { action: 'newer' }) : null,
        i.again ? opt('Try the same file again', '', { action: 'exact' }) : null,
        i.files.length ? opt('Choose another file of this mod…', '', () => { list.hidden = false; chosen.delete(i.id); if (list.value) set({ action: 'file', fileId: Number(list.value) }); paint(); }, list) : null,
        error ? null : opt('Use a file from this PC…', '', fromPc, pcName),
        opt('Skip for now', 'stays put away, try again later', { action: 'skip' }),
        error ? null : opt('Forget this mod', i.edits ? 'its record and your changed settings are deleted' : 'its record is deleted', { action: 'forget' }),
      ];
      // The file list belongs to its own choice only.
      const box = h('div', { class: 'st-choices', role: 'radiogroup', 'aria-label': i.name, onchange: ev => { if (ev.target.type === 'radio' && !ev.target.closest('div').contains(list)) list.hidden = true; } }, ...options);
      return h('div', { class: 'st-miss' }, h('div', { class: 'st-miss-who' }, h('b', {}, i.name), h('span', { class: 'st-note' }, [i.version ? `You had v${i.version}.` : '', why, i.edits ? `The ${plural(i.edits, 'settings file')} you changed ${i.edits === 1 ? 'fits' : 'fit'} only that version. With another one, ${i.edits === 1 ? 'it is' : 'they are'} kept in a folder named under Activity.` : ''].filter(Boolean).join(' '))), box);
    };
    const m = $('#modal');
    m.className = 'modal large';
    m.setAttribute('aria-labelledby', 'modal-title');
    const errors = items.every(i => i.state === 'error');
    m.replaceChildren(
      h('div', { class: 'modal-head' }, h('h3', { id: 'modal-title' }, errors ? `${plural(items.length, 'file')} could not be checked` : `${plural(items.length, 'file')} can't be downloaded as ${items.length === 1 ? 'it was' : 'they were'}`),
        h('div', { class: 'sub' }, `${others ? `${others === 1 ? 'The other mod is' : `The other ${others} mods are`} coming back now. ` : ''}Choose what to do with ${items.length === 1 ? 'it' : 'each'}.`)),
      h('div', { class: 'modal-body' }, ...items.map(rowOf)),
      h('div', { class: 'modal-foot' }, left,
        h('button', { class: 'btn', dataset: { safe: '1' }, onclick: () => close([...items.map(i => chosen.get(i.id) || { id: i.id, action: 'skip' })]) }, items.length === 1 ? 'Skip' : 'Skip the rest'), go));
    paint();
    const close = v => { hide(); resolve(v); };
    const hide = showModal({ focus: 'input[type=radio]', onDismiss: () => close(null), backdrop: false });
  }));
}

async function forgetAway(ids) {
  if (!(await confirmBox(`Forget ${plural(ids.length, 'mod')}?`, 'What is remembered about them (version, profiles, choices, changed settings) is deleted. This can\'t be undone.', 'Forget', true))) return;
  await startBack(ids.map(id => ({ id, action: 'forget' })));
  st.sel.clear();
}

// ---------------------------------------------------------------- put-away mods in the Mods list

/** Greyed rows after the list, under their own heading: they follow its search, filters and order. */
function awayRowsForMods() {
  if (!['all', 'away'].includes(state.modFilter)) return [];
  const rows = awayMods().filter(a => a.installed && passesModFilters(a, true, false)).sort(SORTS[state.modSort] || SORTS.az);
  if (!rows.length) return [];
  return [
    h('tr', { class: 'sec-row away-head' }, h('td', { colspan: '5' }, h('div', { class: 'sec-head' }, h('span', { class: 'sec-name' }, 'Put away'), h('span', { class: 'sec-count' }, String(rows.length)),
      h('button', { class: 'link-btn quiet', dataset: { key: 'away:open' }, onclick: () => openPutAway() }, 'Open in Storage')))),
    ...rows.map(a => h('tr', { class: 'away-row', dataset: { away: a.id } },
      h('td', {}), h('td', {}),
      h('td', { title: a.name }, h('div', { class: 'cell-name' }, h('span', { class: 'name' }, a.name), h('span', { class: 'subname' }, [modCatOf(a), awayText({ ...a, version: '' })].filter(Boolean).join(' · ')))),
      h('td', { class: 'status-cell' }, backButton(a)),
      h('td', { class: 'num ver-cell' }, h('span', { class: 'ver-text' }, a.version || '')))),
  ];
}

function openPutAway() {
  st.tab = 'away';
  st.sel.clear();
  goTo('downloads');
  setStorageMode(true);
}

// ---------------------------------------------------------------- wiring

$$('#dl-mode .seg-btn').forEach(b => b.addEventListener('click', () => setStorageMode(b.dataset.mode === 'storage')));
$$('#st-tabs .seg-btn').forEach(b => b.addEventListener('click', () => { st.tab = b.dataset.t; st.sel.clear(); renderStorage(); }));
$('#st-search').addEventListener('input', debounce(renderStorage, 120));
$('#st-all').addEventListener('change', ev => { storageRows().forEach(r => (ev.target.checked ? st.sel.add(r.id) : st.sel.delete(r.id))); paintStorageSel(); });
$('#st-sel-clear').addEventListener('click', () => { st.sel.clear(); paintStorageSel(); });
$('#st-bulk-free').addEventListener('click', () => freeUpSpace([...st.sel]));
$('#st-bulk-back').addEventListener('click', () => { const ids = [...st.sel]; st.sel.clear(); paintStorageSel(); getModsBack(ids); });
$('#st-bulk-forget').addEventListener('click', () => forgetAway([...st.sel]));
$('#st-all-back').addEventListener('click', () => getModsBack(awayMods().map(a => a.id)));
$('#st-save').addEventListener('click', async () => { const f = await run(api.saveSetup()); if (f) toast('Setup file saved', 'success'); });
$('#st-open').addEventListener('click', async () => {
  const r = await run(api.openSetup());
  if (!r) return;
  toast([r.added ? `${plural(r.added, 'mod')} added, ready to get back` : 'Everything in this file is already here', r.profiles.length ? `${plural(r.profiles.length, 'profile')} added` : ''].filter(Boolean).join(' · '), 'success');
  if (r.added) { st.tab = 'away'; loadStorage(); }
});
const refreshStorage = debounce(() => { if (storageShown() && $('#page-downloads').classList.contains('active')) loadStorage(); }, 250);
snapshotHooks.push(refreshStorage);
afterModRows.push(awayRowsForMods);
if (state.snap) renderMods(); // the list may have been drawn before this script was here
pageChangeHooks.push(page => { if (page === 'downloads' && storageShown()) loadStorage(); });
api.onJob(job => { if (job.getBack && !['downloading'].includes(job.status)) { refreshStorage(); renderMods(); } });
