"""Spanish → English copy of the website's JSON data (data/ → data_en/).

Run by .github/workflows/translate.yml after every push that changes data/ or translation/,
and by hand when you like:

    python translation/translate.py              translate what changed, write data_en/
    python translation/translate.py --dry-run    only report what would be sent to the translator
    python translation/translate.py --offline    no API calls: write data_en/ with what is already known

What gets translated is set in translation/config.json, the terminology in translation/glossary.json,
and fixed translations of whole texts in translation/overrides.json.

Each text goes through, in order:
  1. overrides.json             a fixed English for that exact Spanish text
  2. the glossary               a whole value that is a term or label ("Marcial", "Cortante/Perforante")
  3. the translation memory     translation/memory.json, from earlier runs
  4. Claude                     only what is new or changed, in batches, told to follow the glossary;
                                each answer is checked against the glossary terms and retried once if a term is missing
A memory entry is tied to the text and to the glossary entries that appear in it, so editing a glossary
entry re-translates only the texts that use it (editing "style" re-translates everything).

Needs ANTHROPIC_API_KEY for step 4 (`pip install anthropic`). Without it the run is --offline:
whatever is not known yet stays in Spanish in data_en/ until a run with the key.
"""
from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent                       # website_new/
PROMPT_VERSION = "1"                     # bump to re-translate everything after changing the prompt below

ID_LIKE = re.compile(r"[a-z0-9]+([_\-][a-z0-9]+)*")   # magia_fuego, action, str: data, not text
HAS_WORD = re.compile(r"[^\W\d_]{2,}")


def read_json(p: Path, default=None):
    if not p.exists():
        return default
    return json.loads(p.read_text(encoding="utf-8"))


def fold(s: str) -> str:
    """lower case without accents, for whole-value lookups"""
    return "".join(c for c in unicodedata.normalize("NFD", s.lower()) if unicodedata.category(c) != "Mn").strip()


def flatten(section) -> dict[str, str]:
    """{"group": {es: en}} or {es: en} → {es: en}"""
    out = {}
    for k, v in (section or {}).items():
        if k.startswith("_"):
            continue
        if isinstance(v, dict):
            out.update(flatten(v))
        else:
            out[k] = v
    return out


def match_case(es: str, en: str) -> str:
    if es.isupper() and any(c.isalpha() for c in es):
        return en.upper()
    if es[:1].islower() and en[:1].isupper() and not en.isupper():
        return en[0].lower() + en[1:]
    return en


class Glossary:
    def __init__(self, data: dict):
        self.terms = flatten(data.get("terms"))
        self.labels = flatten(data.get("labels"))
        self.abbr = {k: v for k, v in (data.get("abbreviations") or {}).items() if not k.startswith("_")}
        self.keep = [k for k in data.get("keep") or [] if k]
        self.style = [s for s in data.get("style") or [] if s]
        self.whole = {}
        for d in (self.labels, self.terms):          # terms win over labels
            for es, en in d.items():
                self.whole[fold(es)] = en
        for k in self.keep:
            self.whole.setdefault(fold(k), k)
        # terms inside running text: case-insensitive, accents exact, whole words, longest first
        self.term_rx = [(es, en, re.compile(r"(?<!\w)" + re.escape(es) + r"(?!\w)", re.I))
                        for es, en in sorted(self.terms.items(), key=lambda t: -len(t[0]))]
        self.abbr_rx = re.compile(r"(?<!\w)(" + "|".join(map(re.escape, sorted(self.abbr, key=len, reverse=True))) + r")(?!\w)") if self.abbr else None
        self.style_hash = hashlib.sha1(json.dumps([self.style, PROMPT_VERSION]).encode()).hexdigest()[:8]

    def lookup(self, s: str):
        """a whole value the glossary knows, or a list of them: 'Cortante/Perforante', 'Ácido, Eléctrico'"""
        t = s.strip()
        one = lambda p: self.abbr[p] if p in self.abbr else match_case(p, self.whole[fold(p)])
        known = lambda p: p in self.abbr or fold(p) in self.whole
        if known(t):
            return one(t)
        parts = re.split(r"(\s*/\s*|\s*,\s*)", t)
        if len(parts) > 1 and all(known(p) for p in parts[::2]):
            return "".join(one(p) if i % 2 == 0 else p for i, p in enumerate(parts))
        return None

    def relevant(self, s: str) -> list[tuple[str, str]]:
        """the terms that appear in a text (longer ones hide the words inside them)"""
        found, taken = [], []
        for es, en, rx in self.term_rx:
            for m in rx.finditer(s):
                if any(a <= m.start() < b for a, b in taken):
                    continue
                taken.append((m.start(), m.end()))
                if (es, en) not in found:
                    found.append((es, en))
        return found

    def fix_abbr(self, src: str, en: str) -> str:
        if not self.abbr_rx or not self.abbr_rx.search(src):
            return en
        return self.abbr_rx.sub(lambda m: self.abbr[m.group(1)], en)

    def key(self, s: str) -> str:
        rel = self.relevant(s)
        abbr = sorted({a + "=" + self.abbr[a] for a in (self.abbr_rx.findall(s) if self.abbr_rx else [])})
        keep = sorted(k for k in self.keep if k in s)
        sig = json.dumps([s, rel, abbr, keep, self.style_hash], ensure_ascii=False)
        return hashlib.sha1(sig.encode("utf-8")).hexdigest()[:20]

    def missing(self, src: str, en: str) -> list[str]:
        """glossary English terms the translation should contain but doesn't"""
        low = en.lower()
        return [t_en for _, t_en in self.relevant(src) if t_en.lower() not in low]

    def system_prompt(self) -> str:
        lines = ["You translate the data of a Spanish tabletop role-playing game into English.", "", "Rules:"]
        lines += [f"- {s}" for s in self.style]
        lines += ["", "Glossary: these game terms must always be translated exactly like this, whole or inside a sentence:"]
        lines += [f"{es} = {en}" for es, en in self.terms.items()]
        lines += ["", "Labels: use these when the text is exactly this word or a list of them (tags, types, sizes); inside a sentence translate naturally:"]
        lines += [f"{es} = {en}" for es, en in self.labels.items()]
        lines += ["", "Upper-case abbreviations, replaced exactly:"]
        lines += [f"{es} = {en}" for es, en in self.abbr.items()]
        lines += ["", "Keep exactly as written: " + ", ".join(self.keep)]
        lines += ["", "You receive a JSON list of items {i, es, field, file}; 'field' and 'file' are context only. "
                  "Return one translation per item with the same i. Items with 'must_use' must contain those English terms."]
        return "\n".join(lines)


# ── Collecting the texts ──────────────────────────────────────────────────────

def file_rule(cfg: dict, rel: str) -> set[str]:
    for pattern, rule in (cfg.get("files") or {}).items():
        if fnmatch.fnmatch(rel, pattern) and "text" in rule:
            return set(rule["text"])
    return set(cfg["text"])


def source_files(cfg: dict) -> list[str]:
    seen = set()
    for pattern in cfg["include"]:
        for p in sorted(ROOT.glob(pattern)):
            rel = p.relative_to(ROOT).as_posix()
            if p.is_file() and not any(fnmatch.fnmatch(rel, x) for x in cfg.get("exclude", [])):
                seen.add(rel)
    return sorted(seen)


def is_text(s: str) -> bool:
    t = s.strip()
    return bool(t) and bool(HAS_WORD.search(t)) and not ID_LIKE.fullmatch(t)


def walk(node, keys: set[str], visit, key=None, path=""):
    """calls visit(text, field, path) for every translatable string; returns the node with visit's results"""
    if isinstance(node, dict):
        return {k: walk(v, keys, visit, k, f"{path}.{k}" if path else k) for k, v in node.items()}
    if isinstance(node, list):
        return [walk(v, keys, visit, key, f"{path}[{i}]") for i, v in enumerate(node)]
    if isinstance(node, str) and key in keys and is_text(node):
        return visit(node, key, path)
    return node


# ── Claude ────────────────────────────────────────────────────────────────────

SCHEMA = {
    "type": "object",
    "properties": {"translations": {"type": "array", "items": {
        "type": "object",
        "properties": {"i": {"type": "integer"}, "en": {"type": "string"}},
        "required": ["i", "en"], "additionalProperties": False}}},
    "required": ["translations"], "additionalProperties": False,
}


class Translator:
    def __init__(self, cfg: dict, gl: Glossary, log):
        import anthropic                      # only needed when something is sent
        self.anthropic = anthropic
        self.client = anthropic.Anthropic(max_retries=6)
        self.cfg, self.gl, self.log = cfg, gl, log
        self.system = [{"type": "text", "text": gl.system_prompt(), "cache_control": {"type": "ephemeral"}}]
        self.usage = {"calls": 0, "input": 0, "cached": 0, "output": 0}
        self.fatal = None

    def call(self, items: list[dict]) -> dict[int, str]:
        if self.fatal:
            return {}
        a = self.anthropic
        try:
            r = self.client.beta.messages.create(
                model=self.cfg["model"], max_tokens=16000,
                betas=["server-side-fallback-2026-07-01"], fallbacks="default",
                system=self.system,
                messages=[{"role": "user", "content": json.dumps(items, ensure_ascii=False)}],
                output_config={"effort": self.cfg.get("effort", "low"), "format": {"type": "json_schema", "schema": SCHEMA}},
            )
        except (a.AuthenticationError, a.PermissionDeniedError, a.NotFoundError) as e:
            self.fatal = f"{type(e).__name__}: {e}"
            return {}
        except a.BadRequestError as e:
            self.log("error", f"request rejected ({e.message}); {len(items)} texts left for the next run")
            return {}
        except a.RateLimitError:
            self.log("error", f"rate limited after retries; {len(items)} texts left for the next run")
            return {}
        except a.APIStatusError as e:
            self.log("error", f"API error {e.status_code}; {len(items)} texts left for the next run")
            return {}
        except a.APIConnectionError:
            self.log("error", f"network error; {len(items)} texts left for the next run")
            return {}
        self.usage["calls"] += 1
        u = r.usage
        self.usage["input"] += (u.input_tokens or 0) + (getattr(u, "cache_creation_input_tokens", 0) or 0)
        self.usage["cached"] += getattr(u, "cache_read_input_tokens", 0) or 0
        self.usage["output"] += u.output_tokens or 0
        if r.stop_reason == "refusal":
            self.log("warn", "the translator declined a batch: " + ", ".join(it["file"] for it in items[:5]))
            return {}
        if r.stop_reason == "max_tokens" and len(items) > 1:
            half = len(items) // 2
            return {**self.call(items[:half]), **self.call(items[half:])}
        text = "".join(b.text for b in r.content if b.type == "text")
        try:
            got = json.loads(text)["translations"]
        except (ValueError, KeyError, TypeError):
            self.log("error", f"unreadable answer for {len(items)} texts; left for the next run")
            return {}
        return {int(t["i"]): t["en"] for t in got if isinstance(t, dict) and isinstance(t.get("en"), str)}

    def batches(self, items: list[dict]):
        cur, size = [], 0
        for it in items:
            n = len(it["es"])
            if cur and (size + n > self.cfg.get("batch_chars", 6000) or len(cur) >= self.cfg.get("batch_items", 40)):
                yield cur
                cur, size = [], 0
            cur.append(it)
            size += n
        if cur:
            yield cur

    def run(self, items: list[dict]) -> dict[int, str]:
        out = {}
        with ThreadPoolExecutor(max_workers=self.cfg.get("parallel", 4)) as pool:
            for res in pool.map(self.call, list(self.batches(items))):
                out.update(res)
        return out


# ── Main ──────────────────────────────────────────────────────────────────────

def main() -> int:
    ap = argparse.ArgumentParser(description="Translate data/ JSON into data_en/")
    ap.add_argument("--dry-run", action="store_true", help="report only, write nothing, call nothing")
    ap.add_argument("--offline", action="store_true", help="no API calls")
    ap.add_argument("--limit", type=int, default=0, help="send at most N new texts (for testing)")
    args = ap.parse_args()

    cfg = read_json(HERE / "config.json")
    gl = Glossary(read_json(HERE / "glossary.json"))
    overrides = {k: v for k, v in (read_json(HERE / "overrides.json", {}) or {}).items() if not k.startswith("_")}
    mem_path = HERE / "memory.json"
    memory = (read_json(mem_path, {}) or {}).get("entries", {})
    out_dir = ROOT / cfg["output"]
    src_prefix = cfg["source"].rstrip("/") + "/"

    notes = {"error": [], "warn": []}
    log = lambda level, msg: (notes[level].append(msg), print(f"[{level}] {msg}", file=sys.stderr))
    offline = args.offline or args.dry_run or not os.environ.get("ANTHROPIC_API_KEY")
    if not os.environ.get("ANTHROPIC_API_KEY") and not (args.offline or args.dry_run):
        log("warn", "ANTHROPIC_API_KEY is not set: nothing new is translated this run (texts not translated yet stay in Spanish)")

    files = source_files(cfg)
    docs = {rel: (ROOT / rel).read_text(encoding="utf-8") for rel in files}
    used, pending = set(), {}               # memory key → {es, field, file}
    stats = {"texts": 0, "override": 0, "glossary": 0, "memory": 0, "new": 0}

    def resolve(s, field, path, rel, final=False):
        stats["texts"] += 0 if final else 1
        if s in overrides:
            stats["override"] += 0 if final else 1
            return overrides[s]
        g = gl.lookup(s)
        if g is not None:
            stats["glossary"] += 0 if final else 1
            return g
        k = gl.key(s)
        used.add(k)
        if k in memory:
            stats["memory"] += 0 if final else 1
            return memory[k]["en"]
        if not final and k not in pending:
            pending[k] = {"es": s, "field": field, "file": rel[len(src_prefix):] if rel.startswith(src_prefix) else rel}
        return s                             # stays Spanish until translated

    parsed = {}
    for rel in files:
        try:
            parsed[rel] = json.loads(docs[rel])
        except ValueError as e:
            log("error", f"{rel} is not valid JSON ({e}); skipped")
            continue
        walk(parsed[rel], file_rule(cfg, rel), lambda s, f, p, rel=rel: resolve(s, f, p, rel))
    stats["new"] = len(pending)

    todo = list(pending.items())
    if args.limit:
        todo = todo[:args.limit]
    chars = sum(len(v["es"]) for _, v in todo)
    print(f"{len(files)} files, {stats['texts']} texts: {stats['override']} fixed, {stats['glossary']} from the glossary, "
          f"{stats['memory']} already translated, {len(pending)} new ({chars} characters to send)")

    usage = None
    if todo and not offline:
        tr = Translator(cfg, gl, log)
        items = [{"i": i, "es": v["es"], "field": v["field"], "file": v["file"]} for i, (_, v) in enumerate(todo)]
        got = tr.run(items)
        # glossary check: retry once with the missing terms named; keep the better answer
        retry = []
        for i, (k, v) in enumerate(todo):
            if i in got:
                got[i] = gl.fix_abbr(v["es"], got[i])
                miss = gl.missing(v["es"], got[i])
                if miss:
                    retry.append({**items[i], "must_use": miss})
        if retry and not tr.fatal:
            again = tr.run(retry)
            for it in retry:
                i = it["i"]
                if i in again:
                    en = gl.fix_abbr(todo[i][1]["es"], again[i])
                    if len(gl.missing(todo[i][1]["es"], en)) < len(it["must_use"]):
                        got[i] = en
        for i, (k, v) in enumerate(todo):
            if i in got and got[i].strip():
                e = {"es": v["es"], "en": got[i]}
                miss = gl.missing(v["es"], got[i])
                if miss:
                    e["check"] = "missing glossary terms: " + ", ".join(miss)
                    log("warn", f"{v['file']}: «{v['es'][:60]}» lacks {', '.join(miss)} (kept, marked in memory.json)")
                memory[k] = e
        if tr.fatal:
            log("error", f"stopped: {tr.fatal}")
        usage = tr.usage
        print(f"translated {sum(1 for i in range(len(todo)) if i in got)}/{len(todo)} in {usage['calls']} calls "
              f"(input {usage['input']} + {usage['cached']} cached, output {usage['output']} tokens)")

    if args.dry_run:
        short = sorted({v["es"] for v in pending.values() if len(v["es"].split()) <= 3})
        print(f"\nshort texts that would go to the translator ({len(short)}), candidates for glossary.json:")
        print("  " + " | ".join(short[:200]))
        return 0

    # write data_en/
    written, kept_paths = 0, set()
    for rel, data in parsed.items():
        en = walk(data, file_rule(cfg, rel), lambda s, f, p, rel=rel: resolve(s, f, p, rel, final=True))
        target = out_dir / (rel[len(src_prefix):] if rel.startswith(src_prefix) else rel)
        kept_paths.add(target.resolve())
        indent = None if "\n" not in docs[rel].strip() else 2
        text = json.dumps(en, ensure_ascii=False, indent=indent) + "\n"
        if not target.exists() or target.read_text(encoding="utf-8") != text:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
            written += 1
    gloss = out_dir / "_glossary.json"
    kept_paths.add(gloss.resolve())
    flat = {"_doc": "Spanish → English for values kept in Spanish in data_en/ because the site's code reads them "
                    "(tags, types, categories...). Generated from translation/glossary.json.",
            "terms": gl.terms, "labels": gl.labels, "abbreviations": gl.abbr}
    gtext = json.dumps(flat, ensure_ascii=False, indent=1) + "\n"
    if not gloss.exists() or gloss.read_text(encoding="utf-8") != gtext:
        gloss.parent.mkdir(parents=True, exist_ok=True)
        gloss.write_text(gtext, encoding="utf-8")
        written += 1
    removed = 0
    for p in out_dir.rglob("*.json") if out_dir.exists() else []:
        if p.resolve() not in kept_paths:
            p.unlink()
            removed += 1

    # the memory keeps only what the data still uses (plus what was just translated)
    memory = {k: v for k, v in memory.items() if k in used}
    mem_path.write_text(json.dumps({"_doc": "Translation memory written by translate.py. Do not edit by hand: "
                                            "put corrections in overrides.json.", "entries": dict(sorted(memory.items()))},
                                   ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    left = sum(1 for k in pending if k not in memory)
    print(f"data_en/: {written} files updated, {removed} removed; {left} texts still in Spanish")

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(f"## English data\n\n- {len(files)} files, {stats['texts']} texts; {len(pending)} new\n"
                    f"- data_en/: {written} files updated, {removed} removed\n- still in Spanish: {left}\n")
            if usage:
                f.write(f"- {usage['calls']} API calls; tokens: input {usage['input']}, cached {usage['cached']}, output {usage['output']}\n")
            for level in ("error", "warn"):
                for m in notes[level][:100]:
                    f.write(f"- **{level}**: {m}\n")
    return 1 if notes["error"] and any(m.startswith("stopped") for m in notes["error"]) else 0


if __name__ == "__main__":
    sys.exit(main())
