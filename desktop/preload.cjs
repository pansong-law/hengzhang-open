const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld(
  "hengzhang",
  Object.freeze({
    revealData: () => ipcRenderer.invoke("hengzhang:reveal-data"),
    openHomepage: () => ipcRenderer.invoke("hengzhang:open-homepage"),
    openAiKeyUrl: (url) =>
      ipcRenderer.invoke("hengzhang:open-ai-key-url", url),
    openQuickLink: (url) =>
      ipcRenderer.invoke("hengzhang:open-quick-link", url),
    updateStatus: () => ipcRenderer.invoke("hengzhang:updates:status"),
    checkUpdates: () => ipcRenderer.invoke("hengzhang:updates:check"),
    setAutomaticUpdates: (value) =>
      ipcRenderer.invoke("hengzhang:updates:automatic", value),
    dismissUpdate: () => ipcRenderer.invoke("hengzhang:updates:dismiss"),
    downloadUpdate: () => ipcRenderer.invoke("hengzhang:updates:download"),
    openUpdateDownload: () => ipcRenderer.invoke("hengzhang:updates:download"),
    openUpdateInstaller: () => ipcRenderer.invoke("hengzhang:updates:install"),
    openUpdateReleasePage: () =>
      ipcRenderer.invoke("hengzhang:updates:release-page"),
    onUpdateState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("hengzhang:update-state", listener);
      return () =>
        ipcRenderer.removeListener("hengzhang:update-state", listener);
    },
    onResume: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("hengzhang:resume", listener);
      return () => ipcRenderer.removeListener("hengzhang:resume", listener);
    },
    onShowUpdates: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("hengzhang:show-updates", listener);
      return () =>
        ipcRenderer.removeListener("hengzhang:show-updates", listener);
    },
  }),
);
