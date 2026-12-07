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

The **Buy** page reads your usual monthly amount and day from your buys. It shows the habit as one dot per month, and every buy month by month. Set the mix you work toward once: funds you keep buying, and funds on **Hold** that are never bought or sold. Each month the page then says what to buy, in whole shares, to move closer without selling. Putting in more this time, or adding money after the month's buy, works the same: type the amount and the page splits it over the funds furthest from their target. Targets are percentages of the funds you buy, or of everything you own.

## Year overview

From History or Tax: one calendar year with its result, money added, trades and holdings on 31 December. For the tax return it lists every sale with its FIFO pieces and the lots still open. Both export as CSV, and the overview prints.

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

The browser app has no build step. Its script is written as ordered parts in `src/static/js/` (`01-core.js` … `14-year.js`); the server joins them into `/static/app.js`, and the tests load the same parts.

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

Saxo: in SaxoTrader, Reports → Transactions, pick the whole period and save it as PDF, then upload that PDF the same way. Trades and deposits are added next to what is there, and uploading a newer full report later only adds what is new. Every day in the report must add up to its total or nothing is imported. Saxo prints names, no ISINs: known funds and shares map to their ISIN in `src/saxo.js`, others get a ticker from a name search.
