// Loads the browser app's parts (src/static/js) into a sandbox, without
// starting it, so tests can call its real functions. Browser APIs are
// stubbed just enough for the parts to load; nothing touches a DOM.
const vm = require('node:vm');
const { appParts, joinParts } = require('../../src/appBundle');

// Anything: callable, indexable, every property another stub.
function stub() {
  const fn = function () { return stub(); };
  return new Proxy(fn, {
    get(_t, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'then') return undefined;
      return stub();
    },
    apply: () => stub(),
    construct: () => stub(),
  });
}

function loadApp({ storage = {} } = {}) {
  const store = new Map(Object.entries(storage));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const window = { matchMedia, addEventListener() {}, devicePixelRatio: 1, innerHeight: 800, innerWidth: 400 };
  const sandbox = {
    window,
    document: stub(),
    localStorage,
    navigator: stub(),
    history: stub(),
    location: stub(),
    fetch: () => Promise.reject(new Error('no network in tests')),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} },
    Element: class {},
    getComputedStyle: () => stub(),
    performance: { now: () => 0 },
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Intl, Date, Math, JSON, Map, Set, Number, String, Array, Object, Promise, Float64Array, URLSearchParams,
  };
  window.localStorage = localStorage;
  vm.createContext(sandbox);
  const source = `${joinParts(appParts())}\nglobalThis.__app = { state };`;
  vm.runInContext(source, sandbox, { filename: 'app-parts.js' });
  return { app: sandbox, state: sandbox.__app.state };
}

module.exports = { loadApp };
