import { contextBridge, ipcRenderer } from 'electron';
import type { HostServices } from '../ui/host';
const invoke = (command: string, payload?: unknown) =>
  ipcRenderer.invoke('trax:command', { version: 1, command, payload });
const api: HostServices = {
  setMode: (mode) => invoke('set-mode', mode),
  setNativeRoles: (roles) => invoke('set-native-roles', roles),
  approveNativeCopy: () => invoke('approve-native-copy'),
  nativePlayback: (action, range, taskId) => invoke('native-playback', { action, range, taskId }),
  nativeSourcePlayback: (action, range) => invoke('native-source-playback', { action, range }),
  nativeSelectionSupport: () => invoke('native-selection-support'),
  snapshot: () => invoke('snapshot'),
  plan: (intent) => invoke('plan', intent),
  planRequest: (request) => invoke('plan-request', request),
  cancelPlanRequest: (requestId) => invoke('cancel-plan-request', { requestId }),
  apply: (id) => invoke('apply', id),
  stop: (id) => invoke('stop', id),
  restore: (id) => invoke('restore', id),
  keep: (id) => invoke('keep', id),
  auditioned: (id) => invoke('auditioned', id),
  chooseAudio: () => invoke('choose-audio'),
  readAudio: (id) => invoke('read-audio', id),
  chooseFolder: () => invoke('choose-folder'),
  library: () => invoke('library'),
  catalogStatus: () => invoke('catalog-status'),
  chooseCatalog: () => invoke('choose-catalog'),
  approveCatalogFolder: () => invoke('approve-catalog-folder'),
  searchCatalog: (query) => invoke('catalog-search', query),
  importCatalog: (id) => invoke('catalog-import', id),
  connection: () => invoke('connection'),
  preferences: () => invoke('preferences'),
  savePreferences: (value) => invoke('save-preferences', value),
  compact: (value) => invoke('compact', value),
  exportFixture: () => invoke('export-fixture'),
  providerStatus: () => invoke('provider-status'),
  saveProvider: (value) => invoke('save-provider', value),
  nativeAuthorization: () => invoke('native-authorization'),
  onChanged: (listener) => {
    const wrapped = () => listener();
    ipcRenderer.on('trax:changed', wrapped);
    return () => ipcRenderer.removeListener('trax:changed', wrapped);
  },
};
contextBridge.exposeInMainWorld('trax', api);
