const { app, BrowserWindow, Menu, dialog, shell, safeStorage, nativeTheme, utilityProcess } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createLocalServer } = require('./lib/core');
const { defaultLocalProjects } = require('./lib/agents');
const claudeChat = require('./lib/claude-chat');
const { loadBuildInfo, reportedVersion } = require('./lib/build-info');
const { IndexClient } = require('./lib/index-client');
const { GoogleOAuth } = require('./lib/google-oauth');
const { Cloud } = require('./lib/cloud');
const { teeConsoleToFile } = require('./lib/log-file');

// Set by the loader (main.js): the shell (Scry.app) this code runs in, and
// the code bundle it chose, if any. Absent when app.js is started directly.
const SHELL = global.scryShell || null;

// The log file. On macOS it is ~/Library/Logs/Scry/scry.log. It has all the
// messages of the app, including sync, sign-in and update errors. The About
// Scry window shows its path.
const LOG_FILE = teeConsoleToFile(path.join(app.getPath('logs'), 'scry.log'));
// What the loader said before the log file was set up (which code bundle it
// ran, or why it skipped one).
if (SHELL && Array.isArray(SHELL.loaderLog)) {
  for (const line of SHELL.loaderLog) console.log(line);
}

const BUILD_INFO = {
  ...loadBuildInfo(),
  app: 'mac',
  arch: process.arch,
  electron: process.versions.electron,
  logFile: LOG_FILE,
  // The installed app's own version, and the code bundle running on it
  // (null: the app's own code).
  shellVersion: SHELL ? SHELL.version : null,
  bundle: SHELL && SHELL.bundle ? SHELL.bundle.version : null,
};
delete BUILD_INFO.bundlePublicKey;

// The settings of the app.
const CONFIG = {
  // The preferred port of the local server. When another program uses it,
  // the app uses the port it used last time, else any free port (see
  // startLocalServer). SCRY_PORT overrides it during development.
  PORT: Number(process.env.SCRY_PORT) || 9998,
  HOST: '127.0.0.1',
  DATA_DIR: path.join(os.homedir(), '.jsonl-sessions'),
  SEARCH_DIRS: [path.join(os.homedir(), '.jsonl-sessions')],
  // Read-only projects that show the sessions that coding agents keep on
  // this computer: claude-code-local (~/.claude/projects), codex-local
  // (~/.codex, or CODEX_HOME) and antigravity-local (~/.gemini/antigravity).
  // You can open and search them like synced projects. Each is a source
  // { dir, agent }; lib/agents.js knows the layout and format of each agent.
  // claude-chat-local shows the chats of the Claude app: lib/claude-chat.js
  // copies them from the app's cache to CLAUDE_CHAT_DIR (see syncClaudeChats).
  LOCAL_PROJECTS: defaultLocalProjects(os.homedir(), process.env, { claudeChatDir: path.join(app.getPath('userData'), 'claude-chat') }),
  MAX_RESULTS: 200,
  // The scry server that the app syncs from, and the Google OAuth client
  // ("Desktop app" type) for sign-in and Drive backup. The build workflow
  // writes the client into build-info.json from repository secrets.
  // Environment variables override these values during development.
  SERVER_URL: process.env.SCRY_SERVER_URL || BUILD_INFO.serverUrl || 'https://usescry.com',
  GOOGLE_CLIENT_ID: process.env.SCRY_GOOGLE_DESKTOP_CLIENT_ID || BUILD_INFO.googleClientId || '',
  GOOGLE_CLIENT_SECRET: process.env.SCRY_GOOGLE_DESKTOP_CLIENT_SECRET || BUILD_INFO.googleClientSecret || '',
};

// Device and Google tokens are encrypted with safeStorage (the macOS
// Keychain). When safeStorage is not available (for example, unsigned
// development builds on Linux), the tokens are stored as plain text with the
// prefix "plain:". The async methods of safeStorage decrypt values that the
// old sync methods (Electron 45 and older) encrypted.
const secrets = {
  encrypt: async (s) => {
    if (!s) return s;
    return (await safeStorage.isAsyncEncryptionAvailable())
      ? 'safe:' + (await safeStorage.encryptStringAsync(s)).toString('base64')
      : 'plain:' + s;
  },
  decrypt: async (s) => {
    if (!s) return s;
    if (s.startsWith('safe:')) return (await safeStorage.decryptStringAsync(Buffer.from(s.slice(5), 'base64'))).result;
    if (s.startsWith('plain:')) return s.slice(6);
    return null;
  },
};

let cloud = null;
let index = null;

// The window shows the local server of the app (lib/core.js). Thus
// http://127.0.0.1:9998/app (or the port in the log, when 9998 was taken)
// also works in a browser while the app runs. The local server listens on
// 127.0.0.1 only and has no sign-in. The scry server (server/) is a different
// server: the app syncs from it. Set when the local server is up.
let UI_URL = `http://${CONFIG.HOST}:${CONFIG.PORT}/app`;

// Only one copy of the app runs: a second launch shows the window of the
// first. (Before the local server could take any free port, the busy port
// stopped a second copy; two copies would both sync the same folders.)
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  console.log('scry: another copy of Scry is running, showing its window');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!app.isReady()) return;
    const win = BrowserWindow.getAllWindows()[0] || createWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

// Starts the local server. It tries the preferred port (CONFIG.PORT), then
// the port it used last time (saved in portFile), then any free port, and
// saves a fallback port so that the next launch tries it again. The page
// keeps its settings (theme, project...) in localStorage, which belongs to
// one origin (host and port): a port that stays the same keeps them.
async function startLocalServer(opts, portFile) {
  let saved = null;
  try {
    saved = Number(fs.readFileSync(portFile, 'utf8').trim()) || null;
  } catch (_) { /* no saved port */ }
  const ports = [...new Set([CONFIG.PORT, saved, 0].filter((p) => p !== null))];
  let lastErr = null;
  for (const port of ports) {
    try {
      const server = await createLocalServer({ ...opts, port });
      const actual = server.address().port;
      if (actual !== CONFIG.PORT) {
        console.log(`scry: port ${CONFIG.PORT} is in use, the local server uses port ${actual}`);
        if (actual !== saved) {
          try { fs.writeFileSync(portFile, `${actual}\n`); } catch (err) {
            console.error(`scry: could not save the local server port: ${err.message}`);
          }
        }
      }
      return server;
    } catch (err) {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

// Shown while the app starts. Startup can take a while: reading the device
// token from the Keychain blocks this process, and after each update macOS
// can ask the user before it lets the new build read it. Without this page
// the window stayed white until the local server answered.
const STARTING_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<html><head><meta charset="utf-8"><title>Scry</title><style>
  :root { color-scheme: light dark; }
  body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
    font: 14px -apple-system, BlinkMacSystemFont, sans-serif; color: #888; }
</style></head><body>Starting Scry…</body></html>`);

// The local server is up: the window can load the app.
let serverReady = false;

// If the app page has not loaded after this long, load it again. Once, the
// window of a new build stayed white for minutes while the local server was
// up, and quitting and opening the app again fixed it.
const LOAD_TIMEOUT_MS = 10 * 1000;

// Loads the app page in win, and loads it again when it fails, times out, or
// its renderer process goes away.
function loadUi(win) {
  const wc = win.webContents;
  let timer = null;
  let tries = 0;
  const retry = (why) => {
    clearTimeout(timer);
    if (win.isDestroyed()) return;
    const delay = Math.min(1000 * 2 ** Math.min(tries, 5), 30 * 1000);
    console.error(`scry: window: ${why}, loading the app page again in ${delay / 1000}s`);
    timer = setTimeout(load, delay);
  };
  const load = () => {
    if (win.isDestroyed()) return;
    tries++;
    clearTimeout(timer);
    timer = setTimeout(() => retry(`the app page did not load in ${LOAD_TIMEOUT_MS / 1000}s`), LOAD_TIMEOUT_MS);
    // The promise also rejects when a later load replaces this one.
    wc.loadURL(UI_URL).catch(() => {});
  };
  wc.on('did-finish-load', () => {
    if (!wc.getURL().startsWith(UI_URL)) return;
    clearTimeout(timer);
    if (tries > 1) console.log(`scry: window: the app page loaded (try ${tries})`);
    tries = 0;
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    // -3 (ERR_ABORTED): a newer load replaced this one.
    if (!isMainFrame || code === -3 || !url.startsWith(UI_URL)) return;
    retry(`the app page failed to load (${code} ${desc})`);
  });
  wc.on('render-process-gone', (_e, d) => retry(`the page process ended (${d.reason})`));
  win.on('closed', () => clearTimeout(timer));
  load();
}

function createWindow() {
  const win = new BrowserWindow({ width: 1200, height: 800 });
  // Links that open a new window (Open in Claude, links in messages) open in
  // the default browser, where the user is signed in to claude.ai.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  if (serverReady) {
    loadUi(win);
  } else {
    win.loadURL(STARTING_URL).catch(() => {});
  }
  return win;
}

// Resolves when the window has shown its page, or after ms (whichever is
// first). Startup then blocks this process (the Keychain), and the window
// must already show something by then.
function painted(win, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    win.webContents.once('did-finish-load', () => { clearTimeout(t); setTimeout(resolve, 50); });
  });
}

// The menu bar: the standard menus, and Go (Back, Forward). The app page
// does the navigation (window.scryNav), so Back stays within the app.
function goMenuItem(label, accelerator, where) {
  return {
    label,
    accelerator,
    click: (_item, win) => {
      const wc = (win || BrowserWindow.getFocusedWindow() || {}).webContents;
      if (!wc || !wc.getURL().startsWith(UI_URL)) return;
      wc.executeJavaScript(`window.scryNav && window.scryNav(${JSON.stringify(where)})`).catch(() => {});
    },
  };
}
function setAppMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    {
      label: 'Go',
      submenu: [
        goMenuItem('Back', 'CmdOrCtrl+[', 'back'),
        goMenuItem('Forward', 'CmdOrCtrl+]', 'forward'),
      ],
    },
    { role: 'windowMenu' },
    { role: 'help', submenu: [] },
  ]));
}

app.whenReady().then(async () => {
  if (!gotLock) return;
  setAppMenu();
  const short = BUILD_INFO.commit ? BUILD_INFO.commit.slice(0, 7) : 'local';
  app.setAboutPanelOptions({
    applicationName: 'Scry',
    applicationVersion: BUILD_INFO.version,
    version: `build ${BUILD_INFO.build} · ${short} · ${BUILD_INFO.arch}`,
    credits: BUILD_INFO.builtAt ? `Built ${BUILD_INFO.builtAt}` : 'Development build',
  });
  console.log(`scry: starting ${BUILD_INFO.version} (build ${BUILD_INFO.build}, ${BUILD_INFO.commit || 'local'}${BUILD_INFO.bundle ? `, code bundle on app ${BUILD_INFO.shellVersion}` : ''}) on ${process.platform} ${process.arch}, server ${CONFIG.SERVER_URL}, reporting version ${reportedVersion(BUILD_INFO)}`);
  if (!CONFIG.GOOGLE_CLIENT_ID) console.error('scry: this build has no Google client ID: sign-in, sync and backups are off');
  // Open the window first, with the "Starting Scry…" page. The steps below
  // can block this process for some time (see STARTING_URL).
  const win = createWindow();
  // Click the Dock icon to open the window again after it was closed.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  await painted(win, 2000);
  const appDir = app.getPath('userData');
  console.log(`scry: sessions in ${CONFIG.DATA_DIR}, app state (sync.json, account.json) in ${appDir}`);
  process.on('unhandledRejection', (err) => console.error('scry: unhandled rejection:', err));
  // The search index includes synced sessions and the local sessions of each
  // agent (Claude Code, Codex, Antigravity). It runs in a separate process. With a large
  // ~/.claude/projects, it can take minutes to load, build and save the index.
  // In this process, that stopped the local server and the window was blank.
  index = new IndexClient({
    file: path.join(appDir, 'search-index.json'),
    // The smart search index (embeddings and activity times) and its model.
    // The model is not in the app. It is downloaded when the user sets up
    // smart search.
    semanticFile: path.join(appDir, 'smart-index.json'),
    modelDir: path.join(appDir, 'models', 'bge-small-en-v1.5'),
    dirs: [CONFIG.DATA_DIR, ...Object.values(CONFIG.LOCAL_PROJECTS)],
    fork: (script) => {
      const child = utilityProcess.fork(script, [], { serviceName: 'Scry Search Index' });
      return {
        send: (m) => child.postMessage(m),
        onMessage: (fn) => child.on('message', fn),
        onExit: (fn) => child.on('exit', fn),
        kill: () => child.kill(),
      };
    },
    log: (msg) => console.log(`scry: ${msg}`),
  });
  cloud = await Cloud.create({
    serverUrl: CONFIG.SERVER_URL,
    dataDir: CONFIG.DATA_DIR,
    appDir,
    secrets,
    index,
    deviceName: os.hostname().replace(/\.local$/, ''),
    // "dev" when run from a checkout. The minimum version of the server does
    // not apply to it.
    appVersion: reportedVersion(BUILD_INFO),
    // Hot code updates: newer code bundles are downloaded and run from the
    // next launch (lib/bundle.js). Off without a loader or a public key.
    bundles: SHELL && SHELL.publicKey ? {
      dir: SHELL.bundlesDir,
      publicKey: SHELL.publicKey,
      shell: { version: SHELL.version, electron: SHELL.electron, dependencies: SHELL.dependencies },
    } : null,
    relaunch: () => { app.relaunch(); app.quit(); },
    // The Appearance setting also sets the theme of the native window (title
    // bar, scroll bars, dialogs).
    onTheme: (theme) => { nativeTheme.themeSource = theme; },
    arch: process.arch,
    openUrl: (url) => shell.openExternal(url),
    showLogFile: () => shell.showItemInFolder(LOG_FILE),
    oauth: new GoogleOAuth({
      clientId: CONFIG.GOOGLE_CLIENT_ID,
      clientSecret: CONFIG.GOOGLE_CLIENT_SECRET,
      openUrl: (url) => shell.openExternal(url),
    }),
    log: (msg) => console.log(`scry: ${msg}`),
    // Start at login and sync in the background.
    onSignIn: () => { if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true }); },
  });
  try {
    const server = await startLocalServer({
      dataDir: CONFIG.DATA_DIR,
      host: CONFIG.HOST,
      uiFile: path.join(__dirname, 'public', 'app.html'),
      publicDir: path.join(__dirname, 'public'),
      searchDirs: CONFIG.SEARCH_DIRS,
      localProjects: CONFIG.LOCAL_PROJECTS,
      maxResults: CONFIG.MAX_RESULTS,
      buildInfo: BUILD_INFO,
      index,
      cloud,
    }, path.join(appDir, 'local-port'));
    UI_URL = `http://${CONFIG.HOST}:${server.address().port}/app`;
    console.log(`scry: local server at ${UI_URL}`);
  } catch (err) {
    dialog.showErrorBox('Scry could not start', `The local server could not start: ${err.message}`);
    app.quit();
    return;
  }

  // Windows that show "Starting Scry…" now load the app.
  serverReady = true;
  for (const w of BrowserWindow.getAllWindows()) loadUi(w);
  // Up: if this is a code bundle, it is a good one.
  if (SHELL) SHELL.markHealthy();

  // Start sync in the background, and index the files that are on disk.
  // Claude app chats are copied from the app's cache first.
  cloud.start();
  syncClaudeChats().finally(() => index.update());
  // The agents add to their session folders all the time. Update the index
  // every minute.
  setInterval(() => syncClaudeChats().finally(() => index.update()), 60 * 1000);
});

// Copies the chats of the Claude app (from its IndexedDB cache) to the
// claude-chat-local folder. It runs in a worker thread and does nothing when
// the app's cache did not change. Errors are logged, never thrown.
let claudeChatRun = null;
function syncClaudeChats() {
  const src = CONFIG.LOCAL_PROJECTS['claude-chat-local'];
  if (!src) return Promise.resolve();
  if (claudeChatRun) return claudeChatRun;
  claudeChatRun = claudeChat.syncInWorker({ outDir: src.dir, home: os.homedir(), env: { SCRY_CLAUDE_APP_DIR: process.env.SCRY_CLAUDE_APP_DIR } })
    .then((r) => {
      if (r.skipped) return;
      console.log(`scry: claude chats: ${r.conversations} in the Claude app's cache (${r.roots.length} database(s)), ${r.written} updated`);
      for (const e of r.errors.slice(0, 5)) console.error(`scry: claude chats: ${e}`);
    })
    .catch((err) => console.error(`scry: claude chats: ${err.message}`))
    .finally(() => { claudeChatRun = null; });
  return claudeChatRun;
}

// On macOS the app continues to run (and sync) when all windows are closed.
// Click the Dock icon to open the window again.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (cloud) cloud.stop();
  // Each indexing run saves the index when it ends. Stop the process.
  if (index) index.stop();
});
