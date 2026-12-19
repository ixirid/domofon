'use strict';
// Мост между страницей и программой. Страница получает только перечисленные вызовы.
const { contextBridge, ipcRenderer } = require('electron');

const CALLS = [
  'setup:suggest', 'setup:pick', 'setup:inspect', 'setup:finish', 'setup:password',
  'shell:state', 'shell:retry', 'shell:quit', 'shell:logs', 'shell:changeDir',
  'app:get', 'app:save', 'app:restart', 'app:quit', 'app:credentials',
  'app:pickDir', 'app:openDir', 'app:moveData', 'app:pickFile',
  'app:logs', 'app:openLogs',
  'backup:list', 'backup:create', 'backup:restore', 'backup:pickRestore',
  'tunnel:set', 'app:openExternal', 'app:copy'
];
const EVENTS = ['server:status', 'tunnel:change', 'app:notice'];

const api = { isDesktop: true, platform: process.platform };
for (const c of CALLS) api[c.replace(/[:]/g, '_')] = (...a) => ipcRenderer.invoke(c, ...a);
api.on = (ev, cb) => {
  if (!EVENTS.includes(ev) || typeof cb !== 'function') return () => {};
  const h = (_e, d) => cb(d);
  ipcRenderer.on(ev, h);
  return () => ipcRenderer.removeListener(ev, h);
};

contextBridge.exposeInMainWorld('desktop', api);
