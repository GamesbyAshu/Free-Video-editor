/**
 * menu.js
 * Application menu setup. The editor's own toolbar is the UI, so no
 * File/Edit/View menu bar is shown — this exists as its own module (rather
 * than an inline call in main.js) so a real custom Menu can be dropped in
 * here later without touching app bootstrap code.
 */
const { Menu } = require('electron');

function disableDefaultMenu() {
  Menu.setApplicationMenu(null);
}

module.exports = { disableDefaultMenu };
