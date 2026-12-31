#!/usr/bin/env python3
"""
Tablero de Raldamain — a local token board for running games.

  Boards     a page with a grid and three layers (Mapa, Tokens, GM) holding images,
             pencil strokes and texts you can move, resize, rotate, pan and zoom.
  Biblioteca every image dropped or pasted onto the board, with a name, a category
             and tags for filtering. Each player has their own.
  Salas      the GM opens a room for a board and shares its invite code; players join
             at /jugar with the code and a name, and everyone sees the board change live.
  Tiradas    dice are rolled here, not in the browser, and kept per board: the GM sees
             every roll of the game (players' and their own NPCs'), a player only their own.
  Fichas     stat blocks tied to tokens: the Taller's characters (data/statblocks), the
             Bestiario's creatures (data/creatures) or uploaded .json files. A token's
             sheet opens in a window over the board (/ficha, drawn by the website's own
             stat block code) and its values roll in the Dados tab. Tokens carry bars
             for Impactos and Chi, filled from the sheet and changed during play.

Who may do what is checked here, not in the browser:
  GM       everything (the page at / gets the GM key, but only from this computer).
  Players  the Tokens layer only (they never receive the GM layer); they add their own
           tokens, drawings and texts and can change, delete and share only the items
           they control. The GM, and whoever controls a token, can give its control to
           other players. Players open only the sheets of the tokens they control (and
           the ones they uploaded); other tokens reach them without sheet and without
           bars (unless the GM shows a token's bars to everyone). The GM sees them all.

Live sync: every open board is a session kept in memory. Browsers get its changes as
Server-Sent Events (/api/live/<board>/events) and send theirs as small batches
(/api/live/<board>/changes: items added or changed, items removed, board settings).
The session saves the board to disk a moment after each change.

The client is TypeScript + PixiJS (tools/tablero/, built with Vite). This server keeps
it built (`vite build --watch`, so edits to tools/tablero/src show up on their own) and
stores everything under tools/tablero/storage/:
    images/<id>.<ext>    the uploaded images (the same image uploaded twice is stored once)
    library.json         their metadata: name, category, tags, size, owner (player id)
    boards/<id>.json     each board (a scene: its levels, portals, arrival point, tile palette)
    tiles/<id>.json      its painted tiles (apart: only written when they change)
    rooms.json           invite codes: the party's scene, and the players (name, colour, private
                         key, and their own scene if the GM split the party)
    rolls/sala-<code>.json  the room's dice rolls (the last 300; rolls/<board>.json without a room)
    music/<id>.<ext>     the GM's audio files · music.json: their names, lengths and the playlists
    sheets/<id>.json     uploaded stat blocks · sheets.json: their name, kind and owner
    gm_key               the GM's key

Escenas    each board is a scene. One room plays them all: the GM moves the party (or some
           players) to another scene and their tokens go with them; portals (stairs, doors)
           take tokens to another level of the scene, or to another scene. A scene has
           levels (floors, interiors), roofs that open when a token goes in, and tiles.
Música     the GM's audio files and playlists (🎵 tab). The server keeps each room's
           playback (track, second, playing, shuffle, repeat), moves on to the next
           track by itself, and tells every page in the room: they all play the same
           file from here, in step; each person sets their own volume.
Compartir  "🌐 Compartir" opens the board to the internet at https://tablero.raldamain.com
           through a Cloudflare Tunnel from this computer (tools/tablero_share.py).

Usage:  python tools/tablero.py   → http://localhost:5179   (players: /jugar)
        RALDAMAIN_NO_BROWSER=1 to not open the browser
        TABLERO_LAN=1 to let players on the same network join (http://<this PC's IP>:5179/jugar)
Needs:  pip install flask · Node.js (npm install runs on the first start)
"""

import hashlib
import ipaddress
import json
import os
import queue
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tablero_share  # noqa: E402  (the Cloudflare Tunnel: tablero.raldamain.com)
import raldamain_api  # noqa: E402  (the game's data, from the Raldamain API: raldamain.com/api/v1)

try:
    from flask import Flask, Response, abort, jsonify, request, send_from_directory
except ImportError:
    print("Flask no encontrado. Instálalo con:  pip install flask")
    sys.exit(1)

TOOLS = Path(__file__).resolve().parent
# ── the app for other GMs (tools/tablero_app.py, packaged with PyInstaller: tools/tablero_app_build.py) ──
# Its files come with it (res/: the built client, the sheet page, the website's stat block code), its
# campaign is the folder the GM picks (TABLERO_STORAGE), and the game's rules come only from the Raldamain
# API: the last answers are kept on disk for playing offline (API_CACHE), else the copy taken when the app
# was built (res/snapshot). No Taller characters (data/statblocks), no Vite, no live reload, no git.
#   TABLERO_APP=1 TABLERO_APP_RES=<a built res/ folder>   to try it from here
APP = tablero_share.APP
RES = Path(os.environ.get("TABLERO_APP_RES") or Path(getattr(sys, "_MEIPASS", TOOLS)) / "res") if APP else None
API_CACHE = tablero_share.APP_HOME / "cache" / "api"
SNAPSHOT = RES / "snapshot" if APP else None
CLIENT = RES / "tablero" if APP else TOOLS / "tablero"
DIST = CLIENT / "dist"
STORAGE = Path(os.environ.get("TABLERO_STORAGE") or CLIENT / "storage")  # TABLERO_STORAGE: elsewhere (tests; the app's campaign)
IMAGES = STORAGE / "images"
ESCENAS = STORAGE / "escenas"  # 📖 Escena of each room (open or not, its background)
LIBRARY = STORAGE / "library.json"
BOARDS = STORAGE / "boards"
ROOMS = STORAGE / "rooms.json"
GM_KEY = STORAGE / "gm_key"
ROLLS = STORAGE / "rolls"
TILES = STORAGE / "tiles"
TILE_TAGS = STORAGE / "tiletags.json"   # [{name, tags}]: the categories of the tiles' tags (Bioma, Material…)
CAMPAIGNS = STORAGE / "campaigns.json"   # [{id, name}]: sets of scenes (a board's "campaign")
MUSIC = STORAGE / "music"
MODELS = STORAGE / "models"              # 3D models: models/<id>/ holds the model, its materials and textures
MODEL_INDEX = STORAGE / "models.json"
SLABS = STORAGE / "slabs"                # 🧱 Losas: a level's pieces saved to be placed again (slabs/<id>.json, <id>.jpg)
SLAB_INDEX = STORAGE / "slabs.json"
MAX_SLAB = 8 * 1024 * 1024  # bytes (its pieces, as JSON)
MODEL_MAIN = {"obj", "fbx", "glb", "gltf"}                       # what a model is
MODEL_PARTS = {"mtl", "bin", "png", "jpg", "jpeg", "webp", "tga", "bmp", "gif"}   # what comes with it
MAX_MODEL = 120 * 1024 * 1024  # bytes, all its files together
MUSIC_INDEX = STORAGE / "music.json"
AUDIO_TYPES = {"audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav",
               "audio/wave": "wav", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/flac": "flac",
               "audio/x-flac": "flac", "audio/webm": "webm", "audio/opus": "opus"}
MAX_AUDIO = 80 * 1024 * 1024  # bytes
MAX_ROLLS = 300
SHEETS = STORAGE / "sheets"
SHEET_INDEX = STORAGE / "sheets.json"
SITE = RES / "site" if APP else TOOLS.parent   # the website: its stat block code and data
FICHA = CLIENT / "ficha"                 # the sheet window's page
REPO_SHEETS = {} if APP else {"pj": SITE / "data" / "statblocks", "cr": SITE / "data" / "creatures"}
SITE_URL = raldamain_api.API.split("/api/", 1)[0] if raldamain_api.API.startswith("http") else "https://raldamain.com"
SHEET_ID_RE = re.compile(r"^(pj|cr|up):[A-Za-z0-9_-]{1,80}$")
MAX_SHEET = 2 * 1024 * 1024  # bytes
PORT = 5179
LAN = os.environ.get("TABLERO_LAN") == "1"

ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
IMAGE_TYPES = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg"}
MAX_IMAGE = 40 * 1024 * 1024  # bytes
PLAYER_COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#42d4f4", "#f032e6", "#bfef45", "#fabed4", "#dcbeff"]
BOARD_SETTINGS = ("name", "width", "height", "background", "grid", "fog", "round",  # (fog: hidden areas, lighting, walls; round: ⏱)
                  "levels", "portals", "arrival", "tilesets", "tileSpans", "sky", "vn")  # floors · stairs and doors to other levels or scenes · where arrivals appear · the tile palette · big tiles' sizes
# tiles: chunks of 16×16 cells, "<level>|<layer>|<cx>|<cy>" → 256 cells of 4 characters each (tiles.ts encodes them)
TILE_KEY_RE = re.compile(r"^[a-z0-9_-]{1,24}\|(floor|walls|deco|roof)\|-?\d{1,4}\|-?\d{1,4}$")
TILE_CHUNK_RE = re.compile(r"^[A-Za-z0-9_-]{1024}$")

app = Flask(__name__)
_lock = threading.Lock()  # library.json and rooms.json writes


def _read(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _write(path: Path, data) -> None:
    """Atomic: a crash mid-write never leaves half a file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _slug(text: str) -> str:
    import unicodedata
    t = unicodedata.normalize("NFD", str(text or "")).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", t).strip("-")[:40] or "tablero"


def _clean_tags(tags) -> list[str]:
    out = []
    for t in tags if isinstance(tags, list) else str(tags or "").split(","):
        t = str(t).strip()
        if t and t.lower() not in [x.lower() for x in out]:
            out.append(t[:40])
    return out


# ─────────────────────────────────────────────────────────────── who is asking

def gm_key() -> str:
    key = GM_KEY.read_text(encoding="utf-8").strip() if GM_KEY.exists() else ""
    if not key:
        key = secrets.token_urlsafe(24)
        STORAGE.mkdir(parents=True, exist_ok=True)
        GM_KEY.write_text(key, encoding="utf-8")
    return key


def rooms() -> dict:
    return _read(ROOMS, {})


def _has_key(p: dict, key: str) -> bool:
    """This player's key, or one of their other browsers' (kept when two of them were joined)"""
    return bool(key) and any(secrets.compare_digest(key, k) for k in [p.get("key", ""), *(p.get("keys") or [])] if k)


def _online_players() -> set:
    return {pid for s in list(SESSIONS.values()) for (_, role, pid) in list(s.subs.values()) if role == "player"}


def who():
    """('gm', None, None) · ('player', player id, room code) · None, from the request's key."""
    key = request.headers.get("X-Tablero-Key") or request.args.get("key") or ""
    if not key:
        return None
    if secrets.compare_digest(key, gm_key()):
        return ("gm", None, None)
    for code, room in rooms().items():
        for pid, p in (room.get("players") or {}).items():
            if _has_key(p, key):
                return ("player", pid, code)
    return None


def need_gm():
    w = who()
    if not w or w[0] != "gm":
        abort(403)
    return w


def player_scene(room: dict, pid: str | None) -> str:
    """The scene (board) a player of the room is in: their own, if the GM split the party, else the room's."""
    p = (room.get("players") or {}).get(pid) or {}
    return p.get("board") or room.get("board") or ""


def room_of(bid: str, all_rooms: dict | None = None) -> str:
    """The room playing this scene: the party is there, or some of its players."""
    for code, r in (rooms() if all_rooms is None else all_rooms).items():
        if r.get("board") == bid or any(p.get("board") == bid for p in (r.get("players") or {}).values()):
            return code
    return ""


def room_for(bid: str, all_rooms: dict | None = None) -> str:
    """room_of, or else the GM's room (usually the only one): the scenes the GM prepares belong to it too."""
    all_rooms = rooms() if all_rooms is None else all_rooms
    return room_of(bid, all_rooms) or next(iter(all_rooms), "")


def need_board(bid: str):
    """The GM, or a player of a room who is in this scene."""
    w = who()
    if not w:
        abort(403)
    if w[0] == "player" and player_scene(rooms().get(w[2]) or {}, w[1]) != bid:
        abort(403)
    return w


# set by a proxy or tunnel in front of this server: such a request came from elsewhere
PROXY_HEADERS = ("Cf-Connecting-Ip", "Cf-Ray", "Cdn-Loop", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-Ip", "Forwarded")


def _local_request() -> bool:
    """From this computer, by its own name: not someone on the network, nor a request that
    reached it through the tunnel (cloudflared also connects from this computer)."""
    try:
        loopback = ipaddress.ip_address(request.remote_addr or "").is_loopback
    except ValueError:
        loopback = False
    host = (request.host or "").rsplit(":", 1)[0].strip("[]").lower()
    proxied = any(h in request.headers for h in PROXY_HEADERS)
    return loopback and host in ("localhost", "127.0.0.1", "::1") and not proxied


def lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))  # no packet is sent: it only picks the network interface
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return "127.0.0.1"


# ─────────────────────────────────────────────────────────────── client

# ── is the build whole? ──
# vite --watch rewrites dist/ in place, and a rebuild can end with some of its files missing (2026-11-10:
# the page loaded and then waited forever for a piece of its drawing engine). Every file the page asks for,
# and every one those import, must be there; if not, it is built again here and the page waits for it.
_build_state = {"key": None, "ok": True}
_building = threading.Lock()


def _build_files_missing() -> list[str]:
    page, app_dir = DIST / "index.html", DIST / "app"
    try:
        key = (page.stat().st_mtime_ns, tuple(sorted((p.name, p.stat().st_size) for p in app_dir.iterdir())))
    except OSError:
        return ["index.html"]
    if key == _build_state["key"]:
        return _build_state["missing"]
    todo = re.findall(r'/app/([A-Za-z0-9_.-]+\.(?:js|css))', page.read_text(encoding="utf-8", errors="ignore"))
    seen, missing = set(), []
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        f = app_dir / name
        if not f.is_file():
            missing.append(name)
            continue
        if name.endswith(".js"):   # what it imports (./x.js) and preloads ("app/x.js")
            text = f.read_text(encoding="utf-8", errors="ignore")
            todo += re.findall(r'["\'`]\./([A-Za-z0-9_.-]+\.(?:js|css))["\'`]', text)
            todo += re.findall(r'["\'`]app/([A-Za-z0-9_.-]+\.(?:js|css))["\'`]', text)
    _build_state.update(key=key, missing=missing)
    return missing


def _rebuild_client():
    """A full build (in the background, one at a time): the page shows «Preparando…» meanwhile"""
    if not _building.acquire(blocking=False):
        return
    def run():
        try:
            npm = _npm()
            if npm:
                print(" ⚠ compilación incompleta: compilando el Tablero de nuevo…", flush=True)
                subprocess.run([npm, "run", "build"], cwd=CLIENT, check=False, capture_output=True)
        finally:
            _building.release()
    threading.Thread(target=run, daemon=True).start()


def _preparing(note=""):
    return Response("<!doctype html><html><head><meta http-equiv='refresh' content='4'></head>"
                    "<body style='background:#111;color:#ddd;font-family:sans-serif;padding:2rem'>"
                    "<h2 style='color:#fff200'>Preparando el Tablero…</h2><p>Compilando el cliente" + note + ". "
                    "Esta página se recargará sola.</p></body></html>", mimetype="text/html",
                    headers={"Cache-Control": "no-store", "CDN-Cache-Control": "no-store"})


def _page():
    page = DIST / "index.html"
    if page.exists():
        _build_state.pop("gone", None)
    missing = _build_files_missing() if page.exists() else []
    if missing:   # being written right now? a moment, then build it whole
        for _ in range(16):
            time.sleep(0.5)
            missing = _build_files_missing()
            if not missing:
                break
        if missing:
            _rebuild_client()
            return _preparing(" (faltaban " + ", ".join(missing[:3]) + ")")
    if not page.exists():
        # (vite --watch empties dist/ first; one stuck there — 2026-11-15, after a package changed under it —
        # would leave the page waiting forever: after 20 s it is built here)
        since = _build_state.setdefault("gone", time.time())
        if time.time() - since > 20:
            _rebuild_client()
        return _preparing(" (la primera vez tarda un poco)")
    # (the build's files keep their own /app/ addresses: vite's loader asks for them there too, and two
    # addresses for one script load it twice. What keeps caches right: this page is never kept, a missing
    # file is waited for and its "not found" never kept, and each build names its files anew)
    html = page.read_text(encoding="utf-8").replace("</body>", _PAGE_GUARD + "</body>", 1)
    return Response(html, mimetype="text/html",
                    headers={"Cache-Control": "no-store", "CDN-Cache-Control": "no-store"})


def _build_stamp() -> str:
    try:
        return str(int((DIST / "index.html").stat().st_mtime))
    except OSError:
        return "0"


# The page checks itself: no styles or no app after a while (a file that didn't arrive) → it reloads once
# (at most once a minute), and if that doesn't help it says so instead of staying white.
_PAGE_GUARD = """<script>(function () {
  var K = 'tablero-reload';
  function bad() {
    var styled = getComputedStyle(document.documentElement).getPropertyValue('--gold').trim() !== '';
    return !styled || !window.tablero || !window.tablero.ready;
  }
  addEventListener('load', function () { var tries = 0; (function check() {   // (once every file arrived, or failed)
    if (!bad()) return;
    if (++tries < 20) { setTimeout(check, 1000); return; }   // (the app still starting: up to 20 s)
    var last = 0; try { last = +sessionStorage.getItem(K) || 0; } catch (e) {}
    if (Date.now() - last > 60000) { try { sessionStorage.setItem(K, Date.now()); } catch (e) {} location.reload(); return; }
    var d = document.createElement('div');
    d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#111;color:#eee;font:16px system-ui,sans-serif;display:grid;place-items:center;text-align:center;padding:2rem';
    d.innerHTML = '<div><h2 style="color:#fff200">El Tablero no se cargó bien</h2><p>Puede que se esté actualizando. Espera unos segundos y pulsa el botón.</p>'
      + '<button style="background:#fff200;border:0;border-radius:6px;padding:8px 18px;font-weight:700;cursor:pointer" onclick="location.reload()">Recargar</button></div>';
    document.body.appendChild(d);
  })(); });
})();</script>"""


@app.route("/")
def index():
    return _page()


@app.route("/jugar")
def player_page():
    return _page()


@app.route("/app/v<stamp>/<path:name>")
def client_assets_versioned(stamp, name):
    """A build's file (the page asks for them under its build's folder). Named by their content: kept
    for a long time by browsers and caches, as the next build's folder is another address."""
    resp = client_assets(name)
    if resp.status_code == 200:
        resp.headers["Cache-Control"] = "public, max-age=604800, immutable"
    return resp


@app.route("/app/<path:name>")
def client_assets(name):
    # being rebuilt (vite empties the folder first): wait for it rather than answer "not found"
    f = DIST / "app" / name
    for _ in range(60):
        if f.is_file():
            break
        time.sleep(0.25)
    if not f.is_file():   # (and that answer is never kept by a cache)
        return Response("no existe", status=404, mimetype="text/plain", headers={"Cache-Control": "no-store"})
    resp = send_from_directory(DIST / "app", name)
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/creador")
def creador_page():
    """The website's Creador de personajes: opened by the board (✎ Editar) on a token's stat block,
    which it gets and gives back by messages (its «Tablero» mode)."""
    resp = send_from_directory(SITE, "creador.html")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/<page>.html")
def site_page(page):
    """The app: the website's other pages (the Creador's links: Mesa de Pruebas, the menu) are raldamain.com's"""
    if not APP or not re.fullmatch(r"[\w-]{1,60}", page):
        abort(404)
    from flask import redirect
    qs = request.query_string.decode("utf-8", "ignore")
    return redirect(f"{SITE_URL}/{page}.html" + (f"?{qs}" if qs else ""), code=302)


@app.route("/ficha")
def sheet_page():
    """The sheet window (an iframe): the website's stat block, filled in by the board page."""
    resp = send_from_directory(FICHA, "index.html")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/ficha/<path:name>")
def sheet_page_files(name):
    resp = send_from_directory(FICHA, name)
    resp.headers["Cache-Control"] = "no-cache"
    return resp


# the website's files the stat block reads: fresh for 2 minutes, then used while checked again in the background
SITE_CACHE = "public, max-age=120, stale-while-revalidate=86400"


@app.route("/assets/<path:name>")
def site_assets(name):
    """The website's scripts, styles and pictures (the stat block code), read-only.
    (A client built before its files moved to /app still finds them here.)"""
    old_build = DIST / "assets"
    if (old_build / name).is_file():
        resp = send_from_directory(old_build, name)
    elif APP and not (SITE / "assets" / name).is_file():
        # (the app carries the stat block's code and styles; pictures, like the creatures', are the website's)
        from flask import redirect
        return redirect(f"{SITE_URL}/assets/{name}", code=302)
    else:
        resp = send_from_directory(SITE / "assets", name)
    resp.headers["Cache-Control"] = SITE_CACHE
    return resp


def _strip_links(items):
    """A list from the API as its file was (without the url / image_url the API adds)"""
    return [{k: v for k, v in e.items() if k not in ("url", "image_url")} for e in items] if isinstance(items, list) else items


# the website's data files the stat block code asks for → the Raldamain API's answer (and how to make it the file again)
_DATA_API = [
    (re.compile(r"ranks_list\.json"), lambda m: "ranks", _strip_links),
    (re.compile(r"ranks/([^/]+)\.json"), lambda m: f"ranks/{m[1]}", None),
    (re.compile(r"creatures_list\.json"), lambda m: "creatures", _strip_links),
    (re.compile(r"creatures/([^/]+)\.json"), lambda m: f"creatures/{m[1]}", None),
    (re.compile(r"statblocks/([^/]+)\.json"), lambda m: f"statblocks/{m[1]}", None),
    (re.compile(r"equipment_list\.json"), lambda m: "items", _strip_links),
    (re.compile(r"equipment/([^/]+)\.json"), lambda m: f"items/{m[1]}", None),
    (re.compile(r"builder/([^/]+)\.json"), lambda m: f"builder/{m[1]}", None),
    (re.compile(r"status_effects\.json"), lambda m: "status-effects", lambda l: {"effects": _strip_links(l)}),
]


API_PATH_RE = re.compile(r"^[\w-]{1,80}(/[\w-]{1,80})?$")   # (a file name, never a way out of the folder)
_cache_written: dict[str, int] = {}


def api_get(path: str):
    """raldamain_api.get. In the app, each answer is also kept on disk: without internet, the last one
    (else the one in the app's snapshot) — raises Unavailable only when there is none."""
    if not APP:
        return raldamain_api.get(path)
    if not API_PATH_RE.fullmatch(path):
        return None
    f = API_CACHE / f"{path}.json"
    try:
        d = raldamain_api.get(path)
    except raldamain_api.Unavailable:
        for p in (f, SNAPSHOT / f"{path}.json"):
            if p.is_file():
                try:
                    return json.loads(p.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    pass
        raise
    if d is not None and _cache_written.get(path) != id(d):   # (the same answer is reused for a minute: written once)
        try:
            _write(f, d)
            _cache_written[path] = id(d)
        except OSError:
            pass
    return d


def data_from_api(name: str):
    """A data/ file's content from the Raldamain API; None when the API doesn't have it (not published,
    or not something it serves) or can't be reached: then the local file."""
    for rx, path, shape in _DATA_API:
        m = rx.fullmatch(name)
        if m:
            if APP and path(m).startswith("statblocks"):   # (the Taller's characters stay out of the app)
                return None
            try:
                d = api_get(path(m))
            except raldamain_api.Unavailable:
                return None
            return None if d is None else (shape(d) if shape else d)
    return None


@app.route("/data/<path:name>")
def site_data(name):
    """The website's public data (ranks, equipment…) that the character stat block reads: from the
    Raldamain API (what the website publishes), else the local file (offline; GM-only things)."""
    if not name.endswith(".json"):
        abort(404)
    d = data_from_api(name)
    if d is not None:
        resp = jsonify(d)
        resp.headers["X-Raldamain-Source"] = "api"
    elif APP:   # (the app has no data/ of its own: only what the API publishes)
        return jsonify({"error": "no está en la API de Raldamain"}), 404
    else:
        resp = send_from_directory(SITE / "data", name)
        resp.headers["X-Raldamain-Source"] = "local"
    # checked on every load (unchanged: a 304, nothing sent), so an item just added in the
    # editors shows up the first time the Creador opens, not one load late (stale-while-revalidate)
    resp.headers["Cache-Control"] = "no-cache"
    if not resp.get_etag()[0]:
        resp.direct_passthrough = False
        resp.add_etag()
    return resp.make_conditional(request)


@app.route("/dice/<path:name>")
def dice_images(name):
    """The website's dice pictures (website_new/dice), for the Dados tab."""
    return send_from_directory(SITE / "dice", name)


# what each kind of picture is (Windows' own list may not know them: a browser then refuses them, with nosniff)
IMAGE_MIME = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp", "gif": "image/gif", "svg": "image/svg+xml", "avif": "image/avif"}

# Smaller copies of the pictures (WebP, made once and kept): ?w=256 for the library's thumbnails,
# ?w=1024 for the board's first look (then the picture itself), ?w=full for a big picture as a
# lighter file of the same size (a 35 MB map PNG is a few MB of WebP). Small pictures: the original.
PREVIEWS = IMAGES / "_previews"
PREVIEW_SIZES = {"256": 256, "1024": 1024, "full": 0}
FULL_REENCODE = 3 * 1024 * 1024  # 'full' only for originals bigger than this
_preview_locks: dict = {}


def _preview(name: str, size: str):
    """The copy of IMAGES/name at that size (made the first time it is asked for), or None: the original will do."""
    w = PREVIEW_SIZES.get(size or "")
    src = IMAGES / name
    if w is None or "/" in name or "\\" in name or not src.is_file() or src.suffix.lower() in (".svg", ".gif"):
        return None
    out = PREVIEWS / f"{src.stem}-{size}.webp"
    if out.is_file():
        return out
    if not w and src.stat().st_size <= FULL_REENCODE:
        return None
    with _lock:
        lk = _preview_locks.setdefault(out.name, threading.Lock())
    with lk:
        if out.is_file():
            return out
        try:
            from PIL import Image
            with Image.open(src) as im:
                if w and max(im.size) <= w:
                    return None
                alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
                im = im.convert("RGBA" if alpha else "RGB")
                im.thumbnail((w or 16383, w or 16383), Image.LANCZOS)
                PREVIEWS.mkdir(parents=True, exist_ok=True)
                tmp = PREVIEWS / f"{out.stem}.{os.getpid()}.tmp"
                im.save(tmp, "WEBP", quality=80 if w else 90, method=4)
            os.replace(tmp, out)
            return out
        except Exception as e:  # (a picture Pillow can't read: the original)
            print(f"[tablero] sin copia reducida de {name}: {e}", flush=True)
            return None


def _warm_previews(names, delay=0.0):
    """Make the copies ahead (in the background): the first player to ask doesn't wait for them"""
    def run():
        time.sleep(delay)
        for n in names:
            for size in PREVIEW_SIZES:
                _preview(n, size)
    threading.Thread(target=run, daemon=True, name="previews").start()


@app.route("/img/<name>")
def image_file(name):
    small = _preview(name, request.args.get("w", "")) if request.args.get("w") else None
    if small:
        resp = send_from_directory(PREVIEWS, small.name, mimetype="image/webp")
    else:
        resp = send_from_directory(IMAGES, name, mimetype=IMAGE_MIME.get(Path(name).suffix.lower().lstrip(".")))
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"  # named by content: never changes
    # an uploaded picture is only ever a picture: an SVG opened on its own runs no script
    resp.headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    return resp


@app.route("/api/gm-key")
def api_gm_key():
    """Only the page opened on this computer (localhost) becomes the GM."""
    if not _local_request():
        return jsonify({"error": "El modo GM solo se abre desde el ordenador del GM. Para jugar, entra en /jugar."}), 403
    return jsonify({"key": gm_key(), "lan": f"http://{lan_ip()}:{PORT}" if LAN else ""})


# ─────────────────────────────────────────────────────────────── image library

def _visible_image_ids(code: str, pid: str) -> set:
    bid = player_scene(rooms().get(code) or {}, pid)
    if not bid or not (BOARDS / f"{bid}.json").exists():
        return set()
    b = session(bid).visible("player")
    scene = {hub_for(bid).vn.get("bg")}  # 📖 Escena: the room's background
    return ({it.get(k) for it in b["items"] for k in ("image", "portrait") if it.get(k)} | set(b.get("tilesets") or []) | scene) - {None}


@app.route("/api/images")
def api_images():
    w = who()
    if not w:
        abort(403)
    lib = _read(LIBRARY, [])
    if w[0] == "player":  # their own images, the ones the GM gave them, and the ones on the board they can see
        shown = _visible_image_ids(w[2], w[1])
        lib = [m for m in lib if m.get("owner") == w[1] or w[1] in (m.get("givenTo") or []) or m.get("id") in shown]
    return jsonify(lib)


@app.route("/api/images/<iid>")
def api_image_meta(iid):
    if not who():
        abort(403)
    meta = next((m for m in _read(LIBRARY, []) if m.get("id") == iid), None)
    return jsonify(meta) if meta else (jsonify({"error": "no existe"}), 404)


@app.route("/api/images", methods=["POST"])
def api_image_upload():
    """multipart: file (+ name, category, tags, width, height). The same image twice is stored once."""
    w = who()
    if not w:
        abort(403)
    owner = w[1] if w[0] == "player" else None
    f = request.files.get("file")
    if not f:
        return jsonify({"error": "falta la imagen"}), 400
    data = f.read(MAX_IMAGE + 1)
    if len(data) > MAX_IMAGE:
        return jsonify({"error": "la imagen pasa de 40 MB"}), 400
    ext = IMAGE_TYPES.get((f.mimetype or "").lower())
    if not ext:
        guess = Path(f.filename or "").suffix.lower().lstrip(".")
        ext = {"jpeg": "jpg"}.get(guess, guess)
        if ext not in IMAGE_TYPES.values():
            return jsonify({"error": f"tipo de archivo no admitido ({f.mimetype or guess})"}), 400
    sha = hashlib.sha1(data).hexdigest()
    with _lock:
        lib = _read(LIBRARY, [])
        # the same picture: reuse the file; a player still gets their own library entry
        same = next((m for m in lib if m.get("sha1") == sha and m.get("owner") == owner), None)
        if same:
            return jsonify({**same, "duplicate": True})
        stored = next((m for m in lib if m.get("sha1") == sha), None)
        iid = sha[:16] if owner is None else f"{sha[:12]}-{owner}"
        file = stored["file"] if stored else f"{sha[:16]}.{ext}"
        if not stored:
            IMAGES.mkdir(parents=True, exist_ok=True)
            (IMAGES / file).write_bytes(data)
            _warm_previews([file])
        name = (request.form.get("name") or Path(f.filename or "imagen").stem or "imagen").strip()[:80]
        meta = {"id": iid, "file": file, "sha1": sha, "name": name,
                "category": (request.form.get("category") or "Otros").strip()[:40],
                "tags": _clean_tags(request.form.get("tags") or ""),
                "width": int(float(request.form.get("width") or 0)), "height": int(float(request.form.get("height") or 0)),
                "created": time.time()}
        if owner:
            meta["owner"] = owner
        lib.append(meta)
        _write(LIBRARY, lib)
    return jsonify(meta)


def _own_image(iid: str, w):
    lib = _read(LIBRARY, [])
    meta = next((m for m in lib if m.get("id") == iid), None)
    if not meta:
        abort(404)
    if w[0] == "player" and meta.get("owner") != w[1]:
        abort(403)
    return lib, meta


@app.route("/api/images/<iid>", methods=["PATCH"])
def api_image_update(iid):
    w = who()
    if not w:
        abort(403)
    body = request.get_json(force=True) or {}
    with _lock:
        lib, meta = _own_image(iid, w)
        if "name" in body:
            meta["name"] = str(body["name"]).strip()[:80] or meta["name"]
        if "category" in body:
            meta["category"] = str(body["category"]).strip()[:40] or "Otros"
        if "tags" in body:
            meta["tags"] = _clean_tags(body["tags"])
        if "sheet" in body:  # the stat block its tokens get
            sid = str(body["sheet"] or "")
            if sid and not _sheet_choosable(sid, w):
                return jsonify({"error": "esa ficha no es tuya"}), 403
            if sid:
                meta["sheet"] = sid
            else:
                meta.pop("sheet", None)
        if "givenTo" in body and w[0] == "gm":  # (GM) 🎁 given to these players: in their libraries, to place it and see its sheet
            pids = [p for p in (body["givenTo"] or []) if isinstance(p, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,40}", p)]
            if pids:
                meta["givenTo"] = sorted(set(pids))[:50]
            else:
                meta.pop("givenTo", None)
        if "tileset" in body:  # a tileset: its tile size, and the tiles that block sight (walls)
            ts = body["tileset"]
            if isinstance(ts, dict) and isinstance(ts.get("size"), (int, float)) and 4 <= ts["size"] <= 1024:
                solid = {int(i) for i in ts.get("solid") or [] if isinstance(i, int) and 0 <= i < 65536}
                meta["tileset"] = {"size": int(ts["size"]), "solid": sorted(solid)}
            else:
                meta.pop("tileset", None)
        if "span" in body:  # a single tile's default size on the board: [w, h] squares
            sp = body["span"]
            if isinstance(sp, list) and len(sp) == 2 and all(isinstance(n, int) and 1 <= n <= 8 for n in sp) and sp != [1, 1]:
                meta["span"] = sp
            else:
                meta.pop("span", None)
        if "rule" in body:  # a single tile: what it is (the layer it goes on, if it blocks sight)
            rule = str(body["rule"] or "")
            if rule in TILE_RULES:
                meta["rule"] = rule
            else:
                meta.pop("rule", None)
        _write(LIBRARY, lib)
    return jsonify(meta)


# ─────────────────────────────────────────────────────────────── single tiles' tags (GM)

TILE_RULES = ("ground", "barrier", "prop", "obstacle", "roof")   # tiles.ts TILE_RULES
DEFAULT_TILE_TAGS = [
    {"name": "Bioma", "tags": ["naturaleza", "bosque", "mazmorra", "cueva", "ciudad", "interior", "nieve", "desierto", "pantano"]},
    {"name": "Material", "tags": ["piedra", "madera", "hierba", "tierra", "agua", "arena", "ladrillo", "metal"]},
]


@app.route("/api/tiletags")
def api_tile_tags():
    need_gm()
    return jsonify(_read(TILE_TAGS, DEFAULT_TILE_TAGS))


@app.route("/api/tiletags", methods=["PUT"])
def api_tile_tags_save():
    """[{name, tags}]: the tag categories, in order"""
    need_gm()
    body = request.get_json(force=True)
    if not isinstance(body, list):
        return jsonify({"error": "se esperaba una lista"}), 400
    out, names = [], set()
    for c in body[:40]:
        if not isinstance(c, dict):
            continue
        name = clean_name(c.get("name"), 40)
        if not name or name.lower() in names:
            continue
        names.add(name.lower())
        out.append({"name": name, "tags": [t.lower() for t in _clean_tags(c.get("tags") or [])][:80]})
    with _lock:
        _write(TILE_TAGS, out)
    return jsonify(out)


@app.route("/api/images/<iid>/file", methods=["POST"])
def api_image_replace(iid):
    """multipart: file, width, height (+ tile: a single tile's new side). The image keeps its id,
    so whatever uses it (tokens, painted tiles) shows the new picture, for everyone."""
    w = who()
    if not w:
        abort(403)
    f = request.files.get("file")
    if not f:
        return jsonify({"error": "falta la imagen"}), 400
    data = f.read(MAX_IMAGE + 1)
    if len(data) > MAX_IMAGE:
        return jsonify({"error": "la imagen pasa de 40 MB"}), 400
    ext = IMAGE_TYPES.get((f.mimetype or "").lower())
    if not ext:
        return jsonify({"error": f"tipo de archivo no admitido ({f.mimetype})"}), 400
    sha = hashlib.sha1(data).hexdigest()
    with _lock:
        lib, meta = _own_image(iid, w)
        old = meta.get("file")
        stored = next((m for m in lib if m.get("sha1") == sha), None)
        file = stored["file"] if stored else f"{sha[:16]}.{ext}"
        if not stored:
            IMAGES.mkdir(parents=True, exist_ok=True)
            (IMAGES / file).write_bytes(data)
            _warm_previews([file])
        meta.update(file=file, sha1=sha, width=int(float(request.form.get("width") or 0)),
                    height=int(float(request.form.get("height") or 0)))
        tile = int(float(request.form.get("tile") or 0))
        if meta.get("tileset") and 4 <= tile <= 1024:
            meta["tileset"]["size"] = tile
        _write(LIBRARY, lib)
        if old and old != file and not any(m.get("file") == old for m in lib):
            (IMAGES / old).unlink(missing_ok=True)
    for s in list(SESSIONS.values()):   # who has it on their board: the new picture
        b = s.board or {}
        on = iid in (b.get("tilesets") or []) or any(it.get("image") == iid for it in b.get("items") or [])
        s.send(lambda role, pid, on=on: _event("image", meta) if role == "gm" or on else None)
    return jsonify(meta)


def _boards_using(iid: str) -> list[str]:
    out = []
    for p in sorted(BOARDS.glob("*.json")):
        b = session(p.stem).board if p.stem in SESSIONS else _read(p, {})
        if any(it.get("image") == iid for it in b.get("items") or []):
            out.append(b.get("name") or p.stem)
    return out


@app.route("/api/images/<iid>/usage")
def api_image_usage(iid):
    w = who()
    if not w:
        abort(403)
    return jsonify({"boards": _boards_using(iid) if w[0] == "gm" else []})


@app.route("/api/images/<iid>", methods=["DELETE"])
def api_image_delete(iid):
    w = who()
    if not w:
        abort(403)
    with _lock:
        lib, meta = _own_image(iid, w)
        lib = [m for m in lib if m.get("id") != iid]
        _write(LIBRARY, lib)
        if not any(m.get("file") == meta["file"] for m in lib):  # nobody else uses the picture
            (IMAGES / meta["file"]).unlink(missing_ok=True)
    return jsonify({"ok": True})


# ─────────────────────────────────────────────────────────────── 3D models (Vista 3D)
# A model is one .obj / .fbx / .glb / .gltf with the files it needs (.mtl, .bin, textures), kept
# together in models/<id>/ under their own names (that is how the model asks for them), plus
# thumb.png: how it looks from above, drawn by the browser on upload (the library and 2D tokens show that).
#
# kind: "figure" (a token: on a base, may come with its 2D image and its stat block), "structure" (a
# building, a ruin, a tree…: placed on the map layer at its own proportions, dims, and in 2D drawn as
# top.png, its exact view from straight above, which the GM's browser makes the first time it's needed)
# "prop" (furniture and decor: as a structure, but placed at about a square) or "tile" (ground: grass,
# paving, a floor…: as a structure, but sunk into the floor, its top the ground others stand on).

MODEL_ID_RE = re.compile(r"^[a-f0-9]{16}$")
MODEL_FILE_RE = re.compile(r"^[A-Za-z0-9 _.()+-]{1,120}$")


def _model_file_name(name: str) -> str | None:
    """Only the file's own name (no folders), and nothing odd in it"""
    base = Path((name or "").replace("\\", "/")).name.strip()
    return base if MODEL_FILE_RE.match(base) and base not in (".", "..") else None


def _model_dims(v):
    """[x, y, z]: its size (in its own units), from the browser"""
    try:
        d = [float(x) for x in (json.loads(v) if isinstance(v, str) else v)][:3]
        return d if len(d) == 3 and all(0 < x < 1e7 for x in d) else None
    except (TypeError, ValueError):
        return None


def _models_seen_by(code: str, pid: str) -> set:
    bid = player_scene(rooms().get(code) or {}, pid)
    if not bid or not (BOARDS / f"{bid}.json").exists():
        return set()
    return {it.get("model") for it in session(bid).visible("player")["items"] if it.get("model")}


@app.route("/api/models")
def api_models():
    w = who()
    if not w:
        abort(403)
    lib = _read(MODEL_INDEX, [])
    if w[0] == "player":   # their own, and the ones on the board they can see
        shown = _models_seen_by(w[2], w[1])
        lib = [m for m in lib if m.get("id") in shown or m.get("owner") == w[1]]
    return jsonify(lib)


@app.route("/api/models", methods=["POST"])
def api_model_upload():
    """multipart: files (the model and what it needs), main (which one is the model), thumb (PNG),
    name, category, tags. The same set of files twice is stored once. A player's: theirs (a figure)."""
    w = who()
    if not w:
        abort(403)
    owner = w[1] if w[0] == "player" else None
    files = request.files.getlist("files")
    main = _model_file_name(request.form.get("main") or "")
    if not files or not main or Path(main).suffix.lower().lstrip(".") not in MODEL_MAIN:
        return jsonify({"error": "falta el modelo (.obj, .fbx, .glb o .gltf)"}), 400
    got: dict[str, bytes] = {}
    total = 0
    for f in files:
        name = _model_file_name(f.filename or "")
        ext = Path(name or "").suffix.lower().lstrip(".")
        if not name or ext not in MODEL_MAIN | MODEL_PARTS:
            return jsonify({"error": f"archivo no admitido: {f.filename}"}), 400
        data = f.read(MAX_MODEL + 1)
        total += len(data)
        if total > MAX_MODEL:
            return jsonify({"error": "el modelo y sus texturas pasan de 120 MB"}), 400
        got[name] = data
    if main not in got:
        return jsonify({"error": "el modelo no está entre los archivos"}), 400
    h = hashlib.sha1((owner or "").encode())   # (a player's copy is theirs, apart from anyone else's)
    for name in sorted(got):
        h.update(name.encode() + b"\0" + hashlib.sha1(got[name]).digest())
    mid = h.hexdigest()[:16]
    thumb = request.files.get("thumb")
    thumb_data = thumb.read(4 * 1024 * 1024 + 1) if thumb else b""
    with _lock:
        lib = _read(MODEL_INDEX, [])
        same = next((m for m in lib if m.get("id") == mid), None)
        if same:
            return jsonify({**same, "duplicate": True})
        folder = MODELS / mid
        folder.mkdir(parents=True, exist_ok=True)
        for name, data in got.items():
            (folder / name).write_bytes(data)
        if thumb_data and len(thumb_data) <= 4 * 1024 * 1024 and thumb_data[:8] == b"\x89PNG\r\n\x1a\n":
            (folder / "thumb.png").write_bytes(thumb_data)
        meta = {"id": mid, "name": (request.form.get("name") or Path(main).stem).strip()[:80] or "Modelo",
                "category": (request.form.get("category") or "Figuras").strip()[:40],
                "tags": _clean_tags(request.form.get("tags") or ""), "main": main, "files": sorted(got),
                "size": total, "thumb": (folder / "thumb.png").exists(), "scale": 1, "created": time.time(),
                "kind": request.form.get("kind") if request.form.get("kind") in ("structure", "prop", "tile") and not owner else "figure"}
        if owner:
            meta["owner"] = owner
        dims = _model_dims(request.form.get("dims"))
        if dims:
            meta["dims"] = dims
        lib.append(meta)
        _write(MODEL_INDEX, lib)
    return jsonify(meta)


@app.route("/api/models/<mid>", methods=["PATCH"])
def api_model_update(mid):
    """(GM, or the player who uploaded it) name, category, tags, scale (how big it looks: 1 = fills its
    squares), kind (figure / structure: the GM), dims, and for figures the 2D image and the stat block its tokens get"""
    w = who()
    if not w:
        abort(403)
    body = request.get_json(force=True) or {}
    with _lock:
        lib = _read(MODEL_INDEX, [])
        meta = next((m for m in lib if m.get("id") == mid), None)
        if not meta:
            return jsonify({"error": "no existe"}), 404
        if w[0] == "player" and meta.get("owner") != w[1]:
            abort(403)
        if w[0] == "player":
            body.pop("kind", None)
        if "name" in body:
            meta["name"] = str(body["name"]).strip()[:80] or meta["name"]
        if "category" in body:
            meta["category"] = str(body["category"]).strip()[:40] or "Figuras"
        if "tags" in body:
            meta["tags"] = _clean_tags(body["tags"])
        if "scale" in body:
            try:
                meta["scale"] = max(0.05, min(20.0, float(body["scale"])))
            except (TypeError, ValueError):
                pass
        if body.get("kind") in ("figure", "structure", "prop", "tile"):
            meta["kind"] = body["kind"]
        if "dims" in body and _model_dims(body["dims"]):
            meta["dims"] = _model_dims(body["dims"])
        if "image" in body:   # its 2D picture (an image of the library)
            iid = str(body["image"] or "")
            if iid and not any(m.get("id") == iid for m in _read(LIBRARY, [])):
                return jsonify({"error": "esa imagen no está en la biblioteca"}), 400
            if iid:
                meta["image"] = iid
            else:
                meta.pop("image", None)
        if "sheet" in body:   # the stat block its tokens get
            sid = str(body["sheet"] or "")
            if sid and not _sheet_choosable(sid, w):
                return jsonify({"error": "ficha no válida"}), 400
            if sid:
                meta["sheet"] = sid
            else:
                meta.pop("sheet", None)
        _write(MODEL_INDEX, lib)
    return jsonify(meta)


@app.route("/api/models/<mid>/top", methods=["POST"])
def api_model_top(mid):
    """(GM) top.png: the model seen from straight above, filling its footprint (the 2D board's picture of
    a structure). Made by the GM's browser the first time a structure needs it."""
    need_gm()
    if not MODEL_ID_RE.match(mid):
        abort(404)
    f = request.files.get("file")
    data = f.read(8 * 1024 * 1024 + 1) if f else b""
    if not data or len(data) > 8 * 1024 * 1024 or data[:8] != b"\x89PNG\r\n\x1a\n":
        return jsonify({"error": "falta la imagen (PNG)"}), 400
    with _lock:
        lib = _read(MODEL_INDEX, [])
        meta = next((m for m in lib if m.get("id") == mid), None)
        if not meta:
            return jsonify({"error": "no existe"}), 404
        (MODELS / mid / "top.png").write_bytes(data)
        meta["top"] = int(time.time())   # (a new picture: a new address)
        _write(MODEL_INDEX, lib)
    return jsonify(meta)


@app.route("/api/models/<mid>", methods=["DELETE"])
def api_model_delete(mid):
    w = who()
    if not w:
        abort(403)
    if not MODEL_ID_RE.match(mid):
        abort(404)
    with _lock:
        lib = _read(MODEL_INDEX, [])
        meta = next((m for m in lib if m.get("id") == mid), None)
        if w[0] == "player" and (not meta or meta.get("owner") != w[1]):   # (a player: only their own)
            abort(403)
        _write(MODEL_INDEX, [m for m in lib if m.get("id") != mid])
        shutil.rmtree(MODELS / mid, ignore_errors=True)
    return jsonify({"ok": True})


@app.route("/models/<mid>/<name>")
def model_file(mid, name):
    """A model's files (named by their content: they never change)"""
    if not MODEL_ID_RE.match(mid) or not _model_file_name(name):
        abort(404)
    resp = send_from_directory(MODELS / mid, name)
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Content-Security-Policy"] = "default-src 'none'; sandbox"
    return resp


# ─────────────────────────────────────────────────────────────── 🧱 Losas (GM)
# A level's pieces (or some of its layers) saved apart, to be placed again in other scenes: a side of a
# mountain, a camp, a ruin… Positions in squares from the slab's corner (any board's grid fits it).
# slabs.json: [{id, name, w, h, n, created, thumb, layers}]; slabs/<id>.json: {items, ox, oy, lw, lh}

SLAB_ID_RE = re.compile(r"^[a-f0-9]{12}$")


@app.route("/api/slabs")
def api_slabs():
    need_gm()
    return jsonify(_read(SLAB_INDEX, []))


@app.route("/api/slabs/<sid>")
def api_slab(sid):
    need_gm()
    if not SLAB_ID_RE.match(sid) or not (SLABS / f"{sid}.json").exists():
        abort(404)
    return jsonify(_read(SLABS / f"{sid}.json", {}))


@app.route("/api/slabs", methods=["POST"])
def api_slab_save():
    """multipart: data (JSON: name, w, h, layers, items, ox, oy, lw, lh), thumb (JPEG, optional)"""
    need_gm()
    raw = (request.files.get("data").read(MAX_SLAB + 1) if request.files.get("data") else (request.form.get("data") or "").encode())
    if not raw or len(raw) > MAX_SLAB:
        return jsonify({"error": "la losa es demasiado grande"}), 400
    try:
        body = json.loads(raw)
        items = [i for i in body.get("items") or [] if isinstance(i, dict)]
        w, h = float(body.get("w") or 0), float(body.get("h") or 0)
    except (ValueError, TypeError):
        return jsonify({"error": "losa no válida"}), 400
    if not items:
        return jsonify({"error": "no hay piezas que guardar"}), 400
    sid = secrets.token_hex(6)
    thumb = request.files.get("thumb")
    tdata = thumb.read(2 * 1024 * 1024 + 1) if thumb else b""
    SLABS.mkdir(parents=True, exist_ok=True)
    num = lambda k: float(body.get(k) or 0) if isinstance(body.get(k), (int, float)) else 0
    _write(SLABS / f"{sid}.json", {"items": items, "ox": num("ox"), "oy": num("oy"), "lw": num("lw"), "lh": num("lh")})
    has_thumb = bool(tdata) and len(tdata) <= 2 * 1024 * 1024 and tdata.startswith(bytes([0xFF, 0xD8, 0xFF]))
    if has_thumb:
        (SLABS / f"{sid}.jpg").write_bytes(tdata)
    meta = {"id": sid, "name": str(body.get("name") or "Losa").strip()[:60] or "Losa", "w": round(w, 2), "h": round(h, 2),
            "n": len(items), "created": time.time(), "thumb": has_thumb,
            "layers": [str(x)[:12] for x in (body.get("layers") or [])][:8]}
    with _lock:
        lib = _read(SLAB_INDEX, [])
        lib.append(meta)
        _write(SLAB_INDEX, lib)
    return jsonify(meta)


@app.route("/api/slabs/<sid>", methods=["PATCH"])
def api_slab_rename(sid):
    need_gm()
    body = request.get_json(force=True) or {}
    with _lock:
        lib = _read(SLAB_INDEX, [])
        meta = next((m for m in lib if m.get("id") == sid), None)
        if not meta:
            return jsonify({"error": "no existe"}), 404
        if "name" in body:
            meta["name"] = str(body["name"]).strip()[:60] or meta["name"]
        _write(SLAB_INDEX, lib)
    return jsonify(meta)


@app.route("/api/slabs/<sid>", methods=["DELETE"])
def api_slab_delete(sid):
    need_gm()
    if not SLAB_ID_RE.match(sid):
        abort(404)
    with _lock:
        _write(SLAB_INDEX, [m for m in _read(SLAB_INDEX, []) if m.get("id") != sid])
    for f in (SLABS / f"{sid}.json", SLABS / f"{sid}.jpg"):
        f.unlink(missing_ok=True)
    return jsonify({"ok": True})


@app.route("/slabs/<sid>.jpg")
def slab_thumb(sid):
    """(its picture: named by a random id, as the models' files)"""
    if not SLAB_ID_RE.match(sid):
        abort(404)
    return send_from_directory(SLABS, f"{sid}.jpg")


# ─────────────────────────────────────────────────────────────── stat blocks (fichas)

_repo_cache: dict[str, tuple] = {}


def sheet_kind(d) -> str | None:
    """'criatura' (Bestiario format: hits, actions), 'pj' (Creador format: stats, ranks) or None."""
    if not isinstance(d, dict):
        return None
    if "hits" in d or ("actions" in d and "stats" not in d):
        return "criatura"
    if "stats" in d or "ranks" in d:
        return "pj"
    return None


REPO_API = {"cr": "creatures"} if APP else {"pj": "statblocks", "cr": "creatures"}   # (the app: the Bestiario only)


def repo_sheets() -> list[dict]:
    """The Taller's characters and the Bestiario's creatures: the Raldamain API's (statblocks,
    the published creatures), then the local files it doesn't have (unpublished creatures: the GM's)."""
    local = _local_repo_sheets()
    out, seen = [], set()
    for prefix, coll in REPO_API.items():
        try:
            items = api_get(coll) or []
        except raldamain_api.Unavailable:
            continue
        for e in items:
            if not isinstance(e, dict) or not e.get("id"):
                continue
            meta = {"id": f"{prefix}:{e['id']}", "name": str(e.get("name") or e["id"]),
                    "kind": "criatura" if prefix == "cr" else "pj", "source": "repo"}
            if isinstance(e.get("level"), (int, float)):
                meta["level"] = e["level"]
            out.append(meta)
            seen.add(meta["id"])
    return out + [m for m in local if m["id"] not in seen]


def _local_repo_sheets() -> list[dict]:
    """The Taller's characters and the Bestiario's creatures in data/ (cached by file date)."""
    out = []
    for prefix, folder in REPO_SHEETS.items():
        for p in sorted(folder.glob("*.json")):
            st = p.stat()
            stamp = (st.st_mtime_ns, st.st_size)
            hit = _repo_cache.get(str(p))
            if not hit or hit[0] != stamp:
                d = _read(p, None)
                meta = None
                if sheet_kind(d):
                    meta = {"id": f"{prefix}:{p.stem}", "name": str(d.get("name") or p.stem),
                            "kind": "criatura" if prefix == "cr" else "pj", "source": "repo"}
                    if isinstance(d.get("level"), (int, float)):
                        meta["level"] = d["level"]
                hit = _repo_cache[str(p)] = (stamp, meta)
            if hit[1]:
                out.append(hit[1])
    return out


def uploaded_sheets() -> list[dict]:
    return _read(SHEET_INDEX, [])


def sheet_meta(sid: str) -> dict | None:
    if not SHEET_ID_RE.match(sid or ""):
        return None
    if sid.startswith("up:"):
        return next((m for m in uploaded_sheets() if m.get("id") == sid), None)
    return next((m for m in repo_sheets() if m["id"] == sid), None)


def sheet_data(sid: str):
    prefix, name = sid.split(":", 1)
    if prefix in REPO_API:   # (from the Raldamain API; the local file if it isn't there: unpublished, offline)
        try:
            d = api_get(f"{REPO_API[prefix]}/{name}")
            if d is not None:
                return d
        except raldamain_api.Unavailable:
            pass
    if prefix == "up":
        return _read(SHEETS / f"{name}.json", None)
    return _read(REPO_SHEETS[prefix] / f"{name}.json", None) if prefix in REPO_SHEETS else None


def _controlled_sheets(w) -> set:
    """Sheets of the tokens this player controls in their scene (the room's, or their own if the GM split the party)."""
    bid = player_scene(rooms().get(w[2]) or {}, w[1])
    s = session(bid) if bid else None
    if not s or s.board is None:
        return set()
    with s.lock:
        return {it.get("sheet") for it in s.board.get("items") or []
                if it.get("sheet") and it.get("layer") == "tokens" and w[1] in (it.get("controllers") or [])}


def _predetermined(meta: dict) -> bool:
    """A ready-made character's sheet, for any player to take: the Taller's characters, and the
    character sheets the GM uploaded (not a creature: those stay the GM's)"""
    return meta.get("kind") == "pj" and (meta.get("source") == "repo" or (meta.get("source") == "upload" and not meta.get("owner")))


def _given_sheets(pid: str) -> set:
    """The sheets of the library tokens the GM gave this player (🎁)"""
    return {m.get("sheet") for m in _read(LIBRARY, []) if m.get("sheet") and pid in (m.get("givenTo") or [])}


def _sheet_choosable(sid: str, w) -> bool:
    """May put this sheet on a token or a library image: the GM any; a player their own uploads,
    the ready-made characters' sheets, and those of the tokens the GM gave them."""
    meta = sheet_meta(sid)
    if not meta:
        return False
    return (w[0] == "gm" or (meta.get("source") == "upload" and meta.get("owner") == w[1]) or _predetermined(meta)
            or (w[0] == "player" and sid in _given_sheets(w[1])))


def _sheet_readable(sid: str, w) -> bool:
    return _sheet_choosable(sid, w) or (w[0] == "player" and sid in _controlled_sheets(w))


@app.route("/api/sheets")
def api_sheets():
    """GM: every sheet. A player: their uploads, the ready-made characters' and the sheets of the tokens they control."""
    w = who()
    if not w:
        abort(403)
    ups = uploaded_sheets()
    if w[0] == "gm":
        return jsonify(repo_sheets() + ups)
    mine = _controlled_sheets(w) | _given_sheets(w[1])
    out = [m for m in ups if m.get("owner") == w[1]]
    out += [m for m in repo_sheets() + ups if (m["id"] in mine or _predetermined(m)) and m not in out]
    return jsonify(out)


@app.route("/api/sheets/<sid>")
def api_sheet_get(sid):
    w = who()
    if not w:
        abort(403)
    meta = sheet_meta(sid)
    if not meta:
        return jsonify({"error": "no existe esa ficha"}), 404
    if not _sheet_readable(sid, w):
        abort(403)
    data = sheet_data(sid)
    if data is None:
        return jsonify({"error": "no se pudo leer la ficha"}), 404
    return jsonify({**meta, "data": data})


@app.route("/api/sheets/<sid>", methods=["PUT"])
def api_sheet_update(sid):
    """{data}: a new version of an uploaded stat block (edited in the Creador from the board): by
    whoever uploaded it, or the GM. Every token with it follows."""
    w = who()
    if not w:
        abort(403)
    if (request.content_length or 0) > MAX_SHEET:
        return jsonify({"error": "la ficha pasa de 2 MB"}), 400
    meta = sheet_meta(sid)
    if not meta or meta.get("source") != "upload":
        return jsonify({"error": "esta ficha no se puede cambiar aquí"}), 400
    if w[0] == "player" and meta.get("owner") != w[1]:
        abort(403)
    d = (request.get_json(force=True, silent=True) or {}).get("data")
    if sheet_kind(d) != meta.get("kind"):
        return jsonify({"error": "no es una ficha del mismo tipo"}), 400
    with _lock:
        index = uploaded_sheets()
        m = next((x for x in index if x.get("id") == sid), None)
        if m is None:
            return jsonify({"error": "no existe esa ficha"}), 404
        _write(SHEETS / f"{sid[3:]}.json", d)
        m["name"] = str(d.get("name") or m.get("name") or "Ficha").strip()[:80]
        if isinstance(d.get("level"), (int, float)):
            m["level"] = d["level"]
        m["sha1"] = hashlib.sha1(json.dumps(d, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
        m["updated"] = time.time()
        _write(SHEET_INDEX, index)
    return jsonify(m)


@app.route("/api/sheets", methods=["POST"])
def api_sheet_upload():
    """{data: the stat block (a .json of the Creador or the Bestiario), name?} → its entry.
    The same file twice (by the same person) is stored once."""
    w = who()
    if not w:
        abort(403)
    if (request.content_length or 0) > MAX_SHEET:
        return jsonify({"error": "la ficha pasa de 2 MB"}), 400
    body = request.get_json(force=True, silent=True) or {}
    d = body.get("data")
    kind = sheet_kind(d)
    if not kind:
        return jsonify({"error": "no parece una ficha (ni del Creador ni del Bestiario)"}), 400
    owner = w[1] if w[0] == "player" else None
    if w[0] == "gm" and isinstance(body.get("owner"), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,40}", body["owner"]):
        owner = body["owner"]   # (the GM editing a player's character: their own copy, not a ready-made one for all)
    sha = hashlib.sha1(json.dumps(d, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
    with _lock:
        index = uploaded_sheets()
        same = next((m for m in index if m.get("sha1") == sha and m.get("owner") == owner), None)
        if same:
            return jsonify({**same, "duplicate": True})
        name = sha[:12] + (f"-{owner}" if owner else "")
        _write(SHEETS / f"{name}.json", d)
        meta = {"id": f"up:{name}", "name": str(body.get("name") or d.get("name") or "Ficha").strip()[:80],
                "kind": kind, "source": "upload", "sha1": sha, "created": time.time()}
        if isinstance(d.get("level"), (int, float)):
            meta["level"] = d["level"]
        if owner:
            meta["owner"] = owner
        index.append(meta)
        _write(SHEET_INDEX, index)
    return jsonify(meta)


@app.route("/api/sheets/<sid>", methods=["DELETE"])
def api_sheet_delete(sid):
    w = who()
    if not w:
        abort(403)
    meta = sheet_meta(sid)
    if not meta or meta.get("source") != "upload":
        return jsonify({"error": "solo se pueden borrar las fichas subidas"}), 400
    if w[0] == "player" and meta.get("owner") != w[1]:
        abort(403)
    with _lock:
        _write(SHEET_INDEX, [m for m in uploaded_sheets() if m.get("id") != sid])
        (SHEETS / f"{sid[3:]}.json").unlink(missing_ok=True)
    return jsonify({"ok": True})


# ─────────────────────────────────────────────────────────────── music (GM)

def music_lib() -> dict:
    lib = _read(MUSIC_INDEX, {})
    return {"tracks": lib.get("tracks") or [], "playlists": lib.get("playlists") or []}


def track_of(tid: str) -> dict | None:
    return next((t for t in music_lib()["tracks"] if t.get("id") == tid), None)


@app.route("/api/music")
def api_music():
    need_gm()
    return jsonify(music_lib())


@app.route("/api/music", methods=["POST"])
def api_music_upload():
    """multipart: file (+ name, duration in seconds, measured by the page). The same file twice is stored once."""
    need_gm()
    f = request.files.get("file")
    if not f:
        return jsonify({"error": "falta el archivo"}), 400
    data = f.read(MAX_AUDIO + 1)
    if len(data) > MAX_AUDIO:
        return jsonify({"error": "el archivo pasa de 80 MB"}), 400
    ext = AUDIO_TYPES.get((f.mimetype or "").lower()) or Path(f.filename or "").suffix.lower().lstrip(".")
    if ext not in set(AUDIO_TYPES.values()):
        return jsonify({"error": f"no es un audio admitido ({f.mimetype or ext})"}), 400
    sha = hashlib.sha1(data).hexdigest()
    with _lock:
        lib = music_lib()
        same = next((t for t in lib["tracks"] if t.get("sha1") == sha), None)
        if same:
            return jsonify({**same, "duplicate": True})
        MUSIC.mkdir(parents=True, exist_ok=True)
        file = f"{sha[:16]}.{ext}"
        (MUSIC / file).write_bytes(data)
        try:
            duration = max(0.0, float(request.form.get("duration") or 0))
        except ValueError:
            duration = 0.0
        track = {"id": sha[:12], "file": file, "sha1": sha, "size": len(data), "duration": round(duration, 2),
                 "name": clean_name(request.form.get("name") or Path(f.filename or "pista").stem, 100) or "Pista",
                 "created": time.time()}
        lib["tracks"].append(track)
        _write(MUSIC_INDEX, lib)
    return jsonify(track)


@app.route("/api/music/tracks/<tid>", methods=["PATCH"])
def api_music_track_update(tid):
    need_gm()
    body = request.get_json(force=True) or {}
    with _lock:
        lib = music_lib()
        t = next((x for x in lib["tracks"] if x.get("id") == tid), None)
        if not t:
            abort(404)
        if "name" in body:
            t["name"] = clean_name(body["name"], 100) or t["name"]
        if "duration" in body and not t.get("duration"):
            try:
                t["duration"] = round(max(0.0, float(body["duration"])), 2)
            except (TypeError, ValueError):
                pass
        _write(MUSIC_INDEX, lib)
    return jsonify(t)


@app.route("/api/music/tracks/<tid>", methods=["DELETE"])
def api_music_track_delete(tid):
    need_gm()
    with _lock:
        lib = music_lib()
        t = next((x for x in lib["tracks"] if x.get("id") == tid), None)
        if not t:
            abort(404)
        lib["tracks"] = [x for x in lib["tracks"] if x.get("id") != tid]
        for pl in lib["playlists"]:
            pl["tracks"] = [x for x in pl.get("tracks") or [] if x != tid]
        _write(MUSIC_INDEX, lib)
        (MUSIC / t["file"]).unlink(missing_ok=True)
    return jsonify({"ok": True})


@app.route("/api/music/playlists", methods=["POST"])
def api_music_playlist_new():
    need_gm()
    body = request.get_json(force=True) or {}
    with _lock:
        lib = music_lib()
        pl = {"id": secrets.token_hex(4), "name": clean_name(body.get("name"), 60) or "Lista", "tracks": []}
        lib["playlists"].append(pl)
        _write(MUSIC_INDEX, lib)
    return jsonify(pl)


@app.route("/api/music/playlists/<lid>", methods=["PATCH"])
def api_music_playlist_update(lid):
    """{name?, tracks?: [track ids in order]}"""
    need_gm()
    body = request.get_json(force=True) or {}
    with _lock:
        lib = music_lib()
        pl = next((x for x in lib["playlists"] if x.get("id") == lid), None)
        if not pl:
            abort(404)
        if "name" in body:
            pl["name"] = clean_name(body["name"], 60) or pl["name"]
        if isinstance(body.get("tracks"), list):
            known = {t["id"] for t in lib["tracks"]}
            pl["tracks"] = [str(x) for x in body["tracks"] if str(x) in known]
        _write(MUSIC_INDEX, lib)
    return jsonify(pl)


@app.route("/api/music/playlists/<lid>", methods=["DELETE"])
def api_music_playlist_delete(lid):
    need_gm()
    with _lock:
        lib = music_lib()
        lib["playlists"] = [x for x in lib["playlists"] if x.get("id") != lid]
        _write(MUSIC_INDEX, lib)
    return jsonify({"ok": True})


@app.route("/music/<name>")
def music_file(name):
    """An audio file, for the GM and the players of a room (key in the address: an <audio> can't send headers).
    Byte ranges are served, so pages can start anywhere in it."""
    if not who():
        abort(403)
    resp = send_from_directory(MUSIC, name, conditional=True)
    resp.headers["Cache-Control"] = "private, max-age=86400"
    return resp


# ── playback: one per room (Hub), kept here and sent to everyone in any of its scenes ──

def new_playback() -> dict:
    # queue: track ids; order: the order to play them in (shuffled or not); pos: where in `order`;
    # position: second of the track at `at` (ms, server time) — while playing it moves on from there
    return {"queue": [], "order": [], "pos": 0, "playing": False, "position": 0.0, "at": time.time() * 1000,
            "shuffle": False, "repeat": "all", "list": None}


def _now_pos(m: dict) -> float:
    return m["position"] + ((time.time() * 1000 - m["at"]) / 1000 if m["playing"] else 0)


def _current(m: dict) -> str | None:
    return m["queue"][m["order"][m["pos"]]] if m["queue"] and 0 <= m["pos"] < len(m["order"]) else None


def playback_view(h: "Hub") -> dict:
    """What pages need: the state, this track's and the next one's details, and the server's time"""
    m = h.music
    cur = _current(m)
    nxt = None
    if m["queue"] and len(m["order"]) > 1:
        k = m["pos"] + 1
        if k < len(m["order"]) or m["repeat"] == "all":
            nxt = m["queue"][m["order"][k % len(m["order"])]]
    pub = lambda t: t and {k: t[k] for k in ("id", "name", "file", "duration")}
    return {"playing": m["playing"], "position": m["position"], "at": m["at"], "now": time.time() * 1000,
            "shuffle": m["shuffle"], "repeat": m["repeat"], "list": m["list"], "index": m["pos"], "count": len(m["order"]),
            "track": pub(track_of(cur)) if cur else None, "next": pub(track_of(nxt)) if nxt else None}


def _music_changed(h: "Hub"):
    """Tell everyone, and set the timer for the end of the track (then the next one plays by itself)"""
    m = h.music
    if h._music_timer:
        h._music_timer.cancel()
        h._music_timer = None
    cur = track_of(_current(m) or "")
    if m["playing"] and cur and cur.get("duration"):
        left = max(0.2, cur["duration"] - _now_pos(m))
        token = (m["pos"], m["at"])
        h._music_timer = threading.Timer(left + 0.15, lambda: _music_ended(h, token))
        h._music_timer.daemon = True
        h._music_timer.start()
    view = playback_view(h)
    h.send(lambda r, q: _event("music", view))


def _music_ended(h: "Hub", token):
    with h.lock:
        if (h.music["pos"], h.music["at"]) != token:
            return  # something else happened meanwhile
        _advance(h.music, auto=True)
    _music_changed(h)


def _advance(m: dict, auto: bool, step: int = 1):
    """Next (or previous) track; at the end of the list: again from the start (repeat all) or stop"""
    if not m["order"]:
        m["playing"] = False
        return
    if auto and m["repeat"] == "one":
        pass
    else:
        k = m["pos"] + step
        if k >= len(m["order"]):
            if m["repeat"] == "all" or not auto:
                k = 0
            else:
                m["pos"], m["playing"], m["position"], m["at"] = 0, False, 0.0, time.time() * 1000
                return
        m["pos"] = k % len(m["order"])
    m["position"], m["at"] = 0.0, time.time() * 1000


def _order(n: int, shuffle: bool, first: int | None) -> list[int]:
    order = list(range(n))
    if shuffle:
        _random.shuffle(order)
        if first is not None and first in order:
            order.remove(first)
            order.insert(0, first)
    return order


@app.route("/api/live/<bid>/vn", methods=["POST"])
def live_vn(bid):
    """(GM) 📖 Escena, for the whole room (every player, in whatever scene they are): {on?, bg?}"""
    role, pid, code = need_board(bid)
    if role != "gm":
        abort(403)
    body = request.get_json(force=True) or {}
    h = hub_for(bid)
    with h.lock:
        v = dict(h.vn)
        if "on" in body:
            v["on"] = bool(body["on"])
        if "bg" in body:
            if body.get("bg"):
                v["bg"] = str(body["bg"])[:80]
            else:
                v.pop("bg", None)
        h.vn = v
        ESCENAS.mkdir(parents=True, exist_ok=True)
        _write(h.vn_path(), v)
    h.send(lambda r, q: _event("vn", v))
    return jsonify(v)


@app.route("/api/live/<bid>/music", methods=["POST"])
def live_music(bid):
    """The GM's controls: {action: play | toggle | next | prev | seek | shuffle | repeat | stop, ...}
      play     {tracks: [ids], start?: id, list?: playlist id}: this list, from that track
      seek     {position: seconds} · shuffle {on} · repeat {mode: off | all | one}"""
    role, pid, code = need_board(bid)
    if role != "gm":
        abort(403)
    body = request.get_json(force=True) or {}
    h = hub_for(bid)
    a = body.get("action")
    with h.lock:
        m = h.music
        now = time.time() * 1000
        if a == "play":
            known = {t["id"] for t in music_lib()["tracks"]}
            q = [str(t) for t in body.get("tracks") or [] if str(t) in known]
            if not q:
                return jsonify({"error": "lista vacía"}), 400
            start = q.index(body["start"]) if body.get("start") in q else (None if m["shuffle"] else 0)
            m.update(queue=q, order=_order(len(q), m["shuffle"], start), pos=0, playing=True, position=0.0, at=now,
                     list=body.get("list"))
            if not m["shuffle"] and start:
                m["pos"] = start
        elif a == "toggle" and m["queue"]:
            m["position"], m["at"], m["playing"] = _now_pos(m), now, not m["playing"]
        elif a == "stop":
            m["position"], m["at"], m["playing"] = 0.0, now, False
        elif a == "next":
            _advance(m, auto=False)
            m["playing"] = bool(m["queue"])
        elif a == "prev":
            if _now_pos(m) > 3 or len(m["order"]) < 2:
                m["position"], m["at"] = 0.0, now   # back to the start of this one
            else:
                _advance(m, auto=False, step=-1)
        elif a == "seek":
            try:
                m["position"], m["at"] = max(0.0, float(body.get("position") or 0)), now
            except (TypeError, ValueError):
                pass
        elif a == "shuffle":
            on = bool(body.get("on"))
            if on != m["shuffle"] and m["queue"]:
                cur = m["order"][m["pos"]] if m["order"] else 0
                m["order"] = _order(len(m["queue"]), on, cur)
                m["pos"] = 0 if on else cur
            m["shuffle"] = on
        elif a == "repeat" and body.get("mode") in ("off", "all", "one"):
            m["repeat"] = body["mode"]
        elif a == "ended":   # the GM's page heard the end of a track whose length the server didn't know
            if body.get("track") == _current(m) and not (track_of(_current(m) or "") or {}).get("duration"):
                _advance(m, auto=True)
        else:
            return jsonify({"error": "acción desconocida"}), 400
    _music_changed(h)
    return jsonify(playback_view(h))


# ─────────────────────────────────────────────────────────────── live board sessions

PRIVATE_FIELDS = ("sheet", "sheetMax")  # a token's sheet: only for whoever controls it


def player_item(it: dict, pid: str | None) -> dict:
    """An item as a player sees it: tokens they don't control come without their sheet
    and without their bars (unless the GM shows that token's bars to everyone)."""
    if pid and pid in (it.get("controllers") or []):
        return it
    private = PRIVATE_FIELDS if it.get("barsShown") else PRIVATE_FIELDS + ("bars",)
    if not any(k in it for k in private):
        return it
    return {k: v for k, v in it.items() if k not in private}

def _event(name: str, data) -> str:
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


class Session:
    """An open board (a scene): kept in memory, shared with everyone in it, saved shortly after each change.
    Its tiles live in their own file (tiles/<id>.json), written only when they change."""

    def __init__(self, bid: str):
        self.bid = bid
        self.board = _read(BOARDS / f"{bid}.json", None)
        if self.board is not None:
            self.board["tiles"] = _read(TILES / f"{bid}.json", {})
        self.lock = threading.RLock()
        self.subs: dict[str, tuple[queue.Queue, str, str | None]] = {}  # connection id → (queue, role, player id)
        self._save_timer: threading.Timer | None = None
        self._tiles_dirty = False

    def visible(self, role: str, pid: str | None = None) -> dict:
        """The board as this role sees it: players never get the GM layer, nor the sheets
        of the tokens they don't control."""
        with self.lock:
            b = json.loads(json.dumps(self.board))
        if role == "player":
            b["items"] = [player_item(it, pid) for it in b.get("items") or [] if it.get("layer") != "gm"]
        return b

    def schedule_save(self):
        with self.lock:
            if self._save_timer:
                self._save_timer.cancel()
            self._save_timer = threading.Timer(0.8, self.save)
            self._save_timer.daemon = True
            self._save_timer.start()

    def save(self):
        with self.lock:
            self._save_timer = None
            if self.board is not None and (BOARDS / f"{self.bid}.json").exists():
                _write(BOARDS / f"{self.bid}.json", {k: v for k, v in self.board.items() if k != "tiles"})
                if self._tiles_dirty:
                    _write(TILES / f"{self.bid}.json", self.board.get("tiles") or {})
                    self._tiles_dirty = False

    def send(self, make, exclude: str | None = None):
        """make(role, pid) -> event text or None, for every connection but `exclude`."""
        for cid, (q, role, pid) in list(self.subs.items()):
            if cid != exclude:
                ev = make(role, pid)
                if ev:
                    q.put(ev)


SESSIONS: dict[str, Session] = {}
_sessions_lock = threading.Lock()


def session(bid: str) -> Session:
    with _sessions_lock:
        s = SESSIONS.get(bid)
        if s is None:
            s = SESSIONS[bid] = Session(bid)
        return s


class Hub:
    """What a room shares across its scenes: the music and the dice rolls. (A board played
    without a room has its own.)"""

    def __init__(self, key: str):
        self.key = key   # "sala:<code>" or "b:<board>"
        self.lock = threading.RLock()
        self.music = new_playback()   # (not saved)
        self.vn = _read(self.vn_path(), None) or {"on": False}   # 📖 Escena: open or not, and its background (saved)
        self._music_timer: threading.Timer | None = None
        self.rolls: list[dict] = _read(self.rolls_path(), None)
        if self.rolls is None:   # a room opened on a board: that board's rolls so far
            first = (rooms().get(key[5:]) or {}).get("board") if key.startswith("sala:") else None
            self.rolls = _read(ROLLS / f"{first}.json", []) if first else []

    def rolls_path(self) -> Path:
        return ROLLS / (f"sala-{self.key[5:]}.json" if self.key.startswith("sala:") else f"{self.key[2:]}.json")

    def vn_path(self) -> Path:
        return ESCENAS / (f"sala-{self.key[5:]}.json" if self.key.startswith("sala:") else f"{self.key[2:]}.json")

    def rolls_for(self, role: str, pid: str | None) -> list[dict]:
        """The GM: every roll. A player: their own, and the other players' public ones."""
        with self.lock:
            return [r for r in self.rolls if role == "gm" or r.get("by") == pid or r.get("public")]

    def send(self, make, exclude: str | None = None):
        """To every connection in the room's scenes (and the GM's, wherever they are)."""
        all_rooms = rooms()
        for s in list(SESSIONS.values()):
            if hub_key(s.bid, all_rooms) == self.key:
                s.send(make, exclude)


HUBS: dict[str, Hub] = {}


def hub_key(bid: str, all_rooms: dict | None = None) -> str:
    code = room_for(bid, all_rooms)
    return f"sala:{code}" if code else f"b:{bid}"


def hub_for(bid: str) -> Hub:
    key = hub_key(bid)
    with _sessions_lock:
        h = HUBS.get(key)
        if h is None:
            h = HUBS[key] = Hub(key)
        return h


def broadcast_presence():
    """Who is in each room and in which scene, to every page (the GM's wherever they are)."""
    all_rooms = rooms()
    sessions = list(SESSIONS.values())
    subs = [(s, q, role, pid) for s in sessions for (q, role, pid) in list(s.subs.values())]
    online = {pid for _, _, role, pid in subs if role == "player"}
    gm = any(role == "gm" for _, _, role, _ in subs)
    pid_room = {pid: code for code, r in all_rooms.items() for pid in (r.get("players") or {})}
    cache: dict[str, str] = {}

    def ev(code: str) -> str:
        if code not in cache:
            room = all_rooms.get(code) or {}
            players = room.get("players") or {}
            cache[code] = _event("presence", {
                "code": code, "online": sorted(p for p in players if p in online), "gm": gm, "scene": room.get("board") or "",
                "players": {p: {"name": x.get("name"), "color": x.get("color"), "scene": player_scene(room, p),
                                **{k: x[k] for k in PROFILE_KEYS if x.get(k)}} for p, x in players.items()}})
        return cache[code]

    for s, q, role, pid in subs:
        q.put(ev(room_for(s.bid, all_rooms) if role == "gm" else pid_room.get(pid, "")))


def _valid_item(it) -> bool:
    return isinstance(it, dict) and isinstance(it.get("id"), str) and 0 < len(it["id"]) <= 40 \
        and it.get("layer") in ("map", "tokens", "gm") and all(isinstance(it.get(k), (int, float)) for k in ("x", "y", "w", "h"))


@app.route("/api/live/<bid>/events")
def live_events(bid):
    role, pid, code = need_board(bid)
    s = session(bid)
    if s.board is None:
        abort(404)
    q: queue.Queue = queue.Queue()
    cid = secrets.token_hex(6)
    s.subs[cid] = (q, role, pid)
    players = (rooms().get(code or room_for(bid)) or {}).get("players") or {}
    me = {"role": role, "pid": pid, "cid": cid, "name": (players.get(pid) or {}).get("name", "GM") if pid else "GM",
          "color": (players.get(pid) or {}).get("color", "#fff200") if pid else "#fff200"}
    for k in PROFILE_KEYS:   # (a player's character, kept from session to session)
        if (players.get(pid) or {}).get(k):
            me[k] = players[pid][k]
    h = hub_for(bid)

    def stream():
        try:
            yield "retry: 1500\n\n"
            yield _event("snapshot", {"board": s.visible(role, pid), "me": me, "rolls": h.rolls_for(role, pid),
                                      "music": playback_view(h), "vn": h.vn})
            broadcast_presence()
            while True:
                try:
                    yield q.get(timeout=5)
                except queue.Empty:
                    yield ": ping\n\n"  # also notices closed connections
        finally:
            s.subs.pop(cid, None)
            s.send(lambda r, q: _event("ruler", {"by": cid, "who": "", "color": "", "shape": None}))
            broadcast_presence()

    return Response(stream(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


_random = secrets.SystemRandom()
_CONTROL = re.compile(r"[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]")


def clean_name(text, limit: int = 60) -> str:
    """A name or label for showing: plain text on one line, without control or text-direction
    characters, cut to `limit`. (Pages also show it as text, never as HTML.)"""
    return re.sub(r"\s+", " ", _CONTROL.sub("", str(text or ""))).strip()[:limit]


def roll_terms(terms) -> tuple[list[dict], int, bool] | None:
    """[{sign, count, sides} | {sign, value}] → the same with the dice rolled, the total and
    whether a d20 came up 20. None if it is not a sensible roll."""
    if not isinstance(terms, list) or not 0 < len(terms) <= 30:
        return None
    out, total, crit = [], 0, False
    for t in terms:
        if not isinstance(t, dict):
            return None
        sign = -1 if t.get("sign") == -1 else 1
        if "value" in t:
            v = t["value"]
            if not isinstance(v, int) or not 0 <= v <= 100000:
                return None
            out.append({"sign": sign, "value": v})
            total += sign * v
            continue
        count, sides = t.get("count"), t.get("sides")
        if not isinstance(count, int) or not isinstance(sides, int) or not 1 <= count <= 100 or not 1 <= sides <= 1000:
            return None
        rolls = [_random.randint(1, sides) for _ in range(count)]
        crit = crit or (sides == 20 and sign > 0 and 20 in rolls)
        out.append({"sign": sign, "count": count, "sides": sides, "rolls": rolls})
        total += sign * sum(rolls)
    return out, total, crit


@app.route("/api/live/<bid>/roll", methods=["POST"])
def live_roll(bid):
    """{cid, terms, expr, label, public} → the roll, made here. It reaches the GM's pages and the
    roller's other pages; other players only see it when a player rolls it public (their default)."""
    role, pid, code = need_board(bid)
    body = request.get_json(force=True) or {}
    s = session(bid)
    if s.board is None:
        abort(404)
    rolled = roll_terms(body.get("terms"))
    if not rolled:
        return jsonify({"error": "tirada no válida"}), 400
    terms, total, crit = rolled
    # rolled for a token (from its sheet): its name as it is on the board, never what the
    # browser says; a player only for a token they control
    token = None
    with s.lock:
        tok = next((it for it in s.board.get("items") or [] if it.get("id") == body.get("token")), None)
    if tok and (role == "gm" or (tok.get("layer") == "tokens" and pid in (tok.get("controllers") or []))):
        token = clean_name(tok.get("name")) or "Token"
    players = (rooms().get(code or room_for(bid)) or {}).get("players") or {}
    p = players.get(pid) or {}
    r = {"id": secrets.token_hex(5), "by": pid, "who": p.get("name", "Jugador") if pid else "GM",
         "color": p.get("color", "#fff200") if pid else "#fff200",
         "label": clean_name(body.get("label"), 80) or "Tirada", "expr": clean_name(body.get("expr"), 80),
         "terms": terms, "total": total, "crit": crit, "time": time.time() * 1000}
    if token:
        r["token"], r["tokenId"] = token, tok["id"]
    public = bool(pid) and body.get("public") is True   # (a player's: the GM's rolls stay the GM's)
    if public:
        r["public"] = True
    h = hub_for(bid)   # (the room's log, whichever scene it was rolled in)
    with h.lock:
        h.rolls.append(r)
        del h.rolls[:-MAX_ROLLS]
        _write(h.rolls_path(), h.rolls)
    h.send(lambda role_, pid_: _event("roll", r) if role_ == "gm" or public or (pid and pid_ == pid) else None,
           exclude=body.get("cid"))
    return jsonify(r)


@app.route("/api/live/<bid>/effect", methods=["POST"])
def live_effect(bid):
    """A turn-based effect of the combat round, added by a player (or the GM) without touching the round:
    {action: add, name, token?}: it counts the rounds since it was added (1, 2, 3…, one more each Nueva ronda)
    {action: del, id}: a player only theirs"""
    role, pid, code = need_board(bid)
    body = request.get_json(force=True) or {}
    s = session(bid)
    if s.board is None:
        abort(404)
    with s.lock:
        r = s.board.get("round")
        if not isinstance(r, dict):
            return jsonify({"error": "El combate no ha empezado"}), 400
        effects = [f for f in r.get("effects") or [] if isinstance(f, dict)]
        if body.get("action") == "add":
            name = clean_name(body.get("name"), 40)
            if not name:
                return jsonify({"error": "Falta el nombre"}), 400
            f = {"id": secrets.token_hex(4), "name": name, "left": 0, "up": 1, "by": pid or "gm"}
            tok = next((it for it in s.board.get("items") or [] if it.get("id") == body.get("token")), None)
            if tok and (role == "gm" or (tok.get("layer") == "tokens" and pid in (tok.get("controllers") or []))):
                f["token"] = tok["id"]
            effects.append(f)
            del effects[:-200]
        elif body.get("action") == "del":
            f = next((x for x in effects if x.get("id") == body.get("id")), None)
            if not f:
                abort(404)
            if role == "player" and f.get("by") != pid:
                abort(403)
            effects.remove(f)
        else:
            return jsonify({"error": "acción desconocida"}), 400
        r = {**r, "effects": effects}
        s.board["round"] = r
    s.schedule_save()
    s.send(lambda role_, pid_: _event("changes", {"upserts": [], "removes": [], "settings": {"round": r}, "live": False, "by": pid or "gm"}))
    return jsonify(r)


@app.route("/api/live/<bid>/ruler", methods=["POST"])
def live_ruler(bid):
    """{cid, shape: {mode, x1, y1, x2, y2} | null}: someone's ruler, shown live to everyone
    else in the board (only while they share it; nothing is stored)."""
    role, pid, code = need_board(bid)
    body = request.get_json(force=True) or {}
    s = session(bid)
    shape = body.get("shape")
    if shape is not None:
        if not isinstance(shape, dict) or shape.get("mode") not in ("line", "radius", "cone") \
                or not all(isinstance(shape.get(k), (int, float)) and abs(shape[k]) < 1e7 for k in ("x1", "y1", "x2", "y2")):
            return jsonify({"error": "regla no válida"}), 400
        shape = {k: shape[k] for k in ("mode", "x1", "y1", "x2", "y2")}
    players = (rooms().get(code or room_for(bid)) or {}).get("players") or {}
    p = players.get(pid) or {}
    cid = str(body.get("cid") or "")[:20]
    ev = {"by": cid, "who": clean_name(p.get("name")) if pid else "GM", "color": p.get("color", "#fff200") if pid else "#fff200",
          "shape": shape}
    s.send(lambda r, q: _event("ruler", ev), exclude=cid)
    return jsonify({"ok": True})


@app.route("/api/live/<bid>/ping", methods=["POST"])
def live_ping(bid):
    """{cid, x, y, level}: a radar ping (double click), shown to everyone else in the board; nothing is stored."""
    role, pid, code = need_board(bid)
    body = request.get_json(force=True) or {}
    if not all(isinstance(body.get(k), (int, float)) and abs(body[k]) < 1e7 for k in ("x", "y")):
        return jsonify({"error": "aviso no válido"}), 400
    players = (rooms().get(code or room_for(bid)) or {}).get("players") or {}
    p = players.get(pid) or {}
    cid = str(body.get("cid") or "")[:20]
    ev = {"by": cid, "who": clean_name(p.get("name")) if pid else "GM", "color": p.get("color", "#fff200") if pid else "#fff200",
          "x": body["x"], "y": body["y"], "level": str(body.get("level") or "")[:40]}
    session(bid).send(lambda r, q: _event("ping", ev), exclude=cid)
    return jsonify({"ok": True})


@app.route("/api/live/<bid>/changes", methods=["POST"])
def live_changes(bid):
    """{cid, upserts: [items], removes: [ids], settings?: {...}, tiles?: {chunk key: chunk | null}, live?: bool}
    → applied as far as allowed (settings and tiles: the GM's). The answer lists what was refused,
    as it really is, so the sender can put it back."""
    role, pid, code = need_board(bid)
    body = request.get_json(force=True) or {}
    s = session(bid)
    if s.board is None:
        abort(404)
    known = set((rooms().get(room_for(bid)) or {}).get("players") or {})
    up_ok, rm_ok, refused = [], [], []
    with s.lock:
        items = {it["id"]: it for it in s.board.get("items") or []}
        order = [it["id"] for it in s.board.get("items") or []]
        for it in body.get("upserts") or []:
            if not _valid_item(it):
                continue
            if "name" in it:
                it["name"] = clean_name(it["name"], 80)
            old = items.get(it["id"])
            it["controllers"] = [c for c in dict.fromkeys(it.get("controllers") or []) if c in known]
            if role == "player":
                if old is not None and (old.get("layer") != "tokens" or pid not in (old.get("controllers") or [])):
                    refused.append(player_item(old, pid) if old.get("layer") != "gm" else {"id": old["id"], "removed": True})
                    continue
                if it.get("layer") != "tokens":
                    refused.append(player_item(old, pid) if old is not None else {"id": it["id"], "removed": True})
                    continue
                if old is None:  # a new token: theirs
                    it["owner"] = pid
                    if pid not in it["controllers"]:
                        it["controllers"].insert(0, pid)
                    for k in ("barsShown", "light", "vision"):
                        it.pop(k, None)
                else:
                    it["owner"] = old.get("owner")
                    for k in ("barsShown", "light", "vision"):  # the GM's choices
                        if k in old:
                            it[k] = old[k]
                        else:
                            it.pop(k, None)
                # a sheet only from their own uploads (or the one the token already had)
                if it.get("sheet") and it.get("sheet") != (old or {}).get("sheet") and not _sheet_choosable(it["sheet"], (role, pid, code)):
                    if (old or {}).get("sheet"):
                        it["sheet"] = old["sheet"]
                    else:
                        it.pop("sheet", None)
                    refused.append(it)  # (theirs: they get it back as it now is)
            if old is None:
                order.append(it["id"])
            items[it["id"]] = it
            up_ok.append(it)
        for rid in body.get("removes") or []:
            old = items.get(rid)
            if old is None:
                continue
            if role == "player" and (old.get("layer") != "tokens" or pid not in (old.get("controllers") or [])):
                refused.append(player_item(old, pid))
                continue
            del items[rid]
            rm_ok.append(rid)
        settings = {}
        if role == "gm" and isinstance(body.get("settings"), dict):
            settings = {k: v for k, v in body["settings"].items() if k in BOARD_SETTINGS}
            s.board.update(settings)
        tiles = {}
        if role == "gm" and isinstance(body.get("tiles"), dict):
            cur = s.board.setdefault("tiles", {})
            for k, v in list(body["tiles"].items())[:20000]:
                if not isinstance(k, str) or not TILE_KEY_RE.match(k):
                    continue
                if v is None:
                    cur.pop(k, None)
                    tiles[k] = None
                elif isinstance(v, str) and TILE_CHUNK_RE.match(v):
                    cur[k] = tiles[k] = v
            if tiles:
                s._tiles_dirty = True
        s.board["items"] = [items[i] for i in order if i in items]
    if up_ok or rm_ok or settings or tiles:
        s.schedule_save()

        def make(r, p):
            if r == "player":  # GM-layer items never reach players: for them they disappear
                ups = [player_item(it, p) for it in up_ok if it.get("layer") != "gm"]
                rms = rm_ok + [it["id"] for it in up_ok if it.get("layer") == "gm"]
            else:
                ups, rms = up_ok, rm_ok
            if not (ups or rms or settings or tiles):
                return None
            return _event("changes", {"upserts": ups, "removes": rms, "settings": settings,
                                      **({"tiles": tiles} if tiles else {}), "live": bool(body.get("live")), "by": pid or "gm"})
        s.send(make, exclude=body.get("cid"))
    return jsonify({"ok": True, "refused": refused})


# ─────────────────────────────────────────────────────────────── rooms

CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O, 1/I


def _new_code(existing) -> str:
    while True:
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(4)) + "-" + "".join(secrets.choice(CODE_CHARS) for _ in range(4))
        if code not in existing:
            return code


def _to_players(pids, make):
    """An event for these players, in whatever scene they are"""
    for s in list(SESSIONS.values()):
        s.send(lambda role, p: make(p) if role == "player" and p in pids else None)


@app.route("/api/boards/<bid>/room")
def api_room(bid):
    """The GM's room (one room plays every scene: the one of this scene, or the room open)"""
    need_gm()
    code = room_for(bid)
    room = rooms().get(code) or {}
    return jsonify({"code": code, "players": {pid: {"name": p.get("name"), "color": p.get("color")}
                                              for pid, p in (room.get("players") or {}).items()},
                    "scene": room.get("board") or "",
                    "lan": f"http://{lan_ip()}:{PORT}" if LAN else "",
                    "public": tablero_share.url() if tablero_share.status()["state"] == "on" else ""})


@app.route("/api/boards/<bid>/room", methods=["POST"])
def api_room_open(bid):
    need_gm()
    if not (BOARDS / f"{bid}.json").exists():
        abort(404)
    with _lock:
        all_rooms = rooms()
        code = room_for(bid, all_rooms)
        if not code:
            code = _new_code(all_rooms)
            all_rooms[code] = {"board": bid, "players": {}, "created": time.time()}
            _write(ROOMS, all_rooms)
    # what was playing on this board goes on playing in the room
    old = HUBS.pop(f"b:{bid}", None)
    if old:
        h = hub_for(bid)
        if old._music_timer:
            old._music_timer.cancel()
        with h.lock:
            h.music = old.music
        _music_changed(h)
    broadcast_presence()
    return api_room(bid)


@app.route("/api/boards/<bid>/room", methods=["DELETE"])
def api_room_close(bid):
    need_gm()
    with _lock:
        all_rooms = rooms()
        code = room_for(bid, all_rooms)
        room = all_rooms.pop(code, None) or {}
        _write(ROOMS, all_rooms)
    _to_players(set(room.get("players") or {}), lambda p: _event("closed", {"code": code}))
    h = HUBS.pop(f"sala:{code}", None)
    if h and h._music_timer:
        h._music_timer.cancel()
    broadcast_presence()
    return jsonify({"ok": True})


@app.route("/api/boards/<bid>/players/<pid>", methods=["DELETE"])
def api_room_kick(bid, pid):
    """The GM removes a player from the room (their key stops working)."""
    need_gm()
    with _lock:
        all_rooms = rooms()
        room = all_rooms.get(room_for(bid, all_rooms)) or {}
        out = (room.get("players") or {}).pop(pid, None)
        if out:   # (their keys stop working; back by their name, it is all theirs again)
            out.pop("keys", None)
            out["key"] = ""
            room.setdefault("gone", {})[pid] = out
        _write(ROOMS, all_rooms)
    _to_players({pid}, lambda p: _event("closed", {"kicked": True}))
    broadcast_presence()
    return jsonify({"ok": True})


@app.route("/api/boards/<bid>/players/<pid>/merge", methods=["POST"])
def api_room_merge(bid, pid):
    """{into}: the GM says this player is the same person as `into` (they lost their key and came back
    as someone new). Everything of theirs becomes `into`'s — library images, models, uploaded sheets, the
    tokens they own or control — and `into` takes their key, so their browser is the old one again.
    `into`'s own profile (portrait, sheet, bars) is kept; what it lacks is taken from the new one."""
    need_gm()
    into = str((request.get_json(force=True, silent=True) or {}).get("into") or "")
    if not into or into == pid:
        return jsonify({"error": "elige con quién"}), 400
    with _lock:
        all_rooms = rooms()
        room = all_rooms.get(room_for(bid, all_rooms)) or {}
        players = room.get("players") or {}
        src, dst = players.get(pid) or (room.get("gone") or {}).get(pid), players.get(into)
        if not src or not dst:
            return jsonify({"error": "ese jugador no está en la sala"}), 404
        # (both browsers go on working: every key of the two)
        dst["keys"] = [k for k in dict.fromkeys([*(dst.get("keys") or []), src.get("key", ""), *(src.get("keys") or [])]) if k and k != dst.get("key")][-8:]
        for k in (*PROFILE_KEYS, "board"):
            if k in src and k not in dst:
                dst[k] = src[k]
        players.pop(pid, None)
        (room.get("gone") or {}).pop(pid, None)
        _write(ROOMS, all_rooms)
        swap = lambda v: into if v == pid else v
        lib = _read(LIBRARY, [])
        for m in lib:
            if m.get("owner") == pid:
                m["owner"] = into
            if pid in (m.get("givenTo") or []):
                m["givenTo"] = sorted({swap(x) for x in m["givenTo"]})
        _write(LIBRARY, lib)
        mods = _read(MODEL_INDEX, [])
        for m in mods:
            if m.get("owner") == pid:
                m["owner"] = into
        _write(MODEL_INDEX, mods)
        index = uploaded_sheets()
        for m in index:
            if m.get("owner") == pid:
                m["owner"] = into
        _write(SHEET_INDEX, index)
    # their tokens, on every scene (the open ones in memory, sent to whoever is looking)
    moved = 0
    for f in sorted(BOARDS.glob("*.json")):
        s = session(f.stem)
        changed = []
        with s.lock:
            for it in (s.board or {}).get("items") or []:
                touched = False
                if it.get("owner") == pid:
                    it["owner"] = into; touched = True
                for k in ("controllers", "mainOf"):
                    if pid in (it.get(k) or []):
                        it[k] = list(dict.fromkeys(swap(x) for x in it[k])); touched = True
                if touched:
                    changed.append(json.loads(json.dumps(it)))
        if changed:
            moved += len(changed)
            s.schedule_save()
            s.send(lambda r, p: _event("changes", {"upserts": [player_item(it, p) for it in changed if it.get("layer") != "gm"] if r == "player" else changed}))
    _to_players({pid}, lambda p: _event("closed", {"merged": True}))   # (their page: in again, as the one they are now)
    broadcast_presence()
    return jsonify({"ok": True, "tokens": moved})


PROFILE_KEYS = ("portrait", "sheet", "bars", "sheetRev")


def _clean_bars(v) -> dict | None:
    """{hp: {value, max}, chi: {value, max}} as whole numbers (0…9999); None: not that shape"""
    if not isinstance(v, dict):
        return None
    out = {}
    for k in ("hp", "chi"):
        b = v.get(k)
        if b is None:
            continue
        if not isinstance(b, dict) or not all(isinstance(b.get(f), (int, float)) for f in ("value", "max")):
            return None
        out[k] = {f: max(0, min(9999, int(b[f]))) for f in ("value", "max")}
    return out


@app.route("/api/me/profile", methods=["POST"])
def api_my_profile():
    """{portrait?, sheet?, bars?}: a player's character in 📖 Escena (the player's own; the GM, with pid,
    anyone's): its portrait (a library image), stat block (one they may choose: a ready-made character's,
    or their own) and its Impactos / Chi now, kept in the room from session to session. null: none."""
    w = who()
    if not w:
        abort(403)
    body = request.get_json(force=True) or {}
    with _lock:
        all_rooms = rooms()
        if w[0] == "gm":
            pid = str(body.get("pid") or "")
            p = next((r["players"][pid] for r in all_rooms.values() if pid in (r.get("players") or {})), None)
        else:
            p = ((all_rooms.get(w[2]) or {}).get("players") or {}).get(w[1])
        if p is None:
            abort(403 if w[0] == "player" else 404)
        if "portrait" in body:
            iid = body["portrait"]
            if iid is None:
                p.pop("portrait", None)
            elif isinstance(iid, str) and any(m.get("id") == iid for m in _read(LIBRARY, [])):
                p["portrait"] = iid
            else:
                return jsonify({"error": "esa imagen no está en la biblioteca"}), 400
        if "sheet" in body:
            sid = body["sheet"]
            if sid is None:
                p.pop("sheet", None)
            elif isinstance(sid, str) and _sheet_choosable(sid, w):
                p["sheet"] = sid
            else:
                return jsonify({"error": "no puedes elegir esa ficha"}), 400
        if body.get("edited") and p.get("sheet"):   # (its stat block changed: everyone's windows read it again)
            p["sheetRev"] = int(time.time() * 1000)
        if "bars" in body:
            bars = _clean_bars(body["bars"]) if body["bars"] is not None else {}
            if bars is None:
                return jsonify({"error": "valores no válidos"}), 400
            if bars:
                p["bars"] = bars
            else:
                p.pop("bars", None)
        _write(ROOMS, all_rooms)
        out = {k: p[k] for k in PROFILE_KEYS if p.get(k)}
    broadcast_presence()   # (the GM's party strip)
    return jsonify(out)


@app.route("/api/join", methods=["POST"])
def api_join():
    """{code, name, key?} → this player's identity in the room (the same one again with their key),
    and the scene they are in."""
    body = request.get_json(force=True) or {}
    code = str(body.get("code") or "").strip().upper().replace(" ", "")
    if len(code) == 8 and "-" not in code:
        code = code[:4] + "-" + code[4:]
    name = str(body.get("name") or "").strip()[:30]
    with _lock:
        all_rooms = rooms()
        room = all_rooms.get(code)
        if not room:
            return jsonify({"error": "No hay ninguna sala con ese código. Pídeselo de nuevo al GM."}), 404
        players = room.setdefault("players", {})
        key = str(body.get("key") or "")
        pid = next((p for p, v in players.items() if _has_key(v, key)), None)
        fresh = None
        if pid is None and name:
            same = lambda v: (v.get("name") or "").strip().casefold() == name.casefold()
            online = _online_players()
            named = [p for p, v in sorted(players.items(), key=lambda kv: kv[1].get("joined", 0)) if same(v)]
            # (one not here now first; one here too: the same person on another device)
            pid = next((p for p in named if p not in online), named[0] if named else None)
            if pid is None:   # (taken out of the room by the GM: back, with what was theirs)
                gone = room.get("gone") or {}
                pid = next((p for p, v in gone.items() if same(v)), None)
                if pid:
                    players[pid] = gone.pop(pid)
            if pid:   # their account, from this browser too
                fresh = secrets.token_urlsafe(18)
                players[pid]["keys"] = [*(players[pid].get("keys") or []), fresh][-8:]
        if pid is None:
            if not name:
                return jsonify({"error": "Escribe tu nombre."}), 400
            pid = "p" + secrets.token_hex(3)
            used = {v.get("color") for v in players.values()}
            color = next((c for c in PLAYER_COLORS if c not in used), PLAYER_COLORS[len(players) % len(PLAYER_COLORS)])
            players[pid] = {"name": name, "color": color, "key": secrets.token_urlsafe(18), "joined": time.time()}
        elif name:
            players[pid]["name"] = name
        _write(ROOMS, all_rooms)
        p = players[pid]
    broadcast_presence()
    return jsonify({"code": code, "board": player_scene(room, pid), "pid": pid, "key": fresh or (key if _has_key(p, key) else p["key"]),
                    "name": p["name"], "color": p["color"]})


# ─────────────────────────────────────────────────────────────── scenes: moving people
# Each board is a scene. The room's party is in one of them ("board"); the GM can move
# everyone, or some players, to another (their tokens go with them), and tokens can go
# through a portal (stairs, a door, the city gate…) to another scene.

def _spiral(n: int) -> tuple[int, int]:
    """The n-th cell around a centre: 0 the centre, then ring after ring, the nearest first"""
    if n == 0:
        return 0, 0
    r = 1
    while (2 * r + 1) ** 2 <= n:
        r += 1
    ring = [(x, y) for x in range(-r, r + 1) for y in range(-r, r + 1) if max(abs(x), abs(y)) == r]
    ring.sort(key=lambda c: (abs(c[0]) + abs(c[1]), c[1], c[0]))
    return ring[n - (2 * r - 1) ** 2]


def _travel(src: str, dst: str, ids: list[str], at: dict | None = None) -> list[dict]:
    """These items leave scene src and appear in dst, around `at` ({x, y, level}) or its arrival
    point (else its middle). Everyone in both scenes sees it. Returns the items moved."""
    if src == dst or not ids:
        return []
    a, b = session(src), session(dst)
    if a.board is None or b.board is None:
        return []
    want = set(ids)
    with a.lock:
        moving = [it for it in a.board.get("items") or [] if it.get("id") in want]
        a.board["items"] = [it for it in a.board.get("items") or [] if it.get("id") not in want]
    if not moving:
        return []
    a.schedule_save()
    gone = [it["id"] for it in moving]
    a.send(lambda r, p: _event("changes", {"upserts": [], "removes": gone, "settings": {}, "live": False, "by": "gm"}))
    with b.lock:
        g = float((b.board.get("grid") or {}).get("size") or 70)
        spot = at or b.board.get("arrival") or {}
        levels = b.board.get("levels") or []
        level = spot.get("level") or (levels[0]["id"] if levels else None)
        cx = spot.get("x") if isinstance(spot.get("x"), (int, float)) else b.board.get("width", 30) * g / 2
        cy = spot.get("y") if isinstance(spot.get("y"), (int, float)) else b.board.get("height", 20) * g / 2
        here = b.board.setdefault("items", [])
        taken = {it["id"] for it in here}
        z = max((it.get("z", 0) for it in here if it.get("layer") == "tokens"), default=0) + 1
        col, row = int(cx // g), int(cy // g)
        for i, it in enumerate(moving):
            dx, dy = _spiral(i)
            it["x"] = (col + dx) * g + g / 2 - it["w"] / 2
            it["y"] = (row + dy) * g + g / 2 - it["h"] / 2
            if level and levels and level != levels[0]["id"]:
                it["level"] = level
            else:
                it.pop("level", None)
            if it["id"] in taken:
                it["id"] = secrets.token_hex(4)
            it["z"] = z + i
            here.append(it)
    b.schedule_save()
    b.send(lambda r, p: _event("changes", {"upserts": [player_item(it, p) if r == "player" else it for it in moving
                                                       if r != "player" or it.get("layer") != "gm"],
                                           "removes": [], "settings": {}, "live": False, "by": "gm"}))
    return moving


def _move_players(code: str, pids: list[str], dst: str, everyone: bool, tokens: bool) -> None:
    """Players (or the whole party) go to scene dst, their tokens with them: the ones only they,
    or players going with them, control. Their pages open the new scene."""
    with _lock:
        all_rooms = rooms()
        room = all_rooms.get(code)
        if not room:
            return
        players = room.setdefault("players", {})
        froms: dict[str, set] = {}
        for pid in pids:
            if pid in players and player_scene(room, pid) != dst:
                froms.setdefault(player_scene(room, pid), set()).add(pid)
        if everyone:
            room["board"] = dst
        for pid in pids:
            if pid in players:
                players[pid]["board"] = dst
        # all in one scene again: that is the party's
        scenes = {player_scene(room, p) for p in players}
        if len(scenes) == 1:
            room["board"] = scenes.pop()
        for p in players.values():
            if p.get("board") == room["board"]:
                p.pop("board", None)
        _write(ROOMS, all_rooms)
    for src, going in froms.items():
        if tokens:
            s = session(src)
            with s.lock:
                ids = [it["id"] for it in (s.board or {}).get("items") or [] if it.get("layer") == "tokens"
                       and it.get("controllers") and set(it["controllers"]) <= going]
            _travel(src, dst, ids)
        session(src).send(lambda r, p, going=going: _event("scene", {"board": dst}) if r == "player" and p in going else None)
    broadcast_presence()


@app.route("/api/scenes/move", methods=["POST"])
def api_scene_move():
    """The GM: {to: scene, players?: [ids] (missing: the whole party, and the room goes there), tokens?: bool}"""
    need_gm()
    body = request.get_json(force=True) or {}
    dst = str(body.get("to") or "")
    if not ID_RE.match(dst) or not (BOARDS / f"{dst}.json").exists():
        abort(404)
    code = room_for(dst)
    if not code:
        return jsonify({"ok": True, "room": False})
    pids = body.get("players")
    everyone = not isinstance(pids, list)
    if everyone:
        pids = list((rooms().get(code) or {}).get("players") or {})
    _move_players(code, [str(p) for p in pids], dst, everyone, body.get("tokens", True) is not False)
    return jsonify({"ok": True, "room": True})


@app.route("/api/live/<bid>/portal", methods=["POST"])
def live_portal(bid):
    """{portal, tokens: [ids]}: tokens go through a portal to another scene (a player only theirs).
    They come out at the portal of the same name there, else where the portal says, else at the
    arrival point. A player with no token left behind goes with them."""
    role, pid, code = need_board(bid)
    body = request.get_json(force=True) or {}
    s = session(bid)
    if s.board is None:
        abort(404)
    want = {str(t) for t in body.get("tokens") or []}
    with s.lock:
        portal = next((p for p in s.board.get("portals") or [] if p.get("id") == body.get("portal")), None)
        items = [it for it in s.board.get("items") or [] if it.get("id") in want and it.get("layer") != "map"
                 and (role == "gm" or (it.get("layer") == "tokens" and pid in (it.get("controllers") or [])))]
    to = (portal or {}).get("to") or {}
    dst = str(to.get("scene") or "")
    if not portal or not dst or dst == bid or not ID_RE.match(dst) or not (BOARDS / f"{dst}.json").exists():
        return jsonify({"error": "Ese portal no lleva a ninguna escena"}), 400
    if not items:
        return jsonify({"error": "Nada que mover"}), 400
    there = session(dst)
    name = clean_name(portal.get("name")).lower()
    with there.lock:
        g = float((there.board.get("grid") or {}).get("size") or 70)
        twin = next((p for p in there.board.get("portals") or [] if name and clean_name(p.get("name")).lower() == name), None)
    if twin:
        at = {"x": twin["x"] + twin.get("w", g) / 2, "y": twin["y"] + twin.get("h", g) / 2, "level": twin.get("level")}
    elif isinstance(to.get("x"), (int, float)) and isinstance(to.get("y"), (int, float)):
        at = {"x": to["x"], "y": to["y"], "level": to.get("level")}
    else:
        at = None
    owners = {c for it in items for c in it.get("controllers") or []}
    _travel(bid, dst, [it["id"] for it in items], at)
    room_code = room_of(bid)
    if room_code:
        room = rooms().get(room_code) or {}
        with s.lock:
            left = {c for it in s.board.get("items") or [] if it.get("layer") == "tokens" for c in it.get("controllers") or []}
        going = [p for p in owners if p not in left and player_scene(room, p) == bid]
        if going:
            _move_players(room_code, going, dst, everyone=False, tokens=False)
    return jsonify({"ok": True, "scene": dst})


# ─────────────────────────────────────────────────────────────── sharing (GM, this computer)

@app.route("/api/share")
def api_share():
    need_gm()
    if not _local_request():
        abort(403)
    return jsonify(tablero_share.status())


@app.route("/api/share", methods=["POST"])
def api_share_do():
    """{action: login | setup | start | stop} · the app: {action: install | claim (code, name) | start | stop}
    (see tools/tablero_share.py)"""
    need_gm()
    if not _local_request():
        abort(403)
    body = request.get_json(force=True, silent=True) or {}
    action = str(body.get("action") or "")
    if action == "claim":
        return jsonify(tablero_share.claim(body.get("code"), body.get("name")))
    fn = {"login": tablero_share.login, "setup": tablero_share.setup, "install": tablero_share.install,
          "start": tablero_share.start, "stop": tablero_share.stop}.get(action)
    if not fn:
        return jsonify({"error": "acción desconocida"}), 400
    return jsonify(fn())


# ─────────────────────────────────────────────────────────────── boards = scenes (GM)

def _new_board(name: str, bid: str) -> dict:
    return {"id": bid, "name": name, "width": 30, "height": 20, "background": "#1b1b1b",
            "grid": {"size": 70, "show": True, "snap": True, "color": "#c9a227", "opacity": 0.35},
            "items": [], "created": time.time()}


def _free_id(name: str) -> str:
    bid, n = _slug(name), 2
    while (BOARDS / f"{bid}.json").exists():
        bid, n = f"{_slug(name)}-{n}", n + 1
    return bid


def _board_now(bid: str) -> dict:
    """A board as it is now (open: in memory, tiles too), without loading it"""
    s = SESSIONS.get(bid)
    if s and s.board is not None:
        return s.board
    return _read(BOARDS / f"{bid}.json", {})


@app.route("/api/boards")
def api_boards():
    """The scenes: name, size, who is in each one (the party's is marked) and a picture (its biggest map)"""
    need_gm()
    BOARDS.mkdir(parents=True, exist_ok=True)
    all_rooms = rooms()
    codes = {r.get("board"): c for c, r in all_rooms.items()}
    here: dict[str, list] = {}
    for r in all_rooms.values():
        for pid in r.get("players") or {}:
            here.setdefault(player_scene(r, pid), []).append(pid)
    out = []
    for p in BOARDS.glob("*.json"):
        b = _board_now(p.stem)
        maps = [it for it in b.get("items") or [] if it.get("layer") == "map" and it.get("image") and not it.get("roof")]
        thumb = max(maps, key=lambda it: it.get("w", 0) * it.get("h", 0)).get("image") if maps else ""
        out.append({"id": p.stem, "name": b.get("name") or p.stem, "items": len(b.get("items") or []),
                    "modified": p.stat().st_mtime, "code": codes.get(p.stem, ""), "players": here.get(p.stem, []),
                    "levels": len(b.get("levels") or []) or 1, "thumb": thumb, "campaign": b.get("campaign") or "", "tags": b.get("tags") or []})
    if not out:  # first start: one board to begin with
        _write(BOARDS / "primer-tablero.json", _new_board("Primer tablero", "primer-tablero"))
        return api_boards()
    out.sort(key=lambda b: -b["modified"])
    return jsonify(out)


@app.route("/api/boards", methods=["POST"])
def api_board_create():
    """{name, board?: a whole board to start from (an imported map)}"""
    need_gm()
    body = request.get_json(force=True) or {}
    name = clean_name(body.get("name") or "Nueva escena", 60) or "Nueva escena"
    bid = _free_id(name)
    board = _new_board(name, bid)
    src = body.get("board")
    if isinstance(src, dict):
        for k in BOARD_SETTINGS:
            if k in src and k != "name":
                board[k] = src[k]
        board["items"] = [it for it in src.get("items") or [] if _valid_item(it)]
    cid = body.get("campaign")
    if cid and any(c["id"] == cid for c in campaigns()):
        board["campaign"] = cid
    _write(BOARDS / f"{bid}.json", board)
    return jsonify(board)


@app.route("/api/boards/<bid>/rename", methods=["POST"])
def api_board_rename(bid):
    need_gm()
    if not ID_RE.match(bid) or not (BOARDS / f"{bid}.json").exists():
        abort(404)
    name = clean_name((request.get_json(force=True) or {}).get("name"), 60)
    if not name:
        return jsonify({"error": "Falta el nombre"}), 400
    s = session(bid)
    with s.lock:
        s.board["name"] = name
    s.schedule_save()
    s.send(lambda r, p: _event("changes", {"upserts": [], "removes": [], "settings": {"name": name}, "live": False, "by": "gm"}))
    return jsonify({"ok": True})


@app.route("/api/boards/<bid>/duplicate", methods=["POST"])
def api_board_duplicate(bid):
    need_gm()
    if not ID_RE.match(bid) or not (BOARDS / f"{bid}.json").exists():
        abort(404)
    s = SESSIONS.get(bid)
    with (s.lock if s else _lock):
        src = json.loads(json.dumps(_board_now(bid)))
    tiles = src.pop("tiles", None)
    if tiles is None:
        tiles = _read(TILES / f"{bid}.json", {})
    name = clean_name(f"{src.get('name') or bid} (copia)", 60)
    nid = _free_id(name)
    src.update(id=nid, name=name, created=time.time())
    _write(BOARDS / f"{nid}.json", src)
    if tiles:
        _write(TILES / f"{nid}.json", tiles)
    return jsonify({"id": nid, "name": name})


@app.route("/api/boards/<bid>")
def api_board_get(bid):
    role, pid, code = need_board(bid)
    if not ID_RE.match(bid) or not (BOARDS / f"{bid}.json").exists():
        abort(404)
    return jsonify(session(bid).visible(role, pid))


@app.route("/api/boards/<bid>", methods=["DELETE"])
def api_board_delete(bid):
    need_gm()
    p = BOARDS / f"{bid}.json"
    if not ID_RE.match(bid) or not p.exists():
        abort(404)
    sent_back = []
    with _lock:
        all_rooms = rooms()
        if any(r.get("board") == bid for r in all_rooms.values()):
            return jsonify({"error": "El grupo está en esta escena: llévalo antes a otra (🗺 Escenas)."}), 409
        for r in all_rooms.values():   # players alone in it: back with the party
            for pid, pl in (r.get("players") or {}).items():
                if pl.get("board") == bid:
                    pl.pop("board")
                    sent_back.append((pid, r.get("board")))
        _write(ROOMS, all_rooms)
    s = SESSIONS.pop(bid, None)
    if s:
        if s._save_timer:
            s._save_timer.cancel()
        s.send(lambda role, pid: _event("scene", {"board": dict(sent_back).get(pid)}) if role == "player" and pid in dict(sent_back)
               else _event("closed", {"deleted": True}))
    p.unlink()
    (ROLLS / f"{bid}.json").unlink(missing_ok=True)
    (TILES / f"{bid}.json").unlink(missing_ok=True)
    broadcast_presence()
    return jsonify({"ok": True})


# ─────────────────────────────────────────────────────────────── campaigns (GM)
# Sets of scenes, to keep them sorted: a scene is in one campaign or in none.

def campaigns() -> list:
    return [c for c in _read(CAMPAIGNS, []) if isinstance(c, dict) and ID_RE.match(str(c.get("id", "")))]


def _set_board_key(bid: str, key: str, value) -> None:
    """Sets a scene's campaign or tags (empty: removed). An open scene changes in memory (and is saved)."""
    def put(b):
        if value:
            b[key] = value
        else:
            b.pop(key, None)
    s = SESSIONS.get(bid)
    if s and s.board is not None:
        with s.lock:
            put(s.board)
        s.schedule_save()
        return
    p = BOARDS / f"{bid}.json"
    b = _read(p, None)
    if isinstance(b, dict):
        put(b)
        _write(p, b)


def _set_campaign(bid: str, cid: str) -> None:
    _set_board_key(bid, "campaign", cid)


@app.route("/api/campaigns")
def api_campaigns():
    need_gm()
    return jsonify(campaigns())


@app.route("/api/campaigns", methods=["POST"])
def api_campaign_create():
    need_gm()
    name = clean_name((request.get_json(force=True) or {}).get("name"), 60)
    if not name:
        return jsonify({"error": "Falta el nombre"}), 400
    with _lock:
        all_c = campaigns()
        cid, n = _slug(name), 2
        while any(c["id"] == cid for c in all_c):
            cid, n = f"{_slug(name)}-{n}", n + 1
        c = {"id": cid, "name": name, "created": time.time()}
        all_c.append(c)
        _write(CAMPAIGNS, all_c)
    return jsonify(c)


@app.route("/api/campaigns/<cid>", methods=["PATCH"])
def api_campaign_rename(cid):
    need_gm()
    name = clean_name((request.get_json(force=True) or {}).get("name"), 60)
    if not name:
        return jsonify({"error": "Falta el nombre"}), 400
    with _lock:
        all_c = campaigns()
        c = next((c for c in all_c if c["id"] == cid), None)
        if not c:
            abort(404)
        c["name"] = name
        _write(CAMPAIGNS, all_c)
    return jsonify(c)


@app.route("/api/campaigns/<cid>", methods=["DELETE"])
def api_campaign_delete(cid):
    """The campaign goes; its scenes stay, in no campaign"""
    need_gm()
    with _lock:
        all_c = campaigns()
        if not any(c["id"] == cid for c in all_c):
            abort(404)
        _write(CAMPAIGNS, [c for c in all_c if c["id"] != cid])
    for p in BOARDS.glob("*.json"):
        if _board_now(p.stem).get("campaign") == cid:
            _set_campaign(p.stem, "")
    return jsonify({"ok": True})


@app.route("/api/boards/<bid>/campaign", methods=["POST"])
def api_board_campaign(bid):
    """{campaign: its id, or "" for none}"""
    need_gm()
    if not ID_RE.match(bid) or not (BOARDS / f"{bid}.json").exists():
        abort(404)
    cid = str((request.get_json(force=True) or {}).get("campaign") or "")
    if cid and not any(c["id"] == cid for c in campaigns()):
        return jsonify({"error": "Esa campaña no existe"}), 404
    _set_campaign(bid, cid)
    return jsonify({"ok": True})


@app.route("/api/boards/<bid>/tags", methods=["POST"])
def api_board_tags(bid):
    """{tags: [...]}: a scene's tags, to find it (mazmorra, ciudad, sesión 3…)"""
    need_gm()
    if not ID_RE.match(bid) or not (BOARDS / f"{bid}.json").exists():
        abort(404)
    raw = (request.get_json(force=True) or {}).get("tags") or []
    tags, seen = [], set()
    for t in raw if isinstance(raw, list) else []:
        t = clean_name(str(t).lstrip("#"), 30)
        if t and t.lower() not in seen:
            seen.add(t.lower())
            tags.append(t)
    _set_board_key(bid, "tags", tags[:20])
    return jsonify({"ok": True, "tags": tags[:20]})


# ─────────────────────────────────────────────────────────────── client build

def _npm() -> str | None:
    return shutil.which("npm.cmd") or shutil.which("npm")


def prepare_client(watch: bool) -> subprocess.Popen | None:
    """npm install the first time, build once if there is no build yet, then keep
    `vite build --watch` running so edits to tools/tablero/src rebuild the page."""
    npm = _npm()
    if not npm:
        print("⚠ No se encontró Node.js (npm): instala Node para compilar el Tablero.")
        return None
    if not (CLIENT / "node_modules").exists():
        print("Tablero: instalando dependencias (npm install)…", flush=True)
        subprocess.run([npm, "install", "--no-audit", "--no-fund"], cwd=CLIENT, check=False)
    if not (DIST / "index.html").exists():
        print("Tablero: compilando el cliente…", flush=True)
        subprocess.run([npm, "run", "build"], cwd=CLIENT, check=False)
    if not watch:
        return None
    return subprocess.Popen([npm, "run", "watch"], cwd=CLIENT)


if __name__ == "__main__":
    import live_reload
    url = f"http://localhost:{PORT}/"
    # Only the supervising process (not each restarted server) builds and watches the client
    watcher = None
    if os.environ.get(live_reload.CHILD_ENV) != "1":
        print(f"\nTablero de Raldamain  ->  {url}   (jugadores: {url}jugar"
              + (f" · en la red: http://{lan_ip()}:{PORT}/jugar" if LAN else "") + ")\n", flush=True)
        watcher = prepare_client(watch=os.environ.get("LIVE_RELOAD", "1") != "0")
    if IMAGES.is_dir():  # the copies of the pictures already there (once: then they are kept)
        _warm_previews(sorted(f.name for f in IMAGES.iterdir() if f.is_file()), delay=5)
    try:
        # the page reloads after every rebuild of the client (unless a change is still being sent)
        live_reload.run(app, PORT, url, watch=["tools/tablero/dist/index.html", "tools/tablero/dist/app/*",
                                               "tools/tablero/ficha/*"],
                        host="0.0.0.0" if LAN else "127.0.0.1")
    finally:
        if watcher:
            watcher.terminate()
        if os.environ.get(live_reload.CHILD_ENV) != "1":
            tablero_share.stop()  # closing the Tablero closes it to the internet too
