/**
 * The app is invite-only, but anyone can sign in with Google or Apple at
 * Clerk. A login that owns no portfolio can do nothing here; this removes
 * such logins after a while, so they don't pile up in Clerk.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * clerk: a Clerk backend client (users.getUserList / users.deleteUser).
 * accounts: the registry. Returns the ids it removed (or would remove).
 */
async function pruneStrangers({ clerk, accounts, olderThanMs = DAY_MS, now = Date.now(), dryRun = false }) {
  const owners = new Set(accounts.list().map((a) => a.ownerUserId).filter(Boolean));
  const strangers = [];
  for (let offset = 0; ; offset += 100) {
    // eslint-disable-next-line no-await-in-loop
    const page = await clerk.users.getUserList({ limit: 100, offset, orderBy: '+created_at' });
    const users = page.data || page;
    for (const user of users) {
      if (owners.has(user.id)) continue;
      if (now - user.createdAt < olderThanMs) continue;
      strangers.push(user);
    }
    if (users.length < 100) break;
  }
  if (!dryRun) {
    for (const user of strangers) {
      // eslint-disable-next-line no-await-in-loop
      await clerk.users.deleteUser(user.id);
    }
  }
  return strangers.map((u) => ({
    id: u.id,
    label: u.primaryEmailAddress?.emailAddress || u.emailAddresses?.[0]?.emailAddress || null,
  }));
}

module.exports = { pruneStrangers, DAY_MS };
