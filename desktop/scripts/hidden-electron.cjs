/**
 * Run before app.whenReady(). Hiding the Dock icon after launch can be too
 * late to prevent macOS switching Spaces. Keep each window at show: false.
 *
 * @param {Electron.App} app
 */
module.exports = function configureHiddenElectron(app) {
  if (process.platform !== "darwin") return;
  app.setActivationPolicy("accessory");
  app.on("browser-window-created", (_event, window) => {
    window.setFocusable(false);
  });
};
