# DEGIRO Portfolio

Fork of [RobbeVanHemelryck/degiro-portfolio-history](https://github.com/RobbeVanHemelryck/degiro-portfolio-history).

Portfolio tracker for DEGIRO history: live value, performance per position, and mailbox import of confirmation emails.

Screenshots below use **sample data** (fictional holdings, amounts unrelated to any real portfolio).

## Desktop

![Portfolio](docs/screenshots/desktop-portfolio.png)

![Position](docs/screenshots/desktop-position.png)

![History](docs/screenshots/desktop-history.png)

![Other brokers](docs/screenshots/desktop-brokers.png)

## Mobile

<p><img src="docs/screenshots/mobile-portfolio.png" alt="Mobile portfolio" width="360"></p>

<p><img src="docs/screenshots/mobile-position.png" alt="Mobile position" width="360"></p>

<p><img src="docs/screenshots/mobile-history.png" alt="Mobile history" width="360"></p>

<p><img src="docs/screenshots/mobile-brokers.png" alt="Mobile other brokers" width="360"></p>

## Mailbox import

Scan DEGIRO **transactiebevestiging** emails over IMAP. New fills are previewed first; you choose what to add. Existing history is not replaced. Duplicates stay visible but cannot be selected.

![Mailbox scan](docs/screenshots/desktop-mailbox-scan.png)

<p><img src="docs/screenshots/mobile-mailbox-scan.png" alt="Mobile mailbox scan" width="360"></p>

## Monthly buy

The **Buy** page has your next buy ready: which fund, how many whole shares, on which day, and what it brings. Your usual amount and day are read from your buys; type another amount and the order follows. Beside it runs the count of months in a row. **Where it takes you** counts on your slowest year so far, large buys included, and sets a what-if next to it: pick another of your years or pull the dot at the end of the line, and see when you reach each goal.

Set the mix you work toward once: funds you keep buying, and funds on **Hold** that are never bought or sold. Each buy is split over the funds furthest from their target, without selling. Targets are percentages of the funds you buy, or of everything you own.

## Price and day charts

When you bought or sold in a period, the positions and the position sheet show what the price of a fund did next to what your money in it did; the year overview always does. The **Price** chart of a position marks every order, as big as its amount.

**1D** shows how the day went, every five minutes, for everything together and per position: green above the previous close, red under it. Those prices are asked from Yahoo when you look and never stored; they go back about two months. An older day shows the week around it.

## What moved it

**Why?** beside today's change takes the day apart: how much the shares did and how much the dollar and other currencies, over everything and per fund. A position has the same for itself. It is measured over the fund's own hours, from its close the day before to its last price. How a fund is divided over currencies is written down per index in `src/exposure.js`, so that part is an estimate.

With `ANTHROPIC_API_KEY` set, Claude Opus explains those figures in a few sentences, with the news for the cause. With accounts on, that is off for every account until you switch it on (`accountsCli.js ai <id> on`); Settings shows which it is, under Claude analysis. It gets moves in percent, what kind of funds they are (not their names), the largest shares inside them, how the markets went and headlines; no amounts. An explanation is kept for an hour, or until the day turns, and there are at most 40 a day per account, at roughly 2 cents each.

## Capital gains tax

The **Tax** page has two sides. **Actual** shows what you owe this year, how far you are from the exemption, and which sales the result came from. **What if** shows every position as blocks, one per purchase: pull the handle over them to sell that many shares, oldest first, and compare the tax with today's. Nothing on it places an order.

## Year overview

From History or Tax: one calendar year in two sides. **The year** shows its result month by month and fund by fund. **Tax return** says what to do for the return, with every sale in FIFO pieces and the lots still open behind it. Both lists export as CSV, and a print has everything.

## Notifications

Phones get web push from the server; turn it on per device in Settings. There is nothing to configure beyond that. Messages go out for a big market day, the week's result, your usual buy day, a monthly buy still missing five days later, and new DEGIRO fills in the mailbox. Only percentages reach the lock screen. Push needs HTTPS: set `DEGIRO_PORTFOLIO_PUBLIC_URL` so a plain-HTTP visit can point to the secure address.

## Run locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The SQLite database is stored in `./data`.

```bash
npm test
```

Tests cover mailbox import and the money logic of the app: returns without deposits, money added per period, position changes and capital gains tax; the monthly buy and notifications; and accounts: claim links, VPN-only accounts, and each login reaching only its own database.

The browser app has no build step. Its script is written as ordered parts in `src/static/js/` (`01-core.js` … `18-day.js`); the server joins them into `/static/app.js`, and the tests load the same parts.

## Accounts

Set `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` and the app asks for a login (Google or Apple, through [Clerk](https://clerk.com)). Each account has its own database in the data folder (`accounts/<id>.db`), and the registry is `accounts.db`. Without the keys the app serves its single database, as before.

The app is invite-only: a portfolio exists only when it is made on the server, and someone takes it over by opening its link while signed in. Anyone can sign in at Clerk, but a login without a portfolio sees nothing, and such logins are removed after a day.

```bash
docker exec degiro-portfolio node src/accountsCli.js invite <id> --name "Name"        # new portfolio + its invite link
docker exec degiro-portfolio node src/accountsCli.js add <id> --name "Name"           # a new, empty portfolio
docker exec degiro-portfolio node src/accountsCli.js add <id> --db degiro_portfolio.db # adopt an existing database
docker exec degiro-portfolio node src/accountsCli.js link <id>                        # claim link, valid 14 days, single use
docker exec degiro-portfolio node src/accountsCli.js share <id> [--view]              # give another login access to a portfolio
docker exec degiro-portfolio node src/accountsCli.js vpn <id> on                      # only over the VPN
docker exec degiro-portfolio node src/accountsCli.js ai <id> on                       # AI summary of the day's news
docker exec degiro-portfolio node src/accountsCli.js list
docker exec degiro-portfolio node src/accountsCli.js prune --dry-run                  # logins without a portfolio
```

The owner of a portfolio can also share it from Settings → Account: a link for one more login, with full access or view only (view only reads everything and changes nothing). Shared access can be taken away there too.

A VPN-only account answers only to requests the reverse proxy marks with `X-Portfolio-Entry: tailnet` (the header and value are set with `DEGIRO_PORTFOLIO_VPN_HEADER` and `DEGIRO_PORTFOLIO_VPN_HEADER_VALUE`). The proxy must set it itself on its VPN listener and overwrite it everywhere else, and the container must not be reachable any other way.

## Docker

Build the image from this repository:

```bash
docker build -t degiro-portfolio .
```

Then run it:

```yaml
degiro-portfolio:
  image: degiro-portfolio
  ports:
    - 8000:8000
  volumes:
    - <database-folder>:/config
```

The app listens on port `8000` inside the container. Persist the SQLite database by mounting a folder at `/config`.

## Import data

1. In DEGIRO: Reports → Transactions → export Excel → **Upload transactions**
2. In DEGIRO: Reports → Account statement → export Excel → **Upload account statement**
3. Optional: connect a mailbox in Settings and **Scan mail** to add confirmation fills without wiping history

## Saxo

Connect a Saxo account in Settings → Saxo: sign in at Saxo once and you come back to the app. From then on the server reads your trades and deposits a few times a day (07:00–23:00) through the Saxo OpenAPI and adds what is new, as an import you can undo. Nothing goes in unless it adds up: every transaction must take the cash balance from its before to its after amount, and the shares per fund must equal what Saxo holds. A trade from today comes in the same day with the costs Saxo shows on the position; once Saxo has booked it, the booked amounts take their place. Phones with notifications on get a message for new Saxo trades. Once Saxo is connected, the Buy page links to Saxo instead of DEGIRO.

The server needs a Saxo app. Make one at [developer.saxo](https://www.developer.saxo/openapi/appmanagement): first a simulation app, then **Live Apps → Request LIVE app** (for a funded personal account). Set its redirect URL to `<public URL>/saxo/callback`, and give the server:

```bash
SAXO_APP_KEY=...            # the app key
SAXO_APP_SECRET=...         # the secret (leave out for a PKCE app)
SAXO_ENV=live               # or sim, for the simulation environment
DEGIRO_PORTFOLIO_PUBLIC_URL=https://invest.example.com   # or SAXO_REDIRECT_URI
```

Saxo keeps a sign-in alive only while it is refreshed (about every 20 minutes), which the server does by itself. After a longer stop, Settings asks to connect again; nothing already imported is lost. To check a connection from the server: `docker exec degiro-portfolio node src/saxoCli.js status|plan|sync|dump [<account>]` (`plan` shows what a sync would add without adding it).

Saxo PDF: in SaxoTrader, Reports → Transactions, pick the whole period and save it as PDF, then upload that PDF the same way. Trades and deposits are added next to what is there, and uploading a newer full report later only adds what is new. Every day in the report must add up to its total or nothing is imported. Saxo prints names, no ISINs: known funds and shares map to their ISIN in `src/saxo.js`, others get a ticker from a name search.
