// The Tablero server (tools/tablero.py). Every request carries this browser's key
// (the GM's, or a player's from joining a room): the server decides what it may do.
import type { Profile, ModelMeta, SlabData, SlabMeta, Board, BoardSummary, Campaign, Changes, ImageMeta, JoinInfo, RollRecord, RollTerm, RoomInfo, ShareAction, ShareStatus, SheetMeta, TileTagCategory, VNScene } from './types';
import type { Playback, Playlist, Track } from './music';

let KEY = '';
export const setKey = (k: string) => { KEY = k; };
export const getKey = () => KEY;

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, cache: 'no-store', headers: KEY ? { 'X-Tablero-Key': KEY } : {} };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
  }
  const r = await fetch(url, init);
  if (!r.ok) {
    let msg = `${r.status}`;
    try { msg = (await r.json()).error || msg; } catch { /* not JSON */ }
    throw Object.assign(new Error(msg), { status: r.status });
  }
  return r.json() as Promise<T>;
}

export const imageUrl = (m: ImageMeta) => `/img/${m.file}`;
/** A lighter copy (tablero.py makes them): 256 / 1024 px at most, or 'full' (a big picture as a lighter
 *  file, same size). Small pictures and SVGs: the picture itself. */
export function imageSmallUrl(m: ImageMeta, size: 256 | 1024 | 'full'): string {
  const big = Math.max(m.width || 0, m.height || 0);
  if (m.file.endsWith('.svg') || m.file.endsWith('.gif') || (size !== 'full' && big && big <= size)) return imageUrl(m);
  return `/img/${m.file}?w=${size}`;
}
/** Worth a first, quick look before the whole picture */
export const needsPreview = (m: ImageMeta) => !m.tileset && !m.file.endsWith('.svg') && !m.file.endsWith('.gif') && Math.max(m.width || 0, m.height || 0) > 1024;
/** A player's own models, kept in their browser (localmodels.ts): id → its .glb and thumbnail (blob: URLs) */
export const localModelUrls = new Map<string, { main: string; thumb: string }>();
const NO_THUMB = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><text x="32" y="44" font-size="34" text-anchor="middle">🧊</text></svg>');
export const modelFileUrl = (id: string, file: string) => (id.startsWith('local-') ? localModelUrls.get(id)?.main || '' : `/models/${id}/${encodeURIComponent(file)}`);
export const modelThumbUrl = (id: string) => (id.startsWith('local-') ? localModelUrls.get(id)?.thumb || NO_THUMB : `/models/${id}/thumb.png`);
export const slabThumbUrl = (id: string) => `/slabs/${id}.jpg`;
export const modelTopUrl = (id: string, v: number) => `/models/${id}/top.png?v=${v}`;

export const api = {
  gmKey: () => call<{ key: string; lan: string }>('GET', '/api/gm-key'),
  join: (code: string, name: string, key?: string) => call<JoinInfo>('POST', '/api/join', { code, name, key }),
  /** (a player) their character's portrait and stat block, kept in the room (null: none) */
  setProfile: (p: { portrait?: string | null; sheet?: string | null; bars?: Profile['bars'] | null; pid?: string; edited?: boolean }) => call<Profile>('POST', '/api/me/profile', p),
  images: () => call<ImageMeta[]>('GET', '/api/images'),
  models: () => call<ModelMeta[]>('GET', '/api/models'),
  uploadModel: (files: File[], main: string, thumb: Blob | null, meta: { name: string; category: string; kind?: string; dims?: number[] }) => {
    const fd = new FormData();
    if (meta.kind) fd.append('kind', meta.kind);
    if (meta.dims) fd.append('dims', JSON.stringify(meta.dims));
    for (const f of files) fd.append('files', f, f.name);
    fd.append('main', main);
    if (thumb) fd.append('thumb', thumb, 'thumb.png');
    fd.append('name', meta.name);
    fd.append('category', meta.category);
    return call<ModelMeta>('POST', '/api/models', fd);
  },
  updateModel: (id: string, patch: Partial<Pick<ModelMeta, 'name' | 'category' | 'tags' | 'scale' | 'kind' | 'dims' | 'image' | 'sheet'>>) => call<ModelMeta>('PATCH', `/api/models/${id}`, patch),
  uploadModelTop: (id: string, png: Blob) => { const fd = new FormData(); fd.append('file', png, 'top.png'); return call<ModelMeta>('POST', `/api/models/${id}/top`, fd); },
  deleteModel: (id: string) => call<{ ok: boolean }>('DELETE', `/api/models/${id}`),
  slabs: () => call<SlabMeta[]>('GET', '/api/slabs'),
  slab: (id: string) => call<SlabData>('GET', `/api/slabs/${id}`),
  saveSlab: (data: SlabData & { name: string; w: number; h: number; layers: string[] }, thumb: Blob | null) => {
    const fd = new FormData();
    fd.append('data', new Blob([JSON.stringify(data)], { type: 'application/json' }), 'slab.json');
    if (thumb) fd.append('thumb', thumb, 'thumb.jpg');
    return call<SlabMeta>('POST', '/api/slabs', fd);
  },
  renameSlab: (id: string, name: string) => call<SlabMeta>('PATCH', `/api/slabs/${id}`, { name }),
  deleteSlab: (id: string) => call<{ ok: boolean }>('DELETE', `/api/slabs/${id}`),
  upload: (file: Blob, meta: { name: string; category: string; width: number; height: number; tags?: string[] }) => {
    const fd = new FormData();
    if (meta.tags?.length) fd.append('tags', meta.tags.join(','));
    fd.append('file', file, (file as File).name || `${meta.name}.png`);
    fd.append('name', meta.name);
    fd.append('category', meta.category);
    fd.append('width', String(meta.width));
    fd.append('height', String(meta.height));
    return call<ImageMeta>('POST', '/api/images', fd);
  },
  updateImage: (id: string, patch: Partial<Pick<ImageMeta, 'name' | 'category' | 'tags' | 'sheet' | 'tileset' | 'rule' | 'givenTo'>> | { tileset: null }) =>
    call<ImageMeta>('PATCH', `/api/images/${id}`, patch),
  tileTags: () => call<TileTagCategory[]>('GET', '/api/tiletags'),
  saveTileTags: (cats: TileTagCategory[]) => call<TileTagCategory[]>('PUT', '/api/tiletags', cats),
  replaceImage: (id: string, file: Blob, width: number, height: number, tile?: number) => {
    const fd = new FormData();
    fd.append('file', file, (file as File).name || 'imagen.png');
    fd.append('width', String(width));
    fd.append('height', String(height));
    if (tile) fd.append('tile', String(tile));
    return call<ImageMeta>('POST', `/api/images/${id}/file`, fd);
  },
  imageUsage: (id: string) => call<{ boards: string[] }>('GET', `/api/images/${id}/usage`),
  deleteImage: (id: string) => call<{ ok: boolean }>('DELETE', `/api/images/${id}`),
  sheets: () => call<SheetMeta[]>('GET', '/api/sheets'),
  sheet: (id: string) => call<SheetMeta & { data: unknown }>('GET', `/api/sheets/${encodeURIComponent(id)}`),
  uploadSheet: (data: unknown, name: string, owner?: string) => call<SheetMeta>('POST', '/api/sheets', { data, name, ...(owner ? { owner } : {}) }),
  updateSheet: (id: string, data: unknown) => call<SheetMeta>('PUT', `/api/sheets/${encodeURIComponent(id)}`, { data }),
  deleteSheet: (id: string) => call<{ ok: boolean }>('DELETE', `/api/sheets/${encodeURIComponent(id)}`),
  boards: () => call<BoardSummary[]>('GET', '/api/boards'),
  createBoard: (name: string, board?: Partial<Board>, campaign?: string) => call<Board>('POST', '/api/boards', { name, board, campaign }),
  campaigns: () => call<Campaign[]>('GET', '/api/campaigns'),
  createCampaign: (name: string) => call<Campaign>('POST', '/api/campaigns', { name }),
  renameCampaign: (id: string, name: string) => call<Campaign>('PATCH', `/api/campaigns/${id}`, { name }),
  deleteCampaign: (id: string) => call<{ ok: boolean }>('DELETE', `/api/campaigns/${id}`),
  setSceneTags: (bid: string, tags: string[]) => call<{ ok: boolean; tags: string[] }>('POST', `/api/boards/${bid}/tags`, { tags }),
  setCampaign: (bid: string, campaign: string) => call<{ ok: boolean }>('POST', `/api/boards/${bid}/campaign`, { campaign }),
  renameBoard: (id: string, name: string) => call<{ ok: boolean }>('POST', `/api/boards/${id}/rename`, { name }),
  duplicateBoard: (id: string) => call<{ id: string; name: string }>('POST', `/api/boards/${id}/duplicate`),
  board: (id: string) => call<Board>('GET', `/api/boards/${id}`),
  moveToScene: (to: string, players?: string[], tokens = true) => call<{ ok: boolean; room: boolean }>('POST', '/api/scenes/move', { to, players, tokens }),
  portal: (bid: string, portal: string, tokens: string[]) => call<{ ok: boolean; scene: string }>('POST', `/api/live/${bid}/portal`, { portal, tokens }),
  deleteBoard: (id: string) => call<{ ok: boolean }>('DELETE', `/api/boards/${id}`),
  share: () => call<ShareStatus>('GET', '/api/share'),
  shareDo: (action: ShareAction, extra: { code?: string; name?: string } = {}) => call<ShareStatus>('POST', '/api/share', { action, ...extra }),
  room: (bid: string) => call<RoomInfo>('GET', `/api/boards/${bid}/room`),
  openRoom: (bid: string) => call<RoomInfo>('POST', `/api/boards/${bid}/room`),
  closeRoom: (bid: string) => call<{ ok: boolean }>('DELETE', `/api/boards/${bid}/room`),
  /** (GM) this player is the same person as `into`: theirs becomes `into`'s, and their browser is `into` again */
  mergePlayer: (bid: string, pid: string, into: string) => call<{ ok: boolean; tokens: number }>('POST', `/api/boards/${bid}/players/${pid}/merge`, { into }),
  kick: (bid: string, pid: string) => call<{ ok: boolean }>('DELETE', `/api/boards/${bid}/players/${pid}`),
  changes: (bid: string, body: Changes & { cid: string }) =>
    call<{ ok: boolean; refused: (Board['items'][number] | { id: string; removed: true })[] }>('POST', `/api/live/${bid}/changes`, body),
  roll: (bid: string, body: { cid: string; terms: RollTerm[]; expr: string; label: string; token?: string; public?: boolean }) =>
    call<RollRecord>('POST', `/api/live/${bid}/roll`, body),
  effect: (bid: string, body: { action: 'add'; name: string; token?: string } | { action: 'del'; id: string }) =>
    call<unknown>('POST', `/api/live/${bid}/effect`, body),
  ruler: (bid: string, body: { cid: string; shape: unknown }) => call<{ ok: boolean }>('POST', `/api/live/${bid}/ruler`, body),
  ping: (bid: string, body: { cid: string; x: number; y: number; level: string }) => call<{ ok: boolean }>('POST', `/api/live/${bid}/ping`, body),
  musicLibrary: () => call<{ tracks: Track[]; playlists: Playlist[] }>('GET', '/api/music'),
  musicUpload: (file: Blob, name: string, duration: number) => {
    const fd = new FormData();
    fd.append('file', file, (file as File).name || `${name}.mp3`);
    fd.append('name', name);
    fd.append('duration', String(duration || 0));
    return call<Track>('POST', '/api/music', fd);
  },
  musicTrack: (id: string, patch: { name?: string; duration?: number }) => call<Track>('PATCH', `/api/music/tracks/${id}`, patch),
  musicTrackDelete: (id: string) => call<{ ok: boolean }>('DELETE', `/api/music/tracks/${id}`),
  musicPlaylistNew: (name: string) => call<Playlist>('POST', '/api/music/playlists', { name }),
  musicPlaylist: (id: string, patch: { name?: string; tracks?: string[] }) => call<Playlist>('PATCH', `/api/music/playlists/${id}`, patch),
  musicPlaylistDelete: (id: string) => call<{ ok: boolean }>('DELETE', `/api/music/playlists/${id}`),
  music: (bid: string, body: Record<string, unknown>) => call<Playback>('POST', `/api/live/${bid}/music`, body),
  vn: (bid: string, body: { on?: boolean; bg?: string | null }) => call<VNScene>('POST', `/api/live/${bid}/vn`, body),
  eventsUrl: (bid: string) => `/api/live/${bid}/events?key=${encodeURIComponent(KEY)}`,
};
