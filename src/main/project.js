/**
 * project.js
 * IPC surface for project file operations. Thin glue: resolves the calling
 * window (for native dialog parenting) and delegates everything else to
 * /src/services/fileService.js and /src/services/projectService.js.
 */
const { ipcMain, BrowserWindow } = require('electron');
const fileService = require('../services/fileService');
const projectService = require('../services/projectService');
const { log } = require('./logger');

function registerProjectIpc() {
  ipcMain.handle('project:open-dialog', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return fileService.chooseOpenProjectPath(win);
  });

  ipcMain.handle('project:save-dialog', (event, defaultName) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return fileService.chooseSaveProjectPath(win, defaultName);
  });

  ipcMain.handle('project:save', async (_event, filePath, data) => {
    try {
      return await projectService.saveProject(filePath, data);
    } catch (err) {
      log.error(`Failed to save project ${filePath}:`, err);
      throw err;
    }
  });

  ipcMain.handle('project:load', async (_event, filePath) => {
    try {
      return await projectService.loadProject(filePath);
    } catch (err) {
      log.error(`Failed to load project ${filePath}:`, err);
      throw err;
    }
  });

  ipcMain.handle('project:get-recents', () => projectService.getRecents());
  ipcMain.handle('project:get-auto-restore-path', () => projectService.getAutoRestorePath());
}

module.exports = { registerProjectIpc };
