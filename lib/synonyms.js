// Synonyms for the word match of smart search. The embedding model already
// knows that "login" and "sign-in" have the same meaning. This list gives the
// same result for the exact word match, for the words of coding sessions.
// Thus a session that only says "OAuth" also matches "auth". Each group is a
// set of words with the same meaning. A word can be in more than one group.
const GROUPS = [
  'auth authentication authenticate authorization authorize login logon signin sign-in signon oauth sso jwt credentials password',
  'logout signout sign-out logoff',
  'signup sign-up register registration onboarding',
  'bug bugs issue issues error errors problem defect broken fault glitch regression',
  'fix fixed fixes fixing patch repair resolve solved workaround hotfix',
  'crash crashes crashed panic segfault exception abort hang freeze frozen',
  'slow slowness performance perf latency speed fast faster optimize optimization lag sluggish bottleneck',
  'test tests testing spec specs unittest e2e jest mocha pytest',
  'deploy deployment deploying release ship shipping rollout publish production prod',
  'ci pipeline workflow workflows github-actions',
  'docker container containers dockerfile image kubernetes k8s pod pods helm cluster',
  'database db sql sqlite postgres postgresql mysql schema migration migrations orm',
  'cache caching cached memoize redis memcached',
  'api endpoint endpoints route routes rest graphql',
  'server backend daemon',
  'frontend ui ux interface component components layout css styling',
  'dark theme themes appearance colors colour palette',
  'button buttons click toggle switch',
  'payment payments billing bill invoice invoices stripe checkout subscription subscriptions pricing charge charges paywall',
  'email emails mail gmail smtp inbox',
  'notification notifications alert alerts toast push',
  'search searching lookup index indexing indexer retrieval',
  'sync syncing synchronize synchronization replicate replication',
  'backup backups restore snapshot archive',
  'upload uploads download downloads attachment attachments',
  'config configuration settings setting preferences options env environment dotenv',
  'refactor refactoring cleanup restructure rewrite reorganize simplify',
  'docs documentation readme guide manual comments',
  'log logs logging logger trace tracing debug debugging telemetry observability monitoring metrics',
  'security vulnerability vulnerabilities xss csrf injection exploit cve secure',
  'secret secrets apikey credential credentials',
  'permission permissions access acl role roles rbac allowlist',
  'parse parser parsing tokenize tokenizer lexer grammar',
  'llm ai ml embedding embeddings inference gpt openai anthropic',
  'chart charts graph graphs plot dashboard analytics visualization',
  'mobile ios android phone',
  'mac macos osx desktop electron dmg',
  'windows win32',
  'linux ubuntu debian',
  'git commit commits branch branches merge rebase pr prs pull-request',
  'memory leak leaks oom ram heap',
  'timeout timeouts retry retries backoff',
  'websocket websockets socket sockets realtime streaming stream sse',
  'queue queues worker workers job jobs background cron scheduler',
  'upgrade upgrading bump versions',
  'delete remove removal deletion drop purge',
  'image images photo photos picture pictures icon icons screenshot',
  'video videos audio sound media',
  'landing homepage website site marketing',
  'domain dns ssl tls https certificate certificates cert',
  'proxy gateway ingress loadbalancer nginx traefik',
  'typescript ts javascript js node nodejs',
  'python py pip',
  'golang go',
  'rust cargo',
];

const MAP = new Map();
for (const g of GROUPS) {
  const words = g.split(/\s+/).filter(Boolean);
  for (const w of words) {
    if (!MAP.has(w)) MAP.set(w, new Set());
    for (const x of words) MAP.get(w).add(x);
  }
}

// A simple English stem. It is sufficient to make "indexing", "indexed" and
// "indexes" one word for a prefix match.
function stem(w) {
  if (w.length <= 4) return w;
  return w
    .replace(/(?:ational|ation|ations)$/, 'at')
    .replace(/(?:ing|ings|edly|ed|ers|er|es|ies|ly|ment|ments|s)$/, '')
    .replace(/(?:e)$/, '');
}

// The words that match `term`: `prefix`, its stem (any word that starts
// with it, if it has 4 or more letters, or else the term itself), and
// `synonyms`, which must match full words.
function expand(term) {
  const t = term.toLowerCase();
  const s = stem(t);
  const synonyms = new Set();
  for (const k of [t, s, s + 'e', s + 's']) {
    const syn = MAP.get(k);
    if (syn) for (const x of syn) synonyms.add(x.replace(/-/g, ''));
  }
  synonyms.delete(t);
  return { term: t, prefix: s.length >= 4 ? s : null, synonyms: [...synonyms] };
}

module.exports = { expand, stem, GROUPS };
