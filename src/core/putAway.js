'use strict';
const fs = require('fs');
const path = require('path');
const { isGameDir } = require('./gameFinder');
const { removeEmptyParents } = require('./layoutDirs');

const sizeOf = file => { try { return fs.statSync(file).size; } catch { return 0; } };

/** Is a file of a site known for this mod? */
const hasIds = r => !!(r.modio?.id && r.modio?.fileId) || (Number(r.modId) > 0 && Number(r.fileId) > 0);
/**
 * Can the site give this exact file again? A mod installed from a local file is only on this PC, and
 * so is one whose Nexus file was looked up by its version, unless the sizes matched to the byte.
 */
const fromSite = r => hasIds(r) && (!r.nexusFileChecked || r.nexusFileExact === true);

const CHUNK = 1024 * 1024;
/** Do two files differ? Read a piece at a time, up to the first difference. */
async function differ(a, b) {
  const [fa, fb] = [await fs.promises.open(a, 'r'), await fs.promises.open(b, 'r')];
  try {
    if ((await fa.stat()).size !== (await fb.stat()).size) return true;
    const [ba, bb] = [Buffer.alloc(CHUNK), Buffer.alloc(CHUNK)];
    for (let at = 0; ; at += CHUNK) {
      const [ra, rb] = [await fa.read(ba, 0, CHUNK, at), await fb.read(bb, 0, CHUNK, at)];
      if (ra.bytesRead !== rb.bytesRead || !ba.subarray(0, ra.bytesRead).equals(bb.subarray(0, rb.bytesRead))) return true;
      if (ra.bytesRead < CHUNK) return false;
    }
  } finally { await fa.close(); await fb.close(); }
}

/*
 * Freeing disk space without losing track of anything. A mod's download can be removed while the mod
 * stays installed; or the mod is put away: its download and installed copy go, and a record of it
 * stays (library.json → putAway) with what is needed to get it back as it was: the exact file,
 * version, on/off and priority in each profile, installer choices, placed files, file picks and the
 * settings files changed since it was installed (kept in <data>/putaway/<id>). getBack.js downloads.
 */
class PutAway {
  constructor(manager) {
    this.manager = manager;
    this.used = []; // kept settings that are back in their mods: deleted once the library says so (tidy)
  }

  get records() { return (this.manager.data.putAway ||= {}); }
  record(id) { return Object.hasOwn(this.records, id) ? this.records[id] : null; }
  #editsDir(id) { return path.join(this.manager.settings.activeDataDir, 'putaway', id); }
  /** Settings kept with a record that no mod takes: they stay on this PC, in a folder of their own. */
  #setAside(id, name) {
    const from = this.#editsDir(id);
    if (!fs.existsSync(from)) return '';
    const folder = `${String(name || id).replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 60) || 'Mod'} (${id})`.replace(/^\.+/, '');
    let to = path.join(this.manager.settings.activeDataDir, 'kept settings', folder);
    if (fs.existsSync(to)) to = `${to} ${Date.now()}`;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    return to;
  }

  #archive(id) { const rec = this.manager.data.downloads[id]; return rec && fs.existsSync(rec.path) ? rec : null; }

  /** Everything about a mod (or a download that is not installed) that getting it back needs. */
  describe(id) {
    const { data } = this.manager;
    const mod = data.mods[id];
    if (!mod && this.record(id)) return this.record(id);
    const rec = data.downloads[mod ? mod.key : id];
    if (!mod && !rec) return null;
    const from = { ...rec, ...mod };
    const profiles = {};
    for (const p of Object.values(data.profiles.list)) {
      const active = p.id === data.profiles.active;
      const on = !!mod && (active ? mod.enabled : p.enabled.includes(id));
      const priority = active ? mod?.priority : p.priorities?.[id];
      if (on || Number.isFinite(priority)) profiles[p.id] = { on, ...(Number.isFinite(priority) ? { priority } : {}) };
    }
    const pick = ([file, x]) => ({ file, among: x.among });
    return {
      id, installed: !!mod, name: from.name, modName: from.modName, game: from.game, modId: from.modId || 0, fileId: from.fileId || 0,
      version: from.version || '', category: from.category || '', author: from.author || '', picture: rec?.picture || '',
      fileName: rec?.fileName || '', size: rec?.size || 0, uploaded: rec?.uploaded || 0, type: mod?.type || '',
      ...(from.nexusFileChecked ? { nexusFileChecked: from.nexusFileChecked, nexusFileExact: from.nexusFileExact === true } : {}),
      ...(from.source ? { source: from.source, modio: from.modio } : {}),
      priority: mod?.priority, dependencyOf: from.dependencyOf || '',
      ...(mod?.fomodChoices ? { fomodChoices: mod.fomodChoices } : {}), ...(mod?.placed ? { placed: mod.placed } : {}),
      profiles,
      picks: mod ? Object.entries(data.fileChoices || {}).filter(([, x]) => x?.id === id && Array.isArray(x.among)).map(pick) : [],
      vortex: Object.entries(data.vortexAdopted || {}).filter(([, own]) => own === id).map(([vid]) => vid),
    };
  }

  /**
   * Keep a copy of the mod's files that changed since it was installed (its settings); their paths.
   * What an interrupted attempt kept before stays, unless there is a newer copy.
   */
  async #keepEdits(mod) {
    const m = this.manager;
    const game = m.gameDir();
    const dir = this.#editsDir(mod.id);
    const before = this.record(mod.id)?.edits || [];
    if (!before.length) this.#setAside(mod.id, mod.name);
    const kept = new Set(before);
    const put = new Set(mod.edits || []); // put back the last time: the user's, whatever their dates say
    for (const rel of mod.files) {
      const staged = path.join(m.settings.stagingDir, mod.id, rel);
      const entry = m.deployer.deployed[rel.toLowerCase()];
      const inGame = entry?.owner === mod.id ? path.join(game, entry.dest) : '';
      let from = '';
      const state = inGame ? m.deployer.fileState(game, entry) : 'missing';
      // Saved by a tool that writes a new file, or edited where it was copied: the game has the user's version.
      if (state === 'changed' || (state === 'ok' && entry.kind === 'copy' && fs.existsSync(inGame) && (!fs.existsSync(staged) || await differ(staged, inGame)))) from = inGame;
      else if (fs.existsSync(staged) && (put.has(rel) || fs.statSync(staged).mtimeMs > mod.installedAt + 2000)) from = staged;
      if (!from) continue;
      const to = path.join(dir, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      kept.add(rel);
    }
    return [...kept];
  }

  /** Delete a download from the disk: how much that freed. Throws when it cannot be deleted. */
  #deleteArchive(rec) {
    const freed = this.#own(rec.path, 1);
    fs.rmSync(rec.path, { force: true });
    removeEmptyParents(path.dirname(rec.path), this.manager.settings.downloadsDir);
    return freed;
  }

  /** The space a file takes that deleting it gives back: none while others (Vortex) hold the same file too. */
  #own(file, links) {
    try { const st = fs.statSync(file); return st.nlink > links ? 0 : st.size; } catch { return 0; }
  }

  /** Remove the downloads of these mods; the mods stay installed. { freed, removed, kept, errors } */
  removeDownloads(ids, { deleteLocal = false, keep = [] } = {}) {
    const m = this.manager;
    return m.op(async () => {
      const out = { freed: 0, removed: [], kept: [], errors: [] };
      for (const id of ids) {
        const mod = m.data.mods[id];
        const rec = mod && this.#archive(mod.key);
        if (!rec) continue;
        if ((!fromSite(mod) || keep.includes(id)) && !deleteLocal) { out.kept.push(mod.name); continue; }
        if (this.#busy(id)) { out.errors.push(`${mod.name} is being downloaded or installed right now, so its download was left`); continue; }
        try {
          out.freed += this.#deleteArchive(rec);
          rec.removed = true;
          out.removed.push(id);
        } catch (err) { out.errors.push(`${mod.name}: ${err.message}`); }
      }
      m.library.save();
      if (out.removed.length) m.log.success(`Removed ${out.removed.length} download(s); the mods stay installed`);
      return out;
    });
  }

  /** Is this mod being downloaded, or waiting in an installer window? */
  #busy(id) {
    const m = this.manager;
    const about = (key, x) => key === id || x.replaces === id || x.getBack === id;
    return [...m.downloader.jobs.values()].some(j => ['queued', 'downloading', 'waiting'].includes(j.status) && about(j.key, j))
      || [...m.pendingFomod.values(), ...m.pendingPlace.values()].some(p => about(p.rec.key, p.opts || {}));
  }

  /** Was it copied (not linked) into a game folder on a drive that is not there now? */
  #outOfReach(mod) {
    const m = this.manager;
    const game = m.gameDir();
    if (game && fs.existsSync(game)) return false;
    // Deleted: the folder it was in is there, with something in it (an empty one is a mount point).
    try { if (game && fs.readdirSync(path.dirname(game)).length) return false; } catch { /* not there either */ }
    return mod.files.some(f => { const e = m.deployer.deployed[f.toLowerCase()]; return e?.owner === mod.id && e.kind === 'copy'; });
  }

  /**
   * Put mods (or downloads that are not installed) away. A mod from a local file keeps its download,
   * and is left alone when that is gone already, unless deleteLocal; so do those in `keep` (the site
   * no longer has their file). { freed, away, kept, errors }
   */
  putAway(ids, { deleteLocal = false, keep = [] } = {}) {
    const m = this.manager;
    return m.op(async () => {
      if (await m.gameRunning()) throw new Error('Close Cyberpunk 2077 first: mods cannot be taken out while it runs.');
      const { data } = m;
      const out = { freed: 0, away: [], kept: [], errors: [] };
      const dropArchive = [];
      const mods = [];
      const records = {};
      for (const id of new Set(ids)) {
        const mod = data.mods[id];
        const rec = this.#archive(mod ? mod.key : id);
        if (!mod && (!rec || this.record(id))) continue;
        const again = fromSite(mod || rec) && !keep.includes(id);
        if (!again && !deleteLocal && (!rec || !mod)) { out.kept.push((mod || rec).name); continue; }
        if (this.#busy(id)) { out.errors.push(`${(mod || rec).name} is being downloaded or installed right now, so it was left as it is`); continue; }
        if (mod && this.#outOfReach(mod)) { out.errors.push(`${mod.name}: the game folder cannot be reached now, and settings you changed may be in it, so it was left as it is`); continue; }
        // leaving: its deletion is not finished (see recover)
        const record = { ...this.describe(id), at: Date.now(), ...(mod ? { leaving: true } : {}) };
        if (mod) {
          try {
            record.edits = await this.#keepEdits(mod);
          } catch (err) { out.errors.push(`${mod.name}: its changed files could not be kept (${err.message}), so it was left as it is`); continue; }
          mods.push(mod);
        }
        if (rec && (again || deleteLocal)) dropArchive.push([id, rec]);
        records[id] = record;
        out.away.push(id);
      }
      Object.assign(this.records, records);
      const sizes = mods.map(mod => [mod.id, this.#installedSize(mod)]);
      try {
        m.library.save({ durable: true }); // on disk before anything is deleted
        if (mods.length) m.uninstallNow(mods.map(x => x.id), { offline: !isGameDir(m.gameDir()), errors: out.errors });
      } catch (err) {
        // What is still installed goes back to what it was; what was taken out keeps its record.
        for (const id of out.away) {
          const mod = data.mods[id];
          if (mod) this.#undo(mod, records[id]); else if (records[id].installed) delete records[id].leaving; else delete this.records[id];
        }
        m.syncActiveProfile();
        m.library.save();
        this.tidy();
        throw err;
      }
      for (const id of out.away) delete this.records[id].leaving;
      for (const [id, size] of sizes) if (!fs.existsSync(path.join(m.settings.stagingDir, id))) out.freed += size;
      for (const [id, rec] of dropArchive) {
        try { out.freed += this.#deleteArchive(rec); delete data.downloads[rec.key]; } catch (err) { out.errors.push(`${this.records[id].name}: its download could not be deleted (${err.message})`); }
      }
      m.library.save();
      if (out.away.length) m.log.success(`Put away ${out.away.length} mod(s): ${out.away.map(id => this.records[id].name).slice(0, 6).join(', ')}${out.away.length > 6 ? ', …' : ''}`);
      return out;
    });
  }

  /** The mod stays installed after all: on or off as it was, with its settings, and the record goes. */
  #undo(mod, record) {
    const was = record.profiles?.[this.manager.data.profiles.active];
    mod.enabled = !!was?.on;
    if (Number.isFinite(was?.priority)) mod.priority = was.priority;
    if (this.#restoreEdits(mod, record, new Map(mod.files.map(f => [f.toLowerCase(), f])), true, { newer: true })) this.#done(record.id);
    else this.settle(record.id);
  }

  /** The mod is installed without its record (an update, or moved in from Vortex): the record goes, its settings are kept aside. */
  settle(id) {
    const m = this.manager;
    const record = this.record(id);
    if (!record) return;
    if (record.edits?.length) {
      let where = this.#editsDir(id);
      try { where = this.#setAside(id, record.name) || where; } catch { /* they stay where they are */ }
      m.log.warn(`${record.name}: the settings you had changed were not put into it; they are kept in ${where}`);
    }
    delete this.records[id];
  }

  /**
   * At the start: a mod whose record says it was leaving was being put away when the app was closed.
   * With all its files it stays installed; otherwise the record, which has everything, stands. Any
   * other installed mod with a record is simply installed.
   */
  recover() {
    const m = this.manager;
    const both = Object.keys(this.records).filter(id => m.data.mods[id]);
    for (const id of both) {
      const mod = m.data.mods[id];
      const record = this.records[id];
      const dir = path.join(m.settings.stagingDir, id);
      if (!record.leaving) { this.settle(id); continue; }
      if (mod.files.every(f => fs.existsSync(path.join(dir, f)))) { this.#undo(mod, record); continue; }
      delete m.data.mods[id];
      delete record.leaving;
      for (const [vid, own] of Object.entries(m.data.vortexAdopted || {})) if (own === id) delete m.data.vortexAdopted[vid];
      for (const [file, pick] of Object.entries(m.data.fileChoices || {})) if (pick?.id === id) delete m.data.fileChoices[file];
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { m.log.warn(`${mod.name}: some of its files are still on the disk`, err.message); }
      m.log.info(`${mod.name} was being put away when the app closed: it is under Put away`);
    }
    if (!both.length) return;
    m.syncActiveProfile();
    m.library.save();
    this.tidy();
  }

  /** The record a new install fills in: the same file's own, else that of the mod it was got back for. */
  forInstall(getBack, id) {
    return this.record(id) || (getBack ? this.record(getBack) : null);
  }

  /** Is this download the very file the record is about? Then its choices and settings fit. */
  sameFile(record, rec) {
    if (record.modio?.fileId || rec.modio?.fileId) return record.modio?.fileId === rec.modio?.fileId;
    if (record.id === rec.key) return true;
    if (Number(record.fileId) > 0 && Number(rec.fileId) > 0) return Number(record.fileId) === Number(rec.fileId);
    return this.sameSize(record, rec.size); // a file from the PC: the same archive, to the byte
  }

  sameSize(record, size) { return record.size > 0 && record.size === size; }

  /**
   * Give an installed mod everything its record holds, and drop the record. The caller deploys.
   * more: the mod has its own record's state already; this one's profiles are added to it.
   */
  restoreTo(mod, record, rec, { more = false } = {}) {
    const m = this.manager;
    const { data } = m;
    if (!more && Number.isFinite(record.priority)) mod.priority = record.priority;
    mod.dependencyOf ||= record.dependencyOf || '';
    for (const p of Object.values(data.profiles.list)) {
      if (record.id !== mod.id) {
        p.enabled = p.enabled.filter(x => x !== record.id);
        if (p.priorities) delete p.priorities[record.id];
      }
      const was = record.profiles?.[p.id];
      if (!was) continue;
      const order = Number.isFinite(was.priority) && !(more && Number.isFinite(p.priorities?.[mod.id]));
      if (order) (p.priorities ||= {})[mod.id] = was.priority;
      if (p.id === data.profiles.active) {
        mod.enabled = was.on || (more && mod.enabled);
        if (order) mod.priority = was.priority;
      } else if (was.on && !p.enabled.includes(mod.id)) p.enabled.push(mod.id);
    }
    const files = new Map(mod.files.map(f => [f.toLowerCase(), f]));
    for (const { file, among } of record.picks || []) {
      if (files.has(file) && !(more && data.fileChoices?.[file])) (data.fileChoices ||= {})[file] = { id: mod.id, among: among.map(x => (x === record.id ? mod.id : x)) };
    }
    for (const vid of record.vortex || []) (data.vortexAdopted ||= {})[vid] = mod.id;
    if (this.#restoreEdits(mod, record, files, this.sameFile(record, rec))) this.#done(record.id);
    else this.settle(record.id);
  }

  /**
   * Put the user's changed files back into a mod. False when any of them has no place there now.
   * newer: a file changed there since they were kept stays.
   */
  #restoreEdits(mod, record, files, same, { newer = false } = {}) {
    const m = this.manager;
    if (!record.edits?.length) return true;
    if (!same) return false;
    let all = true;
    for (const rel of record.edits) {
      const to = files.get(rel.toLowerCase());
      try {
        if (!to) throw new Error('the mod has no such file now');
        const target = path.join(m.settings.stagingDir, mod.id, to);
        const from = path.join(this.#editsDir(record.id), rel);
        if (!(newer && fs.statSync(target).mtimeMs > fs.statSync(from).mtimeMs)) fs.copyFileSync(from, target);
        mod.edits = [...new Set([...(mod.edits || []), to])];
      } catch (err) { all = false; m.log.error(`${mod.name}: could not put back your ${rel}`, err.message); }
    }
    return all;
  }

  /** Mods got their records back: into the game (with no game folder now, at the next deployment), then tidy. */
  deployBack() {
    const m = this.manager;
    if (isGameDir(m.gameDir())) m.deploy(); else { m.syncActiveProfile(); m.library.save(); }
    this.tidy();
  }

  /** A record goes into a mod that is installed already (the version chosen for it): on where either was. */
  mergeInto(id, record) {
    const m = this.manager;
    const mod = m.data.mods[id];
    this.restoreTo(mod, record, m.data.downloads[mod.key] || mod, { more: true });
    if (mod.enabled) m.applyProfilePriorities(m.data.profiles.list[m.data.profiles.active]);
    this.deployBack();
  }

  #done(id) {
    delete this.records[id];
    this.used.push(id);
  }

  /** After the library is saved: the kept settings that are back in their mods are not needed any more. */
  tidy() {
    for (const id of this.used.splice(0)) if (!this.record(id)) this.drop(id);
  }

  /** Forget a record, and the settings files kept with it. */
  drop(id) {
    delete this.records[id];
    // (What cannot be deleted now is set aside when the mod is put away again.)
    try { fs.rmSync(this.#editsDir(id), { recursive: true, force: true }); } catch (err) { this.manager.log.warn('Could not delete a kept settings folder', err.message); }
  }

  /** The Vortex mods whose copies here are put away: not to be moved in again by themselves. */
  vortexIds() { return new Set(Object.values(this.records).flatMap(r => r.vortex || [])); }

  /** The put-away mods, as the pages show them. */
  view() {
    const { data } = this.manager;
    const { active, list } = data.profiles;
    return Object.values(this.records).filter(r => !this.manager.data.mods[r.id]).map(r => ({
      id: r.id, name: r.name, modName: r.modName, version: r.version, category: r.category, author: r.author, type: r.type, game: r.game,
      modId: r.modId, modio: r.modio, source: r.source, size: r.size, at: r.at, installed: r.installed, again: fromSite(r),
      on: !!r.profiles?.[active]?.on, profiles: Object.entries(r.profiles || {}).filter(([pid, p]) => p.on && list[pid]).map(([pid]) => list[pid].name),
      missing: r.missing || '', edits: r.edits?.length || 0, here: !!this.#archive(r.id),
    }));
  }

  /** What a mod's installed copy takes: its own files, and the copies in the game where they are not hardlinks. */
  #installedSize(mod) {
    const m = this.manager;
    let n = 0;
    for (const rel of mod.files) {
      const entry = m.deployer.deployed[rel.toLowerCase()];
      const placed = entry?.owner === mod.id;
      n += this.#own(path.join(m.settings.stagingDir, mod.id, rel), placed && entry.kind === 'link' ? 2 : 1);
      if (placed && entry.kind === 'copy') n += entry.size;
    }
    return n;
  }

  /** What each mod and download takes on the disk now, and the disk's free space. */
  async storage() {
    const m = this.manager;
    const { data } = m;
    const rows = [];
    const row = (id, x, kind, rec, installed) => ({
      id, kind, name: x.name, modName: x.modName, version: x.version || '', source: x.modio?.id ? 'mod.io' : fromSite(x) ? 'Nexus' : 'Local file', again: fromSite(x),
      enabled: !!x.enabled, hasArchive: !!rec, archive: rec ? this.#own(rec.path, 1) : 0, installed,
    });
    let since = Date.now();
    for (const mod of Object.values(data.mods)) {
      rows.push(row(mod.id, mod, 'mod', this.#archive(mod.key), this.#installedSize(mod)));
      if (Date.now() - since > 25) { await new Promise(setImmediate); since = Date.now(); } // the window stays responsive
    }
    const used = new Set(Object.values(data.mods).map(x => x.key));
    for (const rec of Object.values(data.downloads)) {
      if (!used.has(rec.key) && !this.record(rec.key) && this.#archive(rec.key)) rows.push(row(rec.key, rec, 'download', rec, 0));
    }
    let free = null;
    try { const st = await fs.promises.statfs(m.settings.activeDataDir); free = st.bavail * st.bsize; } catch { /* not known */ }
    return { rows, free, keptHere: Object.keys(this.records).reduce((n, id) => n + sizeOf(this.#archive(id)?.path || ''), 0), clicks: m.downloader.freeAccount };
  }
}

module.exports = { PutAway, fromSite, hasIds };
