'use strict';
const fs = require('fs');
const path = require('path');
const { isGameDir, GAME_EXE } = require('./gameFinder');

const EDGE = 64 * 1024;
const UPDATE_MS = 10 * 60e3; // files replaced this shortly before the game's program are the same update's

/** The start and the end of a file (all of a small one): enough to tell a mod's file from another of its size. */
function edges(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(size, EDGE * 2));
    const half = Math.ceil(buf.length / 2);
    fs.readSync(fd, buf, 0, half, 0);
    fs.readSync(fd, buf, half, buf.length - half, size - (buf.length - half));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/*
 * Whether the game in the game folder is still the copy the mods were placed in. After it was
 * uninstalled and installed again (in the same folder or another), the mods' files are gone from it,
 * but the user did not remove them: they stay on, and the Mods page offers to put them back. A game
 * folder that was only renamed is followed.
 *
 * stagedFile(entry): this app's own copy of a placed file ('' when it has none).
 * onNewGame(): what was done to the old game (REDmod deploy) is to be done again.
 */
class GameReset {
  constructor(deployer, { stagedFile, onNewGame }) {
    this.deployer = deployer;
    this.stagedFile = stagedFile;
    this.onNewGame = onNewGame;
    this.lastCopy = ''; // the copy seen at the last look
  }

  /** Which copy of the game this is: a new install writes a new program file. '' when unreadable. */
  #copyOf(gameDir) {
    try {
      const st = fs.statSync(path.join(gameDir, GAME_EXE), { bigint: true });
      return `${st.ino}-${st.birthtimeNs}-${st.mtimeNs}`;
    } catch {
      return '';
    }
  }

  #inoOf(file) {
    try { return fs.statSync(file, { bigint: true }).ino.toString(); } catch { return ''; }
  }

  /** The mods with files placed in the game, each with how those are now: { ok, missing, changed }. */
  #placedMods(gameDir) {
    const mods = new Map();
    for (const entry of Object.values(this.deployer.deployed)) {
      if (!mods.has(entry.owner)) mods.set(entry.owner, { ok: 0, missing: 0, changed: 0 });
      mods.get(entry.owner)[this.deployer.fileState(gameDir, entry)]++;
    }
    return mods;
  }

  /** The file's id when it is the one placed for `entry` (moved, or copied to another drive), else ''. */
  #oursAt(file, entry) {
    try {
      const st = fs.statSync(file, { bigint: true });
      if (Number(st.size) !== entry.size) return '';
      if (st.ino.toString() === entry.ino) return entry.ino;
      const staged = this.stagedFile(entry);
      if (!staged || fs.statSync(staged).size !== entry.size) return '';
      return edges(file, entry.size).equals(edges(staged, entry.size)) ? st.ino.toString() : '';
    } catch {
      return '';
    }
  }

  /** The old game folder is gone, and the one in Settings is that same copy under another name: the record goes with it. */
  #followRename(gamePath) {
    const { data } = this.deployer.store;
    if (!data.gameCopy || this.#copyOf(gamePath) !== data.gameCopy) return false;
    data.gameDir = gamePath;
    this.deployer.store.save();
    return true;
  }

  /**
   * The old game folder is gone and mods go into `gamePath` from now on. The placed files that are in
   * there too (the game was copied to another drive) stay on record, with the originals they replaced;
   * without that they would be taken for the game's own. Returns how many.
   */
  carryOver(gamePath) {
    const { data } = this.deployer.store;
    const kept = {};
    for (const [key, entry] of Object.entries(data.deployed)) {
      const ino = this.#oursAt(path.join(gamePath, entry.dest), entry);
      if (ino) kept[key] = { ...entry, ino };
    }
    data.deployed = kept;
    if (!Object.keys(kept).length) data.createdDirs = [];
    data.gameDir = gamePath;
    this.deployer.store.save();
    return Object.keys(kept).length;
  }

  /** onNewGame, once for each copy of the game. */
  #tellNewGame(copy) {
    const { data } = this.deployer.store;
    if (data.toldOfCopy === copy) return;
    data.toldOfCopy = copy;
    this.deployer.store.save();
    this.onNewGame();
  }

  /**
   * Placed files that are now another file. Replaced while the game stayed the same: by the user or a
   * tool, so the original stays the one backed up. Replaced together with the game: the new game's own
   * file is the original, to be backed up in its turn, and the old game's is not put back.
   */
  #sortReplaced(gameDir, newGame) {
    let noted = false;
    for (const entry of Object.values(this.deployer.deployed)) {
      if (!entry.backup || this.deployer.fileState(gameDir, entry) !== 'changed') continue;
      const ino = this.#inoOf(path.join(gameDir, entry.dest));
      const known = entry.replaced?.ino === ino;
      if (newGame) {
        if (!known || Date.now() - entry.replaced.at < UPDATE_MS) entry.backup = null;
      } else if (!known) {
        entry.replaced = { ino, at: Date.now() };
        noted = true;
      }
    }
    if (noted) this.deployer.store.save();
  }

  /** The game as it is now is the one the mods are in. */
  remember() {
    const { data } = this.deployer.store;
    const copy = this.#copyOf(data.gameDir);
    if (!copy || copy === data.gameCopy) return;
    data.gameCopy = copy;
    this.deployer.store.save();
  }

  /**
   * Look at the game as it is now. { ids, from, newGame } when the mods `ids` are to be offered back,
   * else null; `from` is the folder they were in when that one is gone. `gamePath` is the folder in
   * Settings. All mods gone at once from the same game are offered too: that may not be on purpose.
   */
  look(gamePath) {
    const { data } = this.deployer.store;
    if (!data.gameDir || !Object.keys(data.deployed).length) return null;
    if (!isGameDir(data.gameDir)) {
      if (!isGameDir(gamePath)) return null; // no game at all for now
      if (!this.#followRename(gamePath)) {
        this.#tellNewGame(this.#copyOf(gamePath));
        return { ids: [...new Set(Object.values(data.deployed).map(e => e.owner))], from: data.gameDir, newGame: true };
      }
    }
    const copy = this.#copyOf(data.gameDir);
    const newGame = !!copy && !!data.gameCopy && copy !== data.gameCopy;
    // A new copy is taken as known at its second look: an update may still be writing its other files.
    const settled = !newGame || copy === this.lastCopy;
    this.lastCopy = copy;
    if (newGame) this.#tellNewGame(copy);
    this.#sortReplaced(data.gameDir, newGame);
    const mods = this.#placedMods(data.gameDir);
    const ids = [...mods].filter(([, n]) => !n.ok && (newGame || n.missing)).map(([id]) => id);
    if (!ids.length) {
      if (settled) this.remember();
      return null;
    }
    return newGame || (ids.length > 1 && ids.length === mods.size) ? { ids, from: '', newGame } : null;
  }
}

module.exports = { GameReset };
