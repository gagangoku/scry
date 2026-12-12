// Settings of the Mac app, in one place. Change a value here; other files
// read it from here and do not repeat it.

module.exports = {
  // How often the app asks the server (GET /mac/version) for the update
  // policy, in milliseconds. It also asks at launch and each time the server
  // sends 426.
  updateCheckIntervalMs: 30 * 1000,
};
