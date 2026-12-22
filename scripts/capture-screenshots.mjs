import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'screenshots');
const STATIC = path.join(ROOT, 'src', 'static');
const { buildAppBundle } = createRequire(import.meta.url)('../src/appBundle.js');
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'demo-fixture.json'), 'utf8'));

function json(res, body, status = 200) {
  res.status(status).json(body);
}

const gmailStatus = {
  success: true,
  connected: true,
  email: 'alex@example.com',
  host: 'imap.gmail.com',
  port: 993,
  secure: true,
  lastScan: '2026-09-01T18:22:11.000Z',
};

// The positions on a day, or over the days a span names (day:from).
const snapshotOn = (date) => ({ ...fixture.snapshot, date: date || fixture.snapshot.date });
const snapshotsFor = (spans) => Object.fromEntries(String(spans || '').split(',').filter(Boolean)
  .map((span) => [span, snapshotOn(span.split(':')[0])]));

function startMockServer() {
  const app = express();
  app.use(express.json());
  app.get('/static/app.js', (_req, res) => res.type('application/javascript').send(buildAppBundle()));
  app.use('/static', express.static(STATIC));
  app.get('/', (_req, res) => res.sendFile(path.join(STATIC, 'index.html')));
  app.get('/manifest.json', (_req, res) => res.sendFile(path.join(STATIC, 'manifest.json')));

  app.get('/api/ping', (_req, res) => json(res, { status: 'ok', server: 'DEGIRO Portfolio', version: '0.5.13' }));
  app.get('/api/config', (_req, res) => json(res, { include_other_brokers_default: true }));
  app.get('/api/user-preferences', (_req, res) => json(res, {
    success: true,
    summary_cards: { current_value: true, net_invested: true, deposits: true, current_profit_loss: true, total_profit_loss: true },
  }));
  app.get('/api/exchange-rates', (_req, res) => json(res, fixture.rates));
  app.get('/api/holdings', (_req, res) => json(res, fixture.holdings));
  app.get('/api/portfolio-summary', (_req, res) => json(res, fixture.summary));
  app.get('/api/portfolio-valuation-history', (_req, res) => json(res, fixture.history));
  app.get('/api/performance', (_req, res) => json(res, fixture.performance));
  app.get('/api/time-travel/range', (_req, res) => json(res, fixture.range));
  app.get('/api/time-travel/batch', (req, res) => json(res, { snapshots: snapshotsFor(req.query.spans) }));
  app.get('/api/time-travel', (req, res) => json(res, snapshotOn(req.query.date)));
  // What the app opens with: the answers above under their own addresses.
  app.get('/api/bootstrap', (req, res) => json(res, {
    version: 'demo',
    other_brokers: true,
    parts: {
      '/api/exchange-rates': fixture.rates,
      '/api/portfolio-valuation-history': fixture.history,
      '/api/holdings': fixture.holdings,
      '/api/manual-holdings': fixture.manuals,
      '/api/performance': fixture.performance,
      '/api/gmail/status': gmailStatus,
    },
    snapshots: snapshotsFor(req.query.spans),
  }));
  app.get('/api/manual-holdings', (_req, res) => json(res, fixture.manuals));
  app.get('/api/stock/:id/position-chart', (req, res) => {
    json(res, fixture.positionCharts[`s-${req.params.id}`] || { dates: [], values: [], costs: [] });
  });
  app.get('/api/manual-holdings/:id/position-chart', (req, res) => {
    json(res, fixture.positionCharts[`m-${req.params.id}`] || { dates: [], values: [], costs: [] });
  });
  app.get('/api/gmail/status', (_req, res) => json(res, gmailStatus));
  app.post('/api/gmail/scan', (_req, res) => json(res, {
    success: true,
    token: 'demo-token',
    message: 'Found 2 new fills · 1 already in the portfolio',
    fills: fixture.scanFills,
    newCount: fixture.scanFills.filter((fill) => !fill.duplicate).length,
    duplicateCount: fixture.scanFills.filter((fill) => fill.duplicate).length,
    emailsFound: 3,
    emailsFailed: 0,
    parseErrors: [],
  }));
  app.post('/api/refresh-live-prices', (_req, res) => json(res, {
    success: true,
    count: fixture.holdings.holdings.length,
  }));
  app.use('/api', (_req, res) => json(res, { success: true }));

  const server = createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitReady(page) {
  await page.waitForFunction(() => {
    const loading = document.getElementById('loading');
    const portfolio = document.getElementById('portfolio-content');
    return loading && loading.style.display === 'none' && portfolio && portfolio.style.display === 'block';
  }, { timeout: 15000 });
  await sleep(250);
}

// Phones navigate through the tab bar, wider screens through the sidebar.
async function openView(page, name) {
  const tab = page.locator(`.mobile-tab[data-view="${name}"]`);
  if (await tab.isVisible()) {
    await tab.click();
  } else {
    if (await page.locator('#menu-btn').isVisible()) {
      await page.locator('#menu-btn').click();
      await sleep(200);
    }
    await page.locator(`.nav-item[data-view="${name}"]`).click();
  }
  await sleep(350);
}

// Settings opens on its list, or on the page that was open before.
async function openSettingsPage(page, name) {
  await openView(page, 'settings');
  if (await page.locator('#topbar-back').isVisible()) {
    await page.locator('#topbar-back').click();
    await sleep(350);
  }
  await page.locator(`[data-settings-open="${name}"]`).click();
  await sleep(350);
}

async function openScan(page) {
  await openSettingsPage(page, 'degiro');
  await page.locator('#gmail-scan-btn').click();
  await page.waitForSelector('#scan-overlay.show .dialog-scan', { timeout: 15000 });
  await sleep(200);
}

async function shot(page, name) {
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log(`wrote ${path.relative(ROOT, file)}`);
}

async function capture(page, prefix) {
  await waitReady(page);
  await page.locator('#chart-range-selector [data-range="MAX"]').click();
  await sleep(500);
  await shot(page, `${prefix}-portfolio`);

  await page.locator(`#positions-list [data-perf-key="${fixture.featuredKey}"]`).click();
  await page.waitForSelector('#performance-overlay.show');
  await sleep(600);
  await shot(page, `${prefix}-position`);
  await page.keyboard.press('Escape');
  await sleep(400);

  await openView(page, 'history');
  await sleep(250);
  await shot(page, `${prefix}-history`);

  await openSettingsPage(page, 'brokers');
  await sleep(250);
  await shot(page, `${prefix}-brokers`);

  await openScan(page);
  await shot(page, `${prefix}-mailbox-scan`);
  await page.keyboard.press('Escape');
  await sleep(150);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const { server, url } = await startMockServer();
  const browser = await chromium.launch({
    args: ['--disable-lcd-text'],
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  try {
    const desktop = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: 'dark',
    });
    const mobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      colorScheme: 'dark',
    });

    for (const [context, prefix] of [[desktop, 'desktop'], [mobile, 'mobile']]) {
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem('degiro-theme', 'dark');
        localStorage.setItem('includeOtherBrokers', 'true');
      });
      await page.goto(url, { waitUntil: 'networkidle' });
      await capture(page, prefix);
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
