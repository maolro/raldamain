// Tablero de Raldamain: boards, layers, grid, image library, drag & drop / paste of
// images, pencil and text, dice, undo — shared live with the players of a room.
// Tokens can carry a stat block (ficha), opened in a window over the board, bars for
// Impactos and Chi, filled from it and changed during play, and status effects
// (Ralentizado II…) whose penalties apply to the rolls made from its sheet.
// Every board is a scene (🗺 Escenas): the GM moves the party between them; a scene has
// levels (floors, interiors), portals between them, roofs, and tiles painted with tilesets.
//
//   /        the GM (only from this computer): every board, layer and setting
//   /jugar   a player: joins a room with its invite code; sees the Tokens layer, adds
//            their own tokens, drawings and texts, and changes only what they control
import './style.css';
import { api, slabThumbUrl, modelThumbUrl, modelTopUrl, imageUrl, imageSmallUrl, setKey } from './api';
import { BoardView, type Pt, type Tool } from './board';
import { DiceRoller } from './dice';
import { DRAG_TYPE, Library } from './library';
import { applyTiles, Live } from './live';
import { SheetWindows, Sheets } from './sheets';
import { Statuses, migrateFlags } from './status';
import { RULER_MODES, type RulerMode, type RulerShape } from './ruler';
import { DEFAULT_FOG, fogOf, lightsOf, viewersOf } from './lighting';
import { Music } from './music';
import { VNView } from './vn';
import { firstLevel, levelName, levelOf, levelsOf, setPage } from './levels';
import { editPortal, LevelBar, newPortal, portalAt, ScenesPanel } from './scenes';
import { resizeScenery } from './sizing';
import { isLocalModel, listLocal } from './localmodels';
import { TilePainter } from './tilepaint';
import { TileDialog, TileTags } from './tileadd';
import { openRoofCells } from './tiles';
import { cropDialog, cropImage } from './crop';
import { readUvtt } from './uvtt';
import { type Profile, BACKGROUNDS, BARS, isPredetermined, isScenery, kindOf, LAYERS, LAYERS3D, layer2dOf, type Layer3D, type ModelMeta, type SlabData, type SlabMeta, type BarId, type Board, type BoardItem, type Changes, type ImageMeta, type JoinInfo, type LayerId, type Me, type Portal, type Presence, type RoundEffect, type ShareAction, type ShareStatus, type SheetStats, type VNScene } from './types';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
/** the event comes from a text field (keys and paste are then left alone) */
const typing = (e: Event) => !!(e.target as HTMLElement | null)?.closest?.('input, textarea, select');
const uid = () => Math.random().toString(36).slice(2, 10);
const LAST_BOARD = 'raldamain.tablero.board';
const PREFS = 'raldamain.tablero.prefs';
const PLAYER_KEYS = 'raldamain.tablero.player';   // { code: { key, name } }: this browser's place in each room
const SWATCHES = ['#ffffff', '#111111', '#e03030', '#f08a24', '#fff200', '#3cb44b', '#3a8ee6', '#9b59d0', '#8b5a2b'];
const PLAYER = location.pathname.startsWith('/jugar');
// a piece of the app that didn't arrive (the Tablero was rebuilt while this page was open): this page's
// files are gone, so load the new version (once a minute at most)
addEventListener('vite:preloadError', () => {
  let last = 0;
  try { last = +(sessionStorage.getItem('tablero-reload') || 0); } catch { /* private window */ }
  if (Date.now() - last < 60000) return;
  try { sessionStorage.setItem('tablero-reload', String(Date.now())); } catch { /* private window */ }
  location.reload();
});
declare const __BUILD__: string;   // (vite.config.ts: when this was built)
document.body.classList.toggle('player', PLAYER);

// tool settings, kept in this browser
const prefs = { pen: { color: '#e03030', width: 6 }, text: { color: '#ffffff', size: 36 }, newSize: '1', side: 'library',
  ruler: 'line' as RulerMode, mode3d: false, layer3d: 'figure' as Layer3D };
try { const p = JSON.parse(localStorage.getItem(PREFS) || '{}'); Object.assign(prefs.pen, p.pen); Object.assign(prefs.text, p.text); if (p.newSize) prefs.newSize = p.newSize; if (p.side) prefs.side = p.side; if (p.ruler) prefs.ruler = p.ruler; if (p.mode3d) prefs.mode3d = true; } catch { /* defaults */ }
const savePrefs = () => { try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch { /* private window */ } };

// right click is the board's (its menu, finishing a wall…): never the browser's, but in text fields
document.addEventListener('contextmenu', e => { if (!typing(e)) e.preventDefault(); });

// ── state ───────────────────────────────────────────────────────────────────
let board: Board | null = null;
let live: Live | null = null;
let me: Me | null = null;
let presence: Presence | null = null;
let undo: string[] = [], redo: string[] = [];
let clipboard: BoardItem[] = [];

// changes still on their way: live reload waits instead of reloading the page (tools/live_reload.py)
(window as unknown as { dirty: () => boolean }).dirty = () => !!live?.pending();
const B = () => board!;

function toast(msg: string, bad = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout((toast as unknown as { t: number }).t);
  (toast as unknown as { t: number }).t = window.setTimeout(() => (t.hidden = true), 3200);
}

function setStatus(text: string, cls = '') {
  const s = $('status');
  s.textContent = text;
  s.className = 'status ' + cls;
}

// ── permissions (the server checks them too) ────────────────────────────────
const isGM = () => !PLAYER;
const canEdit = (it: BoardItem) => isGM() || (!!me?.pid && it.layer === 'tokens' && (it.controllers || []).includes(me.pid));
const playerName = (pid: string) => presence?.players[pid]?.name || pid;

/** A new item: on a player's side it is theirs, on the Tokens layer */
function stamp(it: BoardItem): BoardItem {
  if (PLAYER && me?.pid) { it.layer = 'tokens'; it.owner = me.pid; it.controllers = [me.pid]; }
  if (board && view.level !== firstLevel(board)) it.level = view.level; else delete it.level;   // on the level shown
  return it;
}

// ── board view ──────────────────────────────────────────────────────────────
let liveTimer = 0;
const view = new BoardView({
  change(kind) {
    if (kind === 'commit') commit();
    else if (!liveTimer) liveTimer = window.setTimeout(() => { liveTimer = 0; live?.push(true); }, 60);  // others see it move
  },
  selection() { v3?.selectionChanged(); renderParty(); },   // (the 2D overlay draws itself)
  view(zoom) { $('zoom-label').textContent = `${Math.round(zoom * 100)}%`; updateHud(); },
  contextMenu(item, at) {
    if (view.tool === 'fog' && wallDraft) { finishWall(); return; }   // right click ends the wall being drawn
    openMenu(item, at);
  },
  drawn(points) { addStroke(points); },
  textAt(at, item) { if (!item || canEdit(item)) openTextEditor(at, item); },
  overlay() { updateHud(); },
  ruler(shape, done) { showMyRuler(shape, done); },
  fogPointer(kind, p, e) { fogPointer(kind, p, e.altKey); },
  tilePointer(kind, p) { painter.pointer(kind, p); },
  moved(ids) { setTimeout(() => throughPortals(ids), 0); },   // (after the commit that sends where they are)
  economyClick(id, kind, i) { spendEconomy(id, kind, i); },
});
view.canEdit = canEdit;
view.badgeColor = it => {
  if (isStructure(it)) return null;
  const pid = (it.controllers || [])[0];
  return pid && presence?.players[pid] ? presence.players[pid].color : null;
};

const sheets = new Sheets(toast, () => me?.pid ?? null);
const statuses = new Statuses();
// under a token: its statuses, its ability uses (INSTINTO 2/3) and its turn-based effects (IRA 3)
const shortName = (n: string) => (n.split(/\s+/)[0] || n).slice(0, 12);
view.markers = it => isStructure(it) ? [] : ([
  ...(it.elev ? [{ text: it.elev > 0 ? `↑ ${it.elev}` : `↓ ${-it.elev}`, color: '#3d4f63', title: `A ${Math.abs(it.elev)} casilla${Math.abs(it.elev) === 1 ? '' : 's'} ${it.elev > 0 ? 'de altura' : 'bajo el suelo'}` }] : []),
  ...(it.statuses || []).map(s => ({ text: statuses.short(s), color: statuses.color(s.id) })),
  ...(it.uses || []).map(u => ({ text: `${shortName(u.name)} ${u.value}/${u.max}`, color: u.value > 0 ? '#6b5320' : '#3a3a3a' })),
  ...((board?.round?.effects) || []).filter(f => f.token === it.id)
    .map(f => (f.up ? { text: `${shortName(f.name)} ${f.up}`, color: '#2b5e8e' } : { text: `${shortName(f.name)} ${f.left}`, color: '#8e2b2b' })),
]);

// actions and reactions per round: the sheet's, else 3 and 2; statuses take some away
view.economy = it => {
  if (!isToken(it) || it.layer !== 'tokens' || !(it.sheet || it.economy || (it.controllers || []).length)) return null;
  let actions = it.economy?.actions ?? 3, reactions = it.economy?.reactions ?? 2;
  for (const s of it.statuses || []) {
    const r = statuses.resolve(s);
    if (!r) continue;
    actions = r.level.no_actions ? 0 : actions - (r.level.actions || 0);
    reactions = r.level.no_reactions ? 0 : reactions - (r.level.reactions || 0);
  }
  actions = Math.max(0, actions); reactions = Math.max(0, reactions);
  return { actions, reactions, usedA: Math.min(it.used?.a || 0, actions), usedR: Math.min(it.used?.r || 0, reactions), editable: canEdit(it) };
};

const library = new Library($('library'), {
  place: meta => placeImages([meta], view.viewCenter()),
  ...(PLAYER ? {} : { useAsBackground: (meta: ImageMeta) => useAsBackground(meta), cropBackground: (meta: ImageMeta) => cropBackground(meta) }),
  changed: list => view.setImages(list),
  toast,
  pickSheet: (at, current, done) => sheets.pick(at, { current, done }),
  sheetName: id => sheets.name(id),
  ...(PLAYER ? {
    openSheet: (m: ImageMeta) => {   // 🎁 a token the GM gave: its sheet, before placing it
      if (!m.sheet) return;
      windows.open({ id: 'lib-' + m.id, kind: 'image', image: m.id, x: 0, y: 0, w: 70, h: 70, rotation: 0, layer: 'tokens', z: 0, name: m.name, sheet: m.sheet, controllers: [] },
        { x: Math.max(8, innerWidth - 760), y: 80 });
    },
  } : {
    players: async () => {
      if (!board) return [];
      const r = await api.room(B().id);
      return Object.entries(r.players || {}).map(([pid, p]) => ({ pid, name: p.name }));
    },
  }),
});

const dice = new DiceRoller($('dice'), toast);
dice.setPublicOption(PLAYER);
const music = new Music($('music'), { gm: !PLAYER, toast, boardId: () => live?.boardId ?? null });
// on a board the server rolls (the GM sees every roll of the game, a player their own)
dice.send = (terms, expr, label, token) => {
  if (!live?.me) return Promise.reject(new Error('sin conexión con el tablero'));
  return api.roll(live.boardId, { cid: live.me.cid, terms, expr, label, ...(token ? { token } : {}), ...(dice.publicRolls ? { public: true } : {}) });
};
// someone else's roll while the Dados tab is closed: a count on the tab
let unseenRolls = 0;
dice.onIncoming = () => {
  if (prefs.side === 'dice') return;
  unseenRolls++;
  const tab = document.querySelector<HTMLElement>('[data-side="dice"]')!;
  tab.dataset.count = String(unseenRolls);
};

const windows = new SheetWindows(sheets, {
  edit: it => it.id.startsWith('perfil-') ? void editProfileSheet(it.id.slice(7)) : editSheet(it),
  canEdit: it => it.id.startsWith('perfil-') ? isGM() || it.id === 'perfil-' + (me?.pid || '-') : canEdit(it),   // (📖 Escena: their own character; the GM anyone's)
  roll(item, roll, label, kind, stats) {
    showSide('dice');
    dice.load(rollWithStatuses(item, roll, kind, stats), label, { id: item.id, name: item.name || '' }, statusNote(item, roll, kind, stats));
  },
  banner: it => (it.statuses || []).map(s => {
    const r = statuses.resolve(s);
    return r ? `✦ ${statuses.label(s)}: ${statuses.summary(r.level)}` : '';
  }).filter(Boolean).join('\n'),
  stats(id, sid, st) {   // the open sheet computed its values: bars that follow it update
    const it = view.item(id);
    if (it && it.sheet === sid && canEdit(it) && applyStats(it, st)) { view.render(); commit(); }
  },
  toast,
});

// right panel tabs: Biblioteca / Dados
function showSide(tab: string) {
  prefs.side = tab === 'dice' || tab === 'music' ? tab : 'library';
  document.querySelectorAll<HTMLElement>('[data-side]').forEach(b => b.classList.toggle('on', b.dataset.side === prefs.side));
  $('library').hidden = prefs.side !== 'library' || prefs.mode3d;
  $('models').hidden = prefs.side !== 'library' || !prefs.mode3d;
  $('dice').hidden = prefs.side !== 'dice';
  $('music').hidden = prefs.side !== 'music';
  if (prefs.side === 'dice') { unseenRolls = 0; delete document.querySelector<HTMLElement>('[data-side="dice"]')?.dataset.count; }
  savePrefs();
}
document.querySelectorAll<HTMLElement>('[data-side]').forEach(b => b.addEventListener('click', () => showSide(b.dataset.side!)));
showSide(prefs.side);

// ── history and sending ─────────────────────────────────────────────────────
const snapshot = () => JSON.stringify(board);

/** A finished change: one undo step, then send it to everyone */
function commit() {
  if (!board) return;
  const now = snapshot();
  const prev = undo[undo.length - 1];
  if (prev === now) return;
  undo.push(now);
  if (undo.length > 150) undo.shift();
  redo = [];
  live?.push();
  updateUndoButtons();
}

function restore(state: string) {
  const sel = [...view.selected];
  board = JSON.parse(state);
  view.board = B();
  view.render();
  renderRoundChip();
  renderRoundPanel();
  view.select(sel.filter(id => view.item(id)));
  fillGridPanel();
  live?.push();      // the server refuses (and puts back) whatever this player may not change
  updateUndoButtons();
}

function doUndo() {
  if (undo.length < 2) return;
  painter.leave();   // a ✥ area chosen no longer matches the tiles
  redo.push(undo.pop()!);
  restore(undo[undo.length - 1]);
}

function doRedo() {
  const s = redo.pop();
  if (!s) return;
  painter.leave();
  undo.push(s);
  restore(s);
}

function updateUndoButtons() {
  ($('undo') as HTMLButtonElement).disabled = undo.length < 2;
  ($('redo') as HTMLButtonElement).disabled = !redo.length;
}
window.addEventListener('beforeunload', e => { if (live?.pending()) e.preventDefault(); });

/** Apply a batch of changes to a board (also to the undo states, so undo only takes back your own changes) */
function patch(b: Board, ch: Changes, skip: Set<string> = new Set()) {
  const up = new Map(ch.upserts.filter(i => !skip.has(i.id)).map(i => [i.id, i]));
  const rm = new Set(ch.removes);
  b.items = b.items.filter(i => !rm.has(i.id)).map(i => up.get(i.id) ?? i);
  const have = new Set(b.items.map(i => i.id));
  for (const it of up.values()) if (!have.has(it.id)) b.items.push(it);
  if (ch.settings) Object.assign(b, ch.settings);
  if (ch.tiles) b.tiles = applyTiles(b.tiles, ch.tiles);
}

let libReload = 0;
function applyRemote(ch: Changes) {
  if (!board) return;
  patch(board, ch, view.busyIds());
  if (!ch.live) {
    const fix = (s: string) => { const b: Board = JSON.parse(s); patch(b, ch); return JSON.stringify(b); };
    undo = undo.map(fix);
    redo = redo.map(fix);
  }
  // an image nobody here knows yet (another player's token): fetch its details
  if ((ch.upserts.some(i => (i.image && !library.get(i.image)) || (i.portrait && !library.get(i.portrait))) || (ch.settings?.tilesets || []).some(id => !library.get(id))
    ) && !libReload)
    libReload = window.setTimeout(() => { libReload = 0; library.load(); }, 200);
  modelsMaybeNew(ch.upserts.map(i => i.model));
  if (!isGM() && models && ch.upserts.some(i => i.model)) models.render();   // (a figure given to this player, or taken)
  // a sheet this browser doesn't know (the GM gave a player a token with its sheet)
  if (ch.upserts.some(i => i.sheet && !sheets.get(i.sheet)) && !sheetReload)
    sheetReload = window.setTimeout(() => { sheetReload = 0; sheets.load().then(() => windows.sync(B().items)); }, 200);
  view.render();
  view.select([...view.selected].filter(id => view.item(id) && canEdit(view.item(id)!)));
  windows.sync(board.items);
  if (!statusPanel.hidden) renderStatusPanel();
  renderRoundChip();
  renderRoundPanel();
  if (ch.settings) { fillGridPanel(); if (ch.settings.fog && view.tool === 'fog') renderFogPanel(); }
  followLevel();
  syncVN();
}
let sheetReload = 0;

/** Tokens turned in 3D before they had their own facing: the turn goes to their 3D figure,
 *  their 2D picture stands upright again (structures keep theirs: they turn in both views) */
function faceTokens(b: Board) {
  for (const it of b.items) {
    if (!it.rotation || !isToken(it) || (it.model && !modelById(it.model))) continue;   // (a model not known yet: next time)
    it.facing = it.rotation; it.rotation = 0;
  }
}

// ── live connection ─────────────────────────────────────────────────────────
let fitted = '';
function connect(boardId: string) {
  live?.close();
  live = new Live(boardId, () => board, {
    snapshot(b, who, rolls) {
      me = who;
      view.clearRulers();
      myRuler = null;
      dice.showWho = who.role === 'gm';
      dice.setHistory(rolls, `${b.id}:${who.pid || 'gm'}`);
      board = b;
      faceTokens(b);
      migrateFlags(b.items);
      const first = fitted !== b.id;
      fitted = b.id;
      if (first || !levelsOf(b).some(l => l.id === view.level)) view.level = firstLevel(b);
      view.setBoard(b, first);
      if (first) v3?.boardChanged();
      syncVN();
      followLevel();
      arrived(b);
      windows.sync(b.items);
      renderRoundChip();
      undo = [snapshot()];
      redo = [];
      fillGridPanel();
      updateUndoButtons();
      renderRole();
    },
    remote: applyRemote,
    presence(p) { presence = p; watchProfileRevs(); renderPresence(); levelBar.render(); view.render(); scenesPanel.presenceChanged(); renderParty(); if (hudFor.startsWith('perfil:')) { hudFor = hud.contains(document.activeElement) ? hudFor : ''; updateHud(); } },
    roll(r) { dice.add(r, r.by === me?.pid || (!r.by && isGM())); },
    ruler(r) { view.setRuler('cid:' + r.by, r.shape, r.color, r.who); v3?.setRuler('cid:' + r.by, r.shape, r.color, r.who); },
    ping(p) { if ((p.level || firstLevel(B())) === view.level) { view.ping(p, p.color, p.who); v3?.ping(p, p.color); } },
    music(p) { music.setState(p); },
    vn(v) {   // 📖 the room's scene: opened, changed or closed by the GM
      vnScene = v;
      if (v.bg && !library.get(v.bg)) library.load().then(() => vnView.changed()).catch(() => {});
      syncVN();
    },
    scene(bid) { travelTo(bid); },
    image: imageChanged,
    status: setStatus,
    closed(info) {
      if (!PLAYER) { if (info.deleted) toast('Este tablero se ha eliminado', true); return; }
      if ((info as { merged?: boolean }).merged) { location.reload(); return; }   // (the GM joined them with their old self: in again, as them)
      forgetRoom(me ? currentCode : '');
      showJoin(info.kicked ? 'El GM te ha sacado de la sala.' : info.deleted ? 'El GM ha eliminado el tablero.' : 'El GM ha cerrado la sala.');
    },
  });
  live.connect();
}

function renderRole() {
  $('role-badge').innerHTML = PLAYER && me ? `<span class="dot" style="background:${esc(me.color)}"></span> ${esc(me.name)}` : '👑 GM';
}

function renderPresence() {
  const p = presence;
  const el = $('presence');
  const total = p ? Object.keys(p.players).length : 0;
  const online = p ? p.online.length : 0;
  el.textContent = `👥 ${online}${total ? '/' + total : ''} ${Math.max(online, total) === 1 ? 'jugador' : 'jugadores'}`;
  el.classList.toggle('on', online > 0);
  el.title = p && total
    ? Object.entries(p.players).map(([pid, x]) => `${p.online.includes(pid) ? '●' : '○'} ${x.name}`).join('\n') + (PLAYER ? `\n${p.gm ? '● GM conectado' : '○ GM desconectado'}` : '')
    : 'Nadie se ha unido todavía';
  if (PLAYER && p) $('player-chip').innerHTML = `Sala <b>${esc(p.code || currentCode)}</b> · ${p.gm ? 'GM conectado' : '<span class="muted">GM desconectado</span>'}`;
  if (!$('players-panel').hidden) renderPlayersPanel();
}

// 👥: the players connected now (the GM can remove them with ✕). The ones who joined
// but are away are only named underneath. The invite code is in ✉ Invitar.
$('presence').addEventListener('click', () => {
  const panel = $('players-panel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) renderPlayersPanel();
});

function renderPlayersPanel() {
  const p = presence, all = p ? Object.entries(p.players) : [];
  const here = all.filter(([pid]) => p!.online.includes(pid)), away = all.filter(([pid]) => !p!.online.includes(pid));
  const kick = (pid: string) => isGM() ? `<button class="x" data-merge="${esc(pid)}" title="Es la misma persona que otro jugador (perdió su acceso y entró de nuevo): juntarlos, recupera su biblioteca, fichas y tokens">⤵</button><button class="x" data-kick="${esc(pid)}" title="Sacar de la sala">✕</button>` : '';
  const body = $('players-body');
  body.innerHTML = `<div class="room-players">
      ${PLAYER ? `<div class="room-player"><span class="dot" style="background:#fff200"></span>GM <span class="state ${p?.gm ? 'on' : ''}">${p?.gm ? '● conectado' : '○ fuera'}</span></div>` : ''}
      ${here.map(([pid, x]) => `<div class="room-player"><span class="dot" style="background:${esc(x.color)}"></span>${esc(x.name)}${pid === me?.pid ? ' <small class="muted">(tú)</small>' : ''}
        <span class="state on">● conectado</span>${kick(pid)}</div>`).join('') || (PLAYER ? '' : '<span class="muted">Nadie conectado ahora.</span>')}</div>
    ${away.length ? `<small class="muted players-away">Fuera: ${away.map(([pid, x]) => `<span class="away">${esc(x.name)}${kick(pid)}</span>`).join(', ')}</small>` : ''}
`;
  body.querySelectorAll<HTMLElement>('[data-merge]').forEach(b => b.addEventListener('click', e => {
    const pid = b.dataset.merge!, others = all.filter(([q]) => q !== pid);
    const menu = $('menu');
    menu.innerHTML = `<div class="title">⤵ ${esc(playerName(pid))} es la misma persona que…</div>` + (others.length
      ? others.map(([q, x]) => `<button data-into="${esc(q)}">${esc(x.name)}<small>${p!.online.includes(q) ? 'conectado' : 'fuera'}</small></button>`).join('')
      : '<div class="muted" style="padding:6px 10px">No hay otros jugadores</div>');
    menu.querySelectorAll<HTMLElement>('[data-into]').forEach(o => o.addEventListener('click', async () => {
      menu.hidden = true;
      const into = o.dataset.into!;
      if (!board || !confirm(`¿Juntar a «${playerName(pid)}» con «${playerName(into)}»?\n\nTodo lo de «${playerName(pid)}» (biblioteca, modelos, fichas, tokens) pasa a «${playerName(into)}», y su navegador vuelve a ser «${playerName(into)}». «${playerName(pid)}» desaparece de la sala.`)) return;
      try { const r = await api.mergePlayer(B().id, pid, into); toast(`⤵ Juntados: ${playerName(into)} recupera lo suyo${r.tokens ? ` (${r.tokens} tokens)` : ''}`); }
      catch (err) { toast('No se pudo: ' + (err as Error).message, true); }
    }));
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(e.clientX - r.width, innerWidth - r.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(e.clientY + 8, innerHeight - r.height - 8))}px`;
  }));
  body.querySelectorAll<HTMLElement>('[data-kick]').forEach(b => b.addEventListener('click', async () => {
    if (!board || !confirm(`¿Sacar a ${playerName(b.dataset.kick!)} de la sala? Tendrá que volver a entrar con el código.`)) return;
    await api.kick(B().id, b.dataset.kick!);
  }));
}

// ── boards (GM) ─────────────────────────────────────────────────────────────
/** Each scene's campaign (a new scene from the top bar goes into the open one's) and name */
let boardCampaign: Record<string, string> = {}, boardNames: Record<string, string> = {};
async function refreshBoardList(selectId?: string) {
  const list = await api.boards();
  boardCampaign = Object.fromEntries(list.map(b => [b.id, b.campaign]));
  boardNames = Object.fromEntries(list.map(b => [b.id, b.name]));
  const id = selectId || localStorage.getItem(LAST_BOARD) || list[0]?.id;
  const open = list.some(b => b.id === id) ? id! : list[0].id;
  labelScene(board?.id || open);
  return open;
}

/** The top bar's 🗺 button says which scene is open */
function labelScene(id: string) {
  $('scene-name').textContent = boardNames[id] || id;
}

function openBoard(id: string) {
  windows.closeAll();
  localStorage.setItem(LAST_BOARD, id);
  labelScene(id);
  scenesPanel.follow(boardCampaign[id] || '');
  $('room-panel').hidden = true;
  presence = null;
  renderPresence();
  connect(id);
}

$('board-rename').addEventListener('click', async () => {
  const name = prompt('Nuevo nombre del tablero:', B().name);
  if (!name || name === B().name) return;
  B().name = name.trim();
  commit();
  setTimeout(() => refreshBoardList(B().id), 600);
});
$('board-delete').addEventListener('click', async () => {
  if (!confirm(`¿Eliminar la escena «${B().name}»? Las imágenes siguen en la biblioteca.`)) return;
  try { await api.deleteBoard(B().id); } catch (e) { toast((e as Error).message, true); return; }
  live?.close();
  localStorage.removeItem(LAST_BOARD);
  openBoard(await refreshBoardList());
});
$('undo').addEventListener('click', doUndo);
$('redo').addEventListener('click', doRedo);

// ── room panel (GM): invite code, link, players ─────────────────────────────
$('invite-btn').addEventListener('click', () => {
  const p = $('room-panel');
  p.hidden = !p.hidden;
  if (!p.hidden) renderRoomPanel();
});

async function renderRoomPanel() {
  if (!board) return;
  const body = $('room-body');
  const info = await api.room(B().id);
  if (!info.code) {
    body.innerHTML = `<p class="muted">Abre una sala para que los jugadores se unan a este tablero con un código.</p>
      <button class="btn gold" id="room-open">Abrir sala</button>`;
    $('room-open').addEventListener('click', async () => { await api.openRoom(B().id); refreshBoardList(B().id); renderRoomPanel(); });
    return;
  }
  const base = location.origin;
  // [link, who it is for]: by internet (while shared), on this computer, on the same network
  const links: [string, string][] = [
    ...(info.public ? [[`${info.public}/jugar?sala=${info.code}`, `Por internet (${info.public.replace(/^https?:\/\//, '')})`] as [string, string]] : []),
    [`${base}/jugar?sala=${info.code}`, 'En este ordenador'],
    ...(info.lan ? [[`${info.lan}/jugar?sala=${info.code}`, 'Para jugadores en tu misma red'] as [string, string]] : []),
  ];
  body.innerHTML = `
    <div class="room-code" title="Código de invitación">${esc(info.code)}</div>
    ${links.map(([l, who]) => `<small class="muted">${esc(who)}</small><div class="room-link"><input class="inp" readonly value="${esc(l)}" title="${esc(who)}">
      <button class="btn small" data-copy="${esc(l)}">Copiar</button></div>`).join('')}
    ${info.public ? '' : '<small class="muted">Para jugar a distancia, abre el tablero a internet con «🌐 Compartir».</small>'}
    <button class="btn danger small" id="room-close">Cerrar sala</button>`;
  body.querySelectorAll<HTMLElement>('[data-copy]').forEach(b => b.addEventListener('click', () => {
    navigator.clipboard?.writeText(b.dataset.copy!).then(() => toast('Enlace copiado'), () => toast(b.dataset.copy!));
  }));
  $('room-close').addEventListener('click', async () => {
    if (!confirm('¿Cerrar la sala? Los jugadores saldrán del tablero y el código dejará de servir.')) return;
    await api.closeRoom(B().id);
    refreshBoardList(B().id);
    renderRoomPanel();
  });
}

// ── on the internet (GM): a Cloudflare Tunnel to tablero.raldamain.com ──────
// One-time setup in two steps (connect with Cloudflare, create the address), then
// open / close. While open, players join at https://tablero.raldamain.com/jugar.
let share: ShareStatus | null = null;
let shareCode = '';   // the open board's room code, for the link
let sharePoll = 0;
const claimDraft = { code: '', name: '' };   // the app: the invite code and name being typed

async function refreshShare() {
  try { share = await api.share(); } catch { share = null; }
  try { shareCode = board ? (await api.room(B().id)).code : ''; } catch { shareCode = ''; }
  renderShareButton();
  if (!$('share-panel').hidden) renderSharePanel();
  // the steps that take a while (the browser login, connecting): look again shortly
  clearTimeout(sharePoll);
  if (share && ['logging-in', 'starting', 'installing'].includes(share.state)) sharePoll = window.setTimeout(refreshShare, 1500);
}

function renderShareButton() {
  const b = $('share-btn'), on = share?.state === 'on';
  b.textContent = on ? '🌐 En internet' : '🌐 Compartir';
  b.classList.toggle('live', on);
  b.title = on ? `Abierto en ${share!.url} — los jugadores entran en ${share!.url}/jugar` : `Abrir el tablero a internet (${share?.host || 'raldamain.com'}) para jugar a distancia`;
}

/** The app for other GMs (tablero_app.py): cloudflared is downloaded, the address asked to the site once */
function appSharePanel(s: ShareStatus, link: string, code: string): string {
  const steps = (n: number) => `<ol class="share-steps">
      <li class="${n > 1 ? 'done' : 'now'}">Descargar cloudflared <small>(una vez, unos 50 MB)</small></li>
      <li class="${n > 2 ? 'done' : n === 2 ? 'now' : ''}">Pedir tu dirección${s.host ? ` <b>${esc(s.host)}</b>` : ''} <small>(una vez, con tu código de invitación)</small></li>
      <li class="${n === 3 ? 'now' : ''}">Abrir la partida cuando juguéis</li></ol>`;
  return ({
    missing: `${steps(1)}<button class="btn gold" data-share="install">Descargar cloudflared</button>`,
    installing: `${steps(1)}<p class="muted">Descargando…</p>`,
    claim: `${steps(2)}
      <label class="muted small">Código de invitación <input class="inp" id="share-invite" autocomplete="off" spellcheck="false"></label>
      <label class="muted small">Nombre de tu mesa <input class="inp" id="share-name" placeholder="mesa-de-ana" maxlength="28" autocomplete="off" spellcheck="false"></label>
      <p class="muted small" id="share-preview">Tu dirección: https://tablero-<b>…</b>.raldamain.com</p>
      <button class="btn gold" data-share="claim">Pedir dirección</button>`,
    off: `${steps(3)}<p class="muted">Cerrado: solo se juega en este ordenador.</p><button class="btn gold" data-share="start">Abrir a internet</button>`,
    starting: `<p class="muted">Conectando con Cloudflare…</p>`,
    on: `<p class="share-on">● Abierto en <b>${esc(s.url)}</b></p>
      <p class="muted">Pasa este enlace a tus jugadores${code ? '' : ' (abre una sala con «✉ Invitar» para incluir su código)'}:</p>
      <div class="room-link"><input class="inp" readonly value="${esc(link)}"><button class="btn small" data-copy="${esc(link)}">Copiar</button></div>
      <p class="muted small">Tú sigues siendo el GM aquí, en este ordenador. Nadie puede ser GM desde internet. Al cerrar el Tablero se cierra también.</p>
      <button class="btn danger small" data-share="stop">Cerrar a internet</button>`,
  } as Record<string, string>)[s.state] ?? `<p class="share-err">Algo falló.</p>`;
}

function renderSharePanel() {
  const s = share, body = $('share-body');
  if (!s) { body.innerHTML = '<p class="muted">No se pudo consultar el estado.</p>'; return; }
  const msg = s.message ? `<p class="share-msg">${esc(s.message)}</p>` : '';
  const code = shareCode;
  const link = `${s.url}/jugar${code ? '?sala=' + code : ''}`;
  const steps = (n: number) => `<ol class="share-steps">
      <li class="${n > 1 ? 'done' : 'now'}">Conectar con Cloudflare <small>(una vez: eliges raldamain.com en el navegador)</small></li>
      <li class="${n > 2 ? 'done' : n === 2 ? 'now' : ''}">Crear la dirección <b>${esc(s.host)}</b> <small>(una vez)</small></li>
      <li class="${n === 3 ? 'now' : ''}">Abrir la partida cuando juguéis</li></ol>`;
  body.innerHTML = s.app ? appSharePanel(s, link, code) + msg : ({
    missing: `<p>Falta el programa <b>cloudflared</b>. Instálalo con:</p><code class="share-code">winget install Cloudflare.cloudflared</code>`,
    login: `${steps(1)}<button class="btn gold" data-share="login">Conectar con Cloudflare</button>`,
    'logging-in': `${steps(1)}<p class="muted">Esperando a que autorices raldamain.com en la página de Cloudflare…</p>
      ${s.login_url ? `<a class="btn small" href="${esc(s.login_url)}" target="_blank" rel="noopener">Abrir la página de Cloudflare</a>` : ''}`,
    setup: `${steps(2)}<button class="btn gold" data-share="setup">Crear ${esc(s.host)}</button>`,
    off: `${steps(3)}<p class="muted">Cerrado: solo se juega en este ordenador.</p><button class="btn gold" data-share="start">Abrir a internet</button>`,
    starting: `<p class="muted">Conectando con Cloudflare…</p>`,
    on: `<p class="share-on">● Abierto en <b>${esc(s.url)}</b></p>
      <p class="muted">Pasa este enlace a tus jugadores${code ? '' : ' (abre una sala con «✉ Invitar» para incluir su código)'}:</p>
      <div class="room-link"><input class="inp" readonly value="${esc(link)}"><button class="btn small" data-copy="${esc(link)}">Copiar</button></div>
      <p class="muted small">Tú sigues siendo el GM aquí, en este ordenador. Nadie puede ser GM desde internet. Al cerrar el Tablero se cierra también.</p>
      <button class="btn danger small" data-share="stop">Cerrar a internet</button>`,
    error: `<p class="share-err">Algo falló.</p><button class="btn small" data-share="setup">Reintentar</button>`,
  } as Record<string, string>)[s.state] + msg;
  const nameInp = body.querySelector<HTMLInputElement>('#share-name');
  const inviteInp = body.querySelector<HTMLInputElement>('#share-invite');
  const preview = () => {
    if (!nameInp) return;
    const v = nameInp.value.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 28);
    if (v !== nameInp.value) nameInp.value = v;
    claimDraft.name = v;
    $('share-preview').innerHTML = `Tu dirección: https://tablero-<b>${esc(v.replace(/-+$/, '') || '…')}</b>.raldamain.com`;
  };
  if (nameInp && inviteInp) {   // (what was typed stays when the panel is drawn again, e.g. with a "not valid")
    nameInp.value = claimDraft.name;
    inviteInp.value = claimDraft.code;
    inviteInp.addEventListener('input', () => { claimDraft.code = inviteInp.value; });
    nameInp.addEventListener('input', preview);
    preview();
  }
  body.querySelectorAll<HTMLElement>('[data-share]').forEach(b => b.addEventListener('click', async () => {
    const action = b.dataset.share as ShareAction;
    const extra = action === 'claim' ? { code: claimDraft.code.trim(), name: claimDraft.name.replace(/-+$/, '') } : {};
    b.setAttribute('disabled', '');
    b.textContent = '…';
    try {
      share = await api.shareDo(action, extra);
      if (action === 'claim' && share.message) { renderSharePanel(); return; }   // (why it wasn't given: shown, what was typed kept)
    }
    catch (e) { toast('No se pudo: ' + (e as Error).message, true); }
    await refreshShare();
    if (board) renderRoomPanel();
  }));
  body.querySelectorAll<HTMLElement>('[data-copy]').forEach(b => b.addEventListener('click', () => {
    navigator.clipboard?.writeText(b.dataset.copy!).then(() => toast('Enlace copiado'), () => toast(b.dataset.copy!));
  }));
}

$('share-btn').addEventListener('click', () => {
  const p = $('share-panel');
  p.hidden = !p.hidden;
  if (!p.hidden) { renderSharePanel(); refreshShare(); }
});

// ── joining (players) ───────────────────────────────────────────────────────
let currentCode = '';
const savedRooms = (): Record<string, { key: string; name: string }> => { try { return JSON.parse(localStorage.getItem(PLAYER_KEYS) || '{}'); } catch { return {}; } };
function rememberRoom(info: JoinInfo) {
  const all = savedRooms();
  all[info.code] = { key: info.key, name: info.name };
  try { localStorage.setItem(PLAYER_KEYS, JSON.stringify(all)); localStorage.setItem(PLAYER_KEYS + '.name', info.name); } catch { /* private window */ }
}
function forgetRoom(code: string) {
  const all = savedRooms();
  delete all[code];
  try { localStorage.setItem(PLAYER_KEYS, JSON.stringify(all)); } catch { /* private window */ }
}

function showJoin(error = '') {
  windows.closeAll();
  live?.close();
  live = null;
  board = null;
  $('join').hidden = false;
  $('join-error').textContent = error;
  const code = currentCode || new URLSearchParams(location.search).get('sala') || '';
  $<HTMLInputElement>('join-code').value = code;
  $<HTMLInputElement>('join-name').value = localStorage.getItem(PLAYER_KEYS + '.name') || '';
  ($(code ? 'join-name' : 'join-code') as HTMLInputElement).focus();
}

async function enterRoom(info: JoinInfo) {
  currentCode = info.code;
  rememberRoom(info);
  setKey(info.key);
  history.replaceState(null, '', `/jugar?sala=${encodeURIComponent(info.code)}`);
  $('join').hidden = true;
  library.ownerFilter = m => m.owner === info.pid || !!m.givenTo?.includes(info.pid);   // (and the ones the GM gave them)
  library.me = info.pid;
  connect(info.board);
  library.load().catch(() => {});
  sheets.load().then(() => { if (board) windows.sync(board.items); });
  statuses.load().then(() => { if (board) { view.render(); hudFor = ''; updateHud(); } });
  refreshModels();
}

$('join-form').addEventListener('submit', async e => {
  e.preventDefault();
  const code = $<HTMLInputElement>('join-code').value.trim().toUpperCase();
  const name = $<HTMLInputElement>('join-name').value.trim();
  try {
    const saved = savedRooms()[code];
    await enterRoom(await api.join(code, name, saved?.key));
  } catch (err) { $('join-error').textContent = (err as Error).message; }
});
$('leave-btn').addEventListener('click', () => { if (confirm('¿Salir de la sala? Podrás volver con el mismo código.')) showJoin(); });

// ── adding images ───────────────────────────────────────────────────────────
const nextZ = (layer: LayerId) => Math.max(0, ...B().items.filter(i => i.layer === layer).map(i => i.z)) + 1;

/** Put images on the active layer around a point: maps at their own size; tokens 1×1 square with the
 *  whole image fitted inside (resized afterwards with ⤢ Tamaño) */
function placeImages(metas: ImageMeta[], at: { x: number; y: number }) {
  if (!board) return;
  const g = board.grid.size, layer = view.activeLayer, ids: string[] = [];
  const cells = 1;
  metas.forEach((m, n) => {
    const own = layer === 'map';
    const w = own ? (m.width || g * 4) : g * cells, h = own ? (m.height || g * 4) : g * cells;
    let x = at.x - w / 2 + n * (own ? g : w), y = at.y - h / 2;
    if (B().grid.snap) { x = view.snapPos(x, w); y = view.snapPos(y, h); }
    const it = stamp({ id: uid(), kind: 'image', image: m.id, fit: !own, x, y, w, h, rotation: 0, layer, z: nextZ(layer), name: m.name });
    if (m.sheet && layer !== 'map') it.sheet = m.sheet;   // its sheet: the bars fill in from it
    const fig = layer !== 'map' ? modelMetas.find(x => x.image === m.id && !isScenery(x)) : undefined;
    if (fig) { it.model = fig.id; if (!it.sheet && fig.sheet) it.sheet = fig.sheet; }   // its figure, for 3D
    B().items.push(it);
    ids.push(it.id);
  });
  view.render();
  view.select(ids);
  commit();
  fillFromSheet(ids);
}

const defaultCategory = () => (view.activeLayer === 'map' ? 'Mapas' : 'Tokens');

async function addFiles(files: Blob[], at: { x: number; y: number }) {
  if (!files.length || !board) return;
  setStatus('Subiendo imágenes…', 'saving');
  const metas = await library.upload(files, defaultCategory());
  if (metas.length) placeImages(metas, at);
  else setStatus('Conectado');
}

// drag & drop: files from the computer, or thumbnails from the library
const stage = $('stage');
let dragDepth = 0;
stage.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; if (e.dataTransfer?.types.includes('Files')) $('drop-hint').hidden = false; });
stage.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop-hint').hidden = true; } });
stage.addEventListener('dragover', e => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
stage.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-hint').hidden = true;
  const at = view.clientToWorld(e.clientX, e.clientY);
  const libId = e.dataTransfer?.getData(DRAG_TYPE);
  if (libId) { const m = library.get(libId); if (m) placeImages([m], at); return; }
  addFiles([...(e.dataTransfer?.files || [])].filter(f => f.type.startsWith('image/')), at);
});

// paste: an image from the clipboard (screenshot, copied image) or tokens copied with Ctrl+C
// Ctrl+C on the board puts what was copied in the computer's clipboard too (as a text mark), so an image
// copied before it is no longer there: Ctrl+V then pastes the tokens, not that image (and works in another tab).
const CLIP_ITEMS = 'tablero-items:', CLIP_TILES = 'tablero-tiles', CLIP_BG = 'tablero-fondo:';
document.addEventListener('copy', e => {
  if (typing(e) || !board || !e.clipboardData) return;
  const sel = getSelection();
  if (sel && !sel.isCollapsed && sel.toString().trim()) return;   // text chosen in a panel: copy that
  const libSel = library.copyable();
  if (libSel.length) {   // the pictures chosen in the library (Fondos…): to paste as a scene's background, or on the map
    e.preventDefault();
    const mark = CLIP_BG + libSel.map(m => m.id).join(',');
    e.clipboardData.setData('text/plain', mark);
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const url = imageUrl(libSel[0]);
      navigator.clipboard.write([new ClipboardItem({
        'image/png': pngOf(url),
        'text/plain': new Blob([mark], { type: 'text/plain' }),
      })]).catch(err => console.warn('No se pudo copiar la imagen', err));
    }
    toast(libSel.length > 1 ? `${libSel.length} imágenes copiadas` : `«${libSel[0].name}» copiada`);
    return;
  }
  if (vnView.active) {   // 📖 Escena: its background (to paste in another scene, or as a picture in another program)
    e.preventDefault();
    const bg = isGM() ? vnView.background() : undefined;
    if (!bg) return;
    e.clipboardData.setData('text/plain', CLIP_BG + bg.id);
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const url = imageUrl(bg);
      navigator.clipboard.write([new ClipboardItem({
        'image/png': pngOf(url),
        'text/plain': new Blob([CLIP_BG + bg.id], { type: 'text/plain' }),
        'text/html': new Blob([`<img src="${esc(new URL(url, location.href).href)}" alt="${esc(bg.name)}">`], { type: 'text/html' }),
      })]).catch(err => console.warn('No se pudo copiar el fondo', err));
    }
    return;
  }
  if (view.tool === 'tiles' && painter.hasSelection()) e.clipboardData.setData('text/plain', CLIP_TILES);
  else if (view.selectedItems().length) {
    e.clipboardData.setData('text/plain', CLIP_ITEMS + JSON.stringify(view.selectedItems()));
    copyPicture(view.selectedItems());
  } else return;
  e.preventDefault();
});

/** A token's (or map's) picture: its library image, else its 3D model's thumbnail */
function pictureOf(it: BoardItem): { url: string; name: string } | null {
  const m = it.image ? library.get(it.image) : undefined;
  if (m) return { url: imageUrl(m), name: m.name || it.name || 'imagen' };
  if (it.model) return { url: modelThumbUrl(it.model), name: it.name || modelById(it.model)?.name || 'modelo' };
  return null;
}

/** As a PNG (what other programs take from the clipboard) */
async function pngOf(url: string): Promise<Blob> {
  const blob = await (await fetch(url)).blob();
  if (blob.type === 'image/png') return blob;
  const bmp = await createImageBitmap(blob), c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d')!.drawImage(bmp, 0, 0);
  bmp.close();
  return new Promise((ok, no) => c.toBlob(b => (b ? ok(b) : no(new Error('png'))), 'image/png'));
}

/** Copying tokens: the first one's picture goes to the computer's clipboard too, to paste it in
 *  another program (Paint, Discord, a document…). Tablero still pastes the tokens: the text mark
 *  goes with it and wins. */
function copyPicture(items: BoardItem[]) {
  const it = items.find(i => kindOf(i) === 'image' && pictureOf(i));
  const pic = it && pictureOf(it);
  if (!pic || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return;
  const mark = CLIP_ITEMS + JSON.stringify(items);
  const html = `<img src="${esc(new URL(pic.url, location.href).href)}" alt="${esc(pic.name)}">`;
  navigator.clipboard.write([new ClipboardItem({
    'image/png': pngOf(pic.url),
    'text/plain': new Blob([mark], { type: 'text/plain' }),
    'text/html': new Blob([html], { type: 'text/html' }),
  })]).catch(err => console.warn('No se pudo copiar la imagen', err));
}

/** ⬇ The picture as a file */
function downloadPicture(it: BoardItem) {
  const pic = pictureOf(it);
  if (!pic) return;
  const a = document.createElement('a');
  a.href = pic.url;
  a.download = `${pic.name.replace(/[\\/:*?"<>|]+/g, '_')}${pic.url.match(/\.[a-z0-9]{2,5}$/i)?.[0] || '.png'}`;
  document.body.append(a); a.click(); a.remove();
}

document.addEventListener('paste', e => {
  if (typing(e) || !board) return;
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  const text = e.clipboardData?.getData('text/plain') || '';
  if (vnView.active) {   // 📖 Escena (the GM): a copied background, or any picture (into Fondos), as the background
    e.preventDefault();
    if (!isGM()) return;
    const id = text.startsWith(CLIP_BG) ? text.slice(CLIP_BG.length).split(',').find(x => library.get(x)) || '' : '';
    if (id) vnView.setBackground(id);
    else if (text.startsWith(CLIP_ITEMS)) {   // a copied map or token: its picture
      try {
        const it = (JSON.parse(text.slice(CLIP_ITEMS.length)) as BoardItem[]).find(i => i?.image && library.get(i.image));
        if (it) vnView.setBackground(it.image!);
      } catch { /* not ours after all */ }
    } else if (files.length) vnView.backgroundFrom(files[0] as File);
    return;
  }
  e.preventDefault();
  const at = view.pointer || view.viewCenter();
  if (view.tool === 'tiles' && painter.canPaste() && (!files.length || text === CLIP_TILES)) { painter.paste(at); return; }   // tiles copied with ✥ Mover
  if (text.startsWith(CLIP_ITEMS)) {
    try {
      const items = (JSON.parse(text.slice(CLIP_ITEMS.length)) as BoardItem[])
        .filter(i => i && typeof i === 'object' && typeof i.x === 'number' && typeof i.y === 'number' && LAYERS.some(l => l.id === i.layer));
      if (items.length) { clipboard = items; pasteItems(at); }
    } catch { /* not ours after all */ }
    return;
  }
  if (text === CLIP_TILES) return;
  if (text.startsWith(CLIP_BG)) {   // pictures copied from the library (or a scene's background): on the map
    const metas = text.slice(CLIP_BG.length).split(',').map(id => library.get(id)).filter((m): m is ImageMeta => !!m);
    if (metas.length) placeImages(metas, at);
    return;
  }
  if (files.length) addFiles(files, at);
  else if (clipboard.length) pasteItems(at);
});

function copySelection() {
  clipboard = view.selectedItems().map(i => ({ ...i }));
}

function pasteItems(at?: { x: number; y: number }, from = clipboard) {
  if (!from.length || !board) return;
  const g = board.grid.size;
  const minX = Math.min(...from.map(i => i.x)), minY = Math.min(...from.map(i => i.y));
  const dx = at ? (view.snapPos(at.x - from[0].w / 2, from[0].w) - minX) : g;
  const dy = at ? (view.snapPos(at.y - from[0].h / 2, from[0].h) - minY) : g;
  const ids: string[] = [];
  for (const src of from) {
    const it = stamp({ ...src, id: uid(), x: src.x + dx, y: src.y + dy, z: nextZ(src.layer) });
    B().items.push(it);
    ids.push(it.id);
  }
  view.render();
  view.select(ids);
  commit();
}

// ── item actions ────────────────────────────────────────────────────────────
function deleteSelected() {
  const ids = new Set(view.selectedItems().filter(canEdit).map(i => i.id));
  if (!ids.size || !board) return;
  board.items = board.items.filter(i => !ids.has(i.id));
  view.board = board;
  view.render();
  view.select([]);
  commit();
}

function toFront(front: boolean) {
  for (const it of view.selectedItems()) {
    const zs = B().items.filter(i => i.layer === it.layer).map(i => i.z);
    it.z = front ? Math.max(...zs) + 1 : Math.min(...zs) - 1;
  }
  view.render();
  commit();
}

/** (3D) Off the GM layer: a piece of scenery to the map, a figure to the tokens */
function fromGmLayer() {
  for (const it of view.selectedItems()) {
    const l: LayerId = it.model && isScenery(modelById(it.model)) ? 'map' : 'tokens';
    it.layer = l; it.z = nextZ(l);
  }
  view.render(); view.select([]); commit();
  toast('Fuera de la capa GM: los jugadores ya lo ven');
}

function moveToLayer(layer: LayerId) {
  for (const it of view.selectedItems()) { it.layer = layer; it.z = nextZ(layer); }
  view.render();
  view.select([]);
  commit();
  toast(`Movido a la capa ${LAYERS.find(l => l.id === layer)!.name}`);
}

function setCells(n: number) {
  const g = B().grid.size;
  for (const it of view.selectedItems().filter(i => kindOf(i) === 'image')) {
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
    it.w = it.h = g * n;
    it.fit = true;   // the whole image inside the n×n squares
    it.x = cx - it.w / 2; it.y = cy - it.h / 2;
    if (B().grid.snap) { it.x = view.snapPos(it.x, it.w); it.y = view.snapPos(it.y, it.h); }
  }
  view.render();
  commit();
}

/** Give or take a player's control of the selected items */
function toggleControl(pid: string, on: boolean) {
  for (const it of view.selectedItems().filter(canEdit)) {
    const c = new Set(it.controllers || []);
    if (on) c.add(pid); else c.delete(pid);
    it.controllers = [...c];
  }
  view.render();
  view.select(view.selectedItems().filter(canEdit).map(i => i.id));
  commit();
}

/** Map layer: line the page (and, if asked, the grid) up with a map image */
function fitPageToMap(it: BoardItem, askCells: boolean) {
  const b = B();
  let size = b.grid.size;
  if (askCells) {
    const guess = Math.max(1, Math.round(it.w / size));
    const ans = prompt(`¿Cuántas casillas de ancho tiene el mapa?\n(la imagen mide ${Math.round(it.w)} × ${Math.round(it.h)} px en el tablero)`, String(guess));
    const n = parseInt(ans || '', 10);
    if (!n || n < 1) return;
    size = it.w / n;
    b.grid.size = Math.round(size * 1000) / 1000;
  }
  it.rotation = 0;
  it.x = 0; it.y = 0;
  setPage(b, levelOf(b, it), Math.max(1, Math.round(it.w / b.grid.size)), Math.max(1, Math.round(it.h / b.grid.size)));
  const pg = view.page();
  view.render();
  view.fit();
  fillGridPanel();
  commit();
  levelBar.render();
  toast(`Página${(b.levels?.length || 0) > 1 ? ` de «${levelName(b, view.level)}»` : ''} de ${pg.width} × ${pg.height} casillas de ${Math.round(b.grid.size * 10) / 10} px, ajustada al mapa`);
}

// ── pencil and text ─────────────────────────────────────────────────────────
function addStroke(pts: number[]) {
  if (pts.length < 2 || !board) return;
  const pad = prefs.pen.width / 2 + 1;
  const xs = pts.filter((_, i) => i % 2 === 0), ys = pts.filter((_, i) => i % 2 === 1);
  const x = Math.min(...xs) - pad, y = Math.min(...ys) - pad;
  const w = Math.max(...xs) + pad - x, h = Math.max(...ys) + pad - y;
  const layer = view.activeLayer;
  board.items.push(stamp({ id: uid(), kind: 'path', x, y, w, h, pw: w, ph: h, rotation: 0, layer, z: nextZ(layer),
    points: pts.map((v, i) => Math.round((v - (i % 2 ? y : x)) * 10) / 10), color: prefs.pen.color, stroke: prefs.pen.width }));
  view.render();
  commit();
}

let editing: { item?: BoardItem; at: Pt } | null = null;

/** The in-place text box: a new text at a point, or an existing one (double click / text tool) */
function openTextEditor(at: Pt, item?: BoardItem) {
  closeTextEditor(true);
  const ta = $<HTMLTextAreaElement>('text-edit');
  const color = item?.color || prefs.text.color;
  const fontSize = item?.fontSize || prefs.text.size;
  const scale = item ? item.h / view.measureText(item).h : 1;   // a resized text keeps its size while editing
  editing = { item, at };
  const r = view.app.canvas.getBoundingClientRect(), z = view.zoom, w = view.toScreen(item ? { x: item.x, y: item.y } : at);
  ta.value = item?.text || '';
  ta.style.left = `${r.left + w.x}px`;
  ta.style.top = `${r.top + w.y - (item ? 0 : fontSize * scale * z * 0.6)}px`;
  ta.style.color = color;
  ta.style.fontSize = `${fontSize * scale * z}px`;
  ta.style.lineHeight = '1.15';
  ta.hidden = false;
  autosize();
  if (item) view.setHidden(item.id, true);
  // after the click that opened it has finished moving the focus
  setTimeout(() => { ta.focus(); if (item) ta.select(); }, 0);
}

function autosize() {
  const ta = $<HTMLTextAreaElement>('text-edit');
  ta.style.width = '10px'; ta.style.height = '10px';
  ta.style.width = `${ta.scrollWidth + 12}px`;
  ta.style.height = `${ta.scrollHeight + 4}px`;
}

function closeTextEditor(keep: boolean) {
  const ta = $<HTMLTextAreaElement>('text-edit');
  if (!editing || !board) return;
  const { item: orig, at } = editing;
  editing = null;
  ta.blur();   // now, not later: a late blur would close the next text box
  ta.hidden = true;
  const text = ta.value.replace(/\s+$/, '');
  if (orig) view.setHidden(orig.id, false);
  if (!keep) { view.render(); return; }
  const item = orig ? board.items.find(i => i.id === orig.id) : undefined;   // (it may have been replaced by an update meanwhile)
  if (orig && !item) return;
  if (item) {
    if (!text) { board.items = board.items.filter(i => i !== item); view.select([]); }
    else if (text !== item.text) {
      const k = item.h / view.measureText(item).h;          // keep the size it was resized to
      item.text = text;
      const m = view.measureText(item);
      item.w = m.w * k; item.h = m.h * k;
    } else { view.render(); return; }
  } else {
    if (!text) return;
    const style = { text, color: prefs.text.color, fontSize: prefs.text.size };
    const m = view.measureText(style);
    const layer = view.activeLayer;
    board.items.push(stamp({ id: uid(), kind: 'text', ...style, x: at.x, y: at.y - m.h / 2, w: m.w, h: m.h, rotation: 0, layer, z: nextZ(layer) }));
  }
  view.render();
  commit();
}

$('text-edit').addEventListener('input', autosize);
$('text-edit').addEventListener('keydown', e => {
  e.stopPropagation();   // typing here never triggers the board's shortcuts
  if (e.key === 'Escape') { e.preventDefault(); closeTextEditor(false); }
  else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); closeTextEditor(true); }
});
// clicking elsewhere finishes the text (only the editing session that lost the focus)
$('text-edit').addEventListener('blur', () => {
  const session = editing;
  if (!session) return;
  setTimeout(() => { if (editing === session && document.activeElement !== $('text-edit')) closeTextEditor(true); }, 0);
});
// double click a text with the select tool: edit it
function bindDoubleClick() {
  view.app.canvas.addEventListener('dblclick', e => {
    if (view.tool !== 'select' || !board) return;
    const it = view.itemAt(view.clientToWorld(e.clientX, e.clientY));
    if (it && kindOf(it) === 'text') openTextEditor({ x: it.x, y: it.y }, it);
    else if (it && it.sheet && isToken(it)) openSheet(it);
    else sendPing(view.clientToWorld(e.clientX, e.clientY));
  });
}

/** Double click on the board: a radar ping here, on every screen showing this level */
function sendPing(at: { x: number; y: number }) {
  view.ping(at, myColor());
  v3?.ping(at, myColor());
  if (live?.me && board) api.ping(live.boardId, { cid: live.me.cid, x: Math.round(at.x), y: Math.round(at.y), level: view.level }).catch(() => {});
}

function nudge(dx: number, dy: number) {
  const items = view.withGroup(view.selectedItems().filter(i => !i.locked && canEdit(i)));
  if (!items.length) return;
  for (const it of items) { it.x += dx; it.y += dy; }
  view.render();
  commit();
}

// ── sheets and bars ─────────────────────────────────────────────────────────
const isToken = (it: BoardItem) => kindOf(it) === 'image' && it.layer !== 'map' && !isStructure(it);
/** A 3D structure or prop (a building, a ruin, a table…): scenery, not a token, on any layer */
function isStructure(it: BoardItem) { return !!it.model && (it.layer === 'map' || isScenery(modelById(it.model))); }

/** The sheet's Impactos / Chi into a token's bars. A bar whose max is still the sheet's
 *  last value follows it (a full bar stays full); one changed by hand is left alone. */
function applyStats(it: BoardItem, st: SheetStats): boolean {
  const vals: Record<BarId, number> = { hp: st.hits, chi: st.chi };
  const before = JSON.stringify([it.bars, it.sheetMax]);
  const bars = it.bars ||= {}, seen = it.sheetMax ||= {};
  for (const { id } of BARS) {
    const v = Math.max(0, Math.round(vals[id] || 0)), old = seen[id], bar = bars[id];
    if (!bar) { if (v > 0 && old === undefined) bars[id] = { value: v, max: v }; }
    else if (old === undefined || bar.max === old) {
      if (v <= 0) delete bars[id];
      else { bar.value = bar.value >= bar.max ? v : Math.min(bar.value, v); bar.max = v; }
    }
    seen[id] = v;
  }
  if (!Object.keys(bars).length) delete it.bars;
  const econBefore = JSON.stringify(it.economy);
  if ((st.actions || st.reactions) && !it.economyHand) it.economy = { actions: st.actions || 0, reactions: st.reactions || 0 };
  return JSON.stringify([it.bars, it.sheetMax]) !== before || JSON.stringify(it.economy) !== econBefore;
}

/** A tiro from a token's sheet (1d20 + modifier) with its statuses' penalties: −1d6 per
 *  Desventaja and their modifiers. Damage and other dice are left as they are. */
const isTiro = (roll: string) => /^\s*[+\-−]/.test(roll);
function rollWithStatuses(it: BoardItem, roll: string, kind: string, stats: string[]) {
  const p = statuses.penaltiesFor(it, kind, stats);
  if (!isTiro(roll) || (!p.dice && !p.mod)) return roll;
  return roll.replace(/\s+/g, '') + (p.dice ? `-${p.dice}d6` : '') + (p.mod ? (p.mod > 0 ? `+${p.mod}` : `${p.mod}`) : '');
}
function statusNote(it: BoardItem, roll: string, kind: string, stats: string[]) {
  return isTiro(roll) ? statuses.penaltiesFor(it, kind, stats).from.join(' · ') : '';
}

/** Fill these tokens' bars from their sheets (read in the background) */
function fillFromSheet(ids: string[], fresh = false) {
  const bySheet = new Map<string, string[]>();
  for (const id of ids) {
    const it = view.item(id);
    if (it?.sheet && isToken(it)) bySheet.set(it.sheet, [...(bySheet.get(it.sheet) || []), id]);
  }
  for (const [sid, list] of bySheet) {
    sheets.statsOf(sid, fresh).then(st => {
      let changed = false;
      for (const id of list) {
        const it = board && view.item(id);
        if (it && it.sheet === sid && canEdit(it)) changed = applyStats(it, st) || changed;
      }
      if (changed) { view.render(); commit(); }
    }).catch(e => toast(`No se pudieron leer los valores de «${sheets.name(sid)}»: ${(e as Error).message}`, true));
  }
}

/** Give the selected tokens a sheet (null: take it away; their bars stay, as they are) */
function setSheet(items: BoardItem[], sid: string | null) {
  const list = items.filter(i => canEdit(i) && isToken(i));
  if (!list.length) return;
  for (const it of list) {
    delete it.sheetMax;
    if (sid) { it.sheet = sid; delete it.bars; }   // a new sheet: its bars, full
    else delete it.sheet;
  }
  view.render();
  commit();
  if (sid) fillFromSheet(list.map(i => i.id));
}

/** Bars back to the sheet's values (full) */
function resetBars(items: BoardItem[]) {
  const list = items.filter(i => canEdit(i) && i.sheet);
  for (const it of list) { delete it.bars; delete it.sheetMax; }
  view.render();
  commit();
  fillFromSheet(list.map(i => i.id), true);
}

function chooseSheet(items: BoardItem[], at: Pt) {
  const cur = items.length === 1 ? items[0].sheet : undefined;
  sheets.pick(at, { current: cur, done: sid => setSheet(items, sid) });
}

function openSheet(it: BoardItem) {
  if (!it.sheet) return;
  if (v3?.active) {   // 3D: above the token panel
    const h = hud.getBoundingClientRect();
    windows.open(it, { x: Math.max(8, h.left), y: Math.max(56, (hud.hidden ? innerHeight / 2 : h.top) - 560) });
    return;
  }
  const r = view.app.canvas.getBoundingClientRect(), p = view.toScreen({ x: it.x + it.w, y: it.y });
  windows.open(it, { x: r.left + p.x, y: r.top + p.y });
}

// ── 📖 Escena: each player's character (kept in the room: portrait, stat block, Impactos / Chi) ──
// In the scene the panel at the bottom shows it, not a board token: a player their own, always; the GM
// the one chosen in the party strip.
let partyPick = '';   // (the GM) the player whose character the panel shows
const profileRevs = new Map<string, number | undefined>();   // each character's stat block, as last read here
/** The room's word came: a character whose stat block someone else edited (the GM a player's, or the
 *  player in another tab) is read again: its name, its open window */
function watchProfileRevs() {
  const edited: string[] = [];
  for (const [pid, pr] of Object.entries(presence?.players || {})) {
    const known = profileRevs.has(pid), was = profileRevs.get(pid);
    profileRevs.set(pid, pr.sheetRev);
    if (known && was !== pr.sheetRev && pr.sheet) { sheets.forget(pr.sheet); edited.push(pid); }
  }
  if (edited.length) void sheets.load().then(() => {
    for (const pid of edited) { const pr = presence?.players[pid]; if (pr) windows.refresh({ ...profileItem(pid, pr), sheetRev: pr.sheetRev }); }
    hudFor = hud.contains(document.activeElement) ? hudFor : ''; updateHud(); renderParty();
  });
}
function profileOf(pid: string): (Profile & { name: string }) | null {
  if (!pid) return null;
  // (the room's word, which follows the GM's changes too; this player's own just saved, until it comes)
  return presence?.players[pid] || (!isGM() && me?.pid === pid ? me : null);
}
/** Keep a player's character (null: this player's own; the GM: anyone's). A new stat block: its
 *  Impactos and Chi, full. */
async function saveProfile(pid: string | null, p: { portrait?: string | null; sheet?: string | null; bars?: Profile['bars'] | null }, keepBars = false) {
  try {
    const body: Parameters<typeof api.setProfile>[0] = { ...p, ...(p.sheet !== undefined && !keepBars ? { bars: null } : {}), ...(keepBars ? { edited: true } : {}), ...(pid ? { pid } : {}) };
    const r = await api.setProfile(body);
    if (p.sheet) {   // its Impactos and Chi, full, once the sheet is read (a moment); its stat block edited: the new maxima, the damage kept
      const sid = p.sheet, old = keepBars ? p.bars || {} : {};
      sheets.statsOf(sid, true).then(st => {
        const now = profileOf(pid || me?.pid || '');
        if (now && now.sheet !== sid) return;   // (another chosen meanwhile)
        const bars: Profile['bars'] = {}, cur = (keepBars && now?.bars) || old;
        const fill = (id: BarId, max: number) => {
          if (max <= 0) return;
          const o = cur[id];
          bars[id] = { value: o ? Math.max(0, Math.min(max, o.value + max - o.max)) : max, max };
        };
        fill('hp', st.hits);
        fill('chi', st.chi);
        if (keepBars && JSON.stringify(bars) === JSON.stringify(cur)) return;
        void saveProfile(pid, { bars });
      }).catch(err => toast(`No se pudieron leer los valores de la ficha: ${(err as Error).message}`, true));
    }
    for (const target of [pid ? undefined : me, presence?.players[pid || me?.pid || '']]) {
      if (target) { delete target.portrait; delete target.sheet; delete target.bars; delete target.sheetRev; Object.assign(target, r); }
    }
    profileRevs.set(pid || me?.pid || '', r.sheetRev);   // (this browser's own edit: its windows already follow)
    hudFor = '';
    updateHud();
    renderParty();
    return true;
  } catch (e) { toast('No se pudo guardar: ' + (e as Error).message, true); return false; }
}
/** Its stat block in a window: a token of no board (it has no statuses, nothing to move) */
const profileItem = (pid: string, pr: Profile & { name: string }): BoardItem => ({ id: 'perfil-' + pid, kind: 'image', x: 0, y: 0, w: 70, h: 70, rotation: 0,
  layer: 'tokens', z: 0, name: pr.sheet ? sheets.name(pr.sheet) : pr.name, sheet: pr.sheet, bars: pr.bars, controllers: [] });
function renderProfileHud(pid: string, pr: Profile & { name: string }) {
  hud.classList.add('hud-3d');
  hud.dataset.prof = pid;   // (whose character it shows)
  const own = !isGM(), por = pr.portrait ? library.get(pr.portrait) : undefined, pic = por ? imageSmallUrl(por, 256) : '';
  const sheet = pr.sheet ? sheets.name(pr.sheet) : '';
  hud.innerHTML = `
    ${own ? `<button class="hud3-portrait vn-pick" data-prof="portrait" title="Elegir tu retrato (se guarda para todas las escenas, en cualquier dispositivo)">${pic ? `<img src="${esc(pic)}" alt="">` : '<span>🖼<small>Tu retrato</small></span>'}</button>`
      : `<div class="hud3-portrait">${pic ? `<img src="${esc(pic)}" alt="">` : `<span>${esc(pr.name.slice(0, 1).toUpperCase())}</span>`}</div>`}
    <div class="hud3-main">
      <div class="hud3-head">
        <b class="hud-name hud-prof-name" title="${esc(pr.name)}">${esc(sheet || pr.name)}</b>
        ${pr.sheet ? `<button class="hud-btn" data-prof="open" title="Abrir la ficha: ${esc(sheet)}">📜 <small>Ficha</small></button>` : ''}
        ${pr.sheet && sheets.get(pr.sheet)?.kind === 'pj' ? `<button class="hud-btn" data-prof="edit" title="Editar la ficha en el Creador de personajes (${own ? 'se guarda como tuya' : `se guarda como la de ${esc(pr.name)}`}; la preparada no cambia)">✎ <small>Editar</small></button>` : ''}
        <button class="hud-btn ${pr.sheet ? 'small' : ''}" data-prof="pick" title="${own ? 'Elegir tu ficha entre los personajes preparados (se guarda)' : `Elegir la ficha de ${esc(pr.name)}`}">${pr.sheet ? '▾' : '📜 <small>＋ Elegir ficha</small>'}</button>
      </div>
      <div class="hud3-bars">${BARS.map(b => {
        const v = pr.bars?.[b.id], pct = v && v.max > 0 ? Math.max(0, Math.min(100, v.value / v.max * 100)) : 0;
        return `<div class="hud3-bar" style="--c:${b.color}" title="${b.name} · escribe un número, o -3 / +2 para restar o sumar (se guarda)">
          <span class="hud3-label">${b.icon} ${b.name}</span>
          <span class="hud3-track"><span class="hud3-fill" style="width:${pct}%"></span></span>
          <span class="hud3-nums"><input data-pbar="${b.id}" data-f="value" value="${v ? v.value : ''}" placeholder="–" inputmode="numeric"><span class="hud-sep">/</span><input data-pbar="${b.id}" data-f="max" value="${v ? v.max : ''}" placeholder="máx" inputmode="numeric"></span>
        </div>`;
      }).join('')}</div>
    </div>`;
}
/** Impactos / Chi typed in the scene's panel (a number, or -3 / +2): kept in the room */
function applyProfileBar(inp: HTMLInputElement) {
  const pid = hudFor.startsWith('perfil:') ? hudFor.slice(7) : '', pr = profileOf(pid);
  if (!pr || inp.dataset.done) return;
  inp.dataset.done = '1';
  const id = inp.dataset.pbar as BarId, f = inp.dataset.f as 'value' | 'max';
  const bars: NonNullable<Profile['bars']> = JSON.parse(JSON.stringify(pr.bars || {})), bar = bars[id];
  const txt = inp.value.trim().replace(/[−–]/g, '-'), cur = bar ? bar[f] : 0;
  let n: number | null = null;
  if (/^[+-]\s*\d+$/.test(txt)) n = cur + Number(txt.replace(/\s/g, ''));
  else if (/^=?\s*\d+$/.test(txt)) n = Number(txt.replace(/[=\s]/g, ''));
  else if (txt === '' && f === 'max') n = 0;
  if (n === null) { renderProfileHud(pid, pr); return; }
  if (f === 'max') { if (n <= 0) delete bars[id]; else if (!bar) bars[id] = { value: n, max: n }; else bar.max = n; }
  else if (!bar) { if (n > 0) bars[id] = { value: n, max: n }; }
  else bar.value = Math.max(0, n);
  if (JSON.stringify(bars) === JSON.stringify(pr.bars || {})) { renderProfileHud(pid, pr); return; }
  void saveProfile(isGM() ? pid : null, { bars });
}

// The token HUD (Roll20's bubbles): over the selected token, its sheet button and its
// bars. Type a number to set a value, or -3 / +2 to take away / add.
const hud = $('hud');
let hudFor = '';
function hudToken(): BoardItem | null {
  if (!board || view.busyIds().size) return null;
  if (vnView.active) {   // 📖 Escena: a player's own character, always open; the GM, the one chosen in the party strip
    if (isGM()) { const sel = view.selectedItems(); return sel.length === 1 && isToken(sel[0]) ? sel[0] : null; }
    const m = vnView.mainOf(me?.pid || '');
    if (!m || !canEdit(m)) return null;
    if (view.selected.size !== 1 || !view.selected.has(m.id)) view.select([m.id]);
    return m;
  }
  const sel = view.selectedItems();
  return sel.length === 1 && (isToken(sel[0]) || (isStructure(sel[0]) && kindOf(sel[0]) === 'image')) && canEdit(sel[0]) ? sel[0] : null;   // (scenery: a slim panel)
}

function updateHud() {
  const it = vnView.active && board ? null : hudToken();
  placeStatusButton(it);
  if (vnView.active && board) {   // 📖 Escena: the character kept in the room
    const pid = isGM() ? partyPick : me?.pid || '', pr = profileOf(pid);
    if (!pr) { hud.hidden = true; hudFor = ''; return; }
    if (hudFor !== 'perfil:' + pid || !hud.contains(document.activeElement)) renderProfileHud(pid, pr);
    hudFor = 'perfil:' + pid;
  } else if (!it) { hud.hidden = true; hudFor = ''; return; }
  else {
    const typingHere = hud.contains(document.activeElement);
    if (hudFor !== it.id || !typingHere) renderHud(it);
    hudFor = it.id;
  }
  hud.hidden = false;
  // at the bottom of the board, like a game's unit panel (2D and 3D)
  const r = $('stage').getBoundingClientRect();
  hud.style.visibility = '';
  hud.style.left = `${Math.max(r.left + 8, r.left + (r.width - hud.offsetWidth) / 2)}px`;
  hud.style.top = `${r.bottom - hud.offsetHeight - (v3?.active || vnView.active ? 34 : 30)}px`;
  if (!statusPanel.hidden) placeStatusPanel();
}

function renderHud(it: BoardItem) {
  hud.classList.add('hud-3d');
  renderHud3d(it);
}

/** The panel's ⤢ Tamaño, ⇡ Altura, ⟳ Girar: on the selected tokens this browser may change */
function adjustTokens(what: string, d: number) {
  const its = view.selectedItems().filter(i => canEdit(i) && !i.locked), g = B().grid.size;
  if (!its.length) return;
  for (const it of its) {
    if ((what === 'size' || what === 'scale') && isStructure(it)) resizeScenery(it, modelById(it.model)?.dims, g, d, what === 'scale');   // (scenery: its model's proportions)
    else if (what === 'size') {
      const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
      const st = isProp(it) ? 0.5 : 1;   // (props: half a square at a time)
      const w = Math.max(g * st, Math.round(it.w / g / st + d) * st * g), h = it.w !== it.h || isStructure(it) ? Math.max(g * st, Math.round(it.h / g / st + d) * st * g) : w;
      it.w = w; it.h = h; it.x = cx - w / 2; it.y = cy - h / 2;
    } else if (what === 'lift') {   // (below the floor too)
      const e = Math.max(-50, Math.min(50, Math.round(((it.elev || 0) + d) * 4) / 4));
      if (e) it.elev = e; else delete it.elev;
    } else if (what === 'fig') {   // its 3D figure, 5% at a time
      if (!it.model || isStructure(it)) continue;
      const k = Math.max(0.3, Math.min(3, Math.round(((it.modelScale || 1) + d * 0.05) * 100) / 100));
      if (k === 1) delete it.modelScale; else it.modelScale = k;
    } else if (what === 'angle') setAngle(it, d);
    else setAngle(it, (isStructure(it) ? it.rotation || 0 : it.facing || 0) + d * TURN_STEP);   // ⟲ ⟳
  }
  view.render();
  commit();
}

const TURN_STEP = 15;   // ⟲ ⟳ in the panel, degrees
/** Turned to an angle: scenery turns in both views; a token's 3D figure faces it (its 2D picture stays upright) */
function setAngle(it: BoardItem, deg: number) {
  const a = Math.round(((deg % 360) + 360) % 360 * 10) / 10 % 360;
  if (isStructure(it)) it.rotation = a;
  else if (a) it.facing = a; else delete it.facing;
}
const isProp = (it: BoardItem) => !!it.model && modelById(it.model)?.kind === 'prop';
/** ⟳ Girar: ⟲ ⟳ a step, or the degrees typed */
function turnTool(it: BoardItem) {
  const a = Math.round((isStructure(it) ? it.rotation || 0 : it.facing || 0) * 10) / 10;
  return `<div class="hud3-tool" title="${isStructure(it) ? 'Su giro, en 2D y 3D' : 'Hacia dónde mira la figura en 3D (el token 2D no gira)'}: ${TURN_STEP}° cada vez (R / Mayús+R en 3D), o escribe los grados"><span class="hud3-label">⟳ Girar</span>
    <button class="hud-btn" data-t3="turn:-1">⟲</button><span class="hud3-angle"><input data-angle value="${a}" inputmode="decimal">°</span><button class="hud-btn" data-t3="turn:1">⟳</button></div>`;
}
/** A structure's or prop's panel: its name, size, height and turn */
function sceneryHud(it: BoardItem) {
  const m = it.model ? modelById(it.model) : undefined, g = B().grid.size, n = (v: number) => Math.round(v / g * 10) / 10;
  return `
    <div class="hud3-portrait">${it.model ? `<img src="${esc(modelThumbUrl(it.model))}" alt="">` : '<span>?</span>'}</div>
    <div class="hud3-main">
      <div class="hud3-head"><input class="hud-name" data-name value="${esc(it.name || '')}" placeholder="Nombre" title="Nombre (Enter para cambiarlo)"></div>
      <small class="muted">${isProp(it) ? '🪑 Objeto' : modelById(it.model)?.kind === 'tile' ? '🟫 Loseta' : '🏛 Estructura'}${m ? ` · ${esc(m.name)}` : ''} · capa Mapa</small>
    </div>
    <div class="hud3-tools">
      <div class="hud3-tool" title="Tamaño en casillas, media casilla cada vez (+ / − en 3D), con las proporciones del modelo"><span class="hud3-label">⤢ Tamaño</span>
        <button class="hud-btn" data-t3="size:-1">−</button><b>${n(it.w)}${it.w !== it.h ? `×${n(it.h)}` : ''}</b><button class="hud-btn" data-t3="size:1">+</button></div>
      <div class="hud3-tool" title="Ajuste fino: un 5% cada vez (Mayús + / − en 3D)"><span class="hud3-label">🔍 Escala</span>
        <button class="hud-btn" data-t3="scale:-1">−</button><b>5%</b><button class="hud-btn" data-t3="scale:1">+</button></div>
      <div class="hud3-tool" title="Altura, en casillas (½ cada vez); negativa: bajo el suelo, que se abre sobre él (RePág / AvPág en 3D; con Mayús, ¼)"><span class="hud3-label">⇡ Altura</span>
        <button class="hud-btn" data-t3="lift:-0.5">−</button><b>${it.elev || 0}</b><button class="hud-btn" data-t3="lift:0.5">+</button></div>
      ${turnTool(it)}
    </div>`;
}

/** Its status effects and ability uses (chips), and ✦ Estados: the panel to change them */
function statusRow(it: BoardItem) {
  const list = it.statuses || [], uses = it.uses || [];
  if (!statuses.list.length && !uses.length) return '';
  return `<div class="hud3-status">
    ${statuses.list.length ? `<button class="hud-btn ${list.length ? 'on' : ''}" data-hud="status" title="Efectos de estado y usos de habilidades">✦ Estados${list.length ? ` <small>${list.length}</small>` : ''}</button>` : ''}
    ${list.map(st => { const r = statuses.resolve(st);
      return `<span class="hud3-chip" style="--c:${statuses.color(st.id)}" title="${esc(r ? statuses.summary(r.level) : '')}">${esc(statuses.label(st))}</span>`; }).join('')}
    ${uses.map(u => `<span class="hud3-chip use ${u.value ? '' : 'spent'}" title="${esc(u.name)}: ${u.value} de ${u.max} usos">${esc(shortName(u.name))} ${u.value}/${u.max}</span>`).join('')}
    ${!list.length && !uses.length ? '<small class="muted">Sin estados</small>' : ''}
  </div>`;
}

/** The selected token's panel at the bottom (Fire Emblem style), in 2D and 3D: its portrait, name and stat block;
 *  Impactos and Chi as bars (type a number, or -3 / +2); actions and reactions per round, and the
 *  ones left this round (click a pip to spend it or give it back). The same fields as the 2D bubble. */
function renderHud3d(it: BoardItem) {
  if (isStructure(it)) { hud.innerHTML = sceneryHud(it); return; }
  const meta = it.image ? library.get(it.image) : undefined;
  // (📖 Escena: only the portrait the player chose; empty until they do)
  const vnPic = vnView.active ? vnView.portraitOf(it) : undefined;
  const pic = vnView.active && !isGM() ? (vnPic ? imageSmallUrl(vnPic, 256) : '') : vnPic ? imageSmallUrl(vnPic, 256) : meta ? imageSmallUrl(meta, 256) : it.model ? modelThumbUrl(it.model) : '';
  const sheet = it.sheet ? sheets.name(it.sheet) : '';
  const eco = view.economy(it);
  const pips = (kind: 'a' | 'r', n: number, used: number, color: string) => Array.from({ length: n }, (_, i) =>
    `<button class="hud3-pip ${i < used ? 'used' : ''}" style="--c:${color}" data-spend="${kind}:${i}" title="${i < used ? 'Gastada: clic para devolverla' : 'Clic para gastarla'}"></button>`).join('');
  hud.innerHTML = `
    ${vnView.active && !isGM()
      ? `<button class="hud3-portrait vn-pick" data-hud="portrait" title="Elegir tu retrato (este navegador lo recordará para las próximas escenas)">${pic ? `<img src="${esc(pic)}" alt="">` : '<span>🖼<small>Tu retrato</small></span>'}</button>`
      : `<div class="hud3-portrait">${pic ? `<img src="${esc(pic)}" alt="">` : '<span>?</span>'}</div>`}
    <div class="hud3-main">
      <div class="hud3-head">
        <input class="hud-name" data-name value="${esc(it.name || '')}" placeholder="Nombre" title="Nombre del token (Enter para cambiarlo)">
        <button class="hud-btn" data-hud="sheet" data-pick-sheet title="${it.sheet ? `Abrir la ficha: ${esc(sheet)}` : 'Elegir una ficha para este token'}">📜${it.sheet ? ` <small>${esc(sheet)}</small>` : '<small>＋ ficha</small>'}</button>
        ${it.sheet ? '<button class="hud-btn small" data-hud="change" data-pick-sheet title="Cambiar o quitar la ficha">▾</button>' : ''}
      </div>
      <div class="hud3-bars">${BARS.map(b => {
        const v = it.bars?.[b.id], pct = v && v.max > 0 ? Math.max(0, Math.min(100, v.value / v.max * 100)) : 0;
        return `<div class="hud3-bar" style="--c:${b.color}" title="${b.name} · escribe un número, o -3 / +2 para restar o sumar · máx. vacío: sin barra">
          <span class="hud3-label">${b.icon} ${b.name}</span>
          <span class="hud3-track"><span class="hud3-fill" style="width:${pct}%"></span></span>
          <span class="hud3-nums"><input data-bar="${b.id}" data-f="value" value="${v ? v.value : ''}" placeholder="–" inputmode="numeric"><span class="hud-sep">/</span><input data-bar="${b.id}" data-f="max" value="${v ? v.max : ''}" placeholder="máx" inputmode="numeric"></span>
        </div>`;
      }).join('')}</div>
      ${statusRow(it)}
    </div>
    <div class="hud3-tools">
      <div class="hud3-tool" title="Tamaño en casillas (+ / −)"><span class="hud3-label">⤢ Tamaño</span>
        <button class="hud-btn" data-t3="size:-1">−</button><b>${Math.round(it.w / B().grid.size * 10) / 10}</b><button class="hud-btn" data-t3="size:1">+</button></div>
      <div class="hud3-tool" title="Altura sobre el suelo, en casillas (½ casilla cada vez); negativa: bajo el suelo (RePág / AvPág; con Mayús, ¼)"><span class="hud3-label">⇡ Altura</span>
        <button class="hud-btn" data-t3="lift:-0.5">−</button><b>${it.elev || 0}</b><button class="hud-btn" data-t3="lift:0.5">+</button></div>
      ${it.model && !isStructure(it) ? `<div class="hud3-tool" title="El tamaño de su figura 3D, 5% cada vez (sin cambiar sus casillas): para igualarla a las demás"><span class="hud3-label">⤡ Figura</span>
        <button class="hud-btn" data-t3="fig:-1">−</button><b>${Math.round((it.modelScale || 1) * 100)}%</b><button class="hud-btn" data-t3="fig:1">+</button></div>` : ''}
      ${turnTool(it)}
    </div>
    <div class="hud3-econ">${ECON.map(e => {
      const n = it.economy?.[e.id] ?? e.def, left = eco ? (e.id === 'actions' ? eco.actions : eco.reactions) : n, used = eco ? (e.id === 'actions' ? eco.usedA : eco.usedR) : 0;
      return `<div class="hud3-econ-row" style="--c:${e.color}" title="${e.name} por ronda${it.economyHand ? ' (puesto a mano: vacía el campo para volver al de la ficha)' : ''} · Enter para cambiarlo">
        <span class="hud3-label">${e.icon} ${e.name}</span><input data-econ="${e.id}" value="${n}" inputmode="numeric">
        <span class="hud3-pips">${pips(e.id === 'actions' ? 'a' : 'r', left, used, e.color)}</span></div>`;
    }).join('')}</div>`;
}

// actions and reactions per round, by hand (the circles beside the token follow)
const ECON = [{ id: 'actions', name: 'Acciones', icon: '⚔', color: '#d4a017', def: 3 }, { id: 'reactions', name: 'Reacciones', icon: '↺', color: '#3a8ee6', def: 2 }] as const;
function applyEconInput(inp: HTMLInputElement) {
  const it = view.item(hudFor);
  if (!it || !canEdit(it)) return;
  inp.dataset.done = '1';
  const key = inp.dataset.econ as 'actions' | 'reactions', raw = inp.value.trim();
  if (!raw) {   // empty: the sheet's again (or the usual 3 and 2)
    delete it.economyHand;
    delete it.economy;
    view.render(); commit(); renderHud(it);
    fillFromSheet([it.id]);
    return;
  }
  const n = Number(raw.replace(',', '.'));
  if (!Number.isFinite(n)) { renderHud(it); return; }
  it.economy = { actions: it.economy?.actions ?? 3, reactions: it.economy?.reactions ?? 2, [key]: Math.max(0, Math.min(9, Math.round(n))) };
  it.economyHand = true;
  view.render();
  commit();
  renderHud(it);
}

// ── actions and reactions this round ──
/** The i-th circle: spend it (and the ones before), or if spent, give it back (and the ones after) */
function spendEconomy(id: string, kind: 'a' | 'r', i: number) {
  const it = view.item(id);
  if (!it || !canEdit(it)) return;
  const used = { a: it.used?.a || 0, r: it.used?.r || 0 };
  used[kind] = i < used[kind] ? i : i + 1;
  if (used.a || used.r) it.used = used; else delete it.used;
  view.render();
  commit();
}

// ── ⏱ rounds (GM): Nueva ronda counts turn-based effects down and gives everyone their actions back ──
function roundEdit() {
  const b = B();
  b.round = { n: b.round?.n || 1, effects: [...(b.round?.effects || [])].map(f => ({ ...f })) };
  return b.round;
}
function renderRoundChip() {
  const chip = $('round-chip'), r = board?.round;
  chip.hidden = !r;
  if (r) chip.textContent = `⏱ Ronda ${r.n}`;
}
function renderRoundPanel() {
  const p = $('round-panel');
  if (p.hidden || !board) return;
  if (PLAYER) { renderPlayerRoundPanel(p); return; }
  const r = B().round, tokens = B().items.filter(i => isToken(i) && i.layer !== 'map');
  const sel = view.selectedItems().find(isToken);
  const tokenName = (tid?: string) => !tid ? 'general' : (B().items.find(i => i.id === tid)?.name || '(token borrado)');
  const byName = (f: RoundEffect) => f.by && f.by !== 'gm' ? ` · <span style="color:${esc(presence?.players[f.by]?.color || '#ccc')}">${esc(playerName(f.by))}</span>` : '';
  p.innerHTML = `<h3>⏱ Ronda ${r ? r.n : '—'}</h3>
    <div class="row2"><button class="btn gold" data-round="next" title="Resta una ronda a cada efecto y vacía las acciones y reacciones gastadas">Nueva ronda ▶</button>
      <button class="btn small" data-round="start" title="Ronda 1 (los efectos se quedan)">${r ? 'Volver a ronda 1' : 'Empezar combate'}</button></div>
    <div class="fog-sec">Efectos por rondas</div>
    <div class="round-effects">${(r?.effects || []).map(f => f.up ? `<div class="use-row">
        <span class="use-name">${esc(f.name)} <small class="muted">· ${esc(tokenName(f.token))}${byName(f)}</small></span>
        <b class="round-up" title="Rondas desde que se añadió">${f.up}</b>
        <button class="x" data-round="del" data-id="${esc(f.id)}" title="Quitar">✕</button></div>` : `<div class="use-row">
        <span class="use-name">${esc(f.name)} <small class="muted">· ${esc(tokenName(f.token))}</small></span>
        <button class="btn small" data-round="dec" data-id="${esc(f.id)}">−</button><b>${f.left}</b>
        <button class="btn small" data-round="inc" data-id="${esc(f.id)}">+</button>
        <button class="x" data-round="del" data-id="${esc(f.id)}" title="Quitar">✕</button></div>`).join('') || '<small class="muted">Ninguno.</small>'}</div>
    <div class="use-add"><input class="inp" list="effects-dl" data-eff-name placeholder="Ira">
      <input class="inp" type="number" min="1" max="99" value="6" data-eff-left title="Rondas">
      <select class="inp" data-eff-token><option value="">General</option>${tokens.map(t => `<option value="${esc(t.id)}" ${t.id === sel?.id ? 'selected' : ''}>${esc(t.name || 'Token')}</option>`).join('')}</select>
      <button class="btn small" data-round="add">Añadir</button></div>
    <small class="muted">Nueva ronda: −1 a cada efecto (al llegar a 0 termina) y +1 a los de los jugadores (cuentan las rondas que llevan); todos recuperan sus acciones y reacciones.</small>`;
}

/** A player: the round (only to see it) and their own effects, which count the rounds since they added them */
function renderPlayerRoundPanel(p: HTMLElement) {
  const r = B().round, pid = me?.pid || '';
  const mineTokens = B().items.filter(i => isToken(i) && i.layer === 'tokens' && (i.controllers || []).includes(pid));
  const tokenName = (tid?: string) => !tid ? 'general' : (B().items.find(i => i.id === tid)?.name || '(token)');
  const shown = (r?.effects || []).filter(f => f.by === pid || (f.token && mineTokens.some(t => t.id === f.token)));
  const sel = view.selectedItems().find(i => mineTokens.includes(i));
  p.innerHTML = `<h3>⏱ Ronda ${r ? r.n : '—'}</h3>
    ${r ? `<div class="fog-sec">Tus efectos</div>
    <div class="round-effects">${shown.map(f => `<div class="use-row">
        <span class="use-name">${esc(f.name)} <small class="muted">· ${esc(tokenName(f.token))}</small></span>
        ${f.up ? `<b class="round-up" title="Rondas desde que lo añadiste">${f.up}</b>` : `<b title="Rondas que le quedan">${f.left}</b>`}
        ${f.by === pid ? `<button class="x" data-round="del" data-id="${esc(f.id)}" title="Quitar">✕</button>` : ''}</div>`).join('') || '<small class="muted">Ninguno.</small>'}</div>
    <div class="use-add"><input class="inp" list="effects-dl" data-eff-name placeholder="Ira">
      <select class="inp" data-eff-token><option value="">General</option>${mineTokens.map(t => `<option value="${esc(t.id)}" ${t.id === sel?.id ? 'selected' : ''}>${esc(t.name || 'Token')}</option>`).join('')}</select>
      <button class="btn small" data-round="add">Añadir</button></div>
    <small class="muted">Cuenta las rondas desde que lo añades: 1, 2, 3… El GM pasa las rondas.</small>`
    : '<small class="muted">El combate no ha empezado.</small>'}`;
}

/** A player adds or removes one of their effects (the server keeps the round) */
async function playerEffect(action: string, id?: string) {
  if (!board || !live) return;
  const p = $('round-panel');
  try {
    if (action === 'add') {
      const name = p.querySelector<HTMLInputElement>('[data-eff-name]')!.value.trim().slice(0, 40);
      if (!name) { p.querySelector<HTMLInputElement>('[data-eff-name]')!.focus(); return; }
      const token = p.querySelector<HTMLSelectElement>('[data-eff-token]')!.value || undefined;
      await api.effect(live.boardId, { action: 'add', name, token });
    } else if (action === 'del' && id) await api.effect(live.boardId, { action: 'del', id });
  } catch (e) { toast('No se pudo: ' + (e as Error).message, true); }
}

function roundAction(action: string, id?: string) {
  if (!board) return;
  if (!isGM()) { playerEffect(action, id); return; }
  const p = $('round-panel');
  if (action === 'next') {
    const r = roundEdit();
    r.n++;
    const ended = r.effects.filter(f => !f.up && f.left <= 1);
    r.effects = r.effects.filter(f => f.up || f.left > 1).map(f => (f.up ? { ...f, up: f.up + 1 } : { ...f, left: f.left - 1 }));
    for (const it of B().items) delete it.used;   // everyone's actions and reactions back
    toast(`Ronda ${r.n}` + (ended.length ? ` · terminan: ${ended.map(f => f.name + (f.token ? ` (${B().items.find(i => i.id === f.token)?.name || 'token'})` : '')).join(', ')}` : ''));
  } else if (action === 'start') {
    roundEdit().n = 1;
    for (const it of B().items) delete it.used;
  } else if (action === 'add') {
    const name = p.querySelector<HTMLInputElement>('[data-eff-name]')!.value.trim().slice(0, 40);
    if (!name) { p.querySelector<HTMLInputElement>('[data-eff-name]')!.focus(); return; }
    const left = Math.max(1, Math.min(99, Number(p.querySelector<HTMLInputElement>('[data-eff-left]')!.value) || 1));
    const token = p.querySelector<HTMLSelectElement>('[data-eff-token]')!.value || undefined;
    roundEdit().effects.push({ id: uid(), name, left, ...(token ? { token } : {}) });
  } else {
    const r = roundEdit(), f = r.effects.find(x => x.id === id);
    if (!f) return;
    if (action === 'dec') f.left = Math.max(1, f.left - 1);
    else if (action === 'inc') f.left = Math.min(99, f.left + 1);
    else if (action === 'del') r.effects = r.effects.filter(x => x.id !== id);
  }
  view.render();
  commit();
  renderRoundChip();
  renderRoundPanel();
}
function toggleRoundPanel() {
  const p = $('round-panel');
  p.hidden = !p.hidden;
  $('round-btn').classList.toggle('on', !p.hidden);
  renderRoundPanel();
}
$('round-btn').addEventListener('click', toggleRoundPanel);
$('round-chip').addEventListener('click', toggleRoundPanel);   // (players: their way in)
$('round-panel').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-round]');
  if (b) roundAction(b.dataset.round!, b.dataset.id);
});
$('round-panel').addEventListener('keydown', e => {
  e.stopPropagation();
  if (e.key === 'Enter' && (e.target as HTMLElement).matches('[data-eff-name], [data-eff-left]')) roundAction('add');
});

// ── status effects: a button beside the selected token opens the list ──
const statusBtn = $<HTMLButtonElement>('status-btn');
const statusPanel = $('status-panel');
let statusFor = '';

/** The status panel belongs to the selected token: another one (or none) closes it. (Its ✦ Estados
 *  button is in the token panel at the bottom; the old floating ✦ beside the token stays hidden.) */
function placeStatusButton(it: BoardItem | null) {
  statusBtn.hidden = true;
  if (!statusPanel.hidden && (!it || it.id !== statusFor)) statusPanel.hidden = true;
}

function placeStatusPanel() {
  // above the token panel's ✦ Estados button
  const a = hud.querySelector<HTMLElement>('[data-hud="status"]') || hud, b = a.getBoundingClientRect(), w = statusPanel.offsetWidth, h = statusPanel.offsetHeight;
  statusPanel.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, b.left))}px`;
  statusPanel.style.top = `${Math.max(56, hud.getBoundingClientRect().top - h - 8)}px`;
}

function renderStatusPanel() {
  const it = view.item(statusFor);
  if (!it) { statusPanel.hidden = true; return; }
  const active = new Map((it.statuses || []).map(s => [s.id, s.level]));
  statusPanel.innerHTML = `<h3>Estados de ${esc(it.name || 'este token')}</h3>
    <div class="status-list">${statuses.list.map(e => `
      <div class="status-row ${active.has(e.id) ? 'on' : ''}" title="${esc(e.description || '')}">
        <span class="status-dot" style="background:${statuses.color(e.id)}"></span><span class="status-name">${esc(e.name)}</span>
        <span class="status-levels">${e.levels.map((lv, i) => `<button class="chip ${active.get(e.id) === i ? 'on' : ''}" data-st="${esc(e.id)}" data-lv="${i}"
          title="${esc(statuses.summary(lv))}">${esc(lv.name || 'Sí')}</button>`).join('')}</span>
      </div>`).join('')}</div>
    ${(it.statuses || []).length ? `<div class="status-active">${(it.statuses || []).map(s => {
      const r = statuses.resolve(s);
      return `<div><b>${esc(statuses.label(s))}</b> ${esc(r ? statuses.summary(r.level) : '')}</div>`;
    }).join('')}</div><button class="btn small danger" data-st-clear>Quitar todos</button>` : '<small class="muted">Se aplican solos a las tiradas hechas desde su ficha.</small>'}
    <div class="fog-sec">Usos <small class="muted">(habilidades con usos: se gastan en combate)</small></div>
    <div class="uses-list">${(it.uses || []).map(u => `<div class="use-row ${u.value ? '' : 'spent'}">
        <span class="use-name">${esc(u.name)}</span>
        <button class="btn small" data-use="dec" data-id="${esc(u.id)}" title="Gastar uno">−</button>
        <b>${u.value}/${u.max}</b>
        <button class="btn small" data-use="inc" data-id="${esc(u.id)}" title="Recuperar uno">+</button>
        <button class="x" data-use="del" data-id="${esc(u.id)}" title="Quitar">✕</button></div>`).join('') || '<small class="muted">Ninguno.</small>'}</div>
    <div class="use-add"><input class="inp" list="uses-dl" data-use-name placeholder="Instinto de Supervivencia">
      <input class="inp" type="number" min="1" max="20" value="3" data-use-max title="Usos (3 a 9 normalmente)">
      <button class="btn small" data-use="add">Añadir</button></div>`;
}

/** An ability's uses on the token: add, spend (−), recover (+), remove */
function changeUses(action: string, id?: string) {
  const it = view.item(statusFor);
  if (!it || !canEdit(it)) return;
  const list = [...(it.uses || [])].map(u => ({ ...u }));
  if (action === 'add') {
    const name = statusPanel.querySelector<HTMLInputElement>('[data-use-name]')!.value.trim().slice(0, 40);
    const max = Math.max(1, Math.min(20, Number(statusPanel.querySelector<HTMLInputElement>('[data-use-max]')!.value) || 3));
    if (!name) { statusPanel.querySelector<HTMLInputElement>('[data-use-name]')!.focus(); return; }
    list.push({ id: uid(), name, value: max, max });
  } else {
    const u = list.find(x => x.id === id);
    if (!u) return;
    if (action === 'dec') u.value = Math.max(0, u.value - 1);
    else if (action === 'inc') u.value = Math.min(u.max, u.value + 1);
    else if (action === 'del') list.splice(list.indexOf(u), 1);
  }
  if (list.length) it.uses = list; else delete it.uses;
  view.render();
  commit();
  renderStatusPanel();
}

/** Put a status on the token at that level (the same level again: take it off) */
function setTokenStatus(id: string, level: number | null) {
  const it = view.item(statusFor);
  if (!it || !canEdit(it)) return;
  const had = (it.statuses || []).find(s => s.id === id);
  const rest = (it.statuses || []).filter(s => s.id !== id);
  if (level !== null && !(had && had.level === level)) rest.push({ id, level });
  if (rest.length) it.statuses = rest; else delete it.statuses;
  view.render();
  commit();
  windows.sync(B().items);
  renderStatusPanel();
}

function toggleStatusPanel() {
  const it = hudToken();
  if (!it) return;
  if (!statusPanel.hidden && statusFor === it.id) { statusPanel.hidden = true; return; }
  statusFor = it.id;
  renderStatusPanel();
  statusPanel.hidden = false;
  placeStatusPanel();
}
statusBtn.addEventListener('click', toggleStatusPanel);
statusPanel.addEventListener('keydown', e => {
  e.stopPropagation();
  if (e.key === 'Enter' && (e.target as HTMLElement).matches('[data-use-name], [data-use-max]')) changeUses('add');
});
statusPanel.addEventListener('click', e => {
  const u = (e.target as HTMLElement).closest<HTMLElement>('[data-use]');
  if (u) { changeUses(u.dataset.use!, u.dataset.id); return; }
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-st]');
  if (b) setTokenStatus(b.dataset.st!, +b.dataset.lv!);
  else if ((e.target as HTMLElement).closest('[data-st-clear]')) {
    const it = view.item(statusFor);
    if (it && canEdit(it)) { delete it.statuses; view.render(); commit(); windows.sync(B().items); renderStatusPanel(); }
  }
});

/** A bar input finished: apply what was typed */
function applyBarInput(inp: HTMLInputElement) {
  const it = view.item(hudFor);
  // once per typed change: redrawing the HUD drops this box, and the focus it loses
  // then must not apply its "-1" a second time
  if (!it || !canEdit(it) || inp.dataset.done) return;
  inp.dataset.done = '1';
  const id = inp.dataset.bar as BarId, f = inp.dataset.f as 'value' | 'max';
  const bar = it.bars?.[id];
  const txt = inp.value.trim().replace(/[−–]/g, '-');
  const cur = bar ? bar[f] : 0;
  let n: number | null = null;
  if (/^[+-]\s*\d+$/.test(txt)) n = cur + Number(txt.replace(/\s/g, ''));
  else if (/^=?\s*\d+$/.test(txt)) n = Number(txt.replace(/[=\s]/g, ''));
  else if (txt === '' && f === 'max') n = 0;
  if (n === null) { renderHud(it); return; }
  const before = JSON.stringify(it.bars);
  const bars = it.bars ||= {};
  if (f === 'max') {
    if (n <= 0) delete bars[id];
    else if (!bar) bars[id] = { value: n, max: n };
    else bar.max = n;
  } else if (!bar) { if (n > 0) bars[id] = { value: n, max: n }; }
  else bar.value = Math.max(0, n);
  if (!Object.keys(bars).length) delete it.bars;
  if (JSON.stringify(it.bars) !== before) { view.render(); commit(); }
  renderHud(it);
}

/** The name typed in the HUD */
function applyName(inp: HTMLInputElement) {
  const it = view.item(hudFor);
  if (!inp.isConnected) return;
  const name = inp.value.trim().slice(0, 60);
  if (!it || !canEdit(it) || name === (it.name || '')) return;
  if (name) it.name = name; else delete it.name;
  commit();
  windows.sync(B().items);
  setTimeout(updateHud, 0);
}

hud.addEventListener('keydown', e => {
  e.stopPropagation();
  const inp = e.target as HTMLInputElement;
  if (inp.dataset?.name !== undefined) {
    if (e.key === 'Enter') { e.preventDefault(); applyName(inp); inp.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); inp.value = view.item(hudFor)?.name || ''; inp.blur(); }
    return;
  }
  if (inp.dataset?.angle !== undefined) {   // ⟳ Girar: the degrees typed
    if (e.key === 'Enter') { e.preventDefault(); applyAngle(inp); }
    else if (e.key === 'Escape') { e.preventDefault(); inp.dataset.done = '1'; inp.blur(); const it = view.item(hudFor); if (it) renderHud(it); }
    return;
  }
  if (inp.dataset?.econ) {
    if (e.key === 'Enter') { e.preventDefault(); applyEconInput(inp); }
    else if (e.key === 'Escape') { e.preventDefault(); inp.blur(); }
    return;
  }
  if (inp.dataset?.pbar) {
    if (e.key === 'Enter') { e.preventDefault(); applyProfileBar(inp); }
    else if (e.key === 'Escape') { e.preventDefault(); inp.dataset.done = '1'; inp.blur(); hudFor = ''; updateHud(); }
    return;
  }
  if (!inp.dataset?.bar) return;
  if (e.key === 'Enter') { e.preventDefault(); applyBarInput(inp); hud.querySelector<HTMLInputElement>(`[data-bar="${inp.dataset.bar}"][data-f="${inp.dataset.f}"]`)?.select(); }
  else if (e.key === 'Escape') { e.preventDefault(); inp.blur(); }
});
hud.addEventListener('focusin', e => { const inp = e.target as HTMLInputElement; if (inp.dataset?.bar || inp.dataset?.pbar || inp.dataset?.econ || inp.dataset?.angle !== undefined) setTimeout(() => inp.select(), 0); });
/** ⟳ Girar: the degrees typed, on the selected (that this browser may change) */
function applyAngle(inp: HTMLInputElement) {
  inp.dataset.done = '1';
  const n = Number(inp.value.trim().replace(',', '.').replace('°', ''));
  const it = view.item(hudFor);
  if (Number.isFinite(n) && inp.value.trim()) adjustTokens('angle', n);
  const now = view.item(hudFor) || it;
  if (now) renderHud(now);
}
hud.addEventListener('focusout', e => {
  const inp = e.target as HTMLInputElement;
  if (inp.dataset?.angle !== undefined) { if (inp.isConnected && !inp.dataset.done) applyAngle(inp); return; }
  if (inp.dataset?.name !== undefined) { applyName(inp); return; }
  if (inp.dataset?.pbar) {
    const pr = profileOf(hudFor.slice(7)), v = pr?.bars?.[inp.dataset.pbar as BarId];
    if (inp.isConnected && !inp.dataset.done && inp.value.trim() !== String(v ? v[inp.dataset.f as 'value' | 'max'] : '')) applyProfileBar(inp);
    return;
  }
  if (inp.dataset?.econ) {
    const it = view.item(hudFor), key = inp.dataset.econ as 'actions' | 'reactions';
    if (inp.isConnected && !inp.dataset.done && it && inp.value.trim() !== String(it.economy?.[key] ?? (key === 'actions' ? 3 : 2))) applyEconInput(inp);
    return;
  }
  if (!inp.dataset?.bar || !inp.isConnected || inp.dataset.done) return;
  const it = view.item(hudFor);
  const v = it?.bars?.[inp.dataset.bar as BarId];
  if (inp.value.trim() !== String(v ? v[inp.dataset.f as 'value' | 'max'] : '')) applyBarInput(inp);
});
hud.addEventListener('click', e => {
  const t3 = (e.target as HTMLElement).closest<HTMLElement>('[data-t3]');
  if (t3) {   // size, height, turning
    const [what, d] = t3.dataset.t3!.split(':');
    adjustTokens(what, +d);
    const it = view.item(hudFor);
    if (it) renderHud(it);
    return;
  }
  if ((e.target as HTMLElement).closest('[data-hud="portrait"]')) { vnView.pickPortrait(); return; }
  const prof = (e.target as HTMLElement).closest<HTMLElement>('[data-prof]');
  if (prof && hudFor.startsWith('perfil:')) {   // 📖 Escena: the character kept in the room
    const pid = hudFor.slice(7), pr = profileOf(pid), r = prof.getBoundingClientRect(), at = { x: r.left, y: Math.max(56, r.top - 430) };
    if (!pr) return;
    if (prof.dataset.prof === 'portrait' && !isGM()) vnView.pickPortrait();
    else if (prof.dataset.prof === 'open' && pr.sheet) {
      const h = hud.getBoundingClientRect();
      windows.open(profileItem(pid, pr), { x: Math.max(8, h.left), y: Math.max(56, h.top - 560) });
    } else if (prof.dataset.prof === 'edit' && pr.sheet) void editProfileSheet(pid);
    else if (prof.dataset.prof === 'pick') {
      if (isGM()) sheets.pick(at, { current: pr.sheet, done: sid => void saveProfile(pid, { sheet: sid }), only: s => isPredetermined(s) || s.owner === pid, title: `Ficha de ${pr.name}` });
      else vnView.pickSheet(at);
    }
    return;
  }
  const sb = (e.target as HTMLElement).closest<HTMLElement>('[data-hud="status"]');
  if (sb) { toggleStatusPanel(); return; }
  const pip = (e.target as HTMLElement).closest<HTMLElement>('[data-spend]');
  if (pip && hudFor) {   // 3D panel: spend an action / reaction (or give it back)
    const [kind, i] = pip.dataset.spend!.split(':');
    spendEconomy(hudFor, kind as 'a' | 'r', +i);
    const it = view.item(hudFor);
    if (it) renderHud(it);
    return;
  }
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-hud]');
  const it = view.item(hudFor);
  if (!b || !it) return;
  const r = b.getBoundingClientRect();
  if (b.dataset.hud === 'sheet' && it.sheet) openSheet(it);
  else if (vnView.active && !isGM()) vnView.pickSheet({ x: r.left, y: Math.max(56, r.top - 430) });   // (📖 Escena: their kept character's)
  else chooseSheet([it], { x: r.left, y: v3?.active ? Math.max(56, r.top - 430) : r.bottom + 6 });   // (3D: the panel is at the bottom)
});

// ── ✂ cropping a picture (a map: a piece of it, to build levels and layers) ──
async function cropItem(item: BoardItem) {
  const meta = item.image ? library.get(item.image) : undefined;
  if (!meta) { toast('Esta imagen no está en la biblioteca', true); return; }
  if ((item.rotation || 0) % 360) { toast('Recorta la imagen sin girar (ponla a 0°) y gírala después', true); return; }
  const url = imageUrl(meta), probe = new Image();
  probe.src = url;
  try { await probe.decode(); } catch { toast('No se pudo cargar la imagen', true); return; }
  const natW = probe.naturalWidth, natH = probe.naturalHeight;
  const ans = await cropDialog({ url, natW, natH, item: { x: item.x, y: item.y, w: item.w, h: item.h }, grid: B().grid.size, name: item.name || meta.name });
  if (!ans) return;
  setStatus('Recortando…', 'saving');
  try {
    const type = /\.(jpe?g)$/i.test(meta.file || '') ? 'image/jpeg' : /\.webp$/i.test(meta.file || '') ? 'image/webp' : 'image/png';
    const blob = await cropImage(url, ans, type);
    const name = `${(meta.name || 'Imagen').replace(/ \(recorte( \d+)?\)$/, '')} (recorte)`.slice(0, 80);
    const up = await api.upload(blob, { name, category: meta.category || 'Mapas', width: ans.w, height: ans.h, tags: meta.tags || [] });
    if (!library.get(up.id)) library.list.push(up);
    library.render();
    view.setImages(library.list);
    // the piece stays exactly where it was on the board
    const sx = item.w / natW, sy = item.h / natH;
    const place = { x: item.x + ans.x * sx, y: item.y + ans.y * sy, w: ans.w * sx, h: ans.h * sy };
    if (ans.keep) {
      const piece: BoardItem = { ...structuredClone(item), id: uid(), image: up.id, ...place, z: nextZ(item.layer), name: `${item.name || meta.name} (recorte)`.slice(0, 80), locked: false };
      B().items.push(piece);
      view.render(); view.select([piece.id]);
    } else {
      Object.assign(item, { image: up.id }, place);
      view.render();
    }
    commit();
    setStatus('');
    toast(ans.keep ? '✂ Recorte añadido encima del mapa (puedes moverlo a otra capa o nivel)' : '✂ Recortado');
  } catch (e) { setStatus(''); toast('No se pudo recortar: ' + (e as Error).message, true); }
}

// ── ✎ Editar: a token's character stat block in the Creador ─────────────────
// The website's Creador de personajes opens over the board with the token's stat block; «Guardar en el
// token» saves it: into the same sheet if it is this browser's to change (its uploader's, or the GM's;
// every token with it follows), else as a new sheet of their own, given to this token.
async function editSheet(it: BoardItem) {
  const sid = it.sheet, meta = sid ? sheets.get(sid) : undefined;
  if (!sid || !meta || meta.kind !== 'pj' || !canEdit(it)) return;
  let data: unknown;
  try { data = (await api.sheet(sid)).data; } catch (e) { toast('No se pudo leer la ficha: ' + (e as Error).message, true); return; }
  openCreador(it.name || meta.name, data, async d => {
    const cur = view.item(it.id) || it, nowSid = cur.sheet || sid!, m = sheets.get(nowSid);
    let id = nowSid;
    if (m && m.source === 'upload' && (isGM() || m.owner === me?.pid)) {
      const up = await api.updateSheet(nowSid, d);
      Object.assign(m, up);
    } else {   // not theirs to change: their own copy, on this token
      const up = await api.uploadSheet(d, String((d as { name?: string }).name || meta!.name));
      if (!sheets.get(up.id)) sheets.list.push(up);
      id = up.id;
    }
    sheets.forget(id);
    cur.sheet = id;
    cur.sheetRev = Date.now();   // (open windows of it, here and elsewhere, read it again)
    view.render();
    commit();
    windows.sync(B().items);
    hudFor = ''; updateHud();
    toast(`📜 Ficha de ${cur.name || 'el token'} guardada`);
  });
}

/** 📖 Escena: a player's character's stat block in the Creador. Saved as the player's own (their
 *  upload changed; a ready-made one copied, so it stays as it was for everyone); its Impactos and Chi
 *  follow the new maxima, the damage taken kept. */
async function editProfileSheet(pid: string) {
  const pr = profileOf(pid), sid = pr?.sheet, meta = sid ? sheets.get(sid) : undefined;
  if (!pr || !sid || !meta || meta.kind !== 'pj' || !(isGM() || pid === me?.pid)) return;
  let data: unknown;
  try { data = (await api.sheet(sid)).data; } catch (e) { toast('No se pudo leer la ficha: ' + (e as Error).message, true); return; }
  openCreador(sheets.name(sid), data, async d => {
    const now = profileOf(pid) || pr, nowSid = now.sheet || sid, m = sheets.get(nowSid);
    let id = nowSid;
    if (m && m.source === 'upload' && m.owner === pid) Object.assign(m, await api.updateSheet(nowSid, d));
    else {
      const up = await api.uploadSheet(d, String((d as { name?: string }).name || meta.name), isGM() ? pid : undefined);
      const have = sheets.get(up.id);
      if (have) Object.assign(have, up); else sheets.list.push(up);
      id = up.id;
    }
    sheets.forget(id);
    if (!await saveProfile(isGM() ? pid : null, { sheet: id, bars: now.bars || {} }, true)) throw new Error('no se pudo guardar el personaje');
    windows.refresh({ ...profileItem(pid, { ...now, sheet: id }), sheetRev: profileOf(pid)?.sheetRev });
    toast(`📜 Ficha de ${sheets.name(id)} guardada`);
  }, 'Guardar en el token');
}

/** The website's Creador de personajes over the board, with a stat block; its «Guardar…» calls save */
function openCreador(title: string, data: unknown, save: (d: unknown) => Promise<void>, saveLabel = 'Guardar en el token') {
  const back = document.createElement('div');
  back.className = 'creador-back';
  back.innerHTML = `<div class="creador-box" role="dialog" aria-label="Editar la ficha">
    <div class="creador-bar"><b>✎ ${esc(title)}</b><small class="muted">Creador de personajes · «${esc(saveLabel)}» guarda los cambios</small>
      <span class="grow"></span><button class="x" data-c="close" title="Cerrar (lo no guardado se pierde)">✕</button></div>
    <iframe src="/creador?tablero=1" title="Creador de personajes"></iframe></div>`;
  document.body.appendChild(back);
  const frame = back.querySelector('iframe')!;
  const close = () => { removeEventListener('message', onMsg); back.remove(); };
  back.querySelector('[data-c="close"]')!.addEventListener('click', close);
  const reply = (m: unknown) => frame.contentWindow?.postMessage(m, location.origin);
  async function onMsg(e: MessageEvent) {
    if (e.origin !== location.origin || e.source !== frame.contentWindow || !e.data) return;
    if (e.data.type === 'creador-ready') reply({ type: 'creador-load', data });
    else if (e.data.type === 'creador-save') {
      try {
        await save(e.data.data);
        data = e.data.data;
        reply({ type: 'creador-saved', ok: true });
      } catch (err) { reply({ type: 'creador-saved', ok: false, error: (err as Error).message }); }
    }
  }
  addEventListener('message', onMsg);
}

// ── context menu ────────────────────────────────────────────────────────────
type Entry = [string, string, () => void, string?];
function openMenu(item: BoardItem | null, at: { x: number; y: number }) {
  if (!board) return;
  const menu = $('menu');
  const sel = view.selectedItems();
  const entries: Entry[] = [];
  if (item && sel.length) {
    const locked = sel.every(i => i.locked);
    entries.push(['Al frente', '', () => toFront(true)], ['Al fondo', '', () => toFront(false)], ['-', '', () => {}]);
    if (isGM() && in3D()) entries.push(item.layer === 'gm'
      ? ['👁 Sacar de la capa GM', 'los jugadores lo verán', () => fromGmLayer()]
      : ['👑 Mover a la capa GM', 'solo tú lo verás', () => moveToLayer('gm')], ['-', '', () => {}]);
    else if (isGM()) entries.push(...LAYERS.filter(l => l.id !== item.layer).map(l => [`Mover a capa ${l.name}`, '', () => moveToLayer(l.id)] as Entry), ['-', '', () => {}]);
    if (kindOf(item) === 'text') entries.push(['Editar texto', 'doble clic', () => openTextEditor({ x: item.x, y: item.y }, item)]);
    // 🔗 grouping: any of them (tokens, a carriage, a horse…), to move together
    const mine = sel.filter(i => canEdit(i) && kindOf(i) === 'image');
    if (mine.length >= 2 && !(mine.every(i => i.group) && new Set(mine.map(i => i.group)).size === 1))
      entries.push(['🔗 Agrupar', 'al mover uno, se mueven todos', () => groupItems(mine)]);
    if (mine.some(i => i.group)) {
      const with_ = mine.length === 1 ? groupNames(mine[0]) : [];
      entries.push(['⛓ Desagrupar', with_.length ? `con ${with_.slice(0, 3).join(', ')}${with_.length > 3 ? '…' : ''}` : 'se moverán por separado', () => ungroupItems(mine)],
        ['🔗 Seleccionar el grupo', '', () => { view.select(B().items.filter(i => i.group && mine.some(m => m.group === i.group) && levelOf(B(), i) === view.level).map(i => i.id)); updateHud(); }]);
    }
    if (mine.length >= 2 || mine.some(i => i.group)) entries.push(['-', '', () => {}]);
    const tokens = sel.filter(i => isToken(i) && canEdit(i));
    if (tokens.length) {
      entries.push(['§Ficha y barras', '', () => {}]);
      if (tokens.length === 1 && tokens[0].sheet) entries.push([`📜 Abrir ficha`, 'doble clic', () => openSheet(tokens[0])]);
      entries.push([tokens.some(i => i.sheet) ? 'Cambiar ficha…' : 'Elegir ficha…', tokens.length > 1 ? `${tokens.length} tokens` : '', () => chooseSheet(tokens, at)]);
      if (tokens.some(i => i.sheet)) entries.push(['Barras desde la ficha', 'llenas', () => resetBars(tokens)]);
      if (isGM()) entries.push(['💡 Luz y visión…', 'iluminación', () => openLightVision(tokens, at)]);
      entries.push(['🧊 Modelo 3D…', tokens.some(i => i.model) ? (modelById(tokens[0].model)?.name || 'figura') : 'su figura en 3D', () => chooseModel(tokens, at)]);
      if (isGM() && levelsOf(B()).length > 1)
        entries.push(...levelsOf(B()).filter(l => l.id !== view.level).map(l => [`⇅ Llevar a «${l.name}»`, 'nivel', () => toLevel(tokens, l.id)] as Entry));
      if (isGM()) {
        const shown = tokens.every(i => i.barsShown);
        entries.push([`${shown ? '☑' : '☐'} Barras visibles para todos`, 'si no, solo quien lo controla', () => {
          tokens.forEach(i => { if (shown) delete i.barsShown; else i.barsShown = true; });
          view.render(); commit();
        }]);
      }
      entries.push(['-', '', () => {}]);
    }
    if (kindOf(item) === 'image') {
      if (sel.length === 1 && canEdit(item)) entries.push(['✂ Recortar…', item.layer === 'map' ? 'un trozo del mapa' : 'la imagen', () => cropItem(item)]);
      if (sel.length === 1 && pictureOf(item)) entries.push(['⬇ Descargar imagen', 'guardarla', () => downloadPicture(item)]);
      if (item.layer === 'map' && isGM()) entries.push(['Ajustar la página a este mapa', '', () => fitPageToMap(item, false)],
        ['Ajustar cuadrícula y página al mapa…', 'casillas', () => fitPageToMap(item, true)]);
      if (isGM()) {
        const roof = sel.every(i => i.roof);
        entries.push([`${roof ? '☑' : '☐'} Tejado`, 'se abre al entrar', () => {
          sel.filter(i => kindOf(i) === 'image').forEach(i => { if (roof) delete i.roof; else i.roof = true; });
          view.render(); commit();
        }]);
      }
      else entries.push(...[1, 2, 3, 4].map(n => [`Tamaño ${n}×${n}`, 'casillas', () => setCells(n)] as Entry));
    }
    // who controls it: the GM, and the players who control it, can share it
    const players = Object.entries(presence?.players || {});
    if (players.length && item.layer !== 'map') {
      entries.push(['-', '', () => {}], ['§Control de los jugadores', '', () => {}]);
      for (const [pid, p] of players) {
        const has = sel.every(i => (i.controllers || []).includes(pid));
        entries.push([`${has ? '☑' : '☐'} ${p.name}${pid === me?.pid ? ' (tú)' : ''}`, has ? 'lo controla' : '', () => toggleControl(pid, !has), p.color]);
      }
    }
    entries.push(['-', '', () => {}],
      [locked ? 'Desbloquear' : 'Bloquear', 'no se mueve', () => { sel.forEach(i => (i.locked = !locked)); view.render(); commit(); }],
      ['Duplicar', 'Ctrl+D', () => pasteItems(undefined, sel)],
      ['Copiar', 'Ctrl+C', () => { copySelection(); copyPicture(sel); }],
      ['Eliminar', 'Supr', deleteSelected]);
  } else {
    const w = view.clientToWorld(at.x, at.y);
    entries.push(['Pegar aquí', 'Ctrl+V', () => pasteItems(w)], ['Ver toda la página', '', () => view.fit()]);
    if (isGM()) {
      const door = doorAt(w), portal = portalAt(B(), view.level, w);
      entries.push(['-', '', () => {}], ['§Escena', '', () => {}]);
      if (door) entries.push([door.open ? '🚪 Cerrar la puerta' : '🚪 Abrir la puerta', '', () => toggleDoor(door.id)]);
      if (portal) entries.push(['🚪 Portal: opciones…', portal.name, () => editPortal($('portal-panel'), portal, at, portalHost)],
        ['🗑 Eliminar el portal', '', () => { B().portals = (B().portals || []).filter(x => x.id !== portal.id); view.render(); commit(); }]);
      else entries.push(['🚪 Portal aquí…', 'escaleras, puertas', () => {
        const p = newPortal(B(), view.level, w);
        B().portals = [...(B().portals || []), p];
        view.render(); commit();
        editPortal($('portal-panel'), p, at, portalHost);
      }]);
      entries.push(['📍 Punto de llegada aquí', 'quien venga de otra escena', () => {
        const g = B().grid.size;
        B().arrival = { x: Math.floor(w.x / g) * g + g / 2, y: Math.floor(w.y / g) * g + g / 2, level: view.level };
        view.render(); commit(); toast('Punto de llegada: aquí aparecerán los tokens que lleguen de otra escena');
      }]);
    }
  }
  const title = item ? (sel.length > 1 ? `${sel.length} seleccionados` : item.name || (kindOf(item) === 'text' ? 'Texto' : kindOf(item) === 'path' ? 'Dibujo' : 'Imagen')) : 'Tablero';
  menu.innerHTML = `<div class="title">${esc(title)}</div>` + entries.map(([label, hint, , color], i) =>
    label === '-' ? '<hr>' : label.startsWith('§') ? `<div class="title">${esc(label.slice(1))}</div>`
      : `<button data-i="${i}" class="${color ? 'check' : ''}">${color ? `<span><span class="dot" style="background:${esc(color)}"></span> ` : ''}${esc(label)}${color ? '</span>' : ''}<small>${esc(hint)}</small></button>`).join('');
  menu.querySelectorAll<HTMLElement>('[data-i]').forEach(b => b.addEventListener('click', () => { menu.hidden = true; entries[+b.dataset.i!][2](); }));
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(at.x, innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(at.y, innerHeight - r.height - 8))}px`;   // (taller than the window: it scrolls)
}
document.addEventListener('pointerdown', e => {
  const t = e.target as HTMLElement | null;
  if (!t?.closest?.('#menu')) $('menu').hidden = true;
  if (!t?.closest?.('#room-panel, #invite-btn')) $('room-panel').hidden = true;
  if (!t?.closest?.('#players-panel, #presence')) $('players-panel').hidden = true;
  if (!t?.closest?.('#share-panel, #share-btn')) $('share-panel').hidden = true;
  if (!t?.closest?.('#status-panel, #status-btn, #hud')) statusPanel.hidden = true;
  if (!t?.closest?.('#lv-panel, #menu')) $('lv-panel').hidden = true;
  if (!t?.closest?.('#portal-panel, #menu')) $('portal-panel').hidden = true;
  if (!t?.closest?.('#scenes-panel, #scenes-btn') && scenesPanel.open) $('scenes-panel').hidden = true;
});

// ── ruler: lines, radii and cones in squares ────────────────────────────────
// Only on this screen unless "Visible para todos": then everyone in the room sees it
// live (the server relays it; it is never saved). Gone with the next measurement,
// another tool or Esc.
let myRuler: RulerShape | null = null;
let rulerSent = 0, rulerQueued = false;
const rulerPublic = () => $<HTMLInputElement>('ruler-public').checked;
const myColor = () => me?.color || '#fff200';

function showMyRuler(shape: RulerShape | null, done: boolean) {
  const had = !!myRuler;
  myRuler = shape;
  view.setRuler('me', shape, myColor());
  v3?.setRuler('me', shape, myColor());
  if (rulerPublic() && (shape || had)) sendRuler(done);
}

/** To the others (at most ~15 times a second while dragging; the last one always goes) */
function sendRuler(force = false) {
  if (!live?.me || !board) return;
  const now = Date.now();
  if (!force && now - rulerSent < 66) {
    if (!rulerQueued) { rulerQueued = true; setTimeout(() => { rulerQueued = false; sendRuler(true); }, 70); }
    return;
  }
  rulerSent = now;
  api.ruler(live.boardId, { cid: live.me.cid, shape: myRuler }).catch(() => { /* next move sends it again */ });
}

function renderRulerOptions() {
  $('ruler-modes').innerHTML = RULER_MODES.map(m => `<button class="chip ${m.id === prefs.ruler ? 'on' : ''}" data-mode="${m.id}" title="${esc(m.hint)}">${m.icon} ${m.name}</button>`).join('');
  $('ruler-hint').textContent = RULER_MODES.find(m => m.id === prefs.ruler)!.hint;
  view.rulerMode = prefs.ruler;
}
$('ruler-modes').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-mode]');
  if (!b) return;
  prefs.ruler = b.dataset.mode as RulerMode;
  savePrefs();
  renderRulerOptions();
  if (myRuler) showMyRuler({ ...myRuler, mode: prefs.ruler }, true);   // the same drag, measured the new way
});
$('ruler-public').addEventListener('change', () => {
  // shown to everyone: send it now; hidden again: take it off their screens
  if (rulerPublic()) { if (myRuler) sendRuler(true); }
  else if (live?.me && board) api.ruler(live.boardId, { cid: live.me.cid, shape: null }).catch(() => {});
});
renderRulerOptions();

// ── niebla y luz (GM) ───────────────────────────────────────────────────────
// Hidden areas (rectangles that hide or reveal), and the lighting: ambient darkness,
// walls that block light and sight, light sources (placed here, or carried by tokens:
// right-click → Luz y visión) and the tokens' fields of view. lighting.ts draws it.
type FogMode = 'hide' | 'reveal' | 'wall' | 'light';
const FOG_MODES: Record<string, { id: FogMode; name: string; hint: string }[]> = {
  areas: [{ id: 'hide', name: '▭ Ocultar', hint: 'Arrastra un rectángulo para ocultarlo a los jugadores · clic en una zona: sus opciones' },
    { id: 'reveal', name: '▭ Revelar', hint: 'Arrastra un rectángulo para mostrarlo (sobre «Ocultar todo») · clic en una zona: sus opciones' }],
  light: [{ id: 'wall', name: '▮ Paredes', hint: 'Clic en cada esquina; doble clic, Enter o clic derecho la termina. Clic en una pared: sus opciones. Alt: sin ajustar' },
    { id: 'light', name: '💡 Luz', hint: 'Clic para poner una fuente de luz · clic en una luz: sus opciones (arrástrala para moverla)' }],
};
/** What is selected in the fog tool (its options in the panel) */
let fogSel: { kind: 'light' | 'wall' | 'area'; id: string } | null = null;
let fogMode: FogMode = 'hide';
let fogPreview = false;
let fogDrag: { start: Pt; now: Pt } | null = null;
let wallDraft: number[] | null = null;
let wallHover: Pt | null = null;
let lastWallClick = 0;
let lightDrag = false;
let fogDown: Pt | null = null;   // where a click started (a click without moving selects)
let fogHoverArea = '';           // the hidden / revealed area under the pointer (its outline shows)

/** The board's fog settings, created on first use (changes go to everyone as a board setting) */
function fogEdit() {
  const b = B();
  b.fog = { ...DEFAULT_FOG, ...(b.fog || {}) };
  b.fog.areas = [...b.fog.areas]; b.fog.lights = [...b.fog.lights]; b.fog.walls = [...b.fog.walls];
  return b.fog;
}
function fogChanged(now = true) {
  view.refreshFog();
  view.drawFogMarks();
  clearTimeout(gridCommit);
  if (now) commit(); else gridCommit = window.setTimeout(commit, 400);   // sliders: one undo step
}

// what this screen shows: the GM everything (or as the players), a player what their tokens see
view.fogView = () => {
  const b = view.levelBoard(), items = b.items.filter(i => i.layer !== 'gm' && view.here(i));
  const lights = lightsOf(b, items);
  if (!PLAYER && !fogPreview) return { mode: 'gm', viewers: [], lights };
  const mine = PLAYER ? items.filter(i => i.layer === 'tokens' && me?.pid && (i.controllers || []).includes(me.pid)) : items.filter(i => i.layer === 'tokens');
  return { mode: PLAYER ? 'player' : 'preview', viewers: viewersOf(b, mine), lights };
};

// the GM's marks while the tool is open: walls, lights, hidden areas, what is being drawn
view.fogMarks = (g, z) => {
  if (PLAYER || view.tool !== 'fog' || !board) return;
  const all = fogOf(B()), cell = B().grid.size, here = (x: { level?: string }) => view.here(x);
  const f = { ...all, areas: all.areas.filter(here), walls: all.walls.filter(here), lights: all.lights.filter(here) };
  const sel = (kind: string, id: string) => fogSel?.kind === kind && fogSel.id === id;
  // areas: no outline once made (the fog shows them), only the one selected or under the pointer
  for (const a of f.areas.filter(x => sel('area', x.id) || x.id === fogHoverArea)) g.rect(a.x, a.y, a.w, a.h).stroke({ width: (sel('area', a.id) ? 3 : 1.5) / z, color: sel('area', a.id) ? 0xffffff : a.op === 'hide' ? 0xe05050 : 0x50c050, alpha: 0.9 });
  for (const w of f.walls) {
    g.moveTo(w.pts[0], w.pts[1]);
    for (let i = 2; i < w.pts.length; i += 2) g.lineTo(w.pts[i], w.pts[i + 1]);
    g.stroke({ width: (sel('wall', w.id) ? 6 : 4) / z, color: sel('wall', w.id) ? 0xffffff : w.door ? (w.open ? 0x50c050 : 0xb07030) : 0xff9f1c, cap: 'round', join: 'round', alpha: w.door && w.open ? 0.6 : 1 });
  }
  for (const l of f.lights) {
    g.circle(l.x, l.y, Math.max(l.bright, l.dim) * cell).stroke({ width: 1 / z, color: 0xfff200, alpha: 0.4 });
    if (l.bright) g.circle(l.x, l.y, l.bright * cell).stroke({ width: 1.5 / z, color: 0xfff200, alpha: 0.7 });
    g.circle(l.x, l.y, 9 / z).fill({ color: sel('light', l.id) ? 0xffffff : 0xfff200 }).stroke({ width: 2 / z, color: 0x000000 });
  }
  if (wallDraft) {
    const pts = wallHover ? [...wallDraft, wallHover.x, wallHover.y] : wallDraft;
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.stroke({ width: 3 / z, color: 0xff9f1c, alpha: 0.7 });
    for (let i = 0; i < wallDraft.length; i += 2) g.circle(wallDraft[i], wallDraft[i + 1], 4 / z).fill({ color: 0xff9f1c });
  }
  if (fogDrag) {
    const r = rectOf(fogDrag.start, fogDrag.now);
    g.rect(r.x, r.y, r.w, r.h).fill({ color: fogMode === 'hide' ? 0x000000 : 0x50c050, alpha: 0.35 }).stroke({ width: 2 / z, color: fogMode === 'hide' ? 0xe05050 : 0x50c050 });
  }
};

const rectOf = (a: Pt, b: Pt) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) });
/** Grid corner (areas, walls) or cell middle (lights); Alt: free */
function fogSnap(p: Pt, free: boolean, middle = false): Pt {
  const g = B().grid.size;
  if (free) return p;
  if (middle) return { x: Math.floor(p.x / g) * g + g / 2, y: Math.floor(p.y / g) * g + g / 2 };
  return { x: Math.round(p.x / g) * g, y: Math.round(p.y / g) * g };
}

/** The light, wall or hidden area under a point (in that order); for walls, how close to a corner */
function fogHit(p: Pt): { kind: 'light' | 'wall' | 'area'; id: string; corner?: boolean } | null {
  const all = fogOf(B()), cell = B().grid.size, tol = 10 / view.zoom, here = (x: { level?: string }) => view.here(x);
  const f = { ...all, areas: all.areas.filter(here), walls: all.walls.filter(here), lights: all.lights.filter(here) };
  const l = [...f.lights].reverse().find(x => Math.hypot(x.x - p.x, x.y - p.y) < cell * 0.6);
  if (l) return { kind: 'light', id: l.id };
  for (const w of [...f.walls].reverse()) {
    for (let i = 0; i + 3 < w.pts.length; i += 2) {
      const [x1, y1, x2, y2] = w.pts.slice(i, i + 4), dx = x2 - x1, dy = y2 - y1;
      const t = Math.max(0, Math.min(1, ((p.x - x1) * dx + (p.y - y1) * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(x1 + dx * t - p.x, y1 + dy * t - p.y) < tol) {
        const corner = [0, w.pts.length - 2].some(k => Math.hypot(w.pts[k] - p.x, w.pts[k + 1] - p.y) < cell * 0.3);
        return { kind: 'wall', id: w.id, corner };
      }
    }
  }
  const a = [...f.areas].reverse().find(x => p.x >= x.x && p.x <= x.x + x.w && p.y >= x.y && p.y <= x.y + x.h);
  return a ? { kind: 'area', id: a.id } : null;
}

function selectFog(hit: { kind: 'light' | 'wall' | 'area'; id: string } | null) {
  fogSel = hit ? { kind: hit.kind, id: hit.id } : null;
  renderFogSel();
  view.drawFogMarks();
}

function fogPointer(kind: 'down' | 'move' | 'up' | 'hover', p: Pt, free: boolean) {
  if (!board || PLAYER) return;
  if (kind === 'down') fogDown = p;
  const clicked = kind === 'up' && !!fogDown && Math.hypot(p.x - fogDown.x, p.y - fogDown.y) < 6 / view.zoom;
  if (fogMode === 'hide' || fogMode === 'reveal') {
    if (kind === 'hover' || kind === 'up') {
      const hit = fogDrag ? null : fogHit(p), id = hit?.kind === 'area' ? hit.id : '';
      if (id !== fogHoverArea) { fogHoverArea = id; view.drawFogMarks(); }
    }
    if (kind === 'down') fogDrag = { start: fogSnap(p, free), now: fogSnap(p, free) };
    else if (kind === 'move' && fogDrag) fogDrag.now = fogSnap(p, free);
    else if (kind === 'up' && fogDrag) {
      const r = rectOf(fogDrag.start, fogDrag.now);
      fogDrag = null;
      if (clicked || r.w <= 4 || r.h <= 4) selectFog(fogHit(p));   // a click: what is there, and its options
      else { fogEdit().areas.push({ id: uid(), op: fogMode, ...r, level: view.level }); fogChanged(); }
    }
    view.drawFogMarks();
  } else if (fogMode === 'wall') {
    const q = fogSnap(p, free);
    if (kind === 'hover' || kind === 'move') { wallHover = q; view.drawFogMarks(); return; }
    if (kind !== 'down') return;
    if (!wallDraft) {
      // on a wall (not at its corner, where a new one can start): select it; on a light: select it
      const hit = fogHit(p);
      if (hit && (hit.kind === 'light' || (hit.kind === 'wall' && !hit.corner))) { selectFog(hit); return; }
      if (fogSel) selectFog(null);
    }
    const now = Date.now(), n = wallDraft?.length || 0;
    // double click (on the last corner, or quickly right next to it): done
    const last = wallDraft ? { x: wallDraft[n - 2], y: wallDraft[n - 1] } : null;
    const same = !!last && last.x === q.x && last.y === q.y;
    const quick = !!last && now - lastWallClick < 300 && Math.hypot(p.x - last.x, p.y - last.y) < B().grid.size * 0.5;
    if (wallDraft && (same || quick)) { lastWallClick = 0; finishWall(); return; }
    lastWallClick = now;
    if (!wallDraft) wallDraft = [q.x, q.y]; else wallDraft.push(q.x, q.y);
    view.drawFogMarks();
  } else if (fogMode === 'light') {
    if (kind === 'down') {
      const hit = fogHit(p);
      if (hit) { selectFog(hit); lightDrag = hit.kind === 'light'; return; }
      const c = fogSnap(p, free, true), l = { id: uid(), x: c.x, y: c.y, bright: 4, dim: 8, level: view.level };
      fogEdit().lights.push(l);
      selectFog({ kind: 'light', id: l.id });
      fogChanged();
    } else if (kind === 'move' && lightDrag && fogSel?.kind === 'light') {
      const l = fogEdit().lights.find(x => x.id === fogSel!.id);
      if (l) { const c = fogSnap(p, free, true); l.x = c.x; l.y = c.y; view.refreshFog(); view.drawFogMarks(); }
    } else if (kind === 'up' && lightDrag) { lightDrag = false; if (!clicked) fogChanged(); }
    view.drawFogMarks();
  }
}

/** Delete what is selected (🗑 or Supr) */
function deleteFogSel() {
  if (!fogSel || !board) return;
  const f = fogEdit(), id = fogSel.id;
  if (fogSel.kind === 'light') f.lights = f.lights.filter(x => x.id !== id);
  else if (fogSel.kind === 'wall') f.walls = f.walls.filter(x => x.id !== id);
  else f.areas = f.areas.filter(x => x.id !== id);
  fogSel = null;
  renderFogSel();
  fogChanged();
}

function finishWall() {
  if (wallDraft && wallDraft.length >= 4) { fogEdit().walls.push({ id: uid(), pts: wallDraft, level: view.level }); wallDraft = null; fogChanged(); }
  wallDraft = null;
  wallHover = null;
  if (board) view.drawFogMarks();
}

function renderFogPanel() {
  if (!board) return;
  const f = fogOf(B());
  for (const [group, modes] of Object.entries(FOG_MODES)) {
    $('fog-opts').querySelector(`[data-group="${group}"]`)!.innerHTML = modes.map(m =>
      `<button class="chip ${m.id === fogMode ? 'on' : ''}" data-fog-mode="${m.id}" title="${esc(m.hint)}">${m.name}</button>`).join('');
  }
  $('fog-hint').textContent = Object.values(FOG_MODES).flat().find(m => m.id === fogMode)!.hint;
  $<HTMLInputElement>('fog-density').value = String(f.density);
  $('fog-density-val').textContent = `${Math.round(f.density * 100)}%`;
  $<HTMLInputElement>('fog-on').checked = f.on;
  $('fog-light-opts').hidden = !f.on;
  $<HTMLInputElement>('fog-dark').value = String(f.darkness);
  $('fog-dark-val').textContent = `${Math.round(f.darkness * 100)}%`;
  $('fog-presets').innerHTML = ([[0, 'Día'], [0.5, 'Penumbra'], [0.85, 'Noche'], [1, 'Oscuridad total']] as [number, string][])
    .map(([v, n]) => `<button class="chip ${Math.abs(f.darkness - v) < 0.01 ? 'on' : ''}" data-dark="${v}">${n}</button>`).join('');
  $<HTMLInputElement>('fog-preview').checked = fogPreview;
  renderFogSel();
}

/** The selected light, wall or area: its options and 🗑 */
function renderFogSel() {
  const box = $('fog-sel'), f = board ? fogOf(B()) : null;
  const l = f && fogSel?.kind === 'light' ? f.lights.find(x => x.id === fogSel!.id) : undefined;
  const w = f && fogSel?.kind === 'wall' ? f.walls.find(x => x.id === fogSel!.id) : undefined;
  const a = f && fogSel?.kind === 'area' ? f.areas.find(x => x.id === fogSel!.id) : undefined;
  if (!l && !w && !a) { fogSel = null; box.innerHTML = ''; return; }
  const del = `<button class="btn small danger" data-fog-del title="Eliminar (Supr)">🗑 Eliminar</button>`;
  box.innerHTML = l ? `<div class="fog-sec">💡 Fuente de luz</div>
      <div class="row2"><label>Luz brillante (casillas)<input class="inp" type="number" min="0" max="60" data-light="bright" value="${l.bright}"></label>
        <label>Hasta luz tenue<input class="inp" type="number" min="0" max="60" data-light="dim" value="${l.dim}"></label></div>${del}`
    : w ? `<div class="fog-sec">▮ ${w.door ? 'Puerta' : 'Pared'}</div><small class="muted">${w.pts.length / 2 - 1} ${w.pts.length / 2 - 1 === 1 ? 'tramo' : 'tramos'}: ${w.door && w.open ? 'abierta, deja pasar la luz y la vista' : 'bloquea la luz y la vista'}</small>
      <label class="check"><input type="checkbox" data-wall="door" ${w.door ? 'checked' : ''}> Es una puerta</label>
      ${w.door ? `<button class="btn small" data-wall="toggle">${w.open ? '🚪 Cerrar' : '🚪 Abrir'} la puerta</button>` : ''}${del}`
    : `<div class="fog-sec">▭ Zona</div>
      <div class="fog-modes"><button class="chip ${a!.op === 'hide' ? 'on' : ''}" data-area-op="hide">Oculta</button>
        <button class="chip ${a!.op === 'reveal' ? 'on' : ''}" data-area-op="reveal">Revelada</button></div>${del}`;
}

$('fog-opts').addEventListener('click', e => {
  const t = e.target as HTMLElement;
  const m = t.closest<HTMLElement>('[data-fog-mode]');
  if (m) { finishWall(); fogMode = m.dataset.fogMode as FogMode; renderFogPanel(); view.drawFogMarks(); return; }
  const d = t.closest<HTMLElement>('[data-dark]');
  if (d && board) { fogEdit().darkness = +d.dataset.dark!; renderFogPanel(); fogChanged(); }
  if (t.closest('[data-fog-del]')) deleteFogSel();
  if (t.closest('[data-wall="toggle"]') && fogSel?.kind === 'wall') toggleDoor(fogSel.id);
  const op = t.closest<HTMLElement>('[data-area-op]');
  if (op && fogSel?.kind === 'area') {
    const a = fogEdit().areas.find(x => x.id === fogSel!.id);
    if (a) { a.op = op.dataset.areaOp as 'hide' | 'reveal'; renderFogSel(); fogChanged(); }
  }
});
$('fog-opts').addEventListener('input', e => {
  const t = e.target as HTMLInputElement;
  if (!board) return;
  if (t.id === 'fog-density') { fogEdit().density = +t.value; $('fog-density-val').textContent = `${Math.round(+t.value * 100)}%`; fogChanged(false); }
  else if (t.id === 'fog-dark') { fogEdit().darkness = +t.value; $('fog-dark-val').textContent = `${Math.round(+t.value * 100)}%`; fogChanged(false); }
  else if (t.dataset.light) {
    const l = fogSel?.kind === 'light' ? fogEdit().lights.find(x => x.id === fogSel!.id) : undefined;
    if (l) { l[t.dataset.light as 'bright' | 'dim'] = Math.max(0, Math.min(60, Number(t.value) || 0)); fogChanged(false); }
  }
});
$('fog-opts').addEventListener('keydown', e => e.stopPropagation());
$('fog-opts').addEventListener('change', e => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.wall !== 'door' || fogSel?.kind !== 'wall') return;
  const w = fogEdit().walls.find(x => x.id === fogSel!.id);
  if (!w) return;
  const i = fogEdit().walls.indexOf(w);
  B().fog!.walls[i] = t.checked ? { ...w, door: true, open: false } : (({ door: _d, open: _o, ...rest }) => rest)(w);
  renderFogSel();
  fogChanged();
});

/** Open or close a door (a wall marked as door): open, light and sight go through */
function toggleDoor(id: string) {
  const f = fogEdit(), i = f.walls.findIndex(x => x.id === id);
  if (i < 0) return;
  f.walls[i] = { ...f.walls[i], open: !f.walls[i].open };
  renderFogSel();
  fogChanged();
}

/** The door near a point on this level */
function doorAt(p: Pt) {
  const tol = 14 / view.zoom;
  return fogOf(B()).walls.find(w => w.door && view.here(w) && w.pts.length >= 4 && (() => {
    for (let i = 0; i + 3 < w.pts.length; i += 2) {
      const [x1, y1, x2, y2] = w.pts.slice(i, i + 4), dx = x2 - x1, dy = y2 - y1;
      const t = Math.max(0, Math.min(1, ((p.x - x1) * dx + (p.y - y1) * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(x1 + dx * t - p.x, y1 + dy * t - p.y) < tol) return true;
    }
    return false;
  })());
}
$('fog-on').addEventListener('change', e => { fogEdit().on = (e.target as HTMLInputElement).checked; renderFogPanel(); fogChanged(); });
$('fog-preview').addEventListener('change', e => { fogPreview = (e.target as HTMLInputElement).checked; view.refreshFog(); });
// (the areas of this level go; "hidden" is for the whole scene)
$('fog-hide-all').addEventListener('click', () => { const f = fogEdit(); f.base = 'hidden'; f.areas = f.areas.filter(a => !view.here(a)); fogChanged(); });
$('fog-show-all').addEventListener('click', () => { const f = fogEdit(); f.base = 'visible'; f.areas = f.areas.filter(a => !view.here(a)); fogChanged(); });

/** A token's light and field of view (GM): right-click → Luz y visión */
function openLightVision(items: BoardItem[], at: Pt) {
  const panel = $('lv-panel'), it = items[0];
  const light = it.light || { bright: 0, dim: 0 }, vis = it.vision;
  panel.innerHTML = `<h3>Luz y visión ${items.length > 1 ? `(${items.length} tokens)` : `de ${esc(it.name || 'este token')}`}</h3>
    <div class="fog-sec">Luz que da</div>
    <div class="row2"><label>Brillante (casillas)<input class="inp" type="number" min="0" max="60" data-lv="bright" value="${light.bright || 0}"></label>
      <label>Hasta tenue<input class="inp" type="number" min="0" max="60" data-lv="dim" value="${light.dim || 0}"></label></div>
    <div class="fog-sec">Visión de sus jugadores</div>
    <label class="check"><input type="checkbox" data-lv="has" ${vis ? 'checked' : ''}> Ve solo lo que tiene a la vista (paredes)</label>
    <div class="row2"><label>Alcance (0 = sin límite)<input class="inp" type="number" min="0" max="200" data-lv="range" value="${vis?.range || 0}"></label>
      <label>Ve en la oscuridad<input class="inp" type="number" min="0" max="60" data-lv="dark" value="${vis?.dark || 0}"></label></div>
    <small class="muted">Casillas. La luz y la visión se notan con la iluminación dinámica activada (🌫).</small>
    <button class="btn small" data-lv-close>Listo</button>`;
  panel.hidden = false;
  const r = panel.getBoundingClientRect();
  panel.style.left = `${Math.min(at.x, innerWidth - r.width - 8)}px`;
  panel.style.top = `${Math.min(at.y, innerHeight - r.height - 8)}px`;
  const apply = () => {
    const num = (k: string) => Math.max(0, Number(panel.querySelector<HTMLInputElement>(`[data-lv="${k}"]`)!.value) || 0);
    const has = panel.querySelector<HTMLInputElement>('[data-lv="has"]')!.checked;
    for (const t of items) {
      const bright = num('bright'), dim = num('dim');
      if (bright || dim) t.light = { bright, dim }; else delete t.light;
      if (has) t.vision = { range: num('range'), dark: num('dark') }; else delete t.vision;
    }
    view.render();
    commit();
  };
  panel.querySelectorAll('input').forEach(i => i.addEventListener('change', apply));
  panel.addEventListener('keydown', e => e.stopPropagation());
  panel.querySelector('[data-lv-close]')!.addEventListener('click', () => { panel.hidden = true; });
}

// ── levels: which one this screen shows ─────────────────────────────────────
/** The GM: the level chosen. A player: the level of their selected token, else of one of theirs */
function followLevel() {
  if (!board) return;
  const b = B(), levels = levelsOf(b);
  if (!levels.some(l => l.id === view.level)) view.setLevel(levels[0].id);
  if (PLAYER && me?.pid) {
    const mine = b.items.filter(i => i.layer === 'tokens' && (i.controllers || []).includes(me!.pid!));
    const lead = view.selectedItems().find(i => mine.includes(i)) || mine.find(i => view.here(i)) || mine[0];
    if (lead && !view.here(lead)) view.setLevel(levelOf(b, lead));
  }
  levelBar.render();
}

function setLevel(id: string) {
  closeTextEditor(true);
  finishWall();
  fogSel = null;
  view.setLevel(id);
  v3?.levelChanged();
  fillGridPanel();
  if (view.tool === 'fog') renderFogPanel();
  levelBar.render();
}

let roofsShown = true;
const levelBar = new LevelBar($('level-bar'), {
  board: () => board,
  level: () => view.level,
  setLevel,
  gm: !PLAYER,
  changed() { view.render(); commit(); followLevel(); },
  roofs: { get shown() { return roofsShown; }, toggle() { roofsShown = !roofsShown; view.roofAlpha = roofsShown ? 0.8 : 0.12; view.applyRoofs(); } },
  importMap,
  slabs: () => void slabDialog(),
  scene: {   // (📖 Escena beside the levels: the GM's view, and where the room is)
    gmIn: () => vnView.active,
    roomIn: () => !!vnScene.on,
    party: () => Object.keys(presence?.players || {}).length > 0,
    view(on) { if (!board || !isGM()) return; gmPeek = on !== !!vnScene.on; syncVN(); },
    bring() {   // the players go where the GM is looking
      if (!board || !isGM()) return;
      const on = vnView.active;
      gmPeek = false;
      if (on !== !!vnScene.on) setScene({ ...vnScene, on }); else syncVN();
    },
  },
});

// ── 🧱 Losas ───────────────────────────────────────────────────────────────
// A level's pieces (all, or some of its 3D layers, or only those selected) saved apart, to be placed
// again in other scenes: a side of the mountain, a camp, a ruin… Placed on a new level, or on this one
// (where they were, or in the middle of the view); placed pieces remember their slab (gen "losa:…"), so
// the ones of a slab can be selected or taken away together (a moment that comes and goes).
type SlabLayer = 'tile' | 'prop' | 'structure' | 'map' | 'figure' | 'gm';
const SLAB_LAYERS: { id: SlabLayer; name: string; on: boolean }[] = [
  { id: 'tile', name: '🟫 Losetas', on: true }, { id: 'prop', name: '🪑 Objetos', on: true }, { id: 'structure', name: '🏛 Estructuras', on: true },
  { id: 'map', name: '🖼 Mapa 2D (imágenes, dibujos)', on: true }, { id: 'figure', name: '🧍 Figuras', on: false }, { id: 'gm', name: '👑 Capa GM', on: true },
];
function slabLayerOf(it: BoardItem): SlabLayer {
  if (it.layer === 'gm') return 'gm';
  if (it.layer !== 'map') return 'figure';
  const k = it.model ? modelById(it.model)?.kind : undefined;
  return k === 'tile' || k === 'prop' ? k : it.model ? 'structure' : 'map';
}
/** the players' figures (their characters) are never copied */
const playersOwn = (it: BoardItem) => slabLayerOf(it) === 'figure' && (!!it.owner || !!it.mainOf?.length);
/** (what a copy doesn't take: who it is, where, its turn's state, the players') */
const SLAB_DROP = ['id', 'level', 'z', 'owner', 'controllers', 'mainOf', 'used', 'gen'] as const;
let slabList: SlabMeta[] = [];

async function slabDialog() {
  if (!board || !isGM()) return;
  if (!modelMetas.length) await refreshModels();
  const b = B(), lvl = view.level, here = b.items.filter(i => levelOf(b, i) === lvl);
  const sel = view.selectedItems().filter(i => levelOf(b, i) === lvl);
  const count = (l: SlabLayer, from = here) => from.filter(i => slabLayerOf(i) === l && !playersOwn(i)).length;
  const back = document.createElement('div');
  back.className = 'gen-back';
  back.innerHTML = `<div class="gen-box slab-box" role="dialog" aria-label="Losas">
    <div class="gen-head"><b>🧱 Losas</b><button class="x" data-s="close" title="Cerrar">✕</button></div>
    <div class="gen-sec">Guardar «${esc(levelName(b, lvl))}» como losa</div>
    <div class="slab-save">
      <label class="slab-name">Nombre <input class="inp" data-s="name" value="${esc(levelName(b, lvl))}"></label>
      <div class="slab-layers">${SLAB_LAYERS.map(l => `<label class="${count(l.id) ? '' : 'muted'}"><input type="checkbox" data-layer="${l.id}" ${l.on && count(l.id) ? 'checked' : ''} ${count(l.id) ? '' : 'disabled'}> ${l.name} <small data-n="${l.id}">${count(l.id)}</small></label>`).join('')}</div>
      ${sel.length ? `<label class="slab-sel"><input type="checkbox" data-s="sel"> Solo lo seleccionado (${sel.length})</label>` : ''}
      <div class="gen-foot"><small class="muted">${in3D() ? 'Su imagen: lo que ves ahora en la vista 3D.' : 'Ábrelo en 3D para que la losa guarde su imagen.'} Las figuras de los jugadores no se guardan.</small><button class="btn" data-s="save">Guardar losa</button></div>
    </div>
    <div data-s="placed"></div>
    <div class="gen-sec slab-where">Tus losas <small class="muted">· colocar en</small>
      <select class="inp small" data-s="where"><option value="new">un nivel nuevo</option><option value="orig">este nivel, en su sitio</option><option value="view">este nivel, en el centro de la vista</option></select></div>
    <div class="slab-list" data-s="list"><p class="muted">Cargando…</p></div>
  </div>`;
  document.body.appendChild(back);
  const q = <T extends HTMLElement = HTMLInputElement>(k: string) => back.querySelector(`[data-s="${k}"]`) as T;
  const close = () => back.remove();
  q('close').addEventListener('click', close);
  back.addEventListener('mousedown', e => { if (e.target === back) close(); });
  const onlySel = () => !!q('sel')?.checked;
  q('sel')?.addEventListener('change', () => {
    for (const l of SLAB_LAYERS) back.querySelector(`[data-n="${l.id}"]`)!.textContent = String(count(l.id, onlySel() ? sel : here));
  });
  // the slabs placed on this level: select them, or take them away
  const renderPlaced = () => {
    const by = new Map<string, number>();
    for (const i of B().items) if (levelOf(B(), i) === lvl && i.gen?.startsWith('losa:')) by.set(i.gen, (by.get(i.gen) || 0) + 1);
    q('placed').innerHTML = by.size ? `<div class="gen-sec">Losas en este nivel</div>` + [...by].map(([g, n]) => {
      const name = slabList.find(x => x.id === g.split(':')[1])?.name || 'Losa';
      return `<div class="slab-placed"><span>🧱 ${esc(name)} <small class="muted">${n} piezas</small></span><span>
        <button class="btn small" data-placed-sel="${esc(g)}" title="Seleccionar sus piezas (para moverlas juntas)">Seleccionar</button>
        <button class="btn small danger" data-placed-del="${esc(g)}" title="Quitar sus piezas de este nivel">Quitar</button></span></div>`;
    }).join('') : '';
  };
  const renderList = () => {
    q('list').innerHTML = slabList.length ? [...slabList].sort((x, y) => y.created - x.created).map(m => `
      <div class="slab-card" data-slab="${esc(m.id)}">
        ${m.thumb ? `<img src="${slabThumbUrl(m.id)}" alt="" loading="lazy">` : '<div class="slab-none">🧱</div>'}
        <div class="slab-info"><b title="${esc(m.name)}">${esc(m.name)}</b><small class="muted">${m.n} piezas · ${m.w} × ${m.h} casillas</small>
          <span><button class="btn small gold" data-act="place">Colocar</button><button class="btn small" data-act="rename" title="Cambiar el nombre">✎</button><button class="btn small danger" data-act="del" title="Eliminar la losa (lo ya colocado se queda)">🗑</button></span></div>
      </div>`).join('') : '<p class="muted">Aún no hay losas. Guarda un nivel arriba para reutilizarlo en otras escenas.</p>';
    renderPlaced();
  };
  api.slabs().then(l => { slabList = l; renderList(); }).catch(e => { q('list').innerHTML = `<p class="muted">No se pudieron cargar: ${esc((e as Error).message)}</p>`; });
  renderPlaced();

  q('save').addEventListener('click', async () => {
    const layers = new Set([...back.querySelectorAll<HTMLInputElement>('[data-layer]:checked')].map(c => c.dataset.layer as SlabLayer));
    const take = (onlySel() ? sel : here).filter(i => layers.has(slabLayerOf(i)) && !playersOwn(i)).sort((x, y) => x.z - y.z);
    if (!take.length) { toast('No hay piezas en las capas elegidas', true); return; }
    // (in squares from its corner, a whole square: any board's grid fits it)
    const g = B().grid.size, ox = Math.floor(Math.min(...take.map(i => i.x)) / g), oy = Math.floor(Math.min(...take.map(i => i.y)) / g);
    const items = take.map(i => {
      const c: Record<string, unknown> = JSON.parse(JSON.stringify(i));
      for (const k of SLAB_DROP) delete c[k];
      c.x = (i.x - ox * g) / g; c.y = (i.y - oy * g) / g; c.w = i.w / g; c.h = i.h / g;
      if (i.fontSize) c.fontSize = i.fontSize / g;
      return c as Partial<BoardItem>;
    });
    const w = Math.ceil(Math.max(...items.map(i => i.x! + i.w!))), h = Math.ceil(Math.max(...items.map(i => i.y! + i.h!)));
    const L = levelsOf(B()).find(l => l.id === lvl);
    const btn = q<HTMLButtonElement>('save');
    btn.disabled = true; btn.textContent = 'Guardando…';
    try {
      const thumb = in3D() ? await v3!.snapshot().catch(() => null) : null;
      const meta = await api.saveSlab({ name: q('name').value.trim() || levelName(B(), lvl), w, h, layers: [...layers], items, ox, oy,
        lw: L?.width || B().width, lh: L?.height || B().height }, thumb);
      slabList.push(meta);
      renderList();
      toast(`🧱 Losa «${meta.name}» guardada (${meta.n} piezas)`);
    } catch (e) { toast('No se pudo guardar la losa: ' + (e as Error).message, true); }
    finally { btn.disabled = false; btn.textContent = 'Guardar losa'; }
  });

  back.addEventListener('click', async e => {
    const t = e.target as HTMLElement;
    const ps = t.closest<HTMLElement>('[data-placed-sel]')?.dataset.placedSel, pd = t.closest<HTMLElement>('[data-placed-del]')?.dataset.placedDel;
    if (ps) { selectSlabPieces(ps); close(); return; }
    if (pd) {
      const n = B().items.filter(i => i.gen === pd && levelOf(B(), i) === lvl).length;
      if (!confirm(`¿Quitar las ${n} piezas de esta losa de este nivel? (la losa sigue guardada)`)) return;
      B().items = B().items.filter(i => !(i.gen === pd && levelOf(B(), i) === lvl));
      view.select([]); view.render(); commit(); v3?.changed(); renderPlaced();
      return;
    }
    const card = t.closest<HTMLElement>('[data-slab]'), act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    const m = card && slabList.find(x => x.id === card.dataset.slab);
    if (!m || !act) return;
    if (act === 'rename') {
      const name = prompt('Nombre de la losa:', m.name);
      if (!name?.trim()) return;
      try { Object.assign(m, await api.renameSlab(m.id, name.trim())); renderList(); } catch (err) { toast('No se pudo: ' + (err as Error).message, true); }
    } else if (act === 'del') {
      if (!confirm(`¿Eliminar la losa «${m.name}»? Lo que ya colocaste de ella se queda en sus escenas.`)) return;
      try { await api.deleteSlab(m.id); slabList = slabList.filter(x => x !== m); renderList(); } catch (err) { toast('No se pudo: ' + (err as Error).message, true); }
    } else if (act === 'place') {
      const where = q<HTMLSelectElement>('where').value as 'new' | 'orig' | 'view';
      try { const d = await api.slab(m.id); close(); placeSlab(m, d, where); }
      catch (err) { toast('No se pudo abrir la losa: ' + (err as Error).message, true); }
    }
  });
}

/** Select a placed slab's pieces (on the level shown), to move them together */
function selectSlabPieces(gen: string) {
  const b = B(), ids = b.items.filter(i => i.gen === gen && levelOf(b, i) === view.level).map(i => i.id);
  view.select(ids);
  updateHud();
  toast(`${ids.length} piezas seleccionadas: arrástralas para mover la losa entera`);
}

let lastSlab: { level: string; gen: string; n: number } | null = null;
function placeSlab(m: SlabMeta, d: SlabData, where: 'new' | 'orig' | 'view') {
  const b = B(), g = b.grid.size;
  let level = view.level, ox = d.ox, oy = d.oy;
  if (where === 'new') {
    const lv = { id: uid(), name: m.name.slice(0, 40), width: Math.max(Math.round(d.lw) || 0, Math.ceil(d.ox + m.w)), height: Math.max(Math.round(d.lh) || 0, Math.ceil(d.oy + m.h)) };
    b.levels = [...levelsOf(b).map(l => ({ ...l })), lv];
    level = lv.id;
  } else if (where === 'view') {
    const c = view.viewCenter();
    ox = Math.round(c.x / g - m.w / 2); oy = Math.round(c.y / g - m.h / 2);
  }
  const first = firstLevel(b) === level, gen = `losa:${m.id}:${uid().slice(0, 4)}`;
  // (in the slab's own order; its tiles under everything on the map layer)
  const isTile = (s: Partial<BoardItem>) => (s.layer || 'map') === 'map' && !!s.model && modelById(s.model)?.kind === 'tile';
  let zt = Math.min(0, ...b.items.filter(i => i.layer === 'map').map(i => i.z)) - d.items.filter(isTile).length - 1;
  const zs: Partial<Record<LayerId, number>> = {};
  const ids: string[] = [];
  for (const s of d.items) {
    const lay = (s.layer || 'map') as LayerId;
    let z: number;
    if (isTile(s)) z = zt++;
    else { zs[lay] ??= nextZ(lay); z = zs[lay]!++; }
    const it = { ...JSON.parse(JSON.stringify(s)), id: uid(), x: (s.x! + ox) * g, y: (s.y! + oy) * g, w: s.w! * g, h: s.h! * g, z, layer: lay, rotation: s.rotation || 0, gen } as BoardItem;
    if (s.fontSize) it.fontSize = s.fontSize * g;
    if (!first) it.level = level;
    b.items.push(it);
    ids.push(it.id);
  }
  modelsMaybeNew(d.items.map(i => i.model));
  view.render();
  commit();
  setLevel(level);
  view.select(ids);
  v3?.changed();
  lastSlab = { level, gen, n: ids.length };
  toast(`🧱 «${m.name}»: ${ids.length} piezas${where === 'new' ? ' en un nivel nuevo' : ''} · seleccionadas: arrástralas para moverla`);
}

/** Tokens to another level of the scene (the GM, from the token's menu) */
function toLevel(items: BoardItem[], level: string) {
  const b = B();
  for (const it of items) { if (level === firstLevel(b)) delete it.level; else it.level = level; }
  view.select([]);
  view.render();
  commit();
  toast(`${items.length === 1 ? items[0].name || 'Token' : `${items.length} tokens`} → ${levelName(b, level)}`);
}

// ── roofs: closed over the tokens; open (gone) when a token of yours is under them ──
let roofViewers: BoardItem[] = [];
view.roofAlpha = PLAYER ? 1 : 0.8;
view.roofCells = () => {
  if (!board) return new Set();
  const b = B(), g = b.grid.size;
  // a player: their tokens; the GM: the players' tokens, and the ones selected
  roofViewers = b.items.filter(i => isToken(i) && i.layer === 'tokens' && view.here(i)
    && (PLAYER ? !!me?.pid && (i.controllers || []).includes(me.pid) : (i.controllers || []).length > 0 || view.selected.has(i.id)));
  return openRoofCells(b, view.level, roofViewers.map(t => [Math.floor((t.x + t.w / 2) / g), Math.floor((t.y + t.h / 2) / g)]));
};
view.roofOpen = roof => roofViewers.some(t => {
  const a = -(roof.rotation || 0) * Math.PI / 180, cx = roof.x + roof.w / 2, cy = roof.y + roof.h / 2;
  const px = t.x + t.w / 2 - cx, py = t.y + t.h / 2 - cy;
  return Math.abs(px * Math.cos(a) - py * Math.sin(a)) <= roof.w / 2 && Math.abs(px * Math.sin(a) + py * Math.cos(a)) <= roof.h / 2;
});

// ── portals ─────────────────────────────────────────────────────────────────
// Drawn under the tokens: violet (to another level) or blue (to another scene). The GM also
// sees the arrival point (📍) and the doors (brown closed, green open).
view.levelMarks = (g, z) => {
  if (!board) return;
  const b = B(), s = b.grid.size;
  for (const p of (b.portals || []).filter(x => view.here(x))) {
    const color = p.to.scene ? 0x4fc3f7 : 0xb388ff, dead = !p.to.scene && !p.to.level;
    if (dead && PLAYER) continue;
    g.rect(p.x, p.y, p.w, p.h).fill({ color, alpha: 0.14 }).stroke({ width: 2 / z, color, alpha: dead ? 0.4 : 0.9 });
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2, r = Math.min(p.w, p.h) * 0.28;
    if (p.to.scene) g.moveTo(cx - r, cy).lineTo(cx + r, cy).moveTo(cx + r * 0.4, cy - r * 0.6).lineTo(cx + r, cy).lineTo(cx + r * 0.4, cy + r * 0.6);   // → elsewhere
    else for (let k = 0; k < 3; k++) g.moveTo(cx - r + k * r * 0.66, cy + r - k * r * 0.66).lineTo(cx - r + (k + 1) * r * 0.66, cy + r - k * r * 0.66).lineTo(cx - r + (k + 1) * r * 0.66, cy + r - (k + 1) * r * 0.66);   // stairs
    g.stroke({ width: Math.max(2 / z, s * 0.04), color, alpha: dead ? 0.4 : 1, cap: 'round', join: 'round' });
  }
  if (PLAYER) return;
  if (b.arrival && view.here(b.arrival)) {
    const { x, y } = b.arrival, r = s * 0.3;
    g.circle(x, y - r * 0.6, r * 0.55).fill({ color: 0xff5252 }).stroke({ width: 2 / z, color: 0x000000 });
    g.moveTo(x - r * 0.35, y - r * 0.4).lineTo(x, y + r * 0.6).lineTo(x + r * 0.35, y - r * 0.4).fill({ color: 0xff5252 });
  }
  if (view.tool !== 'fog') for (const w of fogOf(b).walls.filter(x => x.door && view.here(x))) {
    g.moveTo(w.pts[0], w.pts[1]);
    for (let i = 2; i < w.pts.length; i += 2) g.lineTo(w.pts[i], w.pts[i + 1]);
    g.stroke({ width: 4 / z, color: w.open ? 0x50c050 : 0xb07030, alpha: 0.8, cap: 'round' });
  }
};

const portalHost = {
  board: B,
  gm: !PLAYER,
  changed() { view.render(); commit(); },
  pickPoint,
  close() { $('portal-panel').hidden = true; },
};

// choosing a point on the board (a portal's way out): the next click
let pickDone: ((p: Pt) => void) | null = null;
function pickPoint(level: string, done: (p: Pt) => void) {
  setLevel(level);
  pickDone = done;
  toast('Haz clic donde se sale en este nivel (Esc: cancelar)');
}
$('stage').addEventListener('pointerdown', e => {
  if (!pickDone || e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  const p = view.clientToWorld(e.clientX, e.clientY), g = B().grid.size, done = pickDone;
  pickDone = null;
  done({ x: Math.floor(p.x / g) * g + g / 2, y: Math.floor(p.y / g) * g + g / 2 });
  toast('Salida elegida');
}, true);

const AROUND = [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1], [2, 0], [0, 2], [-2, 0], [0, -2]];

/** Tokens just dropped on a portal go where it leads: another level here, or another scene */
async function throughPortals(ids: string[]) {
  if (!board) return;
  const b = B(), groups = new Map<Portal, BoardItem[]>();
  for (const id of ids) {
    const it = view.item(id);
    if (!it || !isToken(it) || !canEdit(it)) continue;
    const p = portalAt(b, levelOf(b, it), { x: it.x + it.w / 2, y: it.y + it.h / 2 });
    if (p && (p.to.scene || (p.to.level && levelsOf(b).some(l => l.id === p.to.level)))) groups.set(p, [...(groups.get(p) || []), it]);
  }
  for (const [p, items] of groups) {
    const names = items.length === 1 ? items[0].name || 'Token' : `${items.length} tokens`;
    if (p.to.scene) {
      await live?.flush();
      try { await api.portal(b.id, p.id, items.map(i => i.id)); toast(`${names} cruza «${p.name || 'el portal'}»`); }
      catch (e) { toast('No se pudo: ' + (e as Error).message, true); }
      continue;
    }
    const g = b.grid.size, to = p.to.level!;
    items.forEach((it, i) => {
      const [dx, dy] = AROUND[i % AROUND.length];
      const cx = p.to.x ?? it.x + it.w / 2, cy = p.to.y ?? it.y + it.h / 2;
      it.x = (Math.floor(cx / g) + dx) * g + g / 2 - it.w / 2;
      it.y = (Math.floor(cy / g) + dy) * g + g / 2 - it.h / 2;
      if (to === firstLevel(b)) delete it.level; else it.level = to;
    });
    setLevel(to);   // (the view follows the tokens)
    view.render();
    commit();
    toast(`${names} → ${levelName(b, to)}`);
  }
}

// ── scenes (GM) ─────────────────────────────────────────────────────────────
const scenesPanel = new ScenesPanel($('scenes-panel'), {
  board: () => board,
  presence: () => presence,
  open(id) { refreshBoardList(id).then(() => openBoard(id)); },
  refreshPicker: refreshBoardList,
  thumb(id) { const m = library.get(id); return m ? imageUrl(m) : null; },
  importMap,
  toast,
});
$('scenes-btn').addEventListener('click', () => scenesPanel.toggle());

/** A player taken to another scene (by the GM, or through a portal) */
function travelTo(bid: string) {
  if (!PLAYER) return;
  $('travel').hidden = false;
  windows.closeAll();
  connect(bid);
}
/** The scene is here: the journey's curtain goes */
function arrived(b: Board) {
  if ($('travel').hidden) return;
  setTimeout(() => { $('travel').hidden = true; }, 300);
  toast(`📍 ${b.name}`);
}

/** A map from Dungeondraft, Dungeon Alchemist… (Universal VTT): a new scene, or a new level of this one,
 *  with its picture, walls, doors and lights */
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
async function importMap(file: File, asLevel: boolean) {
  if (PLAYER) return;
  setStatus('Importando el mapa…', 'saving');
  try {
    const map = await readUvtt(file);
    const bmp = await createImageBitmap(map.image);
    const meta = await api.upload(map.image, { name: map.name, category: 'Mapas', width: bmp.width, height: bmp.height, tags: ['importado'] });
    bmp.close();
    if (!library.get(meta.id)) library.list.push(meta);
    library.render();
    view.setImages(library.list);
    if (asLevel && board) {
      const b = B(), g = b.grid.size, lv = { id: uid(), name: map.name.slice(0, 40), width: map.cols, height: map.rows };
      b.levels = [...levelsOf(b).map(l => ({ ...l })), lv];
      b.items.push({ id: uid(), kind: 'image', image: meta.id, x: 0, y: 0, w: map.cols * g, h: map.rows * g, rotation: 0, layer: 'map', z: nextZ('map'), name: map.name, locked: true, level: lv.id });
      const f = fogEdit(), add = map.fog(g, lv.id);
      f.walls.push(...add.walls);
      f.lights.push(...add.lights);
      if (add.walls.length) f.on = true;
      view.render();
      commit();
      setLevel(lv.id);
      fillGridPanel();
      toast(`Nivel «${lv.name}»: ${count(add.walls.length, 'pared', 'paredes')} y puertas, ${count(add.lights.length, 'luz', 'luces')}`);
    } else {
      const g = 70, add = map.fog(g);
      const nb = await api.createBoard(map.name, {
        width: map.cols, height: map.rows,
        items: [{ id: uid(), kind: 'image', image: meta.id, x: 0, y: 0, w: map.cols * g, h: map.rows * g, rotation: 0, layer: 'map', z: 1, name: map.name, locked: true }],
        fog: { ...DEFAULT_FOG, on: add.walls.length > 0, darkness: 0, ...add },
      }, scenesPanel.open ? scenesPanel.campaign : board ? boardCampaign[board.id] : '');
      await refreshBoardList(nb.id);
      openBoard(nb.id);
      toast(`Escena «${nb.name}»: ${map.cols}×${map.rows} casillas, ${count(add.walls.length, 'pared', 'paredes')} y puertas, ${count(add.lights.length, 'luz', 'luces')}`);
    }
  } catch (e) { toast('No se pudo importar el mapa: ' + (e as Error).message, true); }
  setStatus('Conectado');
}

// ── 🧱 tiles (GM) ────────────────────────────────────────────────────────────
const tileTags = new TileTags();
/** An image with a new picture (from the 🧩 dialog, or the server telling everyone) */
function imageChanged(m: ImageMeta) {
  const i = library.list.findIndex(x => x.id === m.id), old = i >= 0 ? library.list[i] : undefined;
  if (old) library.list[i] = m; else if (!PLAYER) library.list.push(m);
  if (old && old.file !== m.file) view.forgetImage(m.id);
  library.render();
  view.setImages(library.list);
  if (!$('tile-opts').hidden) painter.render();
}
/** 🧩 single tiles: pasted pictures, each with its rule and tags */
const tileDialog = new TileDialog($('tile-add'), tileTags, {
  imageUrl: m => imageUrl(m),
  saved(m) {
    imageChanged(m);
    painter.added(m);
  },
  toast,
});
const painter = new TilePainter($('tile-opts'), {
  tags: tileTags,
  addTiles: () => tileDialog.show(),
  editTile: m => tileDialog.edit(m),
  board: () => board,
  view,
  images: () => library.list.filter(m => !m.owner),
  imageUrl: m => imageUrl(m),
  commit,
  toast,
  upload: files => library.upload(files, 'Tilesets'),
  async saveTileSpan(id, span) {
    try {
      const r = await api.updateImage(id, { span } as never);
      const m = library.get(id);
      if (m) { if (r.span) m.span = r.span; else delete m.span; }
    } catch (e) { toast('No se pudo guardar el tamaño: ' + (e as Error).message, true); }
  },
  async saveMap(png, name, width, height) {
    try {
      const meta = await api.upload(png, { name, category: 'Mapas', width, height, tags: ['casillas'] });
      if (!library.get(meta.id)) library.list.push(meta);
      library.render();
      view.setImages(library.list);
      toast(meta.duplicate ? `«${meta.name}» ya estaba en la biblioteca (Mapas)` : `🖼 «${name}» guardada en la biblioteca, en Mapas`);
    } catch (e) { toast('No se pudo guardar la imagen: ' + (e as Error).message, true); }
  },
  async saveTileset(id, tileset) {
    try {
      const r = await api.updateImage(id, { tileset: tileset ?? null } as never);
      const m = library.get(id);
      if (m) { if (r.tileset) m.tileset = r.tileset; else delete m.tileset; }
      library.render();
      view.setImages(library.list);
    } catch (e) { toast('No se pudo guardar el tileset: ' + (e as Error).message, true); }
  },
});
view.tileMarks = (g, z) => { if (view.tool === 'tiles' && !PLAYER) painter.marks(g, z); };

// ── toolbar: tools, layers, zoom ────────────────────────────────────────────
function setTool(t: Tool) {
  closeTextEditor(true);
  if (t !== 'ruler') showMyRuler(null, true);   // a measurement doesn't outlive its tool
  if (t !== 'fog') { finishWall(); fogSel = null; }
  view.setTool(t);
  document.querySelectorAll<HTMLElement>('[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  $('draw-opts').hidden = t !== 'draw';
  $('text-opts').hidden = t !== 'text';
  $('ruler-opts').hidden = t !== 'ruler';
  $('fog-opts').hidden = t !== 'fog';
  $('tile-opts').hidden = t !== 'tiles';
  if (t === 'fog') renderFogPanel();
  if (t === 'tiles') painter.render(); else painter.leave();
  view.drawFogMarks();
  if (t === 'draw' || t === 'text' || t === 'ruler' || t === 'fog' || t === 'tiles') { $('grid-panel').hidden = true; $('grid-btn').classList.remove('on'); }
}

// pencil / text options: colour swatches, colour picker, thickness / size
function fillToolOptions() {
  view.pen = prefs.pen;
  $<HTMLInputElement>('pen-color').value = prefs.pen.color;
  $<HTMLInputElement>('pen-width').value = String(prefs.pen.width);
  $('pen-width-val').textContent = `${prefs.pen.width}px`;
  $<HTMLInputElement>('text-color').value = prefs.text.color;
  $<HTMLInputElement>('text-size').value = String(prefs.text.size);
  $('text-size-val').textContent = `${prefs.text.size}px`;
  document.querySelectorAll<HTMLElement>('.swatches').forEach(box => {
    const cur = box.dataset.for === 'pen' ? prefs.pen.color : prefs.text.color;
    box.innerHTML = SWATCHES.map(c => `<button style="background:${c}" data-color="${c}" class="${c === cur.toLowerCase() ? 'on' : ''}" title="${c}"></button>`).join('');
  });
}
document.querySelectorAll<HTMLElement>('.swatches').forEach(box => box.addEventListener('click', e => {
  const c = (e.target as HTMLElement).dataset.color;
  if (!c) return;
  if (box.dataset.for === 'pen') prefs.pen.color = c; else prefs.text.color = c;
  savePrefs(); fillToolOptions();
}));
$('pen-color').addEventListener('input', e => { prefs.pen.color = (e.target as HTMLInputElement).value; savePrefs(); fillToolOptions(); });
$('pen-width').addEventListener('input', e => { prefs.pen.width = Number((e.target as HTMLInputElement).value); savePrefs(); fillToolOptions(); });
$('text-color').addEventListener('input', e => { prefs.text.color = (e.target as HTMLInputElement).value; savePrefs(); fillToolOptions(); });
$('text-size').addEventListener('input', e => { prefs.text.size = Number((e.target as HTMLInputElement).value); savePrefs(); fillToolOptions(); });
document.querySelectorAll<HTMLElement>('[data-tool]').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool as Tool)));

// The layers down the side: 2D's (Mapa / Tokens / GM), or in 3D its own (Losetas, Objetos, Edificios,
// Figuras, GM): the one being edited — only its things are picked, and new ones go there
const BAR3D: Layer3D[] = ['tile', 'prop', 'structure', 'figure', 'gm'];
const in3D = () => document.body.classList.contains('mode-3d') && !!v3?.active;   // (the class first: at start v3 isn't declared yet)
function renderLayerButtons() {
  if (in3D()) {
    const cur = v3!.activeLayer;
    $('layers').innerHTML = BAR3D.map(id => {
      const l = LAYERS3D.find(x => x.id === id)!;
      return `<button class="tool layer layer3d ${id === cur ? 'on' : ''}" data-layer3="${id}" title="Capa ${l.name}: ${l.hint}">${l.icon}<small>${l.name.toUpperCase()}</small></button>`;
    }).join('');
  } else {
    $('layers').innerHTML = LAYERS.map(l =>
      `<button class="tool layer ${l.id === view.activeLayer ? 'on' : ''}" data-layer="${l.id}" title="Capa ${l.name}: ${l.hint}">${l.name.toUpperCase()}</button>`).join('');
  }
}
function setLayer(l: LayerId) {
  if (!isGM()) return;
  view.setActiveLayer(l);
  document.querySelectorAll<HTMLElement>('[data-layer]').forEach(b => b.classList.toggle('on', b.dataset.layer === l));
}
/** (3D) the layer being edited: what isn't on it, no longer chosen */
function setLayer3(l: Layer3D) {
  if (!isGM() || !v3) return;
  v3.activeLayer = l;
  prefs.layer3d = l; savePrefs();
  view.setActiveLayer(layer2dOf(l));
  const keep = view.selectedItems().filter(i => v3!.layerOf(i) === l).map(i => i.id);
  if (keep.length !== view.selected.size) view.select(keep);
  renderLayerButtons();
  hudFor = ''; updateHud();
}
$('layers').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-layer], [data-layer3]');
  if (!b) return;
  if (b.dataset.layer3) setLayer3(b.dataset.layer3 as Layer3D); else setLayer(b.dataset.layer as LayerId);
});
renderLayerButtons();

$('zoom-in').addEventListener('click', () => view.zoomBy(1.25));
$('zoom-out').addEventListener('click', () => view.zoomBy(0.8));
$('zoom-fit').addEventListener('click', () => view.fit());

// ── grid & page panel (GM) ──────────────────────────────────────────────────
$('grid-btn').addEventListener('click', () => {
  const p = $('grid-panel');
  p.hidden = !p.hidden;
  $('grid-btn').classList.toggle('on', !p.hidden);
});
function fillGridPanel() {
  if (!board) return;
  const g = board.grid;
  $<HTMLInputElement>('g-show').checked = g.show;
  $<HTMLInputElement>('g-snap').checked = g.snap;
  $<HTMLInputElement>('g-size').value = String(g.size);
  $<HTMLInputElement>('g-color').value = g.color;
  $<HTMLInputElement>('g-opacity').value = String(g.opacity);
  $<HTMLInputElement>('g-zone-show').checked = !!g.zoneShow;
  $<HTMLInputElement>('g-zone').value = String(g.zone || 8);
  const pg = view.page();
  $<HTMLInputElement>('p-width').value = String(pg.width);
  $<HTMLInputElement>('p-height').value = String(pg.height);
  $('p-which').textContent = (board.levels?.length || 0) > 1 ? `de «${levelName(board, view.level)}»` : '';
  $<HTMLInputElement>('p-bg').value = board.background;
}
let gridCommit = 0;
function gridChanged(apply: () => void) {
  if (!board || !isGM()) return;
  apply();
  view.render();
  clearTimeout(gridCommit);
  gridCommit = window.setTimeout(commit, 400);   // sliders: one undo step per adjustment
}
const num = (id: string, min: number, max: number, fallback: number) => {
  const v = Number($<HTMLInputElement>(id).value);
  return Number.isFinite(v) && v > 0 ? Math.min(max, Math.max(min, v)) : fallback;
};
$('g-show').addEventListener('change', e => gridChanged(() => (B().grid.show = (e.target as HTMLInputElement).checked)));
$('g-snap').addEventListener('change', e => gridChanged(() => (B().grid.snap = (e.target as HTMLInputElement).checked)));
$('g-size').addEventListener('input', () => gridChanged(() => (B().grid.size = num('g-size', 10, 400, B().grid.size))));
$('g-color').addEventListener('input', e => gridChanged(() => (B().grid.color = (e.target as HTMLInputElement).value)));
$('g-opacity').addEventListener('input', e => gridChanged(() => (B().grid.opacity = Number((e.target as HTMLInputElement).value))));
$('g-zone-show').addEventListener('change', e => gridChanged(() => { B().grid.zoneShow = (e.target as HTMLInputElement).checked; B().grid.zone ||= 8; }));
$('g-zone').addEventListener('input', () => gridChanged(() => { B().grid.zone = Math.round(num('g-zone', 2, 100, B().grid.zone || 8)); }));
// the page of the level shown (each floor its own size: an interior isn't the shape of the street)
$('p-width').addEventListener('input', () => gridChanged(() => { const p = view.page(); setPage(B(), view.level, Math.round(num('p-width', 1, 300, p.width)), p.height); }));
$('p-height').addEventListener('input', () => gridChanged(() => { const p = view.page(); setPage(B(), view.level, p.width, Math.round(num('p-height', 1, 300, p.height))); }));
$('p-bg').addEventListener('input', e => gridChanged(() => (B().background = (e.target as HTMLInputElement).value)));

// ── keyboard ────────────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (typing(e) || !board) return;
  const ctrl = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (vnView.active && !(ctrl && ['z', 'y'].includes(k))) return;   // 📖 Escena: the board underneath stays as it is
  // 3D: the keys move the camera; undo, copy / paste / duplicate, delete and Esc still work
  if (v3?.active && !(ctrl && ['z', 'y', 'c', 'v', 'd'].includes(k)) && !['delete', 'backspace', 'escape'].includes(k)) return;
  if (k === ' ' && !view.spaceDown) { view.spaceDown = true; view.app.canvas.style.cursor = 'grab'; e.preventDefault(); return; }
  if (ctrl && k === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(); }
  else if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); doRedo(); }
  else if (ctrl && k === 'c' && view.tool === 'tiles' && painter.hasSelection()) painter.copy();
  else if (ctrl && k === 'c') copySelection();
  else if (ctrl && k === 'd') { e.preventDefault(); pasteItems(undefined, view.selectedItems()); }
  else if (ctrl && k === 'a') { e.preventDefault(); view.select(board.items.filter(i => (in3D() && isGM() ? view.here(i) && v3!.layerOf(i) === v3!.activeLayer : i.layer === view.activeLayer) && canEdit(i)).map(i => i.id)); }
  else if ((k === 'delete' || k === 'backspace') && view.tool === 'fog' && fogSel) { e.preventDefault(); deleteFogSel(); }
  else if ((k === 'delete' || k === 'backspace') && view.tool === 'tiles' && painter.hasSelection()) { e.preventDefault(); painter.deleteSelection(); }
  else if (k === 'delete' || k === 'backspace') { e.preventDefault(); deleteSelected(); }
  else if (k === 'escape') { view.select([]); $('menu').hidden = true; showMyRuler(null, true); wallDraft = null; pickDone = null; painter.leave(); view.drawFogMarks(); }
  else if (view.tool === 'tiles' && !ctrl && (k === 'q' || k === 'e')) painter.turn(k === 'e' ? 1 : -1);
  else if (view.tool === 'tiles' && !ctrl && k === 'f') painter.flip();
  else if (k === 'v' && !ctrl) setTool('select');
  else if (k === 'b' && !ctrl) setTool('draw');
  else if (k === 't' && !ctrl) setTool('text');
  else if (k === 'r' && !ctrl) setTool('ruler');
  else if (k === 'n' && !ctrl && isGM()) setTool('fog');
  else if (k === 'm' && !ctrl && isGM()) setTool('tiles');
  else if (k === 'enter' && view.tool === 'fog') finishWall();
  else if (k.startsWith('arrow')) {
    e.preventDefault();
    const step = e.shiftKey ? 1 : board.grid.size;   // Shift: one pixel
    nudge(k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0, k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0);
  }
});
document.addEventListener('keyup', e => {
  if (e.key === ' ') { view.spaceDown = false; view.setTool(view.tool); }
});

// ── 3D models: their list (just names and settings: the 2D board needs it too) ──
let modelMetas: ModelMeta[] = [];
const modelById = (id?: string) => (id ? modelMetas.find(m => m.id === id) : undefined);
let modelsReload = 0;
async function refreshModels() {
  try { const [list, mine] = await Promise.all([api.models(), listLocal()]); modelMetas = [...list, ...mine]; } catch { return; }
  if (models) { models.list = modelMetas; models.loaded = true; models.render(); }
  if (board) faceTokens(board);
  view.render();
  v3?.changed();
}
/** A token of a model this browser doesn't know (someone placed it): fetch the list again, once */
function modelsMaybeNew(ids: (string | undefined)[]) {
  if (ids.some(id => id && !isLocalModel(id) && !modelById(id)) && !modelsReload)   // (another's own, in their browser: never here)
    modelsReload = window.setTimeout(() => { modelsReload = 0; refreshModels(); }, 300);
}

// In 2D, a model's token without a picture of its own: a figure shows its thumbnail; a structure (on the
// map layer) its view from straight above, which this browser (the GM's) makes the first time
// 🔗 Grupos: a rider and their mount, the people in a carriage… move together, each still its own token
view.withGroup = items => {
  if (!board) return items;
  const groups = new Set(items.map(i => i.group).filter(Boolean)), have = new Set(items.map(i => i.id));
  if (!groups.size) return items;
  const lvl = new Set(items.map(i => levelOf(B(), i)));
  return [...items, ...B().items.filter(i => i.group && groups.has(i.group) && !have.has(i.id) && !i.locked && canEdit(i) && lvl.has(levelOf(B(), i)))];
};
function groupItems(items: BoardItem[]) {
  const id = uid();
  const old = new Set(items.map(i => i.group).filter(Boolean));   // (joining groups: one)
  for (const it of B().items) if ((it.group && old.has(it.group)) || items.includes(it)) it.group = id;
  view.render(); commit();
  const n = B().items.filter(i => i.group === id).length;
  toast(`🔗 ${n} agrupados: al mover uno se mueven todos (cada uno se sigue eligiendo solo)`);
}
function ungroupItems(items: BoardItem[]) {
  const gone = new Set(items.map(i => i.group).filter(Boolean));
  for (const it of items) delete it.group;
  // (a group left with one: no group)
  for (const g of gone) { const rest = B().items.filter(i => i.group === g); if (rest.length === 1) delete rest[0].group; }
  view.render(); commit();
  toast('⛓ Desagrupados');
}
const groupNames = (it: BoardItem) => B().items.filter(i => i.group === it.group && i.id !== it.id).map(i => i.name || 'token');
view.isGroundTile = it => !!it.model && modelById(it.model)?.kind === 'tile';
view.modelPic = it => {
  const m = modelById(it.model);
  if (!it.model || (!m && isLocalModel(it.model))) return null;   // (another player's own model: only they have it)
  if (m && isScenery(m)) {
    if (m.top) return { key: `mt:${m.id}:${m.top}`, url: modelTopUrl(m.id, m.top), contain: true };
    makeTopView(m);
  }
  return { key: 'm:' + it.model, url: modelThumbUrl(it.model) };
};
const topsAsked = new Set<string>();
async function makeTopView(m: ModelMeta) {
  if (!isGM() || topsAsked.has(m.id)) return;
  topsAsked.add(m.id);
  try {
    const { loadModel, serverSource, topView } = await import('./models3d');
    const png = await topView(await loadModel(serverSource(m)));
    if (!png) return;
    const r = await api.uploadModelTop(m.id, png);
    Object.assign(m, r);
    if (models) { const x = models.get(m.id); if (x && x !== m) Object.assign(x, r); }
    view.render();
  } catch (e) { console.warn('No se pudo hacer la vista desde arriba de', m.name, e); }
}

// ── 🧊 Vista 3D ─────────────────────────────────────────────────────────────
// The same scene in 3D (view3d.ts, loaded the first time it is asked for). The 2D board keeps
// running underneath: the 3D view is drawn from it and follows every change.
// Its library is the 3D models' (the image library is the 2D board's): each is loaded only in its mode.
let v3: import('./view3d').View3D | null = null;
let models: import('./modellib').ModelLibrary | null = null;
let modelsAsked = 0;
let skyCommit = 0;

/** Put a library model on the board as a token (Tokens nuevos: its size in squares) */
const STRUCTURE_SQUARES = 6;   // a structure's longer side when placed (× its Tamaño), in squares
const PROP_SQUARES = 1;        // a prop's (in half squares)
const TILE_SQUARES = 2;        // a tile's
function placeModel(m: ModelMeta, at: { x: number; y: number }) {
  if (!board) return;
  const g = board.grid.size;
  let it: BoardItem;
  if (isScenery(m) && isGM()) {
    // on the map layer, at its own proportions (a prop: to half squares)
    const prop = m.kind === 'prop', step = prop ? 0.5 : 1;
    const [sx, , sz] = m.dims || [1, 1, 1], big = Math.max(sx, sz), n = (prop ? PROP_SQUARES : m.kind === 'tile' ? TILE_SQUARES : STRUCTURE_SQUARES) * (m.scale || 1);
    const w = Math.max(step, Math.round(n * sx / big / step) * step) * g, h = Math.max(step, Math.round(n * sz / big / step) * step) * g;
    let x = at.x - w / 2, y = at.y - h / 2;
    if (B().grid.snap) { x = view.snapPos(x, w); y = view.snapPos(y, h); }
    // (a tile: under everything else on the map layer, in 2D too)
    const lay: LayerId = in3D() && v3!.activeLayer === 'gm' ? 'gm' : 'map';   // (the GM layer: only the GM sees it)
    const z = m.kind === 'tile' && lay === 'map' ? Math.min(0, ...B().items.filter(i => i.layer === 'map').map(i => i.z)) - 1 : nextZ(lay);
    it = stamp({ id: uid(), kind: 'image', model: m.id, fit: false, x, y, w, h, rotation: 0, layer: lay, z, name: m.name });
  } else {
    const w = g;   // (a new token: 1×1, resized with ⤢ Tamaño)
    const layer: LayerId = view.activeLayer === 'map' ? 'tokens' : view.activeLayer;
    let x = at.x - w / 2, y = at.y - w / 2;
    if (B().grid.snap) { x = view.snapPos(x, w); y = view.snapPos(y, w); }
    it = stamp({ id: uid(), kind: 'image', model: m.id, fit: true, x, y, w, h: w, rotation: 0, layer, z: nextZ(layer), name: m.name });
    if (m.image && library.get(m.image)) it.image = m.image;   // its 2D picture
    if (m.sheet) it.sheet = m.sheet;
  }
  B().items.push(it);
  if (in3D() && isGM() && v3!.layerOf(it) !== v3!.activeLayer) setLayer3(v3!.layerOf(it));   // (so it can be moved now)
  view.render();
  view.select([it.id]);
  commit();
  if (it.sheet) fillFromSheet([it.id]);
}

/** 🧊 Modelo 3D… (token menu): the figure it shows in 3D (its 2D picture stays) */
function chooseModel(tokens: BoardItem[], at: { x: number; y: number }) {
  const menu = $('menu'), figs = modelMetas.filter(m => !isScenery(m)).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const cur = tokens.length === 1 ? tokens[0].model : undefined;
  const set = (id: string | null) => {
    for (const t of tokens) {
      if (id) { t.model = id; const m = modelById(id); if (m?.sheet && !t.sheet) t.sheet = m.sheet; }
      else delete t.model;
    }
    view.render(); commit();
    fillFromSheet(tokens.map(t => t.id));
  };
  menu.innerHTML = `<div class="title">🧊 Modelo 3D</div>` + (figs.length ? figs.map((m, i) =>
    `<button data-m="${i}">${m.id === cur ? '☑ ' : ''}${esc(m.name)}<small>${esc(m.category)}</small></button>`).join('')
    : '<div class="muted" style="padding:6px 10px">No hay figuras en la biblioteca 3D</div>')
    + (tokens.some(t => t.model) ? '<hr><button data-m="none">Quitar el modelo<small>en 3D, su imagen de pie</small></button>' : '');
  menu.querySelectorAll<HTMLElement>('[data-m]').forEach(b => b.addEventListener('click', () => {
    menu.hidden = true;
    set(b.dataset.m === 'none' ? null : figs[+b.dataset.m!].id);
  }));
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(at.x, innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(at.y, innerHeight - r.height - 8))}px`;   // (taller than the window: it scrolls)
}

async function set3D(on: boolean) {
  $('mode-2d').classList.toggle('on', !on);
  $('mode-3d').classList.toggle('on', on);
  document.body.classList.toggle('mode-3d', on);
  prefs.mode3d = on;
  savePrefs();
  showSide(prefs.side);   // (Biblioteca: the images in 2D, the models in 3D)
  if (on && !v3) {
    setStatus('Cargando la vista 3D…', 'saving');
    try {
      const [{ View3D }, { ModelLibrary }] = await Promise.all([import('./view3d'), import('./modellib')]);
      models = new ModelLibrary($('models'), {
        place: m => placeModel(m, view.viewCenter()),
        changed: list => { modelMetas = list; view.render(); v3?.changed(); },
        toast,
        images: () => library.list,
        sheetName: id => sheets.name(id),
        pickSheet: (at, current, done) => sheets.pick(at, { current, done }),
      }, isGM(), isGM() ? null : me?.pid || null);
      if (!isGM()) models.shown = m => !!m.local || m.owner === me?.pid || !!board?.items.some(i => i.model === m.id && (i.controllers || []).includes(me?.pid || '-'));   // (a player: their uploads and their figures)
      if (modelMetas.length) { models.list = modelMetas; models.loaded = true; models.render(); }
      v3 = new View3D(stage, {
        view, image: id => library.get(id), isGM, badgeColor: it => view.badgeColor(it), ping: at => sendPing(at),
        model: id => modelById(id),
        missingModel(id) {
          if (isLocalModel(id)) return;   // (kept in another player's browser: their token's 2D picture instead)   // (a token of a model this browser doesn't know yet: at most every few seconds)
          if (Date.now() - modelsAsked < 4000) return;
          modelsAsked = Date.now();
          refreshModels();
        },
        canEdit,
        change(kind, ids) {
          view.render();
          if (kind === 'commit') { commit(); setTimeout(() => throughPortals(ids), 0); }
          else if (!liveTimer) liveTimer = window.setTimeout(() => { liveTimer = 0; live?.push(true); }, 60);
        },
        menu: (it, at) => openMenu(it, at),
        open: it => openSheet(it),
        dropModel: (id, at) => { const m = models?.get(id); if (m) placeModel(m, at); },
        tool: () => view.tool,
        setSky: hour => {   // (GM) saved with the board: everyone's 3D view follows
          if (!board || !isGM()) return;
          B().sky = { hour };
          clearTimeout(skyCommit);
          skyCommit = window.setTimeout(commit, 300);
        },
        ruler: (shape, done) => showMyRuler(shape, done),
        rulerMode: () => prefs.ruler,
      });
      view.onRendered = () => { v3?.changed(); vnView.changed(); renderParty(); };
    } catch (err) {
      toast(`No se pudo abrir la vista 3D (¿se actualizó el Tablero? recarga la página): ${(err as Error).message}`, true);
      set3D(false);
      return;
    } finally { setStatus('Conectado'); }
  }
  if (!document.body.classList.contains('mode-3d') !== !on) return;   // (switched back while it loaded)
  if (on) { $('menu').hidden = true; showMyRuler(null, true); view.app.ticker.stop(); models?.load(); if (view.tool !== 'select' && view.tool !== 'ruler') setTool('select'); }
  else view.app.ticker.start();
  v3?.show(on);
  if (on && v3 && isGM()) {
    if (!LAYERS3D.some(l => l.id === prefs.layer3d)) prefs.layer3d = 'figure';
    v3.activeLayer = prefs.layer3d;
    // (opening the page in 3D: no board yet — its layer is just noted, nothing to reselect)
    if (board) view.setActiveLayer(layer2dOf(prefs.layer3d)); else view.activeLayer = layer2dOf(prefs.layer3d);
  }
  renderLayerButtons();
  hudFor = ''; updateHud();   // (the token panel: at the bottom in 3D, over the token in 2D)
}
$('mode-2d').addEventListener('click', () => { if (!vnView.active) set3D(false); });   // (📖 Escena: the room's mode, the GM's to change)
$('mode-3d').addEventListener('click', () => { if (!vnView.active) set3D(true); });

// ── 📖 Escena ───────────────────────────────────────────────────────────────
// The light-novel moments (vn.ts): the GM opens a scene for everyone (a background, the people in it,
// what they say) and the party's main characters stand along the bottom with their values.
let vnLibAsked = 0;
let vnScene: VNScene = { on: false };   // the room's (tablero.py sends it, and every change)
/** (GM) Change the scene, for everyone in the room (shown here at once) */
function setScene(v: VNScene) {
  if (!isGM() || !live) return;
  vnScene = v;
  api.vn(live.boardId, { on: v.on, bg: v.bg ?? null }).catch(err => toast('No se pudo cambiar la escena: ' + (err as Error).message, true));
  syncVN();
}
const vnView = new VNView(stage, {
  board: () => board,
  scene: () => vnScene,
  setScene,
  me: () => me,
  isGM,
  image: id => {
    const m = library.get(id);
    if (!m && Date.now() - vnLibAsked > 5000) { vnLibAsked = Date.now(); library.load(); }   // (a portrait just given: its details)
    return m;
  },
  images: () => library.list,
  isToken,
  canEdit,
  commit: () => { view.render(); commit(); live?.push(); },   // (push: sent even if it matches the last undo step)
  upload: async (file, category) => { setStatus('Subiendo imagen…', 'saving'); const m = (await library.upload([file], category))[0] || null; setStatus('Conectado'); return m; },
  mainChanged: () => { hudFor = ''; updateHud(); },
  saveProfile: p => saveProfile(null, p),
  chooseSheet: (at, current, done) => sheets.pick(at, { current, done, only: s => isPredetermined(s) || (!!me?.pid && s.owner === me.pid), title: 'Tu ficha (personajes preparados)' }),
  sheetName: sid => sheets.name(sid),
  leave: () => showVN(false),
  crop: meta => cropBackground(meta),
  end: () => {   // 🗺 Volver al mapa: the room (or, looking at it privately, just the GM)
    if (!board || !isGM()) return;
    if (gmPeek) { gmPeek = false; syncVN(); } else setScene({ ...vnScene, on: false });
  },
  toast,
});
view.onRendered = () => { v3?.changed(); vnView.changed(); renderParty(); };

/** (GM) ✂ A background cut to the scene view's shape (what the players see of it): a new background in
 *  Fondos; the scene, if it shows the original, shows the cut one */
async function cropBackground(meta: ImageMeta) {
  if (!board || !isGM()) return;
  const url = imageUrl(meta), probe = new Image();
  probe.src = url;
  try { await probe.decode(); } catch { toast('No se pudo cargar la imagen', true); return; }
  const natW = probe.naturalWidth, natH = probe.naturalHeight, r = stage.getBoundingClientRect();
  const ans = await cropDialog({ url, natW, natH, item: { x: 0, y: 0, w: natW, h: natH }, grid: 1, name: meta.name, aspect: r.width / Math.max(1, r.height) });
  if (!ans) return;
  setStatus('Recortando…', 'saving');
  try {
    const type = /\.(jpe?g)$/i.test(meta.file || '') ? 'image/jpeg' : /\.webp$/i.test(meta.file || '') ? 'image/webp' : 'image/png';
    const blob = await cropImage(url, ans, type);
    const name = `${(meta.name || 'Fondo').replace(/ \(recorte( \d+)?\)$/, '')} (recorte)`.slice(0, 80);
    const up = await api.upload(blob, { name, category: BACKGROUNDS, width: ans.w, height: ans.h, tags: meta.tags || [] });
    if (!library.get(up.id)) library.list.push(up);
    library.render();
    view.setImages(library.list);
    if (vnScene.bg === meta.id) vnView.setBackground(up.id);
    setStatus('');
    toast(`✂ Recortado: «${name}» en Fondos`);
  } catch (e) { setStatus(''); toast('No se pudo recortar: ' + (e as Error).message, true); }
}

/** (GM) A library background: the scene's, opened for everyone (or changed, if it is open) */
function useAsBackground(meta: ImageMeta) {
  if (!board || !isGM()) return;
  setScene({ ...vnScene, on: true, bg: meta.id });
}

function showVN(on: boolean) {
  if (on === vnView.active) return;
  vnView.show(on);
  document.body.classList.toggle('mode-vn', on);
  $('mode-vn').classList.toggle('on', on);
  $('mode-2d').classList.toggle('on', !on && !prefs.mode3d);
  $('mode-3d').classList.toggle('on', !on && !!prefs.mode3d);
  if (on) { $('menu').hidden = true; showMyRuler(null, true); if (isGM()) view.select([]); }   // (the GM: the party strip's choice)
  else view.select([]);
  library.showOnly(on && isGM() ? BACKGROUNDS : null);   // (📖 Escena: the library shows only Fondos)
  hudFor = '';
  updateHud();
  renderParty();
}
/** The room's mode, which the GM sets (🗺 Mapa / 📖 Escena) and everyone follows: the scene is its own
 *  space, not a view one switches to. The GM alone may look at the other one (👁) to prepare it. */
let gmPeek = false;
function syncVN() {
  const room = !!vnScene.on, mine = isGM() && gmPeek ? !room : room;
  document.body.classList.toggle('gm-peek', gmPeek);   // (the GM alone somewhere else: a blue frame)
  if (mine !== vnView.active) showVN(mine);
  vnView.changed();
  levelBar.render();   // (its 📖 Escena and 👥)
}

// ── the party (the GM, in 📖 Escena): the connected players' characters down the side ──
// Each one's main character (★): its portrait, name and Impactos. A click shows its values in the panel
// below (again: hides them).
const party = document.createElement('div');
party.className = 'party-strip';
party.hidden = true;
stage.append(party);
let partySig = '';
function renderParty() {
  const p = presence, b = board;
  const online = isGM() && b && p && vnView.active ? p.online.filter(pid => p.players[pid]) : [];
  if (!online.length) { party.hidden = true; partySig = ''; return; }
  const rows = online.map(pid => {   // (each one's character kept in the room)
    const pl = p!.players[pid], por = pl.portrait ? library.get(pl.portrait) : undefined;
    if (pl.portrait && !por && Date.now() - vnLibAsked > 5000) { vnLibAsked = Date.now(); void library.load(); }
    const hp = pl.bars?.hp;
    return { name: pl.name, color: pl.color, id: pid, tname: pl.sheet ? sheets.name(pl.sheet) : '', pic: por ? imageSmallUrl(por, 256) : '',
      hp: hp && hp.max > 0 ? Math.max(0, Math.min(1, hp.value / hp.max)) : null, hpText: hp ? `${hp.value}/${hp.max}` : '', on: partyPick === pid };
  });
  party.hidden = false;
  const sig = JSON.stringify(rows);
  if (sig === partySig) return;
  partySig = sig;
  const hpColor = BARS.find(x => x.id === 'hp')?.color || '#d64545';
  party.innerHTML = rows.map(r => `
    <button class="party-pc ${r.on ? 'on' : ''}" data-party="${esc(r.id)}" style="--c:${esc(r.color)}"
      title="${esc(r.name)}${r.tname ? ` · ${esc(r.tname)}` : ' · aún sin ficha'} · clic: su personaje abajo">
      <span class="party-pic">${r.pic ? `<img src="${esc(r.pic)}" alt="" draggable="false">` : `<b>${esc(r.name.slice(0, 1).toUpperCase())}</b>`}</span>
      <span class="party-name">${esc(r.name)}${r.tname ? `<small>${esc(r.tname)}</small>` : ''}</span>
      ${r.hp != null ? `<span class="party-hp" title="Impactos ${esc(r.hpText)}"><span style="width:${Math.round(r.hp * 100)}%;background:${hpColor}"></span></span>` : ''}
    </button>`).join('');
}
party.addEventListener('click', e => {
  const pid = (e.target as HTMLElement).closest<HTMLElement>('[data-party]')?.dataset.party;
  if (!pid || !board) return;
  partyPick = partyPick === pid ? '' : pid;
  hudFor = '';
  updateHud();
  renderParty();
});
party.addEventListener('pointerdown', e => e.stopPropagation());

// ── start ───────────────────────────────────────────────────────────────────
// for the browser console (and tests): window.tablero.view / .board() / .me()
(window as unknown as { tablero: unknown }).tablero = { view, library, dice, sheets, windows, statuses, music, painter, scenes: scenesPanel, levelBar,
  board: () => board, me: () => me, v3: () => v3, slab: () => lastSlab, models: () => models, build: typeof __BUILD__ === 'string' ? __BUILD__ : '',   /* (a builder started before the setting) */ m3d: () => import('./models3d'), presence: () => presence, live: () => live, importMap, vn: () => vnView, scene: () => vnScene };
(async () => {
  await view.init(stage);
  (window as unknown as { tablero: { ready?: boolean } }).tablero.ready = true;   // (tablero.py's page check: it started)
  bindDoubleClick();
  if (prefs.mode3d) set3D(true);
  fillToolOptions();
  renderPresence();
  if (PLAYER) {
    // back in a room this browser already joined: straight in; otherwise the join screen
    const code = (new URLSearchParams(location.search).get('sala') || '').toUpperCase();
    const saved = code ? savedRooms()[code] : undefined;
    currentCode = code;
    if (saved) {
      // the server answering that the room or the key is gone: forget it. Anything else (the server
      // restarting, the network, the page being rebuilt): keep it, and try again
      for (let tries = 0; ; tries++) {
        try { await enterRoom(await api.join(code, '', saved.key)); return; }
        catch (e) {
          const st = (e as { status?: number }).status;
          if (st === 400 || st === 404) { forgetRoom(code); break; }
          setStatus(`Reconectando con la sala… (${tries + 1})`, 'saving');
          await new Promise(r => setTimeout(r, Math.min(10000, 1500 * (tries + 1))));
        }
      }
    }
    showJoin();
    return;
  }
  try {
    const gm = await api.gmKey();
    setKey(gm.key);
  } catch {
    location.replace('/jugar' + location.search);   // not the GM's computer: join as a player
    return;
  }
  library.ownerFilter = m => !m.owner;
  await Promise.all([library.load(), sheets.load(), statuses.load(), music.loadLibrary(), refreshModels()]);
  refreshShare();
  openBoard(await refreshBoardList());
})().catch(e => { console.error(e); toast('No se pudo iniciar el tablero: ' + (e as Error).message, true); });
