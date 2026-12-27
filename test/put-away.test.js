'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Settings } = require('../src/core/settings');
const { ModManager } = require('../src/core/manager');

/*
 * Freeing space: a mod's download can go while the mod stays, or the mod is put away (download and
 * installed copy gone, everything about it remembered) and got back later as it was. Nexus is a
 * stand-in here: `nx.files` is what it lists, `nx.status` what it says of a mod it no longer gives.
 */
const SEVEN_ZIP = require('./seven-zip');
const skip = { skip: !fs.existsSync(SEVEN_ZIP) && '7-Zip not installed' };
const quiet = { info() {}, warn() {}, error() {}, success() {}, debug() {} };
const MODS = 'archive/pc/mod';
const CET = 'bin/x64/plugins/cyber_engine_tweaks/mods';

function zip(root, name, files) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cmm-src-'));
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), text); }
  const out = path.join(root, name);
  fs.rmSync(out, { force: true });
  execFileSync(SEVEN_ZIP, ['a', '-bso0', '-bsp0', out, '*'], { cwd: src });
  return out;
}

/** Nexus mods A (file 11 of mod 1) and B (22 of mod 2), and L from a local file. A and B on, L on. */
async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmm-away-'));
  const game = path.join(root, 'Game');
  fs.mkdirSync(path.join(game, 'bin', 'x64'), { recursive: true });
  fs.writeFileSync(path.join(game, 'bin', 'x64', 'Cyberpunk2077.exe'), 'exe');
  const settings = new Settings(path.join(root, 'userdata'), null);
  settings.update({ gamePath: game, sevenZipPath: SEVEN_ZIP });
  const mgr = new ModManager({ settings, log: quiet });
  mgr.recheckAccount = async () => null;
  const archives = {
    11: zip(root, 'A.zip', { 'A.archive': 'A', [`${CET}/amod/init.lua`]: '-- a', [`${CET}/amod/settings.json`]: '{"volume":1}' }),
    12: zip(root, 'A2.zip', { 'A.archive': 'A two' }),
    22: zip(root, 'B.zip', { 'B.archive': 'B' }),
  };
  const file = (id, name, version, category_name = 'MAIN') => ({ file_id: id, name, file_name: `${name}-${id}.zip`, version, category_name, size_in_bytes: fs.statSync(archives[id]).size, uploaded_timestamp: id });
  const nx = { files: { 1: [file(11, 'A', '1.0')], 2: [file(22, 'B', '2.0')] }, updates: {}, status: {}, fail: null, linkFail: {}, asked: [] };
  mgr.nexus.getFiles = async (_g, id) => {
    if (nx.fail) throw nx.fail;
    if (nx.status[id]) throw Object.assign(new Error('Forbidden (403)'), { status: 403 });
    return { files: nx.files[id] || [], file_updates: nx.updates[id] || [] };
  };
  mgr.nexus.modsByIds = async (_g, ids) => ids.map(id => ({ modId: id, status: nx.status[id] || 'published' }));
  // The download itself: the archive is put where the job wants it.
  mgr.downloader.transfer = async job => {
    nx.asked.push(job.fileId);
    if (nx.linkFail[job.fileId]) throw Object.assign(new Error('Not found (404)'), { status: 404 });
    fs.mkdirSync(path.dirname(job.dest), { recursive: true });
    fs.copyFileSync(archives[job.fileId], job.dest);
    job.total = fs.statSync(job.dest).size;
  };
  const s = { root, game, settings, mgr, nx, archives, file };
  for (const [mod, id, name] of [[1, 11, 'A'], [2, 22, 'B']]) {
    mgr.queueFiles({ game: 'cyberpunk2077', modId: mod, name, author: 'someone' }, [nx.files[mod][0]], '', { queued: 0, skipped: 0 });
    await settle(s);
    if (!mgr.data.mods[String(id)]) await mgr.install([String(id)]);
  }
  const [lk] = await mgr.importArchives([zip(root, 'L.zip', { 'L.archive': 'L' })]);
  const [l] = await mgr.install([lk]);
  s.L = l.id;
  await mgr.setEnabled(['11', '22', s.L], true);
  return s;
}

/** Until the queue, the installs after it and the operations are all done. */
async function settle(s) {
  for (let i = 0; i < 200; i++) {
    await new Promise(r => setTimeout(r, 10));
    const busy = s.mgr.downloader.list().some(j => ['queued', 'downloading'].includes(j.status)) || s.mgr.pendingOps;
    if (!busy) { await s.mgr.chain; await new Promise(r => setTimeout(r, 20)); if (!s.mgr.pendingOps) return; }
  }
  throw new Error('still busy');
}
const inGame = s => { try { return fs.readdirSync(path.join(s.game, MODS)).map(f => f[0]).sort().join(''); } catch { return ''; } };
const archiveOf = (s, id) => s.mgr.data.downloads[id]?.path;
const back = async (s, choices) => { const r = await s.mgr.getBack.start(choices); await settle(s); return r; };
const checkAll = (s, ids) => s.mgr.getBack.check(ids);

test('removing only the download keeps the mod working, and Reinstall downloads it again', skip, async () => {
  const s = await setup();
  const file = archiveOf(s, '11');
  const r = await s.mgr.putAway.removeDownloads(['11']);
  assert.ok(!fs.existsSync(file));
  assert.ok(r.freed > 0);
  assert.strictEqual(inGame(s), 'ABL');
  assert.strictEqual(s.mgr.data.mods['11'].enabled, true);
  s.nx.asked.length = 0;
  await s.mgr.reinstall(['11']);
  await settle(s);
  assert.deepStrictEqual(s.nx.asked, [11]);
  assert.ok(fs.existsSync(archiveOf(s, '11')));
  assert.strictEqual(s.mgr.data.mods['11'].enabled, true);
  assert.strictEqual(inGame(s), 'ABL');
});

test('put away: files gone, remembered; got back exactly as it was, in every profile', skip, async () => {
  const s = await setup();
  const d = s.mgr.data;
  const other = await s.mgr.createProfile('Photo mode');
  await s.mgr.setEnabled(['22'], false);
  await s.mgr.prioritize(['11']);
  const prio = d.mods['11'].priority;
  const file = archiveOf(s, '11');
  // The mod's settings, changed while playing.
  fs.writeFileSync(path.join(s.game, CET, 'amod', 'settings.json'), '{"volume":7}');
  fs.utimesSync(path.join(s.game, CET, 'amod', 'settings.json'), new Date(), new Date(Date.now() + 60e3));

  const r = await s.mgr.putAway.putAway(['11', '22']);
  assert.deepStrictEqual(r.away.sort(), ['11', '22']);
  assert.ok(!fs.existsSync(file));
  assert.ok(!fs.existsSync(path.join(s.settings.stagingDir, '11')));
  assert.strictEqual(inGame(s), 'L');
  assert.strictEqual(d.mods['11'], undefined);
  const view = s.mgr.snapshot().away;
  assert.deepStrictEqual(view.map(a => [a.id, a.on]).sort(), [['11', true], ['22', false]]);

  // The app was closed in between.
  s.mgr = Object.assign(new ModManager({ settings: s.settings, log: quiet }), { recheckAccount: async () => null });
  s.mgr.nexus.getFiles = async (_g, id) => ({ files: s.nx.files[id], file_updates: [] });
  s.mgr.downloader.transfer = async job => { fs.mkdirSync(path.dirname(job.dest), { recursive: true }); fs.copyFileSync(s.archives[job.fileId], job.dest); job.total = 1; };

  const plan = await checkAll(s, ['11', '22']);
  assert.deepStrictEqual(plan.items.map(x => x.state), ['exact', 'exact']);
  await back(s, [{ id: '11', action: 'exact' }, { id: '22', action: 'exact' }]);
  const now = s.mgr.data;
  assert.strictEqual(now.mods['11'].enabled, true);
  assert.strictEqual(now.mods['22'].enabled, false);
  assert.strictEqual(now.mods['11'].priority, prio);
  assert.strictEqual(inGame(s), 'AL');
  assert.strictEqual(fs.readFileSync(path.join(s.game, CET, 'amod', 'settings.json'), 'utf8'), '{"volume":7}');
  assert.deepStrictEqual(s.mgr.snapshot().away, []);
  assert.ok(now.profiles.list[other].enabled.includes('22'), 'on in the other profile, as before');
  assert.ok(now.profiles.list[other].enabled.includes('11'));
});

test('a mod from a local file keeps its download, unless the user says otherwise', skip, async () => {
  const s = await setup();
  const file = archiveOf(s, s.L);
  await s.mgr.putAway.putAway([s.L]);
  assert.ok(fs.existsSync(file), 'it cannot be downloaded again');
  assert.strictEqual(inGame(s), 'AB');
  assert.strictEqual((await checkAll(s, [s.L])).items[0].state, 'ready');
  await back(s, [{ id: s.L, action: 'ready' }]);
  assert.strictEqual(inGame(s), 'ABL');

  assert.strictEqual((await s.mgr.putAway.removeDownloads([s.L])).freed, 0);
  assert.ok(fs.existsSync(file));
  // With its download already gone, the installed copy is the only one: kept too.
  fs.rmSync(file);
  const r = await s.mgr.putAway.putAway([s.L]);
  assert.deepStrictEqual(r.away, []);
  assert.strictEqual(r.kept.length, 1);
  assert.strictEqual(inGame(s), 'ABL');
  assert.deepStrictEqual((await s.mgr.putAway.putAway([s.L], { deleteLocal: true })).away, [s.L]);
  assert.strictEqual((await checkAll(s, [s.L])).items[0].state, 'local');
});

test('a removed file is not swapped: the user chooses, and the newer version takes the old one\'s place', skip, async () => {
  const s = await setup();
  const other = await s.mgr.createProfile('Other');
  await s.mgr.putAway.putAway(['11']);
  s.nx.files[1] = [s.file(12, 'A', '1.2')];
  const { items: [row] } = await checkAll(s, ['11']);
  assert.strictEqual(row.state, 'gone');
  assert.strictEqual(row.newer.fileId, 12);
  assert.deepStrictEqual(row.files.map(f => f.fileId), [12]);
  s.nx.asked.length = 0;
  await back(s, [{ id: '11', action: 'skip' }]);
  assert.deepStrictEqual(s.nx.asked, []);
  assert.strictEqual(s.mgr.snapshot().away.length, 1);
  await assert.rejects(s.mgr.getBack.start([{ id: '11', action: 'file', fileId: 999 }]), /not one of/);

  await back(s, [{ id: '11', action: 'newer' }]);
  assert.strictEqual(s.mgr.data.mods['12'].enabled, true);
  assert.strictEqual(s.mgr.snapshot().away.length, 0);
  assert.ok(s.mgr.data.profiles.list[other].enabled.includes('12'));
  assert.ok(!s.mgr.data.profiles.list[other].enabled.includes('11'));
});

test('a file from the PC, and forgetting a mod', skip, async () => {
  const s = await setup();
  await s.mgr.putAway.putAway(['11', '22']);
  s.nx.status[1] = 'removed';
  s.nx.status[2] = 'hidden';
  const plan = await checkAll(s, ['11', '22']);
  assert.deepStrictEqual(plan.items.map(x => x.state), ['gone', 'gone']);
  assert.match(plan.items[0].reason, /removed/);
  assert.match(plan.items[1].reason, /hidden/);
  assert.strictEqual(plan.items[0].newer, null);
  await back(s, [{ id: '11', action: 'pc', path: s.archives[11] }, { id: '22', action: 'forget' }]);
  const mod = Object.values(s.mgr.data.mods).find(m => m.name === 'A');
  assert.strictEqual(mod.enabled, true);
  assert.strictEqual(inGame(s), 'AL');
  assert.deepStrictEqual(s.mgr.snapshot().away, []);
});

test('no answer from Nexus is not "gone"', skip, async () => {
  const s = await setup();
  await s.mgr.putAway.putAway(['11']);
  for (const status of [0, 401, 429, 500]) {
    s.nx.fail = Object.assign(new Error('no answer'), { status });
    assert.strictEqual((await checkAll(s, ['11'])).items[0].state, 'error', String(status));
  }
  // Refused, though the mod is there: not gone either.
  s.nx.fail = Object.assign(new Error('refused'), { status: 403 });
  assert.strictEqual((await checkAll(s, ['11'])).items[0].state, 'error');
});

test('listed, but the download itself is refused as gone: asked about the next time', skip, async () => {
  const s = await setup();
  await s.mgr.putAway.putAway(['11']);
  s.nx.linkFail[11] = true;
  await back(s, [{ id: '11', action: (await checkAll(s, ['11'])).items[0].state }]);
  assert.ok(s.mgr.snapshot().away[0].missing);
  const { items: [row] } = await checkAll(s, ['11']);
  assert.strictEqual(row.state, 'gone');
  assert.strictEqual(row.again, true, 'the same file can still be tried again');
  s.nx.linkFail = {};
  await back(s, [{ id: '11', action: 'exact' }]);
  assert.strictEqual(inGame(s), 'ABL');
});

test('a mod with an installer comes back with the same choices, without asking', skip, async () => {
  const s = await setup();
  const xml = `<config><moduleName>F</moduleName><installSteps order="Explicit"><installStep name="S"><optionalFileGroups order="Explicit"><group name="G" type="SelectExactlyOne"><plugins order="Explicit">
    <plugin name="One"><description/><files><file source="one.archive" destination="${MODS}/One.archive"/></files><typeDescriptor><type name="Recommended"/></typeDescriptor></plugin>
    <plugin name="Two"><description/><files><file source="two.archive" destination="${MODS}/Two.archive"/></files><typeDescriptor><type name="Optional"/></typeDescriptor></plugin>
    </plugins></group></optionalFileGroups></installStep></installSteps></config>`;
  s.archives[33] = zip(s.root, 'F.zip', { 'fomod/ModuleConfig.xml': xml, 'one.archive': '1', 'two.archive': '2' });
  s.nx.files[3] = [s.file(33, 'F', '1')];
  let wizards = 0;
  s.mgr.on('fomod', () => { wizards++; });
  s.mgr.queueFiles({ game: 'cyberpunk2077', modId: 3, name: 'F' }, s.nx.files[3], '', { queued: 0, skipped: 0 });
  await settle(s);
  if (!s.mgr.pendingFomod.size) await s.mgr.install(['33']);
  await s.mgr.fomodSubmit([...s.mgr.pendingFomod.keys()][0], { 0: { 0: [1] } });
  await s.mgr.setEnabled(['33'], true);
  assert.strictEqual(inGame(s), 'ABLT');
  wizards = 0;
  await s.mgr.putAway.putAway(['33']);
  await checkAll(s, ['33']);
  await back(s, [{ id: '33', action: 'exact' }]);
  assert.strictEqual(wizards, 0);
  assert.strictEqual(inGame(s), 'ABLT');
});

test('with the game uninstalled: mods can be put away and got back; the game running stops it', skip, async () => {
  const s = await setup();
  s.mgr.gameRunning = () => true;
  await assert.rejects(s.mgr.putAway.putAway(['11']), /Close Cyberpunk/);
  s.mgr.gameRunning = () => false;
  fs.rmSync(s.game, { recursive: true });
  await s.mgr.putAway.putAway(['11']);
  assert.strictEqual(s.mgr.snapshot().away[0].on, true);
  await checkAll(s, ['11']);
  await back(s, [{ id: '11', action: 'exact' }]);
  assert.strictEqual(s.mgr.data.mods['11'].enabled, true);
  fs.mkdirSync(path.join(s.game, 'bin', 'x64'), { recursive: true });
  fs.writeFileSync(path.join(s.game, 'bin', 'x64', 'Cyberpunk2077.exe'), 'exe');
  s.mgr.verifyDeployment();
  await s.mgr.redeploy();
  assert.strictEqual(inGame(s), 'ABL');
});

test('after a reinstall of the game, put-away mods are not among those to restore', skip, async () => {
  const s = await setup();
  fs.rmSync(s.game, { recursive: true });
  await s.mgr.putAway.putAway(['11']);
  fs.mkdirSync(path.join(s.game, 'bin', 'x64'), { recursive: true });
  fs.writeFileSync(path.join(s.game, 'bin', 'x64', 'Cyberpunk2077.exe'), 'exe');
  s.mgr.verifyDeployment();
  assert.deepStrictEqual([...s.mgr.snapshot().gameReset.ids].sort(), ['22', s.L].sort());
});

test('what uses space: counted from the files; a download that is not installed can be put away too', skip, async () => {
  const s = await setup();
  let v = await s.mgr.putAway.storage();
  assert.strictEqual(v.rows.length, 3);
  const a = v.rows.find(r => r.id === '11');
  assert.strictEqual(a.archive, fs.statSync(archiveOf(s, '11')).size);
  assert.strictEqual(a.installed, 'A-- a{"volume":1}'.length);
  assert.strictEqual(v.rows.find(r => r.id === s.L).again, false);
  await s.mgr.uninstall(['22']);
  v = await s.mgr.putAway.storage();
  assert.strictEqual(v.rows.find(r => r.id === '22').kind, 'download');
  await s.mgr.putAway.putAway(['22']);
  await checkAll(s, ['22']);
  await back(s, [{ id: '22', action: 'exact' }]);
  assert.ok(fs.existsSync(archiveOf(s, '22')));
  assert.strictEqual(s.mgr.data.mods['22'], undefined, 'it was not installed, so it is only downloaded');
  assert.strictEqual(s.mgr.snapshot().away.length, 0);
});

test('files shared with another program (Vortex) are not counted as space to free', skip, async () => {
  const s = await setup();
  fs.linkSync(archiveOf(s, '11'), path.join(s.root, 'vortex-copy.zip'));
  const v = await s.mgr.putAway.storage();
  assert.strictEqual(v.rows.find(r => r.id === '11').archive, 0);
});

test('a setup file brings profiles and mods to a new PC, with no paths in it', skip, async () => {
  const s = await setup();
  const other = await s.mgr.createProfile('Photo mode');
  await s.mgr.setEnabled(['22'], false);
  const sec = s.mgr.sectionCreate('Cars');
  s.mgr.sectionAssign(['11'], sec);
  await s.mgr.putAway.putAway(['22']);
  const doc = JSON.parse(JSON.stringify(s.mgr.setupFile.build()));
  const text = JSON.stringify(doc);
  assert.ok(!text.includes(JSON.stringify(s.root).slice(1, -1)) && !text.includes(os.userInfo().username + path.sep));
  assert.deepStrictEqual(doc.mods.map(m => m.name).sort(), ['A', 'B', 'L']);
  assert.ok(doc.mods.every(m => 'version' in m && 'fileId' in m && 'modId' in m));

  const t = await setup();
  await t.mgr.deleteDownloads(['11', '22', t.L]);
  const r = await t.mgr.setupFile.open(doc);
  assert.deepStrictEqual([r.added, r.here], [3, 0]);
  const list = Object.values(t.mgr.data.profiles.list);
  assert.deepStrictEqual(list.map(p => p.name).sort(), ['Default', 'Photo mode']);
  await checkAll(t, ['11', '22']);
  await back(t, [{ id: '11', action: 'exact' }, { id: '22', action: 'exact' }]);
  assert.strictEqual(inGame(t), 'A');
  assert.ok(list.find(p => p.name === 'Photo mode').enabled.includes('22'));
  assert.strictEqual(t.mgr.sectionsView().list.find(x => x.id === t.mgr.sectionsView().of['n:1'])?.name, 'Cars');
  assert.ok(other);
  // Opened again: nothing twice.
  assert.strictEqual((await t.mgr.setupFile.open(doc)).added, 0);
});

test('a setup file cannot name folders, change built-in objects or carry another game', skip, async () => {
  const s = await setup();
  await assert.rejects(s.mgr.setupFile.open({ format: 'x' }), /not a setup file/);
  await assert.rejects(s.mgr.setupFile.open(null), /not a setup file/);
  const doc = s.mgr.setupFile.build();
  await s.mgr.setupFile.open(JSON.parse(JSON.stringify({
    ...doc,
    profiles: [{ name: '__proto__' }, null, { name: 7 }],
    mods: [
      { id: '../../evil', name: '../../evil', modId: 5, fileId: 55, version: 1, edits: ['../x'], placed: [['a', '../../b']], profiles: [{ profile: 99, on: true }] },
      { id: '__proto__', name: 'x', modId: 0, fileId: 0 }, 'text', null, { name: 'skyrim', game: 'skyrim', modId: 9, fileId: 99 },
    ],
  })));
  const away = s.mgr.data.putAway;
  assert.ok(Object.keys(away).every(k => /^(\d+|modio-\d+|local-[0-9a-f]{10})$/.test(k)), Object.keys(away).join());
  assert.strictEqual(Object.keys(away).length, 2);
  assert.strictEqual({}.name, undefined);
  assert.ok(!JSON.stringify(away).includes('../../b'));
});

test('putting away that fails half way leaves the mods as they were', skip, async () => {
  const s = await setup();
  const { mgr, game } = s;
  const real = mgr.deployer.sync;
  mgr.deployer.sync = () => { throw new Error('the disk said no'); };
  await assert.rejects(mgr.putAway.putAway(['11', s.L]), /disk said no/);
  mgr.deployer.sync = real;
  assert.ok(mgr.data.mods['11'].enabled && mgr.data.mods[s.L].enabled, 'both are still on');
  assert.deepEqual(mgr.snapshot().away, []);
  assert.ok(fs.existsSync(mgr.data.downloads['11'].path) && fs.existsSync(path.join(game, MODS, 'A.archive')), 'nothing was deleted');
});

test('a mod installed again some other way is not also listed as put away', skip, async () => {
  const s = await setup();
  const { mgr, nx } = s;
  nx.files[1] = [s.file(11, 'A', '1.0', 'OLD_VERSION'), s.file(12, 'A', '1.1')];
  mgr.queueFiles({ game: 'cyberpunk2077', modId: 1, name: 'A', author: 'someone' }, [nx.files[1][1]], '', { queued: 0, skipped: 0 });
  await settle(s);
  if (!mgr.data.mods['12']) await mgr.install(['12']);
  await mgr.putAway.putAway(['11', '12']);
  await mgr.getBack.check(['11']);
  await mgr.getBack.start([{ id: '11', action: 'file', fileId: 12 }]);
  await settle(s);
  assert.ok(mgr.data.mods['12'], 'file 12 is back, in the place of 11');
  assert.deepEqual(mgr.snapshot().away.map(a => a.id), [], 'and no record is left for either');
});

// ---- nothing of the user's is lost (each of these lost something once)

const settingsIn = s => path.join(s.game, CET, 'amod', 'settings.json');
const write = (file, text, flag = 'w') => { const fd = fs.openSync(file, flag === 'w' ? 'r+' : flag); fs.ftruncateSync(fd); fs.writeSync(fd, text); fs.closeSync(fd); };
const later = file => { const t = new Date(Date.now() + 5000); fs.utimesSync(file, t, t); };
/** Every file under the data folder that has this text. */
function holding(dir, text) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...holding(full, text)); else if (fs.statSync(full).size < 1e6 && fs.readFileSync(full, 'utf8') === text) out.push(full);
  }
  return out;
}

test('settings edited in the game come back, time after time, also when files are copied there', skip, async () => {
  for (const method of ['hardlink', 'copy']) {
    const s = await setup();
    s.settings.update({ deployMethod: method });
    await s.mgr.setEnabled(['11'], false);
    await s.mgr.setEnabled(['11'], true);
    write(settingsIn(s), '{"volume":7}');
    later(settingsIn(s));
    for (let round = 1; round <= 2; round++) {
      await s.mgr.putAway.putAway(['11']);
      assert.ok(!fs.existsSync(settingsIn(s)), method);
      await back(s, [{ id: '11', action: (await checkAll(s, ['11'])).items[0].state }]);
      assert.strictEqual(fs.readFileSync(settingsIn(s), 'utf8'), '{"volume":7}', `${method}, round ${round}`);
    }
  }
});

test('a large changed file is kept too', skip, async () => {
  const s = await setup();
  const fd = fs.openSync(settingsIn(s), 'r+');
  fs.ftruncateSync(fd, 21 * 1024 * 1024);
  fs.closeSync(fd);
  later(settingsIn(s));
  await s.mgr.putAway.putAway(['11']);
  await back(s, [{ id: '11', action: (await checkAll(s, ['11'])).items[0].state }]);
  assert.strictEqual(fs.statSync(settingsIn(s)).size, 21 * 1024 * 1024);
});

test('a folder that cannot be deleted: every mod is still installed or remembered', skip, async () => {
  const s = await setup();
  const real = fs.rmSync;
  fs.rmSync = (p, o) => { if (String(p) === path.join(s.settings.stagingDir, '22')) throw Object.assign(new Error('EBUSY: in use'), { code: 'EBUSY' }); return real(p, o); };
  let r;
  try { r = await s.mgr.putAway.putAway(['11', '22']); } finally { fs.rmSync = real; }
  assert.strictEqual(r.errors.length, 1);
  const away = s.mgr.snapshot().away;
  assert.deepStrictEqual(away.map(a => [a.id, a.on]).sort(), [['11', true], ['22', true]]);
  await back(s, (await checkAll(s, ['11', '22'])).items.map(i => ({ id: i.id, action: i.state })));
  assert.strictEqual(inGame(s), 'ABL');
});

test('settings are kept aside when another version is chosen, or when they cannot be put back', skip, async () => {
  const s = await setup();
  write(settingsIn(s), '{"volume":7}');
  later(settingsIn(s));
  await s.mgr.putAway.putAway(['11']);
  s.nx.files[1] = [s.file(12, 'A', '1.2')];
  const { items: [row] } = await checkAll(s, ['11']);
  assert.strictEqual(row.edits, 1, 'the question can say so');
  await back(s, [{ id: '11', action: 'newer' }]);
  assert.strictEqual(holding(s.settings.activeDataDir, '{"volume":7}').length, 1, 'the only copy is still there');

  const t = await setup();
  write(settingsIn(t), '{"volume":8}');
  later(settingsIn(t));
  await t.mgr.putAway.putAway(['11']);
  const real = fs.copyFileSync;
  fs.copyFileSync = (a, b, ...x) => { if (/settings\.json$/.test(b) && fs.readFileSync(a, 'utf8') === '{"volume":8}') throw new Error('ENOSPC'); return real(a, b, ...x); };
  try { await back(t, [{ id: '11', action: (await checkAll(t, ['11'])).items[0].state }]); } finally { fs.copyFileSync = real; }
  assert.strictEqual(holding(t.settings.activeDataDir, '{"volume":8}').length, 1);
});

test('a file from the PC that is another one is refused until confirmed; the same one brings the settings back', skip, async () => {
  const s = await setup();
  write(settingsIn(s), '{"volume":7}');
  later(settingsIn(s));
  await s.mgr.putAway.putAway(['11']);
  s.nx.status[1] = 'removed';
  await checkAll(s, ['11']);
  assert.strictEqual(s.mgr.getBack.same('11', s.archives[22]), false);
  assert.strictEqual(s.mgr.getBack.same('11', s.archives[11]), true);
  await assert.rejects(s.mgr.getBack.start([{ id: '11', action: 'pc', path: s.archives[22] }]), /not the same file/);
  assert.strictEqual(s.mgr.snapshot().away.length, 1);
  await back(s, [{ id: '11', action: 'pc', path: s.archives[11] }]);
  assert.strictEqual(fs.readFileSync(settingsIn(s), 'utf8'), '{"volume":7}');
});

test('an imported profile that has a put-away mod gets it switched on', skip, async () => {
  const s = await setup();
  await s.mgr.setEnabled(['11'], false);
  await s.mgr.putAway.putAway(['11']);
  const pid = await s.mgr.createProfile('Imported');
  await s.mgr.switchProfile(pid);
  s.mgr.queueFiles({ game: 'cyberpunk2077', modId: 1, name: 'A', author: 'x' }, [s.nx.files[1][0]], '', { queued: 0, skipped: 0 }, { forProfiles: [pid] });
  await settle(s);
  assert.strictEqual(s.mgr.data.mods['11'].enabled, true);
  assert.ok(s.mgr.data.profiles.list[pid].enabled.includes('11'));
});

test('closed half way through: the next start puts it right', skip, async () => {
  const s = await setup();
  write(settingsIn(s), '{"volume":7}');
  later(settingsIn(s));
  await s.mgr.putAway.putAway(['11']);
  const lib = path.join(s.settings.activeDataDir, 'library.json');
  const doc = JSON.parse(fs.readFileSync(lib, 'utf8'));
  // As saved just before the deletions: the mod and its record both there, its files partly gone.
  doc.mods['11'] = { ...doc.mods['22'], id: '11', key: '11', name: 'A', files: ['archive/pc/mod/A.archive'] };
  doc.putAway['11'].leaving = true;
  fs.writeFileSync(lib, JSON.stringify(doc));
  const mgr = new ModManager({ settings: s.settings, log: quiet });
  assert.ok(!mgr.data.mods['11'], 'not listed as installed without its files');
  assert.deepStrictEqual(mgr.snapshot().away.map(a => a.id), ['11']);
  assert.strictEqual(holding(s.settings.activeDataDir, '{"volume":7}').length, 1);
});

test('a Nexus file that was only guessed, or that the site no longer has, keeps its download', skip, async () => {
  const s = await setup();
  const mod = s.mgr.data.mods[s.L];
  Object.assign(mod, { modId: 1, fileId: 11, nexusFileChecked: 1 });
  const file = archiveOf(s, s.L);
  const r = await s.mgr.putAway.removeDownloads([s.L]);
  assert.deepStrictEqual(r.removed, []);
  await s.mgr.putAway.putAway([s.L]);
  assert.ok(fs.existsSync(file));

  s.nx.files[1] = [];
  const { items } = await s.mgr.getBack.check(['11', '22'], { site: true });
  assert.deepStrictEqual(items.map(i => i.state), ['gone', 'exact']);
  await s.mgr.putAway.putAway(['11', '22'], { keep: ['11'] });
  assert.ok(fs.existsSync(archiveOf(s, '11')));
  assert.strictEqual(archiveOf(s, '22'), undefined);
});

test('a mod being downloaded or installed is not put away; Vortex\'s copy is not moved in again', skip, async () => {
  const s = await setup();
  s.mgr.pendingFomod.set('t', { rec: { key: '11' }, opts: {}, session: { token: 't' } });
  const r = await s.mgr.putAway.putAway(['11']);
  s.mgr.pendingFomod.clear();
  assert.deepStrictEqual([r.away, r.errors.length], [[], 1]);
  (s.mgr.data.vortexAdopted ||= {}).vx1 = '11';
  await s.mgr.putAway.putAway(['11']);
  assert.deepStrictEqual(s.mgr.vortexPending({ mods: [{ vortexId: 'vx1' }, { vortexId: 'vx2' }] }).map(m => m.vortexId), ['vx2']);
});

test('a setup file with odd profile numbers is read without them', skip, async () => {
  const s = await setup();
  const mods = ['constructor', 'length', -1, 1.5].map((profile, i) => ({ name: `M${i}`, modId: 50 + i, fileId: 500 + i, profiles: [{ profile, on: true }] }));
  mods.push({ name: 'A', modId: 1, fileId: 11, profiles: [{ profile: 'constructor', on: true }] });
  const r = await s.mgr.setupFile.open({ format: 'edgerunners-setup', version: 1, profiles: [{ name: 'New' }], mods });
  assert.strictEqual(r.added, 4);
  for (const x of Object.values(s.mgr.data.putAway)) assert.deepStrictEqual(x.profiles, {});
});

// ---- closed half way through, and the same file put away and installed

const reopen = s => new ModManager({ settings: s.settings, log: quiet });
/** The library as a crash inside putAway leaves it: `at` runs in place of deleting the mods. */
async function crash(s, ids, at) {
  const lib = path.join(s.settings.activeDataDir, 'library.json');
  const real = s.mgr.uninstallNow;
  const edits = path.join(s.settings.activeDataDir, 'putaway');
  fs.mkdirSync(edits, { recursive: true });
  let doc;
  s.mgr.uninstallNow = function (list) { at?.(list); fs.cpSync(edits, `${edits}-then`, { recursive: true }); this.library.save(); doc = fs.readFileSync(lib, 'utf8'); throw new Error('power cut'); };
  await assert.rejects(s.mgr.putAway.putAway(ids), /power cut/);
  s.mgr.uninstallNow = real;
  fs.writeFileSync(lib, doc);
  fs.rmSync(edits, { recursive: true, force: true });
  fs.renameSync(`${edits}-then`, edits);
}

test('closed before anything was deleted: the mod is installed, on, with its settings', skip, async () => {
  const s = await setup();
  write(settingsIn(s), '{"volume":7}');
  later(settingsIn(s));
  await crash(s, ['11'], () => { s.mgr.data.mods['11'].enabled = false; s.mgr.syncActiveProfile(); });
  const mgr = reopen(s);
  assert.strictEqual(mgr.data.mods['11'].enabled, true);
  assert.ok(mgr.data.profiles.list[mgr.data.profiles.active].enabled.includes('11'));
  assert.deepStrictEqual(mgr.snapshot().away, []);
  await mgr.redeploy();
  assert.strictEqual(fs.readFileSync(settingsIn(s), 'utf8'), '{"volume":7}');
});

test('tidying up after that fails: the mod is still there', skip, async () => {
  const s = await setup();
  write(settingsIn(s), '{"volume":7}');
  later(settingsIn(s));
  await crash(s, ['11']);
  const real = fs.rmSync;
  fs.rmSync = (p, o) => { if (/putaway/.test(String(p))) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return real(p, o); };
  try { assert.ok(reopen(s).data.mods['11']); } finally { fs.rmSync = real; }
});

test('a file put away before, then installed as an update: the installed mod is the one that counts', skip, async () => {
  const s = await setup();
  s.nx.files[1].push(s.file(12, 'A', '1.2'));
  s.mgr.queueFiles({ game: 'cyberpunk2077', modId: 1, name: 'A', author: 'x' }, [s.nx.files[1][1]], '', { queued: 0, skipped: 0 });
  await settle(s);
  if (!s.mgr.data.mods['12']) await s.mgr.install(['12']);
  const at12 = path.join(s.settings.stagingDir, '12', MODS, 'A.archive');
  write(at12, 'mine, old');
  later(at12);
  await s.mgr.putAway.putAway(['12']);
  s.mgr.queueFiles({ game: 'cyberpunk2077', modId: 1, name: 'A', author: 'x' }, [s.nx.files[1][1]], '', { queued: 0, skipped: 0 }, { replaces: '11' });
  await settle(s);
  assert.ok(s.mgr.data.mods['12'] && !s.mgr.data.mods['11']);
  assert.ok(!s.mgr.data.putAway['12'], 'no hidden record stays behind');
  assert.strictEqual(holding(s.settings.activeDataDir, 'mine, old').length, 1, 'its settings are kept aside');
  write(at12, 'mine, new');
  fs.rmSync(path.join(s.settings.stagingDir, '12', MODS), { recursive: true });
  // A record that is there all the same never costs an installed mod anything.
  s.mgr.data.putAway['12'] = { id: '12', name: 'A', profiles: {}, edits: [], installed: true };
  s.mgr.library.save();
  assert.ok(reopen(s).data.mods['12']);
});

test('two versions put away, one got back in the place of the other: neither\'s settings or place is lost', skip, async () => {
  const s = await setup();
  s.nx.files[1].push(s.file(12, 'A', '1.2'));
  s.mgr.queueFiles({ game: 'cyberpunk2077', modId: 1, name: 'A', author: 'x' }, [s.nx.files[1][1]], '', { queued: 0, skipped: 0 });
  await settle(s);
  if (!s.mgr.data.mods['12']) await s.mgr.install(['12']);
  await s.mgr.setEnabled(['12'], true);
  await s.mgr.setEnabled(['11'], false);
  const at12 = path.join(s.settings.stagingDir, '12', MODS, 'A.archive');
  write(at12, 'mine');
  later(at12);
  await s.mgr.putAway.putAway(['11', '12']);
  s.nx.files[1] = [s.file(12, 'A', '1.2')];
  await checkAll(s, ['11']);
  await back(s, [{ id: '11', action: 'file', fileId: 12 }]);
  assert.strictEqual(s.mgr.data.mods['12'].enabled, true);
  assert.strictEqual(fs.readFileSync(path.join(s.game, MODS, 'A.archive'), 'utf8'), 'mine');
  assert.deepStrictEqual(Object.keys(s.mgr.data.putAway), []);
});

test('copied into a game folder that cannot be reached now: left as it is', skip, async () => {
  const s = await setup();
  s.settings.update({ deployMethod: 'copy' });
  await s.mgr.setEnabled(['11'], false);
  await s.mgr.setEnabled(['11'], true);
  s.settings.update({ gamePath: path.join(s.root, 'unplugged', 'Game') });
  s.mgr.deployer.store.data.gameDir = path.join(s.root, 'unplugged', 'Game');
  const r = await s.mgr.putAway.putAway(['11']);
  assert.deepStrictEqual([r.away, r.errors.length], [[], 1]);
  assert.ok(s.mgr.data.mods['11'].enabled);
});

test('Move all from Vortex leaves put-away mods out', skip, async () => {
  const s = await setup();
  (s.mgr.data.vortexAdopted ||= {}).vx1 = '11';
  await s.mgr.putAway.putAway(['11']);
  s.mgr.vortex.read = () => ({ installed: true, mods: [{ id: 'vx:vx1', vortexId: 'vx1', name: 'A', fileId: 11, modId: 1, enabled: false, fileCount: 1 }] });
  assert.strictEqual(s.mgr.vortexAdoptPreview('all').mods, 0);
  assert.deepStrictEqual((await s.mgr.adoptFromVortex('all')).adopted, []);
});

test('a setup file says when a Nexus file was only guessed', skip, async () => {
  const s = await setup();
  Object.assign(s.mgr.data.mods[s.L], { modId: 1, fileId: 77, nexusFileChecked: 1 });
  const doc = JSON.parse(JSON.stringify(s.mgr.setupFile.build()));
  const t = await setup();
  await t.mgr.uninstall([t.L]);
  await t.mgr.setupFile.open(doc);
  const away = t.mgr.snapshot().away.find(a => a.name === 'L');
  assert.strictEqual(away.again, false);
  assert.notStrictEqual((await checkAll(t, [away.id])).items[0].state, 'exact');
});

// ---- the third look

/** Version 1.2 (file 12) installed beside 1.0 (file 11). */
async function both(s) {
  s.nx.files[1].push(s.file(12, 'A', '1.2'));
  s.mgr.queueFiles({ game: 'cyberpunk2077', modId: 1, name: 'A', author: 'x' }, [s.nx.files[1][1]], '', { queued: 0, skipped: 0 });
  await settle(s);
  if (!s.mgr.data.mods['12']) await s.mgr.install(['12']);
  return path.join(s.settings.stagingDir, '12', MODS, 'A.archive');
}

test('choosing a version that is installed already: it keeps its settings, and takes the other\'s place', skip, async () => {
  const s = await setup();
  const at12 = await both(s);
  await s.mgr.setEnabled(['12'], false);
  write(at12, 'mine');
  await s.mgr.putAway.putAway(['11']);
  s.nx.files[1] = [s.file(12, 'A', '1.2')];
  await checkAll(s, ['11']);
  await back(s, [{ id: '11', action: 'newer' }]);
  assert.strictEqual(fs.readFileSync(at12, 'utf8'), 'mine');
  assert.strictEqual(s.mgr.data.mods['12'].enabled, true, '11 was on');
  assert.deepStrictEqual(s.mgr.snapshot().away, []);
});

test('closed while a mod is coming back: its settings are not gone', skip, async () => {
  const s = await setup();
  write(settingsIn(s), '{"volume":7}');
  later(settingsIn(s));
  await s.mgr.putAway.putAway(['11']);
  const state = (await checkAll(s, ['11'])).items[0].state;
  const real = s.mgr.deployer.sync;
  s.mgr.deployer.sync = () => { throw new Error('power cut'); };
  s.mgr.library.save = () => {}; // nothing after this reaches the disk
  await s.mgr.getBack.start([{ id: '11', action: state }]);
  await settle(s);
  s.mgr.deployer.sync = real;
  const mgr = reopen(s);
  assert.deepStrictEqual(mgr.snapshot().away.map(a => [a.id, a.edits]), [['11', 1]]);
  assert.strictEqual(fs.readFileSync(path.join(s.settings.activeDataDir, 'putaway', '11', CET, 'amod', 'settings.json'), 'utf8'), '{"volume":7}');
});

test('settings changed after an interrupted put away win over the copy kept then', skip, async () => {
  const s = await setup();
  write(settingsIn(s), '{"volume":7}');
  later(settingsIn(s));
  await crash(s, ['11']);
  const staged = path.join(s.settings.stagingDir, '11', CET, 'amod', 'settings.json');
  write(staged, '{"volume":8}');
  const t = new Date(Date.now() + 60000);
  fs.utimesSync(staged, t, t);
  reopen(s);
  assert.strictEqual(fs.readFileSync(staged, 'utf8'), '{"volume":8}');
});

test('an update to a file that is put away keeps where that one was on', skip, async () => {
  const s = await setup();
  await both(s);
  const other = await s.mgr.createProfile('Other');
  s.mgr.data.profiles.list[other].enabled = ['12'];
  await s.mgr.setEnabled(['12'], false);
  await s.mgr.putAway.putAway(['12']);
  s.mgr.queueFiles({ game: 'cyberpunk2077', modId: 1, name: 'A', author: 'x' }, [s.nx.files[1][1]], '', { queued: 0, skipped: 0 }, { replaces: '11' });
  await settle(s);
  assert.ok(s.mgr.data.profiles.list[other].enabled.includes('12'));
  assert.deepStrictEqual(Object.keys(s.mgr.data.putAway), []);
});

test('recovering a half-deleted mod frees its Vortex copy when the record is forgotten', skip, async () => {
  const s = await setup();
  (s.mgr.data.vortexAdopted ||= {}).vx1 = '11';
  await crash(s, ['11']);
  fs.rmSync(path.join(s.settings.stagingDir, '11', MODS), { recursive: true });
  const mgr = reopen(s);
  assert.deepStrictEqual(mgr.data.putAway['11'].vortex, ['vx1']);
  assert.ok(!mgr.data.vortexAdopted.vx1);
});

test('an empty mount point is a drive that is not there, not a deleted game', skip, async () => {
  const s = await setup();
  s.settings.update({ deployMethod: 'copy' });
  await s.mgr.setEnabled(['11'], false);
  await s.mgr.setEnabled(['11'], true);
  fs.mkdirSync(path.join(s.root, 'mnt'));
  s.settings.update({ gamePath: path.join(s.root, 'mnt', 'Game') });
  s.mgr.deployer.store.data.gameDir = path.join(s.root, 'mnt', 'Game');
  assert.deepStrictEqual((await s.mgr.putAway.putAway(['11'])).away, []);
});

test('one mod that cannot be got back does not stop the others', skip, async () => {
  const s = await setup();
  const [k] = await s.mgr.importArchives([s.archives[11]]);
  await s.mgr.install([k]);
  await s.mgr.putAway.putAway(['11', '22']);
  await checkAll(s, ['22']);
  const r = await back(s, [{ id: '11', action: 'pc', path: s.archives[11] }, { id: '22', action: 'exact' }]);
  assert.match(r.errors[0], /already installed/);
  assert.ok(s.mgr.data.mods['22'] && s.mgr.data.putAway['11']);
});
