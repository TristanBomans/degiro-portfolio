// Preloaded into a server under test (node -r): prices without the network.
const fetcher = require('../../src/priceFetcher');

const none = async () => 0;
Object.assign(fetcher, {
  getYahoo: async () => ({}),
  fetchStockPrices: none,
  fetchManualHoldingPrices: none,
  fetchIndexPrices: none,
  fetchLiveQuotes: async (tickers) => {
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    return Object.fromEntries(tickers.filter(Boolean).map((ticker) => [ticker, {
      price: /=X$/.test(ticker) ? 0.9 : 123, change: 1, change_percent: 0.8, open: 120, high: 125, low: 119, volume: 10, timestamp, currency: 'EUR',
    }]));
  },
});
