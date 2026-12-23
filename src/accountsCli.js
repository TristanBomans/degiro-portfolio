#!/usr/bin/env node
/**
 * Manage accounts from the server:
 *   docker exec degiro-portfolio node src/accountsCli.js <command>
 *
 *   invite <id> --name "Name" [--vpn-only]
 *                             a new, empty portfolio and the link to take it over
 *   list
 *   add <id> [--name "Name"] [--db <file>] [--vpn-only]
 *        --db adopts an existing portfolio file (relative to the data folder)
 *   link <id>                 a claim link: open it, sign in, and the account is yours
 *   share <id> [--view]       a link that gives another login access (full, or view only)
 *   unshare <id> <userId>     take that access away again
 *   vpn <id> on|off           allow the account only over the VPN, or everywhere
 *   ai <id> on|off            AI summaries of the day's news (needs ANTHROPIC_API_KEY; off by default)
 *   release <id>              detach the owner (then send a new link)
 *   prune [--dry-run]         remove Clerk logins that own no portfolio (older than a day)
 */
const { config } = require('./config');
const { openAccounts } = require('./accounts');

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--vpn-only') flags.vpnOnly = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--view') flags.view = true;
    else if (a === '--name') flags.name = argv[++i];
    else if (a === '--db') flags.db = argv[++i];
    else args.push(a);
  }
  return { args, flags };
}

function describe(a, accounts) {
  const people = accounts.members(a.id);
  const who = people.length
    ? people.map((m) => `${m.label || m.userId} (${m.role})`).join(', ')
    : 'unclaimed';
  return `${a.id.padEnd(12)} ${a.name.padEnd(16)} ${a.vpnOnly ? 'vpn-only ' : 'anywhere '} ${a.aiSummary ? 'ai ' : '   '}${who}  (${a.dbFile})`;
}

function claimUrl(token) {
  const base = config.PUBLIC_URL || `http://localhost:${config.PORT}`;
  return new URL(`/claim/${token}`, base).toString();
}

async function main() {
  const { args: [command, id, value], flags } = parse(process.argv.slice(2));
  const accounts = openAccounts(config.DB_DIR);
  try {
    switch (command) {
      case 'list':
        for (const a of accounts.list()) console.log(describe(a, accounts));
        break;
      case 'add':
        console.log(describe(accounts.add({ id, name: flags.name, dbFile: flags.db, vpnOnly: flags.vpnOnly }), accounts));
        break;
      case 'invite': {
        accounts.add({ id, name: flags.name, vpnOnly: flags.vpnOnly });
        console.log(claimUrl(accounts.createClaimLink(id)));
        break;
      }
      case 'link':
        console.log(claimUrl(accounts.createClaimLink(id)));
        break;
      case 'share':
        console.log(claimUrl(accounts.createClaimLink(id, { role: flags.view ? 'viewer' : 'full' })));
        break;
      case 'unshare': {
        const removed = accounts.removeMember(id, value);
        console.log(`removed ${removed.label || removed.userId} from ${id}`);
        break;
      }
      case 'prune': {
        if (!config.CLERK_SECRET_KEY) throw new Error('No CLERK_SECRET_KEY: accounts are off');
        const { createClerkClient } = require('@clerk/express');
        const { pruneStrangers } = require('./strangers');
        const clerk = createClerkClient({ secretKey: config.CLERK_SECRET_KEY });
        const removed = await pruneStrangers({ clerk, accounts, dryRun: flags.dryRun });
        for (const u of removed) console.log(`${flags.dryRun ? 'would remove' : 'removed'} ${u.label || u.id}`);
        if (!removed.length) console.log('No logins without a portfolio.');
        break;
      }
      case 'vpn':
        if (!['on', 'off'].includes(value)) throw new Error('Use: vpn <id> on|off');
        console.log(describe(accounts.setVpnOnly(id, value === 'on'), accounts));
        break;
      case 'ai':
        if (!['on', 'off'].includes(value)) throw new Error('Use: ai <id> on|off');
        console.log(describe(accounts.setAiSummary(id, value === 'on'), accounts));
        break;
      case 'release':
        console.log(describe(accounts.release(id), accounts));
        break;
      default:
        console.log('Commands: invite <id> --name N [--vpn-only] | list | add <id> [--name N] [--db file] [--vpn-only] | link <id> | share <id> [--view] | unshare <id> <userId> | vpn <id> on|off | ai <id> on|off | release <id> | prune [--dry-run]');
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
