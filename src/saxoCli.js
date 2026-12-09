#!/usr/bin/env node
/**
 * Look at a portfolio's Saxo connection from the server, without the app:
 *   docker exec degiro-portfolio node src/saxoCli.js <command> [<account>] [--from YYYY-MM-DD]
 *
 *   status [<account>]        connection and last sync
 *   dump [<account>]          raw JSON from Saxo: client, positions, balance, transactions
 *   plan [<account>]          what a sync would add, without adding it
 *
 * <account> is an account id when accounts are on; leave it out otherwise.
 * Uses the same stored tokens as the server (a refresh here is shared).
 */
const { config } = require('./config');
const { runWithDb, getDb } = require('./database');
const { createSaxoClient } = require('./saxoApi');
const { planSaxoSync } = require('./saxoSync');

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from') flags.from = argv[++i];
    else args.push(argv[i]);
  }
  return { args, flags };
}

function dbFileFor(id) {
  if (!id) return config.DB_PATH;
  const { openAccounts } = require('./accounts');
  const accounts = openAccounts(config.DB_DIR);
  const account = accounts.get(id);
  accounts.close();
  if (!account) throw new Error(`No account ${id}`);
  return account.dbFile;
}

async function main() {
  const { args: [command, id], flags } = parse(process.argv.slice(2));
  const saxo = createSaxoClient();
  await runWithDb(dbFileFor(id), async () => {
    getDb();
    if (command === 'status') {
      console.log(JSON.stringify(saxo.status(), null, 2));
    } else if (command === 'dump') {
      const from = flags.from || '2015-01-01';
      const to = new Date().toISOString().slice(0, 10);
      const out = {
        client: await saxo.get('/port/v1/clients/me'),
        balance: await saxo.get('/port/v1/balances/me'),
        positions: await saxo.getAll('/port/v1/positions/me', { FieldGroups: 'PositionBase,DisplayAndFormat' }),
        transactions: await saxo.getAll('/hist/v1/transactions', { FromDate: from, ToDate: to }),
      };
      console.log(JSON.stringify(out, null, 2));
    } else if (command === 'plan') {
      const plan = await planSaxoSync(saxo, { from: flags.from || null });
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log('Commands: status, dump, plan (see the top of src/saxoCli.js)');
      process.exitCode = 1;
    }
  });
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
