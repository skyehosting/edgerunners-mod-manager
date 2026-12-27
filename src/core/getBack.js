'use strict';
const fs = require('fs');
const { findUpdate } = require('./updates');
const { fromSite, hasIds } = require('./putAway');

const catOf = f => String(f.category_name || 'MISCELLANEOUS').toUpperCase();
const NEXUS_GONE = {
  removed: 'The whole mod was removed from Nexus.',
  wastebinned: 'The whole mod was removed from Nexus.',
  hidden: 'The mod is hidden on Nexus right now, so it may come back.',
  not_published: 'The mod is not published on Nexus right now, so it may come back.',
};

/*
 * Getting put-away mods back (and downloading an installed mod's file again). check() asks the site
 * about each exact file; start() does what the user chose for each. A file the site no longer has is
 * never swapped for another by itself, and a question that got no answer is never "gone".
 */
class GetBack {
  constructor(manager) {
    this.manager = manager;
    this.offers = new Map(); // id → the site's files the user may choose from, by file id
    manager.downloader.on('update', job => this.#jobChanged(job));
  }

  /** The site listed the file, then refused its download as gone: the next check asks what to do. */
  #jobChanged(job) {
    const record = job.getBack && this.manager.putAway.record(job.getBack);
    if (!record || job.status !== 'error' || ![404, 410].includes(job.errorStatus)) return;
    record.missing = `${job.source === 'modio' ? 'mod.io' : 'Nexus'} lists this file but does not give it for download any more.`;
    this.manager.library.save();
    this.manager.emit('changed');
  }

  /**
   * { items: [{ id, name, version, size, state, reason, newer, files, again }] } in the order asked.
   * state: ready (its download is here), exact (the site has it), gone (it does not: reason, newer,
   * files), local (it came from this PC and is not here), error (no answer: reason).
   * site: ask the site also about files whose download is here (before it is deleted).
   */
  async check(ids, { site = false } = {}) {
    const m = this.manager;
    const items = [];
    const groups = new Map();
    for (const id of new Set(ids)) {
      const about = m.putAway.describe(id);
      if (!about) continue;
      const item = { id, name: about.name, version: about.version, size: about.size, state: 'local', reason: '', newer: null, files: [], again: false, edits: about.edits?.length && m.putAway.record(id) ? about.edits.length : 0 };
      items.push(item);
      const rec = m.data.downloads[m.data.mods[id]?.key || id];
      if (!site && rec && fs.existsSync(rec.path)) item.state = 'ready';
      else if (hasIds(about) && !(site && !fromSite(about))) {
        const modio = !!about.modio?.id;
        const key = modio ? `modio:${about.modio.id}` : `nexus:${about.modId}`;
        if (!groups.has(key)) groups.set(key, { modio, list: [] });
        groups.get(key).list.push([item, about]);
      }
    }
    const work = [...groups.values()];
    const worker = async () => {
      while (work.length) {
        const { modio, list } = work.shift();
        try {
          await (modio ? this.#askModio(list) : this.#askNexus(list));
        } catch (err) {
          for (const [item] of list) Object.assign(item, { state: 'error', reason: err.message });
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return { items };
  }

  /** Fill one item in: `exact` (the file asked for, or none), or what there is instead. */
  #settle(item, about, exact, files, newer, reason) {
    const offer = new Map(files.map(f => [f.fileId, f]));
    if (exact) offer.set(exact.fileId, exact);
    if (newer) offer.set(newer.fileId, newer);
    this.offers.set(item.id, { exact, newer, offer });
    const shown = ({ fileId, name, version, size, category }) => ({ fileId, name, version, size, category });
    if (exact && !about.missing) { Object.assign(item, { state: 'exact', size: exact.size || item.size }); return; }
    Object.assign(item, {
      state: 'gone', reason: exact ? about.missing : reason, again: !!exact,
      newer: newer ? shown(newer) : null, files: files.filter(f => f.fileId !== exact?.fileId).slice(0, 200).map(shown),
    });
  }

  async #askNexus(list) {
    const { nexus } = this.manager;
    const { game, modId } = list[0][1];
    let res;
    try {
      res = await nexus.getFiles(game, modId);
    } catch (err) {
      if (![403, 404].includes(err.status)) throw err;
      // Refused: only the mod's own state on Nexus says whether it is gone.
      const node = (await nexus.modsByIds(game, [modId], 'status')).find(n => Number(n.modId) === Number(modId));
      if (node ? node.status === 'published' : err.status === 403) throw err;
      for (const [item, about] of list) this.#settle(item, about, null, [], null, node ? NEXUS_GONE[node.status] || `Nexus does not show this mod now (${node.status}).` : 'This mod is no longer on Nexus.');
      return;
    }
    const plain = f => ({ fileId: Number(f.file_id), name: f.name || f.file_name, version: f.version || f.mod_version || '', size: f.size_in_bytes || (f.size_kb || 0) * 1024, category: catOf(f), raw: f });
    const listed = (res.files || []).filter(f => catOf(f) !== 'DELETED');
    for (const [item, about] of list) {
      const fileId = Number(about.fileId);
      if (!fromSite(about)) {
        // Its Nexus file was only looked up by version: what is there is offered, never taken for it.
        this.#settle(item, about, null, listed.map(plain), null, 'It came from a file on your PC, and that file was deleted. Nexus has these files of the mod.');
        continue;
      }
      const exact = listed.find(f => Number(f.file_id) === fileId);
      // Not in the list at all: its name still tells which file follows it.
      const known = exact ? listed : [...listed, { file_id: fileId, name: about.name, category_name: 'DELETED' }];
      const newer = findUpdate(known, res.file_updates || [], fileId);
      this.#settle(item, about, exact && plain(exact), listed.map(plain), newer && plain(newer), 'The author removed this file.');
    }
  }

  async #askModio(list) {
    const { modio } = this.manager;
    const plain = f => ({ fileId: f.id, name: f.fileName, version: f.version || '', size: f.size || 0, category: '', raw: f });
    const gone = async fn => { try { return await fn(); } catch (err) { if (err.status === 404) return null; throw err; } };
    for (const [item, about] of list) {
      const mod = await gone(() => modio.mod(about.modio.id));
      const files = mod ? (await gone(() => modio.files(about.modio.id))) || [] : [];
      const exact = mod && await gone(() => modio.file(about.modio.id, about.modio.fileId));
      const newer = files.find(f => f.id === mod?.fileId && f.id !== about.modio.fileId);
      this.#settle(item, about, exact && plain(exact), files.map(plain), newer && plain(newer), mod ? 'The author removed this file.' : 'The whole mod was removed from mod.io.');
      if (mod) this.offers.get(item.id).mod = mod;
    }
  }

  /** Is this file on the PC the very archive a put-away mod had? */
  same(id, file) {
    const about = this.manager.putAway.describe(String(id));
    return !!about && this.manager.putAway.sameSize(about, fs.statSync(String(file)).size);
  }

  /**
   * Do what was chosen: [{ id, action, fileId?, path? }], action: ready, exact, newer, file (fileId, one
   * of those offered), pc (path: a file on this PC; other: true when it may be another archive), skip or forget. { queued, installing, forgotten, errors }
   */
  async start(choices) {
    const m = this.manager;
    const jobs = choices.map(c => {
      const about = m.putAway.describe(c.id);
      if (!about) throw new Error('That mod is not put away any more.');
      const offer = this.offers.get(c.id);
      const file = { exact: offer?.exact, newer: offer?.newer, file: offer?.offer.get(Number(c.fileId)) }[c.action];
      if (['exact', 'newer', 'file'].includes(c.action) && !file) throw new Error(`${about.name}: that file is not one of those offered. Check again.`);
      const same = c.action === 'pc' && this.same(c.id, c.path);
      if (c.action === 'pc' && !same && c.other !== true) throw new Error(`${about.name}: that is not the same file as the one you had.`);
      return { ...c, about, file, mod: offer?.mod, same };
    });
    const out = { queued: 0, skipped: 0, installing: 0, forgotten: 0, errors: [] };
    for (const { id, action, about, file, mod, same, path: from } of jobs) {
      // An installed mod whose download was removed: the file takes the mod's own place.
      const extra = m.data.mods[id] ? { replaces: id } : { getBack: id };
      if (action === 'forget') {
        for (const j of [...m.downloader.jobs.values()]) if (j.getBack === id) m.downloader.cancel(j.id);
        await m.op(async () => { if (!m.data.mods[id] && m.putAway.record(id)) { m.putAway.drop(id); out.forgotten++; } });
        continue;
      }
      if (action === 'ready') { this.#install(m.data.mods[id]?.key || id, extra); out.installing++; continue; }
      if (action === 'pc') {
        const [key] = await m.importArchives([from]);
        if (m.data.mods[key] && key !== id) { out.errors.push(`${about.name}: that file is already installed, as ${m.data.mods[key].name}.`); continue; }
        const rec = m.data.downloads[key];
        Object.assign(rec, { name: about.name, modName: about.modName, modId: about.modId || rec.modId, author: about.author, ...(same ? { version: about.version } : {}) });
        this.#install(key, extra);
        out.installing++;
        continue;
      }
      if (!file) continue; // skip
      const key = about.modio?.id ? `modio-${file.fileId}` : String(file.fileId);
      if (m.data.mods[key] && key !== id) {
        // That version is installed already: it is left as it is, and takes the other one's place.
        if (extra.replaces) { out.errors.push(`${about.name}: that version is already installed.`); continue; }
        await m.op(async () => m.putAway.mergeInto(key, about));
        out.installing++;
        continue;
      }
      if (m.data.downloads[key] && fs.existsSync(m.data.downloads[key].path)) { this.#install(key, extra); out.installing++; continue; }
      if (about.missing) delete about.missing;
      if (about.modio?.id) m.queueModioFile(mod, file.raw, about.dependencyOf, out, extra);
      else m.queueFiles({ game: about.game, modId: about.modId, name: about.modName, author: about.author, picture: about.picture }, [file.raw], about.dependencyOf, out, extra);
    }
    m.library.save();
    m.emit('changed');
    return out;
  }

  #install(key, extra) {
    this.manager.install([key], extra).catch(err => this.manager.log.error('Could not get a mod back', err.message));
  }
}

module.exports = { GetBack };
