'use strict';
const crypto = require('crypto');
const placement = require('./placement');
const { fromSite, hasIds } = require('./putAway');

const FORMAT = 'edgerunners-setup';
const MAX_MODS = 5000;
const MAX_PROFILES = 100;

const text = (v, n) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '');
const number = v => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);

/*
 * The whole setup as one .json file the user keeps: profiles, and every mod (installed or put away)
 * with its site ids, exact file and version, on/off and priority in each profile, category, installer
 * choices and placed files. No paths, account or file contents are in it. Opening one adds what is
 * missing here to the put-away mods, ready to be got back; nothing installed is changed.
 */
class SetupFile {
  constructor(manager, { validChoices, validOrder, cleanSectionName }) {
    this.manager = manager;
    this.validChoices = validChoices;
    this.validOrder = validOrder;
    this.cleanSectionName = cleanSectionName;
  }

  build() {
    const { data, putAway } = this.manager;
    const profiles = Object.values(data.profiles.list);
    const at = new Map(profiles.map((p, i) => [p.id, i]));
    const { list: sections, of } = this.manager.sectionsView();
    const sectionName = m => sections.find(s => s.id === of[number(m.modId) ? `n:${number(m.modId)}` : String(m.id)] && !s.def)?.name;
    const mods = [...new Set([...Object.keys(data.mods), ...Object.keys(putAway.records)])].map(id => {
      const d = putAway.describe(id);
      return {
        name: d.name, modName: d.modName, version: d.version, state: data.mods[id] ? 'installed' : 'put away', source: d.modio?.id ? 'mod.io' : fromSite(d) ? 'nexus' : 'local',
        game: 'cyberpunk2077', modId: number(d.modId), fileId: number(d.fileId), ...(hasIds(d) && !fromSite(d) ? { guessed: true } : {}), ...(d.modio?.id ? { modio: { id: d.modio.id, fileId: d.modio.fileId } } : {}),
        fileName: d.fileName, size: d.size, category: d.category, author: d.author, type: d.type, installed: d.installed, priority: d.priority,
        section: sectionName(d), dependencyOf: d.dependencyOf || undefined, fomodChoices: d.fomodChoices, placed: d.placed,
        profiles: Object.entries(d.profiles || {}).filter(([pid]) => at.has(pid)).map(([pid, p]) => ({ profile: at.get(pid), ...p })),
      };
    });
    return {
      format: FORMAT, version: 1, game: 'cyberpunk2077', savedAt: new Date().toISOString(),
      profiles: profiles.map(p => ({ name: p.name, active: p.id === data.profiles.active })),
      mods, loadOrder: data.loadOrder?.length ? data.loadOrder : undefined,
    };
  }

  /** One mod of a file someone hands over, taken apart: only what is known, each value checked. */
  #read(raw, profileIds) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.game && raw.game !== 'cyberpunk2077')) return null;
    const modio = raw.modio && number(raw.modio.id) && number(raw.modio.fileId) ? { id: number(raw.modio.id), fileId: number(raw.modio.fileId) } : null;
    const name = text(raw.name, 200) || text(raw.modName, 200) || 'Mod';
    const fileId = modio ? 0 : number(raw.fileId);
    const guessed = !!fileId && raw.guessed === true; // its Nexus file was only looked up by version
    const id = modio ? `modio-${modio.fileId}` : fileId && !guessed ? String(fileId) : `local-${crypto.createHash('sha1').update(`setup:${name}:${text(raw.version, 40)}`).digest('hex').slice(0, 10)}`;
    const placed = list(raw.placed, placement.MAX_FILES).filter(p => Array.isArray(p) && typeof p[0] === 'string' && p[0].length <= 400 && placement.cleanDest(p[1])).map(p => [p[0], placement.cleanDest(p[1])]);
    const choices = this.validChoices(raw.fomodChoices);
    const profiles = {};
    for (const p of list(raw.profiles, MAX_PROFILES)) {
      const pid = Number.isInteger(p?.profile) && p.profile >= 0 ? profileIds[p.profile] : '';
      if (pid) profiles[pid] = { on: p.on === true, ...(Number.isFinite(p.priority) ? { priority: p.priority } : {}) };
    }
    return {
      section: this.cleanSectionName(raw.section),
      record: {
        id, installed: raw.installed !== false, name, modName: text(raw.modName, 200) || name, game: 'cyberpunk2077', modId: number(raw.modId), fileId,
        version: text(raw.version, 40), category: /^[A-Z_]{1,20}$/.test(raw.category) ? raw.category : '', author: text(raw.author, 100), picture: '',
        fileName: text(raw.fileName, 200), size: number(raw.size), uploaded: 0, type: text(raw.type, 40),
        ...(modio ? { source: 'modio', modio } : {}), ...(guessed ? { nexusFileChecked: 1, nexusFileExact: false } : {}), ...(Number.isFinite(raw.priority) ? { priority: raw.priority } : {}),
        dependencyOf: text(raw.dependencyOf, 200), ...(choices ? { fomodChoices: choices } : {}), ...(placed.length ? { placed } : {}),
        profiles, picks: [], vortex: [], edits: [], at: Date.now(),
      },
    };
  }

  /** The file's profiles here: the one with the same name, else a new one (the first asked for keeps the active one's place). */
  #profileIds(raw) {
    const { data } = this.manager;
    const made = [];
    const ids = list(raw, MAX_PROFILES).map(p => {
      const name = text(p?.name, 60);
      if (!name) return '';
      const here = Object.values(data.profiles.list).find(x => x.name.toLowerCase() === name.toLowerCase());
      if (here) return here.id;
      const id = crypto.randomBytes(5).toString('hex');
      data.profiles.list[id] = { id, name, enabled: [], created: Date.now() + made.length };
      made.push(name);
      return id;
    });
    return { ids, made };
  }

  /** Take a setup file in: { added, here, profiles: names made }. */
  async open(doc) {
    const m = this.manager;
    if (!doc || doc.format !== FORMAT || !Array.isArray(doc.mods)) throw new Error('This is not a setup file from this app.');
    if (doc.version > 1) throw new Error('This setup file was made by a newer version of the app: update it to open this one.');
    if (doc.mods.length > MAX_MODS) throw new Error(`This setup file lists ${doc.mods.length} mods; the most is ${MAX_MODS}.`);
    return m.op(async () => {
      const { data, putAway } = m;
      const { ids, made } = this.#profileIds(doc.profiles);
      const out = { added: 0, here: 0, profiles: made };
      for (const raw of doc.mods) {
        const got = this.#read(raw, ids);
        if (!got) continue;
        const { record, section } = got;
        const mod = data.mods[record.id] || Object.values(data.mods).find(x => (record.fileId && Number(x.fileId) === record.fileId) || (!fromSite(record) && !fromSite(x) && x.name === record.name && (x.version || '') === record.version));
        if (mod || putAway.record(record.id)) {
          out.here++;
          // Here already: it only joins the profiles this file added.
          for (const [pid, p] of Object.entries(record.profiles)) {
            const profile = data.profiles.list[pid];
            if (!made.includes(profile.name)) continue;
            if (!mod) putAway.record(record.id).profiles[pid] = p;
            else if (p.on && !profile.enabled.includes(mod.id)) profile.enabled.push(mod.id);
          }
          continue;
        }
        putAway.records[record.id] = record;
        out.added++;
        if (section) this.#toSection(record, section);
      }
      if (!data.loadOrder?.length) m.takeImportExtras({ rows: [], loadOrder: this.validOrder(doc.loadOrder) });
      m.library.save();
      m.log.success(`Opened a setup file: ${out.added} mod(s) to get back, ${out.here} already here${made.length ? `, ${made.length} profile(s) added` : ''}`);
      return out;
    });
  }

  #toSection(record, name) {
    const m = this.manager;
    const store = m.sectionStore();
    const key = record.modId ? `n:${record.modId}` : record.id;
    if (store.of[key]) return; // the user's own choice stays
    const have = store.list.find(s => s.name.toLowerCase() === name.toLowerCase());
    if (!have && store.list.length >= 50) return;
    store.of[key] = have ? have.id : m.sectionCreate(name);
  }
}

module.exports = { SetupFile };
