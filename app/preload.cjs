/**
 * Preload for the OpenHarn "Add API provider" dialog.
 * Exposes a minimal, typed bridge to the main process.
 */
const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("openharn", {
  /** Validate + save a provider into the user's OpenCode config. */
  saveProvider: (provider) => ipcRenderer.invoke("openharn:save-provider", provider),
  /** Ask the main process to close this dialog (after successful save). */
  closeDialog: () => ipcRenderer.send("openharn:close-add-api"),
})
