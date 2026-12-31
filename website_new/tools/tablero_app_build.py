#!/usr/bin/env python3
"""
Builds the Tablero app for other GMs (tablero_app.py) with PyInstaller.

    python tools/tablero_app_build.py                 the app, its zip, and the update manifest
    python tools/tablero_app_build.py --res-only      only res/ (to try the app from here: python tools/tablero_app.py)
    python tools/tablero_app_build.py --notes "Qué cambia"

Steps:
  1. the Tablero's client (npm run build: tools/tablero/dist)
  2. res/: what the app carries — the client, the sheet page (ficha), the website's stat block code
     and styles (assets/js, assets/css, a few pictures), the dice, the Creador's page — and snapshot/:
     the game's rules as the Raldamain API answers them today (offline before the first connection).
     Nothing from data/: the Taller's characters and unpublished things never go in the app.
  3. PyInstaller → tools/tablero_app_build/dist/Tablero Raldamain/ (a folder: the exe and _internal/)
  4. release/Tablero-Raldamain-<version>-windows.zip, and tablero-app/latest.json in the website
     (version, download address, SHA-256): the apps already given out read it to offer the update.

Publishing a version (APP_VERSION in tablero_app.py, raised first):
  a. upload the zip to a GitHub release of maolro/raldamain tagged tablero-v<version>
     (https://github.com/maolro/raldamain/releases/new)
  b. commit and deploy website_new/tablero-app/latest.json — from then on every app offers it.
Needs:  Node.js (for step 1). PyInstaller, Flask and Pillow go in a virtual environment of its own
        (tools/tablero_app_build/venv, made the first time)
"""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
SITE = TOOLS.parent
CLIENT = TOOLS / "tablero"
BUILD = TOOLS / "tablero_app_build"
RES = BUILD / "res"
NAME = "Tablero Raldamain"
REPO = "maolro/raldamain"
SITE_IMAGES = ["world_map.jpg", "raldamain_logo.png", "creatures/default.jpg"]   # (the styles' backgrounds)
BUILDER = ["talents", "races", "archetypes", "arcane-specs", "divine-patrons", "equipment",
           "equipment-abilities", "equipment-upgrades"]   # functions/api/v1/[[path]].js BUILDER

sys.path.insert(0, str(TOOLS))
for _s in (sys.stdout, sys.stderr):   # (a Windows console may not be UTF-8)
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


def app_version() -> str:
    m = re.search(r'^APP_VERSION = "([^"]+)"', (TOOLS / "tablero_app.py").read_text(encoding="utf-8"), re.M)
    return m.group(1)


def step(msg: str):
    print(f"\n── {msg}", flush=True)


def build_client():
    step("cliente del Tablero (npm run build)")
    npm = shutil.which("npm.cmd") or shutil.which("npm")
    if not npm:
        sys.exit("Falta Node.js (npm)")
    if not (CLIENT / "node_modules").exists():
        subprocess.run([npm, "install", "--no-audit", "--no-fund"], cwd=CLIENT, check=True)
    subprocess.run([npm, "run", "build"], cwd=CLIENT, check=True)


def copy_res():
    step("res/: los archivos que lleva la app")
    if RES.exists():
        shutil.rmtree(RES)
    shutil.copytree(CLIENT / "dist", RES / "tablero" / "dist")
    shutil.copytree(CLIENT / "ficha", RES / "tablero" / "ficha")
    site = RES / "site"
    for d in ("assets/js", "assets/css", "dice"):
        shutil.copytree(SITE / d, site / d, ignore=shutil.ignore_patterns("*.map", "__pycache__"))
    for img in SITE_IMAGES:
        src = SITE / "assets" / "images" / img
        if src.is_file():
            (site / "assets" / "images" / img).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, site / "assets" / "images" / img)
    shutil.copy2(SITE / "creador.html", site / "creador.html")


def snapshot():
    """The rules as the API serves them now: the same paths tablero.py asks for (api_get)"""
    step("snapshot/: las reglas desde la API de Raldamain")
    import raldamain_api
    out = RES / "snapshot"

    def save(path: str):
        d = raldamain_api.get(path)
        if d is None:
            return 0
        f = out / f"{path}.json"
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
        return 1

    try:
        lists = {c: raldamain_api.get(c) or [] for c in ("ranks", "creatures", "items")}
    except raldamain_api.Unavailable as e:
        sys.exit(f"La API de Raldamain no responde ({e}): hace falta para la copia de las reglas")
    paths = ["status-effects", *(f"builder/{b}" for b in BUILDER), *lists]
    paths += [f"{c}/{e['id']}" for c, items in lists.items() for e in items if isinstance(e, dict) and e.get("id")]
    with ThreadPoolExecutor(8) as pool:
        n = sum(pool.map(save, paths))
    print(f"   {n} documentos ({', '.join(f'{len(v)} {k}' for k, v in lists.items())})")


VENV_PACKAGES = ["pyinstaller", "flask", "pillow"]   # (all the app needs: the rest is the standard library)


def venv_python() -> str:
    """A virtual environment of its own for building (made once): only what the app needs goes in the
    app, whatever else this computer's Python has installed"""
    venv = BUILD / "venv"
    py = venv / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    if not py.is_file():
        step("entorno de compilación (una vez)")
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
        subprocess.run([str(py), "-m", "pip", "install", "--quiet", "--upgrade", "pip", *VENV_PACKAGES], check=True)
    return str(py)


def pyinstaller():
    py = venv_python()
    step("PyInstaller")
    dist = BUILD / "dist"
    if (dist / NAME).exists():
        shutil.rmtree(dist / NAME)
    cmd = [py, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir", "--windowed",
           "--name", NAME, "--distpath", str(dist), "--workpath", str(BUILD / "work"), "--specpath", str(BUILD),
           "--paths", str(TOOLS), "--add-data", f"{RES}{';' if sys.platform == 'win32' else ':'}res",
           "--hidden-import", "tablero", "--hidden-import", "tablero_share", "--hidden-import", "raldamain_api",
           "--hidden-import", "git_sync", "--hidden-import", "PIL.Image", "--hidden-import", "PIL.WebPImagePlugin",
           "--exclude-module", "numpy", "--exclude-module", "matplotlib", "--exclude-module", "pandas",
           "--exclude-module", "scipy", "--exclude-module", "live_reload", "--exclude-module", "combat_simulator"]
    icon = SITE / "assets" / "images" / "tablero.ico"
    if icon.is_file():
        cmd += ["--icon", str(icon)]
    subprocess.run(cmd + [str(TOOLS / "tablero_app.py")], check=True)
    return dist / NAME


def package(folder: Path, version: str, notes: str):
    step("zip y manifiesto de actualización")
    rel = BUILD / "release"
    rel.mkdir(parents=True, exist_ok=True)
    zname = f"Tablero-Raldamain-{version}-windows.zip"
    zpath = rel / zname
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for f in sorted(folder.rglob("*")):
            if f.is_file():
                z.write(f, Path(NAME) / f.relative_to(folder))
    sha = hashlib.sha256(zpath.read_bytes()).hexdigest()
    manifest = {"version": version, "notes": notes, "date": time.strftime("%Y-%m-%d"),
                "url": f"https://github.com/{REPO}/releases/download/tablero-v{version}/{zname}",
                "sha256": sha, "size": zpath.stat().st_size}
    mpath = SITE / "tablero-app" / "latest.json"
    mpath.parent.mkdir(exist_ok=True)
    mpath.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"   {zpath}  ({zpath.stat().st_size / 1e6:.1f} MB)\n   {mpath}")
    print(f"\nPara publicarla:\n  1. sube {zname} a una release con la etiqueta tablero-v{version}:"
          f"\n     https://github.com/{REPO}/releases/new?tag=tablero-v{version}"
          f"\n  2. haz commit y despliega website_new/tablero-app/latest.json")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--res-only", action="store_true", help="solo res/ (probar la app desde aquí)")
    ap.add_argument("--no-client", action="store_true", help="usar el cliente ya compilado")
    ap.add_argument("--notes", default="", help="qué cambia (se muestra en las apps al ofrecer la actualización)")
    a = ap.parse_args()
    if not a.no_client:
        build_client()
    copy_res()
    snapshot()
    if a.res_only:
        print(f"\nListo: {RES}\nPruébala con:  python tools/tablero_app.py")
        return
    folder = pyinstaller()
    package(folder, app_version(), a.notes)


if __name__ == "__main__":
    main()
