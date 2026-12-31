#!/usr/bin/env python3
"""
Compartir partida — the Tablero on the internet at https://tablero.raldamain.com,
served from this computer through a Cloudflare Tunnel (raldamain.com's DNS is on
Cloudflare). Free, no router setup, this computer's IP is never shown; it works
while this computer and the tunnel are running.

One-time setup (the Tablero's "🌐 Compartir" panel does each step):
  1. login   `cloudflared tunnel login`: a browser page where you pick raldamain.com
             (saves ~/.cloudflared/cert.pem)
  2. setup   creates the tunnel "tablero" and the DNS record tablero.raldamain.com
             pointing to it, and writes storage/share/config.yml
Then:
  start / stop   run the tunnel (its process id in storage/share/cloudflared.pid, so
                 it survives the Tablero restarting itself; the log next to it)

The GM page is only ever the one opened on this computer: requests arriving through
the tunnel are never the GM (tablero.py, _local_request).

In the app given to other GMs (tablero_app.py) it works another way, with nobody's Cloudflare
login: the first time, the GM types the invite code you gave them and a name, and the site
(functions/api/tablero/tunnel.js, with your Cloudflare account) makes them a tunnel of their
own at https://tablero-<name>.raldamain.com and answers its token. The app keeps it (in
%LOCALAPPDATA%/TableroRaldamain/share) and runs `cloudflared tunnel run` with it; cloudflared
itself is downloaded the first time it is needed.
  claim    {code, name}: asks the site for the address (once; the same one after)
  install  downloads cloudflared

Usage:  python tools/tablero_share.py status|login|setup|start|stop
        TABLERO_PUBLIC_HOST=otro.raldamain.com to use another address
"""

import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from git_sync import _pid_alive  # noqa: E402  (Windows-safe "is it running")

TOOLS = Path(__file__).resolve().parent
STORAGE = Path(os.environ.get("TABLERO_STORAGE") or TOOLS / "tablero" / "storage")
# the app for other GMs (PyInstaller, or TABLERO_APP=1 to try it from here)
APP = bool(getattr(sys, "frozen", False)) or os.environ.get("TABLERO_APP") == "1"
APP_HOME = Path(os.environ.get("TABLERO_APP_HOME") or Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "TableroRaldamain")
CLAIM_API = os.environ.get("TABLERO_SHARE_API", "https://raldamain.com/api/tablero/tunnel")
CF_DOWNLOAD = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
DIR = APP_HOME / "share" if APP else STORAGE / "share"
ACCOUNT = DIR / "account.json"        # app: {install, host, token}
APP_BIN = APP_HOME / "bin" / ("cloudflared.exe" if os.name == "nt" else "cloudflared")
PID = DIR / "cloudflared.pid"
LOG = DIR / "cloudflared.log"
SETUP_LOG = DIR / "setup.log"
CONFIG = DIR / "config.yml"
TUNNEL = DIR / "tunnel.json"          # {id, name, host}
CF_HOME = Path.home() / ".cloudflared"
CERT = CF_HOME / "cert.pem"
HOST = os.environ.get("TABLERO_PUBLIC_HOST", "tablero.raldamain.com")
NAME = "tablero"
PORT = 5179
NO_WINDOW = 0x08000000 if os.name == "nt" else 0       # CREATE_NO_WINDOW
DETACHED = 0x00000008 | 0x00000200 if os.name == "nt" else 0  # DETACHED_PROCESS | NEW_PROCESS_GROUP


def binary() -> str | None:
    if APP and APP_BIN.is_file():
        return str(APP_BIN)
    found = shutil.which("cloudflared")
    if found:
        return found
    for p in (r"C:\Program Files (x86)\cloudflared\cloudflared.exe", r"C:\Program Files\cloudflared\cloudflared.exe"):
        if Path(p).exists():
            return p
    return None


def _run(*args, timeout=90) -> subprocess.CompletedProcess:
    return subprocess.run([binary(), *args], capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout, stdin=subprocess.DEVNULL, creationflags=NO_WINDOW)


def _pid() -> int | None:
    try:
        pid = int(PID.read_text().strip())
    except (OSError, ValueError):
        return None
    return pid if _pid_alive(pid) else None


def _log_tail(path: Path, n=4000) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")[-n:]
    except OSError:
        return ""


def url() -> str:
    return f"https://{_account().get('host', '')}" if APP else f"https://{HOST}"


def _running(out: dict) -> dict:
    """off, starting or on: from the tunnel's process and this run's log"""
    pid = _pid()
    if not pid:
        return out
    # this run's log (from its last "Starting tunnel"), whole: a long game pushes the "Registered" lines
    # far back, past any tail
    log = _log_tail(LOG, 4_000_000)
    log = log[max(0, log.rfind("Starting tunnel")):]
    up, down = log.rfind("Registered tunnel connection"), log.rfind("Unregistered tunnel connection")
    if up >= 0 and up > down:
        return {**out, "state": "on", "pid": pid}
    # (not errors: a page closed or reloaded drops its live connection — "stream … canceled by remote")
    err = [l for l in log.splitlines() if " ERR " in l and "canceled by remote" not in l]
    return {**out, "state": "starting", "pid": pid, "message": err[-1][-200:] if err else ""}


# ── the app: an address of its own, from the site ──

_install = {"running": False, "error": ""}


def _account() -> dict:
    try:
        d = json.loads(ACCOUNT.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_account(d: dict) -> None:
    DIR.mkdir(parents=True, exist_ok=True)
    ACCOUNT.write_text(json.dumps(d, indent=2), encoding="utf-8")


def _app_status() -> dict:
    """state: installing · missing (no cloudflared: install) · claim (no address yet) · off · starting · on"""
    acc = _account()
    host = acc.get("host") or ""
    out = {"app": True, "host": host, "url": f"https://{host}" if host else "", "state": "off", "message": ""}
    if _install["running"]:
        return {**out, "state": "installing", "message": "Descargando cloudflared (unos 50 MB)…"}
    if not binary():
        return {**out, "state": "missing", "message": _install["error"]}
    if not acc.get("token"):
        return {**out, "state": "claim"}
    return _running(out)


def install() -> dict:
    """The app: downloads cloudflared (in the background; the page asks again until it's done)."""
    if not APP:
        return status()
    if binary() or _install["running"]:
        return status()

    def run():
        tmp = APP_BIN.with_suffix(".part")
        try:
            APP_BIN.parent.mkdir(parents=True, exist_ok=True)
            req = urllib.request.Request(CF_DOWNLOAD, headers={"User-Agent": "tablero-raldamain"})
            with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
                shutil.copyfileobj(r, f, 1 << 20)
            if tmp.stat().st_size < 5_000_000:
                raise OSError("la descarga salió incompleta")
            os.replace(tmp, APP_BIN)
            if os.name != "nt":
                APP_BIN.chmod(0o755)
            _install["error"] = ""
        except (OSError, urllib.error.URLError) as e:
            _install["error"] = f"No se pudo descargar cloudflared: {e}"
            tmp.unlink(missing_ok=True)
        finally:
            _install["running"] = False

    _install["running"] = True
    threading.Thread(target=run, daemon=True).start()
    return status()


NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,26}[a-z0-9])?$")


def claim(code: str = "", name: str = "") -> dict:
    """The app, once: the invite code and a name → the site makes this GM's tunnel
    (tablero-<name>.raldamain.com) and gives its token. Asked again, the site answers the same one."""
    if not APP:
        return status()
    code, name = str(code or "").strip(), str(name or "").strip().lower()
    if not code:
        return {**status(), "message": "Escribe el código de invitación."}
    if not NAME_RE.match(name):
        return {**status(), "message": "El nombre: de 1 a 28 letras sin tildes, números o guiones (p. ej. «mesa-de-pepe»)."}
    acc = _account()
    acc.setdefault("install", secrets.token_urlsafe(24))
    _save_account(acc)
    body = json.dumps({"code": code, "name": name, "install": acc["install"]}).encode("utf-8")
    req = urllib.request.Request(CLAIM_API, data=body, method="POST",
                                 headers={"Content-Type": "application/json", "User-Agent": "tablero-raldamain"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            d = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode("utf-8")).get("error") or f"HTTP {e.code}"
        except ValueError:
            msg = f"HTTP {e.code}"
        return {**status(), "message": msg}
    except (OSError, ValueError) as e:
        return {**status(), "message": f"No se pudo contactar con raldamain.com: {e}"}
    if not (isinstance(d, dict) and d.get("token") and d.get("host")):
        return {**status(), "message": "La respuesta del sitio no trae el túnel."}
    acc.update(host=d["host"], token=d["token"])
    _save_account(acc)
    return status()


def status() -> dict:
    """state: missing (no cloudflared) · login (step 1 to do) · logging-in · setup (step 2) ·
    off · starting · on · error"""
    if APP:
        return _app_status()
    out = {"host": HOST, "url": url(), "state": "off", "message": ""}
    if not binary():
        return {**out, "state": "missing", "message": "Falta cloudflared: winget install Cloudflare.cloudflared"}
    if not CERT.exists():
        login_pid = _read_int(DIR / "login.pid")
        if login_pid and _pid_alive(login_pid):
            # the page's address, to open it again if its tab was closed
            m = re.search(r"https://dash\.cloudflare\.com/argotunnel\S+", _log_tail(SETUP_LOG))
            return {**out, "state": "logging-in", "login_url": m.group(0) if m else "",
                    "message": "Autoriza raldamain.com en la página de Cloudflare que se abrió."}
        return {**out, "state": "login"}
    if not TUNNEL.exists() or not CONFIG.exists():
        return {**out, "state": "setup"}
    return _running(out)


def _read_int(p: Path) -> int | None:
    try:
        return int(p.read_text().strip())
    except (OSError, ValueError):
        return None


def login() -> dict:
    """Step 1: opens Cloudflare's page in the browser to authorise raldamain.com."""
    if APP:
        return status()
    DIR.mkdir(parents=True, exist_ok=True)
    if CERT.exists():
        return status()
    p = subprocess.Popen([binary(), "tunnel", "login"], stdout=open(SETUP_LOG, "w", encoding="utf-8"),
                         stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, creationflags=NO_WINDOW)
    (DIR / "login.pid").write_text(str(p.pid))
    return {**status(), "state": "logging-in", "message": "Se abrió Cloudflare en el navegador: elige raldamain.com y pulsa Authorize."}


def setup() -> dict:
    """Step 2: the tunnel "tablero" (made once, reused after) and tablero.raldamain.com pointing at it."""
    if APP:
        return status()
    DIR.mkdir(parents=True, exist_ok=True)
    if not CERT.exists():
        return {**status(), "state": "login", "message": "Primero conecta con Cloudflare (paso 1)."}
    log = open(SETUP_LOG, "a", encoding="utf-8")
    r = _run("tunnel", "list", "--output", "json", "--name", NAME)
    log.write(r.stdout + r.stderr)
    tunnels = json.loads(r.stdout or "[]") if r.returncode == 0 else []  # (deleted ones are not listed)
    if tunnels:
        tid = tunnels[0]["id"]
    else:
        r = _run("tunnel", "create", NAME)
        log.write(r.stdout + r.stderr)
        m = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", r.stdout + r.stderr)
        if r.returncode != 0 or not m:
            return {**status(), "state": "error", "message": "No se pudo crear el túnel: " + (r.stderr or r.stdout).strip()[-300:]}
        tid = m.group(1)
    creds = CF_HOME / f"{tid}.json"
    if not creds.exists():
        return {**status(), "state": "error",
                "message": f"El túnel «{NAME}» existe, pero sus credenciales no están en este ordenador ({creds}). Bórralo en Cloudflare (Zero Trust → Tunnels) y repite."}
    r = _run("tunnel", "route", "dns", NAME, HOST)
    log.write(r.stdout + r.stderr)
    if r.returncode != 0 and "already" not in (r.stdout + r.stderr).lower():
        return {**status(), "state": "error", "message": f"No se pudo crear {HOST} en el DNS: " + (r.stderr or r.stdout).strip()[-300:]}
    CONFIG.write_text(
        f"tunnel: {tid}\n"
        f"credentials-file: {json.dumps(str(creds))}\n"
        "ingress:\n"
        f"  - hostname: {HOST}\n"
        f"    service: http://127.0.0.1:{PORT}\n"
        "  - service: http_status:404\n", encoding="utf-8")
    TUNNEL.write_text(json.dumps({"id": tid, "name": NAME, "host": HOST}, indent=2), encoding="utf-8")
    log.close()
    return status()


def start() -> dict:
    st = status()
    if st["state"] in ("on", "starting"):
        return st
    if st["state"] != "off":
        return st
    DIR.mkdir(parents=True, exist_ok=True)
    LOG.write_text("", encoding="utf-8")
    if APP:   # (the token by the environment, not on the command line where other programs see it)
        cmd, env = [binary(), "tunnel", "--no-autoupdate", "run"], {**os.environ, "TUNNEL_TOKEN": _account()["token"]}
    else:
        cmd, env = [binary(), "tunnel", "--no-autoupdate", "--config", str(CONFIG), "run"], None
    # detached: it keeps running while the Tablero restarts itself after code edits
    p = subprocess.Popen(cmd, env=env,
                         stdout=open(LOG, "a", encoding="utf-8"), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                         creationflags=NO_WINDOW | DETACHED, close_fds=True)
    PID.write_text(str(p.pid))
    for _ in range(40):  # usually connected in 2-5 s
        time.sleep(0.25)
        st = status()
        if st["state"] != "starting":
            break
    return st


def stop() -> dict:
    pid = _pid()
    if pid:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, creationflags=NO_WINDOW)
        else:
            os.kill(pid, 15)
    PID.unlink(missing_ok=True)
    return status()


if __name__ == "__main__":
    cmd = (sys.argv[1:] or ["status"])[0]
    fn = {"status": status, "login": login, "setup": setup, "start": start, "stop": stop}.get(cmd)
    if not fn:
        print(__doc__)
        sys.exit(1)
    print(json.dumps(fn(), ensure_ascii=False, indent=2))
