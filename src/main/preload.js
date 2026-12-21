const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set(['http:cancel', 'http:clearCookies', 'http:clearHistory', 'http:deleteEnv', 'http:deleteItem', 'http:duplicate', 'http:export', 'http:import', 'http:load', 'http:moveItem', 'http:parseCurl', 'http:pickFile', 'http:saveBody', 'http:saveEnv', 'http:saveItem', 'http:send', 'http:setActive', 'http:setState', 'http:toCurl',
  'welcome:data', 'project:fav', 'welcome:addFolder', 'app:takePendingOpen', 'config:get','config:set', 'config:setIdeState', 'prompt:preview', 'project:add', 'project:remove', 'project:discover', 'project:addPath', 'project:open', 'history:list', 'session:rename','usage:get', 'live:list', 'live:tail', 'live:takeover', 'workflow:state', 'workflow:detail', 'mirror:start', 'usage:history', 'usage:exportCsv', 'usage:plan','pty:spawn', 'fs:list', 'fs:read', 'fs:write', 'fs:create', 'claude:getCleanup', 'claude:setCleanup', 'clipboard:files', 'git:connect', 'update:state', 'update:check', 'update:download', 'update:restart', 'fs:stat', 'fs:mkdir', 'fs:rename', 'fs:trash', 'fs:reveal', 'fs:openDefault', 'fs:openBrowser', 'ide:files', 'ide:search', 'ide:git', 'ide:watch', 'git:head', 'git:sync', 'git:overview', 'git:log', 'git:show', 'git:diff', 'git:stash', 'github:info', 'shell:openGithub', 'shell:openLink', 'path:probe', 'path:open', 'theme:pickImage', 'theme:removeImage', 'theme:export', 'theme:import', 'app:relaunch',
  'db:list', 'db:save', 'db:delete', 'db:duplicate', 'db:reorder', 'db:test', 'db:connect', 'db:disconnect', 'db:explore', 'db:run', 'db:table', 'db:tableScript', 'db:data', 'db:dataCount', 'db:dataSave', 'db:design', 'db:tableOp', 'db:plan', 'db:activity', 'db:kill', 'db:relations', 'db:cancel', 'db:closeTab', 'db:rows', 'db:release', 'db:exportCsv', 'db:analyze', 'db:history', 'db:historyClear', 'db:historyDelete', 'db:saved', 'db:savedSave', 'db:savedDelete', 'db:savedDuplicate', 'db:savedFolder', 'db:savedParams', 'db:getState', 'db:setState', 'db:scanProjects', 'db:importFound',
  'ssh:list', 'ssh:save', 'ssh:delete', 'ssh:duplicate', 'ssh:reorder', 'ssh:getState', 'ssh:setState', 'ssh:pickKey', 'ssh:connect', 'ssh:disconnect', 'ssh:shell', 'ssh:ls', 'ssh:op', 'ssh:localLs', 'ssh:localOp', 'ssh:transfer', 'ssh:xferCancel', 'ssh:xferAnswer', 'ssh:tunnel', 'ssh:rdp', 'sshlog:start', 'sshlog:stop', 'sshlog:prefs', 'sshlog:setPrefs', 'sshlog:save', 'sshagent:list', 'sshagent:stop', 'sshagent:clear', 'light:ready', 'light:read', 'light:write', 'light:mtime', 'light:toProject', 'ide:symbols',
  'ftp:list', 'ftp:save', 'ftp:delete', 'ftp:test', 'ftp:connect', 'ftp:disconnect', 'ftp:ls', 'ftp:op', 'ftp:readText', 'ftp:writeText', 'ftp:getDeploy', 'ftp:setDeploy', 'ftp:upload', 'ftp:download', 'ftp:downloadTo', 'ftp:resolve', 'ftp:resolveRemote', 'ftp:compare', 'ftp:sync', 'ftp:cancel', 'ftp:saved', 'ftp:remoteText', 'ftp:trustKey',
  'docker:call', 'docker:logs', 'docker:logsStop', 'docker:term',
  'db:schemaSnap', 'db:schemaDiff', 'db:schemaScript', 'dbsync:open', 'dbsync:toEditor',
  'db:backupInfo', 'db:backupPick', 'db:backupRun', 'db:backupCancel', 'db:backupReveal', 'db:restorePick', 'db:restoreRun', 'db:schedList', 'db:schedSave', 'db:schedDelete', 'db:schedToggle', 'db:schedRun', 'db:schedLog', 'db:schedOpenFolder', 'db:schedPickFolder', 'win:snap',
  'plugins:list', 'plugins:setEnabled', 'plugins:openDir', 'plugins:remove', 'plugins:addFolder', 'plugins:createSample', 'plugin:storage', 'plugin:fs', 'plugin:shell', 'plugin:stop', 'plugins:log', 'plugins:devSetup', 'plugins:setProjects', 'plugins:addZip', 'plugins:export',
  'runtimes:state', 'runtimes:online', 'runtimes:install', 'runtimes:cancel', 'runtimes:remove', 'runtimes:setDefault', 'runtimes:setPath', 'runtimes:openDir', 'runtimes:resolve', 'runtimes:freePort', 'runtimes:waitPort',
  'gitblame:blame', 'gitblame:history', 'gitblame:diff', 'gitblame:fileAt', 'gitblame:compare',
  'win:detached', 'win:detach', 'win:attach', 'win:takeTabs']);
const SEND = new Set(['app:welcome', 'welcome:open', 'welcome:close', 'welcome:min','pty:write', 'pty:resize', 'pty:kill', 'notify', 'tray:update', 'win:min', 'win:max', 'win:close', 'app:quit', 'mirror:input', 'mirror:stop', 'mirror:scroll', 'win:focusMode', 'win:modeMenu', 'ssh:write', 'ssh:resize', 'ssh:closeShell', 'light:dirty']);
const ON = new Set(['http:changed', 'http:sent', 'open-project', 'projects-changed','pty:data', 'pty:exit', 'hook', 'focus-tab', 'open-settings', 'config-changed', 'win:state', 'live-sessions', 'address-learned', 'mirror:frame', 'mirror:error', 'mirror:exit', 'update:state', 'ide:fs-changed', 'plugin:shell-out', 'plugins:changed', 'win:detached', 'win:set-mode', 'win:tabs', 'ssh:data', 'ssh:exit', 'ssh:closed', 'ssh:xfer', 'ssh:xferAsk', 'ssh:tunnels', 'sshlog:data', 'sshlog:end', 'sshagent:ev', 'light:open', 'docker:log', 'docker:logEnd', 'ftp:state', 'ftp:log', 'ftp:progress', 'ftp:changed', 'agent-access', 'dbsync:prefill', 'db:backupProgress', 'db:schedChanged', 'db:schedEvent', 'runtimes:progress', 'runtimes:changed', 'db:queriesChanged']);

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  lang: (() => { try { return ipcRenderer.sendSync('i18n:lang') || 'tr'; } catch (_) { return 'tr'; } })(), // interface language (src/i18n)
  invoke: (ch, ...args) => (INVOKE.has(ch) ? ipcRenderer.invoke(ch, ...args) : Promise.reject(new Error('blocked: ' + ch))),
  send: (ch, ...args) => { if (SEND.has(ch)) ipcRenderer.send(ch, ...args); },
  // full path of a file dropped from Windows Explorer (File.path is gone in recent Electron)
  pathForFile: f => { try { return webUtils.getPathForFile(f) || ''; } catch (_) { return ''; } },
  on: (ch, fn) => {
    if (!ON.has(ch)) return () => {};
    const l = (_e, ...args) => fn(...args);
    ipcRenderer.on(ch, l);
    return () => ipcRenderer.removeListener(ch, l);
  },
});
