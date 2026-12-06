#!/usr/bin/env node
// Downloads the smart search model into models/bge-small-en-v1.5/ (or into
// the folder that you give), for development and tests. The model is not in
// the app. Users download it in the app (smart search set-up) into the data
// folder of the app. See lib/model-download.js.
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
