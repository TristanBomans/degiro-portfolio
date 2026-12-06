// Preloaded into a real server process (node -r): the mailbox module answers
// from memory, so the scan route runs end to end without IMAP.
const Module = require('module');
const load = Module._load;
Module._load = function patched(request, parent, isMain) {
  const mod = load.call(this, request, parent, isMain);
  if (request !== './gmail') return mod;
  return {
    ...mod,
    getStatus: () => ({ connected: true, email: 'test@example.com' }),
    fetchConfirmationEmails: async () => [{ id: 'mail-1', subject: 'Not a confirmation', raw: 'Subject: hello\n\nnothing to see' }],
    setLastScan: () => {},
  };
};
