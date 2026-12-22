// The service worker keeps the page and exactly the files it names, and
// never anything from /api.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'src', 'static', 'service-worker.js'), 'utf8');
const ORIGIN = 'https://app.test';

function start() {
  const handlers = {};
  const kept = new Map();
  const urlOf = (request) => new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;
  const cache = {
    match: async (request) => kept.get(urlOf(request))?.clone(),
    put: async (request, response) => { kept.set(urlOf(request), response); },
    keys: async () => [...kept.keys()].map((url) => ({ url })),
    delete: async (request) => kept.delete(urlOf(request)),
  };
  const server = { version: 1, keep: true, down: false, asked: [] };
  const fetch = async (request) => {
    const { pathname, search } = new URL(urlOf(request));
    server.asked.push(pathname + search);
    if (server.down) throw new TypeError('Failed to fetch');
    if (pathname !== '/') return new Response(`file ${search}`);
    return new Response(`<link href="/static/styles.css?v=${server.version}a"><script src="/static/app.js?v=${server.version}b"></script>`, { headers: server.keep ? { 'X-App-Shell': 'keep' } : {} });
  };
  vm.runInNewContext(SOURCE, {
    self: { addEventListener: (type, fn) => { handlers[type] = fn; }, skipWaiting() {}, clients: { claim() {} }, location: new URL(ORIGIN), registration: {} },
    caches: { open: async () => cache, delete: async () => kept.clear() },
    fetch, URL, URLPattern: class {}, Response, Set, Promise,
  });
  const event = async (type, request) => {
    const waiting = [];
    let answer = null;
    handlers[type]({ request, waitUntil: (p) => waiting.push(p), respondWith: (p) => { answer = p; } });
    const response = answer && await answer;
    for (let i = 0; i < waiting.length; i += 1) await waiting[i];
    return response ? response.text() : null;
  };
  const visit = () => event('fetch', { method: 'GET', mode: 'navigate', url: `${ORIGIN}/` });
  const load = (url) => event('fetch', { method: 'GET', mode: 'no-cors', url: ORIGIN + url });
  return { server, event, visit, load, paths: () => [...kept.keys()].map((url) => url.slice(ORIGIN.length)).sort() };
}

test('the page and its files are kept, and open without a connection', async () => {
  const { server, event, visit, load, paths } = start();
  await event('install', null);
  assert.deepEqual(paths(), ['/', '/static/app.js?v=1b', '/static/styles.css?v=1a']);
  server.down = true;
  assert.match(await visit(), /app\.js\?v=1b/);
  assert.equal(await load('/static/app.js?v=1b'), 'file ?v=1b');
});

test('a new version is fetched behind the page and replaces the old one whole', async () => {
  const { server, event, visit, paths } = start();
  await event('install', null);
  server.version = 2;
  assert.match(await visit(), /v=1b/);
  assert.deepEqual(paths(), ['/', '/static/app.js?v=2b', '/static/styles.css?v=2a']);
  assert.match(await visit(), /v=2b/);
});

test('data and invite links pass by', async () => {
  const { event, load, paths } = start();
  assert.equal(await load('/api/bootstrap'), null);
  assert.equal(await event('fetch', { method: 'GET', mode: 'navigate', url: `${ORIGIN}/claim/abc` }), null);
  assert.deepEqual(paths(), []);
});

test('a server in development has nothing kept', async () => {
  const { server, event, visit, paths } = start();
  await event('install', null);
  server.keep = false;
  await visit();
  assert.deepEqual(paths(), []);
});
