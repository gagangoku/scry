const { app, BrowserWindow, dialog, shell, safeStorage, nativeTheme, utilityProcess } = require('electron');
const path = require('path');
const os = require('os');
const { createLocalServer } = require('./lib/core');
const { defaultLocalProjects } = require('./lib/agents');
const { loadBuildInfo, reportedVersion } = require('./lib/build-info');
const { IndexClient } = require('./lib/index-client');
const { GoogleOAuth } = require('./lib/google-oauth');
const { Cloud } = require('./lib/cloud');
const { teeConsoleToFile } = require('./lib/log-file');

// The log file. On macOS it is ~/Library/Logs/Scry/scry.log. It has all the
// messages of the app, including sync, sign-in and update errors. The About
// Scry window shows its path.
const LOG_FILE = teeConsoleToFile(path.join(app.getPath('logs'), 'scry.log'));

const BUILD_INFO = {
  ...loadBuildInfo(),
  app: 'mac',
  arch: process.arch,
  electron: process.versions.electron,
  logFile: LOG_FILE,
};

// The settings of the app.
const CONFIG = {
  PORT: 9999,
  HOST: '127.0.0.1',
  DATA_DIR: path.join(os.homedir(), '.jsonl-sessions'),
  SEARCH_DIRS: [path.join(os.homedir(), '.jsonl-sessions')],
  // Read-only projects that show the sessions that coding agents keep on
  // this computer: claude-code-local (~/.claude/projects), codex-local
  // (~/.codex, or CODEX_HOME) and antigravity-local (~/.gemini/antigravity).
  // You can open and search them like synced projects. Each is a source
  // { dir, agent }; lib/agents.js knows the layout and format of each agent.
  LOCAL_PROJECTS: defaultLocalProjects(os.homedir(), process.env),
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
// prefix "plain:".
const secrets = {
  encrypt: (s) => {
    if (!s) return s;
    return safeStorage.isEncryptionAvailable()
      ? 'safe:' + safeStorage.encryptString(s).toString('base64')
      : 'plain:' + s;
  },
  decrypt: (s) => {
    if (!s) return s;
    if (s.startsWith('safe:')) return safeStorage.decryptString(Buffer.from(s.slice(5), 'base64'));
    if (s.startsWith('plain:')) return s.slice(6);
    return null;
  },
};

let cloud = null;
let index = null;

// The window shows the local server of the app (lib/core.js). Thus
// http://127.0.0.1:9999/app also works in a browser while the app runs. The
// local server listens on 127.0.0.1 only and has no sign-in. The scry server
// (server/) is a different server: the app syncs from it.
const UI_URL = `http://${CONFIG.HOST}:${CONFIG.PORT}/app`;

function createWindow() {
  const win = new BrowserWindow({ width: 1200, height: 800 });
  // Links that open a new window (Open in Claude, links in messages) open in
  // the default browser, where the user is signed in to claude.ai.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadURL(UI_URL);
}

app.whenReady().then(async () => {
  const short = BUILD_INFO.commit ? BUILD_INFO.commit.slice(0, 7) : 'local';
  app.setAboutPanelOptions({
    applicationName: 'Scry',
    applicationVersion: BUILD_INFO.version,
    version: `build ${BUILD_INFO.build} · ${short} · ${BUILD_INFO.arch}`,
    credits: BUILD_INFO.builtAt ? `Built ${BUILD_INFO.builtAt}` : 'Development build',
  });
  console.log(`scry: starting ${BUILD_INFO.version} (build ${BUILD_INFO.build}, ${BUILD_INFO.commit || 'local'}) on ${process.platform} ${process.arch}, server ${CONFIG.SERVER_URL}, reporting version ${reportedVersion(BUILD_INFO)}`);
  if (!CONFIG.GOOGLE_CLIENT_ID) console.error('scry: this build has no Google client ID: sign-in, sync and backups are off');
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
  cloud = new Cloud({
    serverUrl: CONFIG.SERVER_URL,
    dataDir: CONFIG.DATA_DIR,
    appDir,
    secrets,
    index,
    deviceName: os.hostname().replace(/\.local$/, ''),
    // "dev" when run from a checkout. The minimum version of the server does
    // not apply to it.
    appVersion: reportedVersion(BUILD_INFO),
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
    await createLocalServer({
      dataDir: CONFIG.DATA_DIR,
      port: CONFIG.PORT,
      host: CONFIG.HOST,
      uiFile: path.join(__dirname, 'public', 'app.html'),
      publicDir: path.join(__dirname, 'public'),
      searchDirs: CONFIG.SEARCH_DIRS,
      localProjects: CONFIG.LOCAL_PROJECTS,
      maxResults: CONFIG.MAX_RESULTS,
      buildInfo: BUILD_INFO,
      index,
      cloud,
    });
  } catch (err) {
    dialog.showErrorBox(
      'Scry could not start',
      err.code === 'EADDRINUSE'
        ? `Port ${CONFIG.PORT} is already in use (is Scry already running?).`
        : err.message
    );
    app.quit();
    return;
  }

  createWindow();

  // Start sync in the background, and index the files that are on disk.
  cloud.start();
  index.update();
  // The agents add to their session folders all the time. Update the index
  // every minute.
  setInterval(() => index.update(), 60 * 1000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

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
