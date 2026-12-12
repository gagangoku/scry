// The default settings. The service worker and the options page use them.
export const DEFAULT_SETTINGS = {
  ingestUrl: 'https://usescry.com/ingest',
  project: '',
  token: '',
  sites: { 'claude.ai': true, chatgpt: true, gemini: true },
  // Also upload the earlier messages of a chat the first time it is opened.
  backfill: true,
};

export const SITES = [
  { id: 'claude.ai', label: 'Claude', host: 'claude.ai' },
  { id: 'chatgpt', label: 'ChatGPT', host: 'chatgpt.com' },
  { id: 'gemini', label: 'Gemini', host: 'gemini.google.com' },
];
