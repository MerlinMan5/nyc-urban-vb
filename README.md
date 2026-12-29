# nyc-urban-vb

Watches NY Urban open-play volleyball for openings and sends a phone alert. It does **not** buy anything by default.

Watched sessions, in priority order:
1. **LaGuardia H.S.**: any session
2. **Beacon**: **Advanced Intermediate** only (plain "Advanced" is ignored)

Runs on GitHub Actions every 5 min, 24/7.

## Alerts

One push per run, and only when a court newly opens or its count goes up. One line per court:

```
LGA 11/20 Court 2: 1 open
LGA 12/04 Court 2: 4 open
Beacon 11/20 Court ?: 2 open
```

Open spots are `Max - Reserved` from the site's feed. More than 5 is reported as `6+`, so big sessions don't ping on every change.

Every status change is appended to `sightings.csv` (venue, session, court, status). That's the history of when spots open.

## Setup

1. Alerts go only to each person's own ntfy topic, set up from the prefs app (Vercel, in `web/`). There is no shared topic; add people from the admin page and send them their link.
2. Prefs are stored in this repo, not in a database: the prefs app commits one encrypted file per person (`users/<hash>.enc`, AES-256-GCM) to the orphan `prefs` branch, and the bot reads them from its own checkout. The branch is created on the first save. The bot writes `catalog.json` (venues/levels/dates for the prefs page) and alert counts (`stats` in `state.json`) to `main`.

   | Where | Name | Value |
   |---|---|---|
   | Repo secret | `PREFS_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`) |
   | Vercel env | `PREFS_KEY` | same value as the secret |
   | Vercel env | `GH_PREFS_TOKEN` | fine-grained PAT, this repo only, Contents: read & write |
   | Vercel env | `ADMIN_TOKEN` | admin page password |

   Health is recorded in `state.json`, never pushed: `prefs_fail` (runs in a row that couldn't read prefs) and `health` (daily end-to-end check of the prefs app via `/api/health`: GitHub read, GitHub write, key).

   Restore someone with their old link and ntfy topic: `/api/admin?k=ADMIN&action=create&name=NAME&token=OLD_TOKEN&topic=OLD_TOPIC`.

Sessions come from the public JSON feed behind https://www.nyurban.com/openplay/vb (`getOpenPlayGames/VB`), sorted into venues by gym name and weekday. If the feed can't be read, `state.json` gets a `scan_fail` entry with the start time and error (never pushed).

Optional Variables:

| Variable | Default | Meaning |
|---|---|---|
| `NYU_TARGETS` | `any` | `any`, `today`, or `11/20 12/04` |
| `NYU_MODE` | `alert` | `buy` = old single-ticket auto-buy  |

Buy mode also needs Secrets `NYU_FIRST`, `NYU_LAST`, `NYU_EMAIL`, `NYU_CARD_NUMBER`, `NYU_CARD_EXP` (MM/YY), `NYU_CARD_CVV`, `NYU_CARD_ZIP`, and optionally `NYU_USERNAME`/`NYU_PASSWORD`. It buys at most one ticket per date (tracked in `state.json`).

## Testing

- Offline: `./tests/run_mock.sh`. It runs against a local mock of the site: alerts, the Beacon level filter, no repeat alerts, and a buy-mode dry run.
- Live observe: Actions → watch → Run workflow, mode `alert`. The log prints every row it saw at each venue.
- **Live probe (dry run of checkout):** the plain probe works; the checkout half was written for the old site and will not work on the new cart. Run workflow with mode `probe` and `probe_venue` set to a venue that has open spots (default `Brandeis`). It clicks the tab, takes the first open session, fills the form with placeholder info (Test Probe / probe@example.com), clicks **Checkout**, fills a dummy card, finds the Pay button, and **stops without paying**. It logs the structure of every page (field names and types, never values), so any broken selector can be fixed straight from the log. Probe runs write nothing back to the repo.

## Notes

- Public repo: logs and `sightings.csv` are public. The bot never prints personal info.
- Local: `pip install -r requirements.txt && playwright install chromium && python bot.py --headed`
