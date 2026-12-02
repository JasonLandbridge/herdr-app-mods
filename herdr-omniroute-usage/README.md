# Herdr OmniRoute Usage

A Herdr desktop footer mod for OmniRoute. See remaining provider quota or reported wallet balances at a glance. Hover for account details or click to pin the scrollable popup.

Select the pop-out icon in the popup header to keep quota details open in a larger, movable Herdr window.

## Requirements

- Herdr desktop 0.1.18 (Linux is the tested platform).
- An OmniRoute instance with the provider inventory, provider-limits cache, and scoped CLI access token APIs. The API contract was checked against OmniRoute 3.8.54.

## Install

From a checkout of `herdr-app-mods` on Linux, run:

```sh
app_home="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"
mkdir -p "$app_home/mods"
ln -s "$PWD/herdr-omniroute-usage/mods/herdr-omniroute-usage" "$app_home/mods/herdr-omniroute-usage"
herdr-app check "$app_home/mods/herdr-omniroute-usage"
```

Add this block to the status row in your personal Herdr layout, beside `workspace-status`. Clone a shipped layout first if you do not have a personal layout. Keep the existing status and other footer blocks.

```json
{
  "id": "herdr-omniroute-usage",
  "type": "block",
  "size": { "weight": 3.2 },
  "min": 130,
  "content": { "mod": "herdr-omniroute-usage" }
}
```

Open **OmniRoute** in the footer, select the settings cog, and enter your instance URL and a **read-scoped** OmniRoute CLI access token under **Connection**. Select **Test connection** to verify and save. Remote instances require HTTPS; loopback HTTP is supported. Herdr stores the token unencrypted in its local shared settings. Use a dedicated, revocable token and keep that file out of backups or shares that others can read.

To uninstall, remove the block from your layout and remove only the installed mod symlink. Revoke its access token in OmniRoute if you no longer need it. Removing the link does not erase the saved connection settings.

## Reading the display

- **Display** controls footer and popup visibility independently. Account names stay out of the footer.
- **Date & Time** controls countdowns and timestamp formatting. A passed reset is not treated as replenished until OmniRoute reports new values.
- Click the reset arrow or countdown next to an account’s quota bar to ask OmniRoute for fresh quota for just that account. The header refresh forces refresh for all supported active accounts and requires a **write-scoped** CLI access token. A spinner marks the manual refresh in progress. Automatic polling only reads the cache and does not disable manual refresh.
- **Codex** supports 5-hour, weekly, and Mixed summaries. Automatic capacity mappings cover Plus and Pro Lite weekly; plans without a known weight still appear individually in the popup. See [OmniRoute #21218](https://github.com/cheaper-inference/OmniRoute/issues/21218) for the request for per-window capacity metadata.
- The Codex weekly weighted average (including the weekly part of Mixed) excludes accounts at 0% weekly quota. If every active account is confirmed exhausted, the weekly reading is 0%. Individual account bars still show exhausted accounts.
- Individual 5-hour and weekly bars in the popup show an even-spend target tick. If the remaining fill ends left of the tick, you’re spending faster than the target. For example, with four days until the weekly reset, the tick marks 57% remaining.
- The circular arrow marks the reset time. The hourglass marks the estimated time left and turns orange if quota is expected to run out first. Hover over either icon for details.
- The runout countdown appears next to the reset time when recent OmniRoute readings show spending in the current reset cycle. The history spans at least one hour for 5-hour quota or one day for weekly quota when readings are available, and can cover two OmniRoute refresh intervals if the cache updates more slowly, capped at the quota window. History is kept in memory only. If there isn't enough fresh data to estimate, the popup says so rather than guessing.
- The 5-hour and weekly totals above the account rows show the earliest reset among the accounts included in the total. The runout estimate combines their remaining quota and recent spending using the same weights as the bar. It assumes usage can move between those accounts and does not project past the next reset.
- A Codex account with exhausted weekly quota shows its 5-hour quota as unusable, with the original provider percentage beside it. When a reset is due, the summary retains the reset time and waits for a new provider reading before forecasting again.
- Reported wallet amounts are summed by currency; two keys sharing a wallet can count it twice.
- **Allow Codex redemption** is off by default. It requires a write-scoped token and explicit confirmation for each redemption.

## Verify

From the monorepo root:

```sh
bun test herdr-omniroute-usage/mods/herdr-omniroute-usage/test
herdr-app check herdr-omniroute-usage/mods/herdr-omniroute-usage
```

Based on [herdr-usage-limits](https://github.com/nozikov/herdr-usage-limits). See [LICENSE](LICENSE) and [third-party notices](THIRD-PARTY-NOTICES.md).
