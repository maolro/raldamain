#!/usr/bin/env python3
"""
Tablero de Raldamain, the app: the Tablero (tablero.py) for other GMs to run on their own
computers, packaged with PyInstaller (tools/tablero_app_build.py) so it needs no Python or Node.

  Campañas   each campaign is a folder (by default Documents/Tablero Raldamain/<name>): its
             scenes, images, music, sheets and rolls, everything the Tablero keeps. This window
             creates and opens them; the folders can be copied, backed up or moved to another PC.
  Reglas     ranks, equipment, creatures… come from the Raldamain API (raldamain.com/api/v1), as
             the website publishes them: never from files of the app (the Taller's characters are
             not in it). Offline, the last answers seen (kept in %LOCALAPPDATA%/TableroRaldamain/cache).
  Internet   «🌐 Compartir» in the Tablero: an address of its own for each GM,
             https://tablero-<name>.raldamain.com, asked once with an invite code (tablero_share.py).
  Updates    on start, the app reads UPDATE_URL (a small JSON on the website, written by the build
             script) and offers the new version: it downloads it, checks its SHA-256, and swaps its
             own files when it closes, then opens again. Campaigns are never touched (they live elsewhere).

Run from here (to try it):  python tools/tablero_app_build.py --res-only, then
                            python tools/tablero_app.py
"""

import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
import zipfile
from pathlib import Path

APP_VERSION = "1.0.0"
APP_NAME = "Tablero Raldamain"
UPDATE_URL = os.environ.get("TABLERO_UPDATE_URL", "https://raldamain.com/tablero-app/latest.json")
FROZEN = bool(getattr(sys, "frozen", False))
TOOLS = Path(__file__).resolve().parent

# (before tablero / tablero_share are imported: they read these)
os.environ.setdefault("TABLERO_APP", "1")
if not FROZEN:
    os.environ.setdefault("TABLERO_APP_RES", str(TOOLS / "tablero_app_build" / "res"))
HOME = Path(os.environ.get("TABLERO_APP_HOME") or Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "TableroRaldamain")
os.environ["TABLERO_APP_HOME"] = str(HOME)
SETTINGS = HOME / "settings.json"     # {recent: [folder…], lan: bool}
MARKER = "tablero-campaign.json"      # in each campaign folder: {name, created}
PORT = int(os.environ.get("TABLERO_APP_PORT") or 5179)   # (5179: the port the internet link points to; another one only for tests)


def documents() -> Path:
    if os.name == "nt":   # (the real Documents folder, also when OneDrive moved it)
        try:
            import ctypes
            from ctypes import wintypes
            buf = ctypes.create_unicode_buffer(wintypes.MAX_PATH)
            if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buf) == 0 and buf.value:
                return Path(buf.value)
        except (OSError, AttributeError):
            pass
    return Path.home() / "Documents"


CAMPAIGNS_DIR = documents() / APP_NAME

# a window app has no console: what it would print goes to a log (and is there to read when something fails)
if sys.stdout is None or sys.stderr is None:
    (HOME / "logs").mkdir(parents=True, exist_ok=True)
    _log = open(HOME / "logs" / "tablero.log", "a", encoding="utf-8", buffering=1)
    sys.stdout = sys.stdout or _log
    sys.stderr = sys.stderr or _log
for _s in (sys.stdout, sys.stderr):   # (a Windows console may not be UTF-8)
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


# ─────────────────────────────────────────────────────────────── settings, campaigns

def load_settings() -> dict:
    try:
        d = json.loads(SETTINGS.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def save_settings(d: dict) -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    SETTINGS.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


def campaign_name(folder: Path) -> str:
    try:
        return str(json.loads((folder / MARKER).read_text(encoding="utf-8")).get("name") or folder.name)
    except (OSError, ValueError, AttributeError):
        return folder.name


def is_campaign(folder: Path) -> bool:
    return (folder / MARKER).is_file() or (folder / "boards").is_dir() or (folder / "gm_key").is_file()


def make_campaign(folder: Path, name: str) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    if not (folder / MARKER).is_file():
        (folder / MARKER).write_text(json.dumps({"name": name, "created": time.time(), "app": APP_VERSION},
                                                ensure_ascii=False, indent=2), encoding="utf-8")


def remember(folder: Path) -> None:
    s = load_settings()
    recent = [str(folder)] + [p for p in s.get("recent", []) if p != str(folder)]
    s["recent"] = recent[:12]
    save_settings(s)


def recent_campaigns() -> list[Path]:
    seen = [Path(p) for p in load_settings().get("recent", [])]
    if CAMPAIGNS_DIR.is_dir():   # (and the ones in the usual folder, even if never opened from here)
        seen += [p for p in sorted(CAMPAIGNS_DIR.iterdir()) if p.is_dir() and is_campaign(p)]
    out = []
    for p in seen:
        if p.is_dir() and p not in out:
            out.append(p)
    return out


def safe_folder_name(name: str) -> str:
    n = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", name).strip().rstrip(".")
    return n[:60] or "Campaña"


# ─────────────────────────────────────────────────────────────── the server

def port_free() -> bool:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", PORT))
        return True
    except OSError:
        return False
    finally:
        s.close()


class Server:
    def __init__(self, folder: Path, lan: bool):
        os.environ["TABLERO_STORAGE"] = str(folder)
        os.environ["TABLERO_LAN"] = "1" if lan else "0"
        import tablero   # (once per run of the app: its folders are set when it's imported)
        from werkzeug.serving import make_server
        self.tablero = tablero
        tablero.PORT = PORT
        self.srv = make_server("0.0.0.0" if lan else "127.0.0.1", PORT, tablero.app, threaded=True)
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        if tablero.IMAGES.is_dir():
            tablero._warm_previews(sorted(f.name for f in tablero.IMAGES.iterdir() if f.is_file()), delay=5)

    def stop(self):
        try:
            self.tablero.tablero_share.stop()   # (closing the Tablero closes it to the internet too)
        except Exception:  # noqa: BLE001
            pass
        threading.Thread(target=self.srv.shutdown, daemon=True).start()


def open_browser():
    if os.environ.get("RALDAMAIN_NO_BROWSER") != "1":
        webbrowser.open(f"http://localhost:{PORT}/")


# ─────────────────────────────────────────────────────────────── updates

def version_tuple(v: str) -> tuple:
    return tuple(int(x) for x in re.findall(r"\d+", str(v))[:4]) or (0,)


def check_update() -> dict | None:
    """The website's latest.json, when it names a newer version: {version, url, sha256, size, notes}"""
    try:
        req = urllib.request.Request(UPDATE_URL, headers={"User-Agent": f"tablero-raldamain/{APP_VERSION}",
                                                          "Cache-Control": "no-cache"})
        with urllib.request.urlopen(req, timeout=8) as r:
            if "json" not in (r.headers.get("Content-Type") or ""):
                return None   # (not published yet: the site answers its home page)
            d = json.loads(r.read().decode("utf-8"))
    except (OSError, ValueError):
        return None
    if isinstance(d, dict) and d.get("url") and version_tuple(d.get("version", "0")) > version_tuple(APP_VERSION):
        return d
    return None


def app_dir() -> Path:
    return Path(sys.executable).resolve().parent


def download_update(info: dict, progress) -> Path:
    """Downloads and unpacks the new version next to the app (its _update folder: the same disk, so the
    swap is a rename). Returns the unpacked folder holding the new exe."""
    target = app_dir() / "_update"
    if target.exists():
        import shutil
        shutil.rmtree(target, ignore_errors=True)
    target.mkdir(parents=True)   # (fails here, before anything changes, if the app's folder can't be written)
    zpath = target / "update.zip"
    req = urllib.request.Request(info["url"], headers={"User-Agent": f"tablero-raldamain/{APP_VERSION}"})
    h = hashlib.sha256()
    with urllib.request.urlopen(req, timeout=60) as r, open(zpath, "wb") as f:
        total = int(r.headers.get("Content-Length") or info.get("size") or 0)
        done = 0
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
            h.update(chunk)
            done += len(chunk)
            progress(done, total)
    if info.get("sha256") and h.hexdigest().lower() != str(info["sha256"]).lower():
        raise OSError("la descarga no coincide con la publicada (SHA-256): no se instala")
    with zipfile.ZipFile(zpath) as z:
        for m in z.namelist():   # (nothing outside the folder)
            if m.startswith(("/", "\\")) or ".." in Path(m).parts:
                raise OSError("el archivo de la actualización no es válido")
        z.extractall(target / "new")
    zpath.unlink(missing_ok=True)
    exe = Path(sys.executable).name
    found = next((p.parent for p in (target / "new").rglob(exe)), None)
    if not found or not (found / "_internal").is_dir():
        raise OSError(f"la actualización no trae {exe}")
    return found


def swap_on_exit(new: Path) -> None:
    """A small PowerShell script, started now, that waits for the app to close, puts the new _internal
    and exe in place of the old ones (back to the old ones if that fails) and opens the app again."""
    app, exe = app_dir(), Path(sys.executable).name
    q = lambda p: "'" + str(p).replace("'", "''") + "'"   # noqa: E731
    script = f"""$ErrorActionPreference = 'Stop'
try {{ Wait-Process -Id {os.getpid()} -Timeout 120 }} catch {{}}
Start-Sleep -Milliseconds 500
$app = {q(app)}; $new = {q(new)}; $exe = {q(exe)}
try {{
  if (Test-Path "$app\\_internal.old") {{ Remove-Item -Recurse -Force "$app\\_internal.old" }}
  Rename-Item -LiteralPath "$app\\_internal" -NewName '_internal.old'
  try {{
    Move-Item -LiteralPath "$new\\_internal" -Destination "$app\\_internal"
    Copy-Item -LiteralPath "$new\\$exe" -Destination "$app\\$exe" -Force
    Remove-Item -Recurse -Force "$app\\_internal.old"
  }} catch {{
    if (Test-Path "$app\\_internal") {{ Remove-Item -Recurse -Force "$app\\_internal" }}
    Rename-Item -LiteralPath "$app\\_internal.old" -NewName '_internal'
  }}
}} catch {{}}
Remove-Item -Recurse -Force "$app\\_update" -ErrorAction SilentlyContinue
Start-Process -FilePath "$app\\$exe"
"""
    ps1 = app / "_update" / "swap.ps1"
    ps1.write_text(script, encoding="utf-8-sig")
    subprocess.Popen(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", str(ps1)],
                     creationflags=0x08000000 | 0x00000008, close_fds=True)   # CREATE_NO_WINDOW | DETACHED_PROCESS


# ─────────────────────────────────────────────────────────────── the window

def run_window(start_with: Path | None):
    import tkinter as tk
    from tkinter import filedialog, messagebox, simpledialog, ttk

    BG, FG, GOLD, MUTED = "#151515", "#e8e8e8", "#e8c96a", "#9a9a9a"
    root = tk.Tk()
    root.title(f"{APP_NAME} {APP_VERSION}")
    root.configure(bg=BG)
    root.minsize(460, 380)
    style = ttk.Style(root)
    try:
        style.theme_use("clam")
    except tk.TclError:
        pass
    style.configure(".", background=BG, foreground=FG, fieldbackground="#222")
    style.configure("TButton", padding=6, background="#2a2a2a", foreground=FG)
    style.map("TButton", background=[("active", "#3a3a3a")])
    style.configure("Gold.TButton", background=GOLD, foreground="#111")
    style.map("Gold.TButton", background=[("active", "#f3d98a")])
    style.configure("TCheckbutton", background=BG, foreground=FG)
    style.configure("Muted.TLabel", foreground=MUTED)
    style.configure("Title.TLabel", foreground=GOLD, font=("Segoe UI", 15, "bold"))
    style.configure("Update.TFrame", background="#2a2416")
    style.configure("Update.TLabel", background="#2a2416", foreground=GOLD)

    state = {"server": None, "folder": None, "update": None}
    body = ttk.Frame(root, padding=16)
    body.pack(fill="both", expand=True)
    update_bar = ttk.Frame(root, padding=8, style="Update.TFrame")
    update_label = ttk.Label(update_bar, style="Update.TLabel", text="")
    update_label.pack(side="left", fill="x", expand=True)
    update_btn = ttk.Button(update_bar, text="Actualizar", style="Gold.TButton")
    update_btn.pack(side="right")

    def clear():
        for w in body.winfo_children():
            w.destroy()

    # ── choosing a campaign ──
    def picker():
        clear()
        ttk.Label(body, text="Tablero de Raldamain", style="Title.TLabel").pack(anchor="w")
        ttk.Label(body, text="Elige la campaña que vas a dirigir. Cada campaña es una carpeta con sus\n"
                             "escenas, imágenes, música y fichas.", style="Muted.TLabel").pack(anchor="w", pady=(2, 10))
        items = recent_campaigns()
        lb = tk.Listbox(body, height=8, bg="#202020", fg=FG, selectbackground=GOLD, selectforeground="#111",
                        highlightthickness=0, borderwidth=0, font=("Segoe UI", 10), activestyle="none")
        for p in items:
            lb.insert("end", f"  {campaign_name(p)}   —   {p}")
        lb.pack(fill="both", expand=True)
        if items:
            lb.selection_set(0)
        else:
            lb.insert("end", "  (todavía no hay campañas: crea una)")
        lan = tk.BooleanVar(value=bool(load_settings().get("lan")))
        ttk.Checkbutton(body, text="Dejar entrar a jugadores de mi misma red (Wi-Fi / LAN)", variable=lan).pack(anchor="w", pady=(10, 0))
        row = ttk.Frame(body)
        row.pack(fill="x", pady=(12, 0))

        def open_selected(_e=None):
            sel = lb.curselection()
            if items and sel:
                start(items[sel[0]], lan.get())

        def new_campaign():
            name = simpledialog.askstring("Nueva campaña", "Nombre de la campaña:", parent=root)
            if not name or not name.strip():
                return
            folder = CAMPAIGNS_DIR / safe_folder_name(name)
            n = 2
            while folder.exists():
                folder = CAMPAIGNS_DIR / f"{safe_folder_name(name)} ({n})"
                n += 1
            make_campaign(folder, name.strip())
            start(folder, lan.get())

        def open_folder():
            d = filedialog.askdirectory(parent=root, title="Carpeta de la campaña",
                                        initialdir=str(CAMPAIGNS_DIR if CAMPAIGNS_DIR.is_dir() else documents()))
            if not d:
                return
            folder = Path(d)
            if FROZEN and app_dir() in (folder, *folder.parents):
                messagebox.showerror(APP_NAME, "Esa carpeta es la del programa: elige otra (se borraría al actualizar).", parent=root)
                return
            if not is_campaign(folder):
                if any(folder.iterdir()) and not messagebox.askyesno(
                        APP_NAME, "Esta carpeta no es una campaña del Tablero y no está vacía.\n\n"
                                  "¿Usarla igualmente? Se guardarán dentro las escenas, imágenes y música de la campaña.", parent=root):
                    return
                make_campaign(folder, folder.name)
            start(folder, lan.get())

        lb.bind("<Double-Button-1>", open_selected)
        lb.bind("<Return>", open_selected)
        ttk.Button(row, text="Abrir", style="Gold.TButton", command=open_selected).pack(side="left")
        ttk.Button(row, text="Nueva campaña…", command=new_campaign).pack(side="left", padx=6)
        ttk.Button(row, text="Abrir carpeta…", command=open_folder).pack(side="left")

    # ── a campaign open ──
    def start(folder: Path, lan: bool):
        if not port_free():
            messagebox.showerror(APP_NAME, f"El puerto {PORT} está ocupado: ¿hay otro Tablero abierto?\n"
                                           "Ciérralo y vuelve a intentarlo.", parent=root)
            return
        s = load_settings()
        s["lan"] = lan
        save_settings(s)
        remember(folder)
        try:
            state["server"] = Server(folder, lan)
        except Exception as e:  # noqa: BLE001
            messagebox.showerror(APP_NAME, f"No se pudo abrir el Tablero:\n{e}", parent=root)
            return
        state["folder"] = folder
        running(folder, lan)
        open_browser()

    def running(folder: Path, lan: bool):
        clear()
        ttk.Label(body, text=campaign_name(folder), style="Title.TLabel").pack(anchor="w")
        ttk.Label(body, text=str(folder), style="Muted.TLabel").pack(anchor="w")
        ttk.Label(body, text=f"\n● El Tablero está abierto en http://localhost:{PORT}\n\n"
                             "Tú eres el GM en este ordenador. Para tus jugadores: abre una sala con «Invitar»\n"
                             "y, para jugar por internet, «Compartir».\n"
                             + (f"En tu red: http://{state['server'].tablero.lan_ip()}:{PORT}/jugar\n" if lan else "")
                             + "\nMientras esta ventana siga abierta, la partida sigue abierta.").pack(anchor="w")
        row = ttk.Frame(body)
        row.pack(fill="x", pady=(16, 0))
        ttk.Button(row, text="Abrir en el navegador", style="Gold.TButton", command=open_browser).pack(side="left")
        ttk.Button(row, text="Carpeta de la campaña", command=lambda: os.startfile(folder) if os.name == "nt" else None).pack(side="left", padx=6)
        ttk.Button(row, text="Cambiar de campaña", command=switch).pack(side="left")

    def relaunch(args: list[str]):
        cmd = [sys.executable] if FROZEN else [sys.executable, str(Path(__file__).resolve())]
        subprocess.Popen(cmd + args, close_fds=True)

    def switch():
        # (the Tablero's folders are fixed when it starts: another campaign is a new run of the app)
        if state["server"]:
            state["server"].stop()
            time.sleep(0.8)
        relaunch(["--picker"])
        root.destroy()
        os._exit(0)

    def on_close():
        if state["server"]:
            if not messagebox.askyesno(APP_NAME, "¿Cerrar el Tablero? Los jugadores conectados saldrán de la partida.", parent=root):
                return
            state["server"].stop()
        root.destroy()
        os._exit(0)

    # ── updates ──
    def offer(info: dict):
        state["update"] = info
        notes = str(info.get("notes") or "").strip()
        update_label.configure(text=f"Hay una versión nueva: {info.get('version')}" + (f" — {notes[:90]}" if notes else ""))
        update_btn.configure(command=do_update, state="normal")
        update_bar.pack(side="bottom", fill="x", before=body)

    def do_update():
        info = state["update"]
        if not FROZEN:   # (from here: nothing to swap; the download, in the browser)
            webbrowser.open(info["url"])
            return
        if state["server"] and not messagebox.askyesno(
                APP_NAME, "Para actualizar se cerrará el Tablero (los jugadores saldrán) y se abrirá de nuevo.\n\n¿Seguir?", parent=root):
            return
        update_btn.configure(state="disabled")

        def progress(done, total):
            pct = f" {done * 100 // total}%" if total else f" {done // (1 << 20)} MB"
            root.after(0, lambda: update_label.configure(text=f"Descargando {info.get('version')}…{pct}"))

        def work():
            try:
                new = download_update(info, progress)
            except Exception as e:  # noqa: BLE001
                root.after(0, lambda: (update_label.configure(text=f"No se pudo actualizar: {e}"), update_btn.configure(state="normal")))
                return
            root.after(0, lambda: finish(new))

        threading.Thread(target=work, daemon=True).start()

    def finish(new: Path):
        if state["server"]:
            state["server"].stop()
        swap_on_exit(new)
        root.destroy()
        os._exit(0)

    def check():
        info = check_update()
        if info:
            root.after(0, lambda: offer(info))

    root.protocol("WM_DELETE_WINDOW", on_close)
    threading.Thread(target=check, daemon=True).start()
    if start_with:
        root.after(50, lambda: start(start_with, bool(load_settings().get("lan"))))
    picker()
    root.mainloop()


def main():
    args = sys.argv[1:]
    folder = None
    if "--campaign" in args:   # (python tools/tablero_app.py --campaign <folder>: straight into it)
        i = args.index("--campaign")
        if i + 1 < len(args):
            folder = Path(args[i + 1]).resolve()
            make_campaign(folder, folder.name)
    if "--version" in args:
        print(APP_VERSION)
        return
    run_window(folder)


if __name__ == "__main__":
    main()
