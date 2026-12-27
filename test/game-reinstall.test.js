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
 * The game uninstalled and installed again: the mods' files are gone from it, which looked like the
 * user deleting every mod by hand, so all of them were switched off and the profile forgot which
 * were on. They stay on now, and the Mods page offers to put them back (Restore = a deployment).
 */
const SEVEN_ZIP = require('./seven-zip');
const skip = { skip: !fs.existsSync(SEVEN_ZIP) && '7-Zip not installed' };
const quiet = { info() {}, warn() {}, error() {}, success() {}, debug() {} };
const MODS = 'archive/pc/mod';
const INI = 'engine/config/platform/pc/user.ini';

function installGame(dir, ini = '') {
  fs.mkdirSync(path.join(dir, 'bin', 'x64'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'x64', 'Cyberpunk2077.exe'), 'exe');
  if (ini) {
    fs.mkdirSync(path.dirname(path.join(dir, INI)), { recursive: true });
    fs.writeFileSync(path.join(dir, INI), ini);
  }
}

/** Mods named by their letter; `off` ones are installed but not enabled. */
async function setup({ on = ['A', 'B'], off = ['C'], ini = '', files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmm-reinst-'));
  const game = path.join(root, 'Game');
  installGame(game, ini);
  const settings = new Settings(path.join(root, 'userdata'), null);
  settings.update({ gamePath: game, sevenZipPath: SEVEN_ZIP });
  const s = { root, game, settings, mgr: new ModManager({ settings, log: quiet }), ids: {} };
  for (const n of [...on, ...off]) {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cmm-src-'));
    for (const [rel, text] of Object.entries(files[n] || { [`${n}.archive`]: n })) fs.writeFileSync(path.join(src, rel), text);
    const zip = path.join(root, `${n}.zip`);
    execFileSync(SEVEN_ZIP, ['a', '-bso0', '-bsp0', zip, '*'], { cwd: src });
    const [key] = await s.mgr.importArchives([zip]);
    const [res] = await s.mgr.install([key]);
    s.ids[n] = res.id;
    await s.mgr.setEnabled([res.id], on.includes(n));
  }
  s.mgr.verifyDeployment();
  return s;
}

const restart = s => { s.mgr = new ModManager({ settings: s.settings, log: quiet }); };
const uninstallGame = s => fs.rmSync(s.game, { recursive: true, force: true });
const onNow = s => Object.keys(s.ids).filter(n => s.mgr.data.mods[s.ids[n]].enabled).join('');
const profileOn = s => { const p = s.mgr.data.profiles; return Object.keys(s.ids).filter(n => p.list[p.active].enabled.includes(s.ids[n])).join(''); };
const inGame = (s, game = s.game) => { try { return fs.readdirSync(path.join(game, MODS)).map(f => f[0]).sort().join(''); } catch { return ''; } };

test('uninstalled, app opened, installed again in the same place: the mods stay on and can be restored', skip, async () => {
  const s = await setup();
  uninstallGame(s);
  restart(s);
  s.mgr.verifyDeployment();
  assert.strictEqual(s.mgr.snapshot().gameReset, null, 'no game yet: nothing to restore into');
  installGame(s.game);
  assert.deepStrictEqual(s.mgr.verifyDeployment(), []);
  assert.strictEqual(onNow(s), 'AB');
  assert.strictEqual(profileOn(s), 'AB', 'the profile still knows which were on');
  const { gameReset } = s.mgr.snapshot();
  assert.deepStrictEqual([...gameReset.ids].sort(), [s.ids.A, s.ids.B].sort());
  assert.strictEqual(gameReset.from, '');
  assert.strictEqual(inGame(s), '', 'nothing is put back before the user asks');

  await s.mgr.redeploy();
  assert.strictEqual(inGame(s), 'AB');
  assert.strictEqual(onNow(s), 'AB', 'C was off and stays off');
  assert.strictEqual(s.mgr.snapshot().gameReset, null);
  s.mgr.verifyDeployment();
  assert.strictEqual(s.mgr.snapshot().gameReset, null);
});

test('the offer is still there after the app is closed and opened', skip, async () => {
  const s = await setup();
  uninstallGame(s);
  installGame(s.game);
  s.mgr.verifyDeployment();
  restart(s);
  s.mgr.verifyDeployment();
  assert.strictEqual(s.mgr.snapshot().gameReset?.ids.length, 2);
  assert.strictEqual(onNow(s), 'AB');
});

test('one enabled mod: a new game is told from a mod deleted by hand', skip, async () => {
  const s = await setup({ on: ['A'] });
  uninstallGame(s);
  installGame(s.game);
  s.mgr.verifyDeployment();
  assert.strictEqual(onNow(s), 'A');
  assert.strictEqual(s.mgr.snapshot().gameReset.ids.length, 1);

  const t = await setup({ on: ['A'] });
  fs.rmSync(path.join(t.game, MODS, 'A.archive'));
  t.mgr.verifyDeployment();
  assert.strictEqual(onNow(t), 'A', 'not on the first look: the game may be on its way out');
  t.mgr.verifyDeployment();
  assert.strictEqual(onNow(t), '', 'deleted by hand: switched off, as before');
  assert.strictEqual(t.mgr.snapshot().gameReset, null);
});

test('one of several mods deleted by hand is still switched off', skip, async () => {
  const s = await setup();
  fs.rmSync(path.join(s.game, MODS, 'A.archive'));
  s.mgr.verifyDeployment();
  s.mgr.verifyDeployment();
  assert.strictEqual(onNow(s), 'B');
  assert.strictEqual(s.mgr.snapshot().gameReset, null);
});

test('a game update (a new program file, mods in place) changes nothing, and a later deletion by hand is seen as one', skip, async () => {
  const s = await setup();
  const exe = path.join(s.game, 'bin', 'x64', 'Cyberpunk2077.exe');
  fs.writeFileSync(`${exe}.new`, 'exe v2');
  fs.renameSync(`${exe}.new`, exe);
  s.mgr.verifyDeployment();
  s.mgr.verifyDeployment(); // the second look: the update is finished
  assert.strictEqual(s.mgr.snapshot().gameReset, null);
  fs.rmSync(path.join(s.game, MODS, 'A.archive'));
  s.mgr.verifyDeployment();
  s.mgr.verifyDeployment();
  assert.strictEqual(onNow(s), 'B');
});

test('only some mod files left behind by the uninstall: the rest is offered, what is there stays', skip, async () => {
  const s = await setup();
  fs.rmSync(path.join(s.game, 'bin'), { recursive: true });
  fs.rmSync(path.join(s.game, MODS, 'A.archive'));
  installGame(s.game);
  s.mgr.verifyDeployment();
  assert.strictEqual(onNow(s), 'AB');
  assert.deepStrictEqual(s.mgr.snapshot().gameReset.ids, [s.ids.A]);
  await s.mgr.redeploy();
  assert.strictEqual(inGame(s), 'AB');
});

test('installed in another folder: offered, and restored into the new one', skip, async () => {
  const s = await setup();
  uninstallGame(s);
  const other = path.join(s.root, 'Other');
  installGame(other);
  s.settings.update({ gamePath: other });
  s.mgr.verifyDeployment();
  assert.strictEqual(s.mgr.snapshot().gameReset.from, s.game);
  assert.strictEqual(s.mgr.snapshot().gameReset.ids.length, 2);
  await s.mgr.redeploy();
  assert.strictEqual(inGame(s, other), 'AB');
  s.mgr.verifyDeployment();
  assert.strictEqual(s.mgr.snapshot().gameReset, null);
});

test('a game file a mod replaces: the new game\'s own copy is what comes back later, not the old one', skip, async () => {
  const s = await setup({ on: ['A', 'B'], ini: 'OLD GAME', files: { A: { 'A.archive': 'A', 'user.ini': 'MOD' } } });
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'MOD');
  uninstallGame(s);
  installGame(s.game, 'NEW GAME');
  s.mgr.verifyDeployment();
  await s.mgr.redeploy();
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'MOD');
  await s.mgr.setEnabled([s.ids.A], false);
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'NEW GAME');
});

test('all mods deleted by hand, then turned off from the notice: originals come back', skip, async () => {
  const s = await setup({ ini: 'ORIGINAL', files: { A: { 'A.archive': 'A', 'user.ini': 'MOD' } } });
  for (const f of [`${MODS}/A.archive`, `${MODS}/B.archive`, INI]) fs.rmSync(path.join(s.game, f));
  s.mgr.verifyDeployment();
  const { gameReset } = s.mgr.snapshot();
  assert.strictEqual(gameReset.ids.length, 2);
  await s.mgr.setEnabled(gameReset.ids, false);
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'ORIGINAL');
  assert.strictEqual(onNow(s), '');
  assert.strictEqual(s.mgr.snapshot().gameReset, null);
});

test('all mods deleted by hand, then restored: the original is still kept for later', skip, async () => {
  const s = await setup({ ini: 'ORIGINAL', files: { A: { 'A.archive': 'A', 'user.ini': 'MOD' } } });
  for (const f of [`${MODS}/A.archive`, `${MODS}/B.archive`, INI]) fs.rmSync(path.join(s.game, f));
  s.mgr.verifyDeployment();
  await s.mgr.redeploy();
  await s.mgr.setEnabled([s.ids.A], false);
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'ORIGINAL');
});

test('checks that land while the game is being uninstalled switch nothing off', skip, async () => {
  const s = await setup({ on: ['A', 'B', 'D'] });
  for (const n of ['A', 'B']) { fs.rmSync(path.join(s.game, MODS, `${n}.archive`)); s.mgr.verifyDeployment(); }
  uninstallGame(s);
  s.mgr.verifyDeployment();
  installGame(s.game);
  s.mgr.verifyDeployment();
  assert.strictEqual(onNow(s), 'ABD');
  assert.strictEqual(s.mgr.snapshot().gameReset.ids.length, 3);
});

const INI_MOD = { ini: 'ORIGINAL', files: { A: { 'A.archive': 'A', 'user.ini': 'MOD' } } };
const iniIn = dir => fs.readFileSync(path.join(dir, INI), 'utf8');

for (const lost of [[], ['A', 'B']]) {
  test(`the game folder renamed, mods and all${lost.length ? ', most of their files deleted' : ''}: followed, with the originals`, skip, async () => {
    const s = await setup(INI_MOD);
    const to = path.join(s.root, 'Moved');
    for (const n of lost) fs.rmSync(path.join(s.game, MODS, `${n}.archive`));
    fs.renameSync(s.game, to);
    s.settings.update({ gamePath: to });
    s.mgr.verifyDeployment();
    assert.strictEqual(s.mgr.snapshot().gameReset, null, 'nothing to restore: it is the same game');
    assert.strictEqual(s.mgr.snapshot().game.path, to);
    await s.mgr.setEnabled([s.ids.A], false);
    assert.strictEqual(iniIn(to), 'ORIGINAL');
    assert.strictEqual(inGame(s, to), 'B');
  });
}

for (const lost of [[], ['A', 'B']]) {
  test(`another copy of the game with the mods in it${lost.length ? ', most of their files missing' : ''}: only used once the user restores, with the originals`, skip, async () => {
    const s = await setup(INI_MOD);
    const to = path.join(s.root, 'Moved');
    fs.cpSync(s.game, to, { recursive: true });
    for (const n of lost) fs.rmSync(path.join(to, MODS, `${n}.archive`));
    const away = path.join(s.root, 'drive not connected');
    fs.renameSync(s.game, away);
    s.settings.update({ gamePath: to });
    s.mgr.verifyDeployment();
    s.mgr.verifyDeployment();
    assert.strictEqual(s.mgr.snapshot().gameReset.from, s.game);
    fs.renameSync(away, s.game); // the drive is back: nothing was forgotten
    s.settings.update({ gamePath: s.game });
    s.mgr.verifyDeployment();
    assert.strictEqual(s.mgr.snapshot().gameReset, null);
    assert.strictEqual(onNow(s), 'AB');
    uninstallGame(s);
    s.settings.update({ gamePath: to });
    s.mgr.verifyDeployment();
    await s.mgr.redeploy();
    assert.strictEqual(inGame(s, to), 'AB');
    await s.mgr.setEnabled([s.ids.A], false);
    assert.strictEqual(iniIn(to), 'ORIGINAL');
    assert.strictEqual(inGame(s, to), 'B');
  });
}

/** Replace a file the way an installer or an editor does: a new file under the same name. */
function replaceFile(file, text) {
  fs.writeFileSync(`${file}.new`, text);
  fs.renameSync(`${file}.new`, file);
}

test('a mod\'s file edited by the user before a game update: the original is still kept', skip, async t => {
  const s = await setup(INI_MOD);
  replaceFile(path.join(s.game, INI), 'MOD, edited');
  s.mgr.verifyDeployment();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3600e3 }); // an hour later
  replaceFile(path.join(s.game, 'bin', 'x64', 'Cyberpunk2077.exe'), 'exe 2');
  s.mgr.verifyDeployment();
  s.mgr.verifyDeployment();
  await s.mgr.repair([s.ids.A]);
  await s.mgr.setEnabled([s.ids.A], false);
  assert.strictEqual(iniIn(s.game), 'ORIGINAL');
});

for (const first of ['program', 'file']) {
  test(`a check that lands half way through a game update (the ${first} written first) still takes the update's file as the original`, skip, async () => {
    const s = await setup(INI_MOD);
    const steps = [
      () => replaceFile(path.join(s.game, 'bin', 'x64', 'Cyberpunk2077.exe'), 'exe 2'),
      () => replaceFile(path.join(s.game, INI), 'UPDATED'),
    ];
    for (const step of first === 'program' ? steps : steps.reverse()) { step(); s.mgr.verifyDeployment(); }
    await s.mgr.repair([s.ids.A]);
    await s.mgr.setEnabled([s.ids.A], false);
    assert.strictEqual(iniIn(s.game), 'UPDATED');
  });
}

test('a REDmod deploy made while the mods are offered back is not forgotten', skip, async () => {
  const s = await setup();
  s.settings.update({ redmodDeployed: 'the old game' });
  uninstallGame(s);
  installGame(s.game);
  s.mgr.verifyDeployment();
  assert.strictEqual(s.settings.get('redmodDeployed'), '');
  s.settings.update({ redmodDeployed: 'this game' });
  s.mgr.verifyDeployment();
  restart(s);
  s.mgr.verifyDeployment();
  assert.ok(s.mgr.snapshot().gameReset);
  assert.strictEqual(s.settings.get('redmodDeployed'), 'this game');
});

test('a mod that only replaces a game file is offered back too, and the new game\'s file is its original', skip, async () => {
  const s = await setup({ on: ['A'], ini: 'OLD GAME', files: { A: { 'user.ini': 'MOD' } } });
  uninstallGame(s);
  installGame(s.game, 'NEW GAME');
  s.mgr.verifyDeployment();
  assert.deepStrictEqual(s.mgr.snapshot().gameReset?.ids, [s.ids.A]);
  await s.mgr.redeploy();
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'MOD');
  await s.mgr.setEnabled([s.ids.A], false);
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'NEW GAME');
});

test('a new game with some of a mod still there: Repair keeps the new game\'s file as the original', skip, async () => {
  const s = await setup({ ini: 'OLD GAME', files: { A: { 'A.archive': 'A', 'user.ini': 'MOD' } } });
  s.settings.update({ redmodDeployed: 'done-in-the-old-game' });
  fs.rmSync(path.join(s.game, 'bin'), { recursive: true });
  fs.rmSync(path.join(s.game, INI));
  installGame(s.game, 'NEW GAME');
  s.mgr.verifyDeployment();
  assert.strictEqual(s.mgr.snapshot().gameReset, null);
  assert.deepStrictEqual(s.mgr.data.mods[s.ids.A].health, { missing: 0, replaced: 1 });
  assert.strictEqual(s.settings.get('redmodDeployed'), '');
  await s.mgr.repair([s.ids.A]);
  await s.mgr.setEnabled([s.ids.A], false);
  assert.strictEqual(fs.readFileSync(path.join(s.game, INI), 'utf8'), 'NEW GAME');
});

test('a mod that could not be put back shows as needing repair, not as fine', skip, async () => {
  const s = await setup();
  uninstallGame(s);
  installGame(s.game);
  s.mgr.verifyDeployment();
  const staged = path.join(s.settings.stagingDir, s.ids.A, MODS, 'A.archive');
  fs.renameSync(staged, `${staged}.away`);
  const res = await s.mgr.redeploy();
  assert.strictEqual(res.errors.length, 1);
  s.mgr.verifyDeployment();
  assert.deepStrictEqual(s.mgr.data.mods[s.ids.A].health, { missing: 1, replaced: 0 });
  fs.renameSync(`${staged}.away`, staged);
  await s.mgr.repair([s.ids.A]);
  s.mgr.verifyDeployment();
  assert.strictEqual(s.mgr.data.mods[s.ids.A].health, undefined);
  assert.strictEqual(inGame(s), 'AB');
});

test('REDmods are deployed again in the new game', skip, async () => {
  const s = await setup();
  s.settings.update({ redmodDeployed: 'done-in-the-old-game' });
  await s.mgr.redeploy();
  assert.strictEqual(s.settings.get('redmodDeployed'), 'done-in-the-old-game', 'an ordinary deployment leaves it');
  uninstallGame(s);
  installGame(s.game);
  s.mgr.verifyDeployment();
  await s.mgr.redeploy();
  assert.strictEqual(s.settings.get('redmodDeployed'), '');
});

test('the Mods page has the notice, with both ways out', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8');
  const html = read('index.html');
  assert.match(html, /id="mods-reset" hidden/);
  assert.match(html, /id="mods-reset-restore"/);
  assert.match(html, /id="mods-reset-off"/);
  assert.match(read('app.js'), /\$\('#mods-reset'\)\.hidden = !/);
});
