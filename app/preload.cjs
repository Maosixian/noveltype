'use strict';
const {contextBridge,ipcRenderer}=require('electron');
const methods=['getState','getAccount','login','logout','syncAccount','resolveSync','uploadLocalSettings','getGameData','getGamePassage','saveGameResult','importText','importFile','selectBook','saveProgress','translate','getAlignment','preparePassage','setTranslation','saveSettings','testConnection','exportBackup','importBackup','openDataFolder'];
const api={};
methods.push('pollContinuity','applyContinuity');
for(const method of methods){api[method]=async payload=>{const result=await ipcRenderer.invoke('novel:'+method,payload);if(!result.ok)throw new Error(result.error);return result.value;};}
api.onBeforeClose=handler=>{ipcRenderer.on('novel:before-close',async(_event,attempt)=>{try{await handler();ipcRenderer.send('novel:close-ready',true,attempt);}catch{ipcRenderer.send('novel:close-ready',false,attempt);}});};
api.onCloseCancelled=handler=>{ipcRenderer.on('novel:close-cancelled',()=>handler());};
api.onAccountStatus=handler=>{ipcRenderer.on('novel:account-status',(_event,status)=>handler(status));};
contextBridge.exposeInMainWorld('novel',Object.freeze(api));
