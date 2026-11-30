# AoC personal timer

A userscript that times your [Advent of Code](https://adventofcode.com) solves from when **you** first open each puzzle, instead of from midnight EST. Everyone's times show up at the top of our private leaderboard page.

## Install (2 minutes)

1. Install **Tampermonkey** from the [Chrome Web Store](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) and click *Add to Chrome*.
2. Copy this into the address bar, press Enter, and turn on **Allow User Scripts**:

   ```
   chrome://extensions/?id=dhdgffkkebhmkfjojejmpbldmpobfkfo
   ```

3. Open the install link and click **Install**:
   **<https://raw.githubusercontent.com/machalvan/aoc-personal-timer/main/aoc-timer.user.js>**
4. Go to [adventofcode.com](https://adventofcode.com) and log in. A green **[timer on]** appears in the header. Done.

On Firefox, install [Tampermonkey for Firefox](https://addons.mozilla.org/firefox/addon/tampermonkey/) and skip step 2.

## Every day

- Open the puzzle in the browser that has the script, **before** looking at it anywhere else (phone, another browser, or a tool that downloads your input). Your timer starts the first time you open it.
- Submit answers on the website as usual.
- See everyone's times at the top of our private leaderboard page.

Days that unlocked before you installed the script count from midnight EST, and are marked with †.

## Badge

| Badge | Meaning |
| --- | --- |
| `[timer on]` | Everything works. |
| `[timer: log in]` | Log in to Advent of Code. |
| `[timer: who are you?]` | Your AoC member ID wasn't found. Open the Settings page once, then reload. |
| `[timer: retrying]` | The database couldn't be reached. Your times are saved and sent on the next page load. |
| `[timer: error]` | Something went wrong. Hover over the badge for details. |

## Updates

Tampermonkey checks for a new version about once a day. To update right away: click the Tampermonkey icon, then *Utilities* → *Check for userscript updates*.

## How it works

- Opening `/YYYY/day/N` records your first open in a Supabase database. The database sets the time with its own clock, and the first open can never be changed.
- A "That's the right answer!" page records the solve immediately.
- The leaderboard page combines those times with the official star timestamps from the private leaderboard JSON (fetched at most every 15 minutes, as AoC asks). Official timestamps win when they exist.
- If there's no recorded first open, or it was after the first star, the start is midnight EST.

It's trust-based: nothing stops someone from looking at a puzzle elsewhere first.

## Maintainer setup

1. Create a free project at [supabase.com](https://supabase.com).
2. In the dashboard, open *SQL Editor*, paste [`supabase/schema.sql`](supabase/schema.sql) and run it.
3. In `aoc-timer.user.js`, fill in `CONFIG`:
   - `supabaseUrl`: *Project Settings* → *Data API* → Project URL.
   - `supabaseKey`: *Project Settings* → *API Keys* → the publishable key (or the legacy `anon` key).
   - `leaderboardId`: the number at the end of the private leaderboard URL.
4. Bump `@version` whenever you change the script, then push to `main`. Tampermonkey only updates when the version increases.

The publishable key is meant to be public. The database only allows reading times and recording opens and solves through the two functions in the schema.
