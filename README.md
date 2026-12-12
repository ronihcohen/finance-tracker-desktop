# Finance Tracker (desktop)

A personal finance app for Israeli banks and credit cards that runs on your own computer: income,
expenses, budgets, savings goals, debt payoff, net worth and a retirement planner. It pulls your
transactions with [israeli-bank-scrapers](https://github.com/eshaham/israeli-bank-scrapers).

**Everything stays on your computer.** There's no account, no server and no cloud. Your data is one
SQLite file, and your bank logins are encrypted with a key kept in your system's keychain.

## Install

Download the file for your computer from the **[latest release](../../releases/latest)**:

| Computer | File | First launch |
|---|---|---|
| **Windows** | `Finance-Tracker-…-win-x64.exe` | Windows may say *“Windows protected your PC”*: click **More info → Run anyway**. |
| **Mac (Apple chip, M1 and newer)** | `Finance-Tracker-…-mac-arm64.dmg` | See below. |
| **Mac (Intel)** | `Finance-Tracker-…-mac-x64.dmg` | See below. |
| **Linux** | `Finance-Tracker-…-linux-x86_64.AppImage` | `chmod +x` it, then run it. |

**Mac:** open the `.dmg` and drag *Finance Tracker* to *Applications*. The app isn't signed with a
paid Apple certificate, so macOS blocks it the first time. Open **Terminal** and run this once:

```sh
xattr -cr "/Applications/Finance Tracker.app"
```

Then open it as usual. (Or try to open it, then go to *System Settings → Privacy & Security* and click **Open Anyway**.)

## First steps

1. Open **Accounts**, then **Add connection**, and pick your bank or credit card.
2. Enter its login on the card that appears, then **Save & sync**. Some banks text you a code; the app asks for it.
3. The first sync goes back about a year and takes a minute or two per bank.

After that it syncs by itself at 06:23 and 18:23 while the app is open, and when you open it
if the last sync is more than 11 hours old. Banks that text a code every time sync only when you tap **Sync**.

Syncing needs Google Chrome or Microsoft Edge (every Windows PC has Edge). If neither is installed,
the app downloads a copy of Chrome the first time (about 150 MB).

Supported: Hapoalim, Leumi, Mizrahi, Discount, Mercantile, Otsar Hahayal, Beinleumi (FIBI), Massad,
Yahav, Max, Visa Cal, Isracard, Amex, Beyahad Bishvilha, Behatsdaa, Pagi, plus Meitav, Phoenix and IBKR.

## Where your data is

| | Folder |
|---|---|
| Windows | `%APPDATA%\Finance Tracker` |
| macOS | `~/Library/Application Support/Finance Tracker` |
| Linux | `~/.config/Finance Tracker` |

`data/finance.db` holds your transactions; back it up if you care about the history.
`data/vault.json` holds the encrypted bank logins. Its key is in your system keychain (`device-key.bin`),
so copying the folder to another computer brings the data but not the logins: you re-enter them there.

## Pages

| Page | What it does |
|---|---|
| **Overview** | Month income / expenses / left over / savings rate, 12-month cash flow, net worth trend, spending by category, budgets, goals, debt, recurring charges |
| **Transactions** | Search and filter; change a category and turn it into a rule in one click; notes; cash expenses; CSV export |
| **Budgets** | Monthly limit per category, 3-month averages, over or ahead-of-pace flags |
| **Savings** | Goals with target dates and the monthly amount needed |
| **Debt** | Loans, mortgage, overdraft: payoff time and interest left; avalanche vs snowball planner |
| **Retire** | How much you can spend, and the chance the money lasts |
| **Accounts** | Connections and sync, manual accounts (pension, keren hishtalmut, pikadon…), categories, rules |

How the numbers are counted: the monthly credit card bill in your bank account is a *transfer*, so
the card's individual purchases are what count as spending (no double counting). Installments count
in the month each payment is charged. About 300 built-in rules categorize common Israeli merchants;
your own rules win, and a category you set by hand is never overridden.

## Troubleshooting

- **`INVALID_PASSWORD` / `CHANGE_PASSWORD`**: log in on the bank's website once; banks sometimes force a password change.
- **A transaction in the wrong category**: change it in Transactions and accept the "always file this as…" prompt.

## For developers

```sh
npm ci                  # .npmrc: exact versions, no install scripts
npm run electron:install
npm run app             # run the desktop app from source
npm run dev             # live reload on made-up data: http://localhost:8196
npm test
npm run dist            # build an installer for this computer into dist/
```

Pushing a tag `v*` builds installers for Windows, macOS and Linux and attaches them to a draft
GitHub release (`.github/workflows/release.yml`).

The app is an Express server (`src/`) with a vanilla JS UI (`public/`). The desktop shell
(`electron/main.mjs`) starts that server inside Electron on a random local port. Only the app's own
window gets in, using a random per-launch session cookie. It can also run as a plain server:
`cp .env.example .env`, then `npm start`.
