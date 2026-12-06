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

## Run locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The SQLite database is stored in `./data`.

```bash
npm test
```

Tests cover mailbox import and the money logic of the app: returns without deposits, money added per period, position changes and capital gains tax.

The browser app has no build step. Its script is written as ordered parts in `src/static/js/` (`01-core.js` … `12-app.js`); the server joins them into `/static/app.js`, and the tests load the same parts.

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
