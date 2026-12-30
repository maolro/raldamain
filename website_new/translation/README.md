# English data

`data_en/` is an English copy of the JSON in `data/`, with the same files, paths and structure. The English site reads it in place of `data/`. It is generated; don't edit it by hand.

## How it runs

The GitHub Action `.github/workflows/translate.yml` runs `translate.py` after every push to `website_new` or `master` that changes `data/**.json` or the settings here. It then commits `data_en/` and `memory.json` as **github-actions[bot]**.

Only new or changed texts are sent to the translator (Claude). Everything else comes from `memory.json`.

The repository needs the secret `ANTHROPIC_API_KEY` (Settings → Secrets and variables → Actions). Without it, the run still writes `data_en/`, but new texts stay in Spanish.

To run it by hand from `website_new/`:

```
python translation/translate.py --dry-run   # what would be sent, and short texts worth adding to the glossary
python translation/translate.py --offline   # rebuild data_en/ without calling the API
python translation/translate.py             # needs ANTHROPIC_API_KEY and `pip install anthropic`
```

## What you edit

| File | What it's for |
|---|---|
| `glossary.json` | **The dictionary.** |
| `overrides.json` | Fixes one translation you don't like. Copy the exact Spanish text and write the English you want. |
| `config.json` | Which files and which keys are translated, and the model. |

`glossary.json` has these sections:

- **`terms`**: game terminology (Rangos → Ranks, Impactos → Hits, the stats, rank names). These are always translated this way, both as a whole value and inside sentences. The script checks every translation for them and retries once if one is missing.
- **`labels`**: words that are only fixed when they are the whole value, such as a size, a damage type or a tag (Grande → Large, Cortante → Slashing). They are free inside sentences, because they also have everyday meanings.
- **`abbreviations`**: replaced exactly (FUE → STR).
- **`keep`**: never translated.
- **`style`**: instructions for the translator.

Changing a term re-translates only the texts that contain it. Changing `style` re-translates everything.

## Left in Spanish on purpose

The site's code compares some values directly, such as `tags`, `type`, `category`, `rarity` and threshold `categories` (filters, CSS classes, rules logic). These values stay in Spanish in `data_en/`. The English site shows them through `data_en/_glossary.json`, a flat Spanish → English map generated from the glossary.

To have one of these translated in the files, first make the code that reads it accept English. Then move the key from `kept_for_code` to `text` in `config.json`.
