#!/usr/bin/env node
/**
 * Manage accounts from the server:
 *   docker exec degiro-portfolio node src/accountsCli.js <command>
 *
 *   list
 *   add <id> [--name "Name"] [--db <file>] [--vpn-only]
 *        --db adopts an existing portfolio file (relative to the data folder)
 *   link <id>                 a claim link: open it, sign in, and the account is yours
 *   vpn <id> on|off           allow the account only over the VPN, or everywhere
 *   release <id>              detach the owner (then send a new link)
 */
const { config } = require('./config');
const { openAccounts } = require('./accounts');

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--vpn-only') flags.vpnOnly = true;
    else if (a === '--name') flags.name = argv[++i];
    else if (a === '--db') flags.db = argv[++i];
    else args.push(a);
  }
  return { args, flags };
}

function describe(a) {
  const owner = a.ownerUserId ? `owned by ${a.ownerLabel || a.ownerUserId}` : 'unclaimed';
  return `${a.id.padEnd(12)} ${a.name.padEnd(16)} ${a.vpnOnly ? 'vpn-only ' : 'anywhere '} ${owner}  (${a.dbFile})`;
}

function main() {
  const { args: [command, id, value], flags } = parse(process.argv.slice(2));
  const accounts = openAccounts(config.DB_DIR);
  try {
    switch (command) {
      case 'list':
        for (const a of accounts.list()) console.log(describe(a));
        break;
      case 'add':
        console.log(describe(accounts.add({ id, name: flags.name, dbFile: flags.db, vpnOnly: flags.vpnOnly })));
        break;
      case 'link': {
        const token = accounts.createClaimLink(id);
        const base = config.PUBLIC_URL || `http://localhost:${config.PORT}`;
        console.log(new URL(`/claim/${token}`, base).toString());
        break;
      }
      case 'vpn':
        if (!['on', 'off'].includes(value)) throw new Error('Use: vpn <id> on|off');
        console.log(describe(accounts.setVpnOnly(id, value === 'on')));
        break;
      case 'release':
        console.log(describe(accounts.release(id)));
        break;
      default:
        console.log('Commands: list | add <id> [--name N] [--db file] [--vpn-only] | link <id> | vpn <id> on|off | release <id>');
        process.exitCode = command ? 1 : 0;
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    accounts.close();
  }
}

main();
