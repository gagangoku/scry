#!/usr/bin/env node
// Downloads smart search's model into models/bge-small-en-v1.5/ (or the
// folder given), for development and tests. The app does not ship the
// model: users download it from the app (Smart search set-up), into its
// data folder. See lib/model-download.js.
//
//   node scripts/fetch-model.js [destination dir]
const path = require('path');
const { downloadModel } = require('../lib/model-download');

const DEST = path.resolve(process.argv[2] || path.join(__dirname, '..', 'models', 'bge-small-en-v1.5'));
let last = -1;
downloadModel(DEST, {
  onProgress: ({ received, total }) => {
    const pct = Math.floor((100 * received) / total);
    if (pct >= last + 10 || pct === 100) { last = pct; console.log(`${pct}%`); }
  },
})
  .then(() => console.log(`model in ${DEST}`))
  .catch((err) => {
    console.error(`fetch-model: ${err.message}`);
    process.exit(1);
  });
