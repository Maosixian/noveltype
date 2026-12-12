'use strict';
const {app,BrowserWindow,ipcMain,dialog,safeStorage,shell,session,net}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const {Library}=require('./library.cjs');
const {translateText,testConnection,validateSettings}=require('./translation.cjs');
const {SettingsStore,decodeText}=require('./security.cjs');
const {AlignmentCache,validateAlignment}=require('./alignment.cjs');
const {getDemoAlignment}=require('./demo-alignment.cjs');
const {preparePassage}=require('./practice.cjs');
const {GameStore}=require('./game-store.cjs');
const {GameContentRegistry}=require('./game-content.cjs');
const {saveRaceResult}=require('./race-results.cjs');
const {saveReadingProgress}=require('./progress-save.cjs');
const {CloudWorkspace}=require('./cloud-workspace.cjs');
const entry=path.join(__dirname,'index.html');
const entryUrl=pathToFileURL(entry).href;
let win,library,settings,alignmentCache,busy=false,closing=false,closePending=false,closeTimer;
let accountChanging=false,closeAttempt=0,awaitingClose=0;
let gameStore;
let cloud,pushTimer;
const gameContentRegistry=new GameContentRegistry();
const games=()=>gameStore||(gameStore=new GameStore(app.getPath('userData')));
if(!app.isPackaged&&process.env.NOVELTYPE_TEST_DATA)app.setPath('userData',process.env.NOVELTYPE_TEST_DATA);
app.setName('NovelType');
if(process.platform==='win32')app.setAppUserModelId('io.github.maosixian.noveltype');
const lock=app.requestSingleInstanceLock();
if(!lock)app.quit();
app.on('second-instance',()=>{if(win){if(win.isMinimized())win.restore();win.focus();}});
const state=()=>({...library.getState(cloud?.connected()?cloud.settings:settings.public()),account:cloud?.status()});
async function withAccount(action){
  if(busy||closing||closePending)throw new Error('请等当前翻译或账号操作完成后再试。');
  // Reserve the account before the first await. The workspace may switch
  // Library while the renderer still displays the previous account.
  accountChanging=true;busy=true;
  try{
    if(cloud.syncing)await cloud.syncing.catch(()=>{});
    return await action();
  }finally{accountChanging=false;busy=false;}
}
function sameWorkspace(original){
  if(accountChanging||original!==library||closing||closePending)throw new Error('账号或书库已切换，请重新打开文件。');
}
function canUpload(epoch){
  return !accountChanging&&cloud?.connected()&&!cloud.authRequired&&cloud.client.epoch===epoch;
}
async function pushChanges(epoch){
  if(!canUpload(epoch))return;
  try{
    // The in-flight request may already be past its upload phase.
    if(cloud.syncing)await cloud.syncing;
    if(canUpload(epoch)&&cloud.client.outbox().some(op=>!op.dependsOn))await cloud.sync();
  }catch{/* The workspace records a public error and keeps the durable queue. */}
  if(!closing&&!closePending&&!accountChanging&&cloud.connected()&&cloud.client.epoch===epoch&&!win.isDestroyed()){
    win.webContents.send('novel:account-status',cloud.status());
  }
}
function scheduleUpload(){
  if(!cloud?.connected()||cloud.authRequired||pushTimer||closing||closePending)return;
  const epoch=cloud.client.epoch;
  // Throttle without postponing indefinitely while the user keeps typing.
  pushTimer=setTimeout(()=>{
    pushTimer=null;
    if(!closing&&!closePending)void pushChanges(epoch);
  },1100);
  pushTimer.unref();
}
async function finishUploads(){
  clearTimeout(pushTimer);pushTimer=null;
  if(!cloud.connected()||!cloud.client.outbox().some(op=>!op.dependsOn))return;
  // Local saving has already succeeded. Bound the wait when offline; the
  // durable outbox replays on the next launch if the server did not answer.
  let timer;
  try{
    const deadline=new Promise(resolve=>{timer=setTimeout(resolve,1800);});
    await Promise.race([pushChanges(cloud.client.epoch),deadline]);
  }finally{clearTimeout(timer);}
}
function change(kind,key,fn){
  if(!cloud?.connected())return fn();
  const result=cloud.changed(kind,key,fn);scheduleUpload();return result;
}
function bind(name,fn){ipcMain.handle('novel:'+name,async(event,payload)=>{
  if(!win||event.sender!==win.webContents||event.senderFrame?.url!==entryUrl)return {ok:false,error:'不允许的操作来源。'};
  if(accountChanging)return {ok:false,error:'正在处理账号操作，请完成后再试。'};
  try{return {ok:true,value:await fn(payload)};}catch(error){return {ok:false,error: error.code&&/^E[A-Z]+$/.test(error.code)?'无法读写本机文件，请检查磁盘空间和文件权限。':(error.message||'操作失败，请重试。')};}
});}
function cancelClose(){
  awaitingClose=0;closePending=false;
  if(!win.isDestroyed())win.webContents.send('novel:close-cancelled');
}
function register(){
  ipcMain.on('novel:close-ready',async(event,ok,attempt)=>{
    if(!win||event.sender!==win.webContents||event.senderFrame?.url!==entryUrl||!closePending||!awaitingClose||attempt!==awaitingClose)return;
    awaitingClose=0;clearTimeout(closeTimer);
    if(ok){await finishUploads();closing=true;win.close();}
    else{cancelClose();void dialog.showMessageBox(win,{type:'error',message:'练习进度未能保存，请重试。',buttons:['返回软件']});}
  });
  bind('getState',state);
  bind('getAccount',()=>cloud.status());
  bind('pollContinuity',async()=>{
    if(busy||closing||closePending||!cloud.connected())return {account:cloud.status(),ready:false,token:null,needsRefresh:false};
    return cloud.pollContinuity();
  });
  bind('applyContinuity',input=>{
    if(busy||closing||closePending)return {account:cloud.status(),applied:false};
    return cloud.applyContinuity(input);
  });
  bind('login',input=>withAccount(async()=>{await cloud.login(input);return state();}));
  bind('logout',()=>withAccount(async()=>{await cloud.logout();return state();}));
  bind('syncAccount',()=>withAccount(async()=>{await cloud.sync({apply:true});return state();}));
  bind('resolveSync',input=>withAccount(async()=>{cloud.resolve(input);await cloud.sync({apply:true});return state();}));
  bind('uploadLocalSettings',()=>withAccount(async()=>{if(!cloud.connected())throw new Error('请先登录账号。');const value=await cloud.client.saveSettings({...settings.public(),apiKey:settings.key()});return cloud.savePublic(value);}));
  bind('getGameData',({bookId}={})=>{const content=gameContentRegistry.issue(library.state,bookId);return {...content,progress:games().get(content.bookId)};});
  bind('getGamePassage',({bookId,index}={})=>gameContentRegistry.issuePassage(library.state,bookId,index));
  bind('saveGameResult',input=>saveRaceResult({directory:cloud.directory(),library,games:games(),registry:gameContentRegistry,change,input}));
  bind('importText',input=>{library.importText(input);if(cloud.connected()){cloud.publishBook(library.state.activeBookId);scheduleUpload();}return state();});
  bind('selectBook',id=>{change('selection','active',()=>library.selectBook(id));return state();});
  bind('saveProgress',input=>{const ack=saveReadingProgress({library,cloud,input});scheduleUpload();return ack;});
  bind('setTranslation',input=>{change('chunk',`${input.bookId}:${Math.floor(input.index/128)}`,()=>library.setTranslation(input));return state();});
  bind('getAlignment',({bookId,index}={})=>{const segment=library.getSegment(bookId,index);return segment.translation?alignmentCache.get(segment.source,segment.translation):null;});
  bind('preparePassage',async({bookId,index,retryFailed=false}={})=>{
    if(busy)throw new Error('已有 AI 请求进行中，请稍候。');
    busy=true;
    try{
      if(cloud.connected()){
        const before=library.getSegment(bookId,index),cached=before.translation&&alignmentCache.get(before.source,before.translation);
        if(cached)return {translation:before.translation,alignment:cached,cached:true};
        await cloud.sync();const result=await cloud.client.prepare({bookId,index,retryFailed:retryFailed===true});
        const current=library.getSegment(bookId,index);
        if(current.source!==before.source||current.translation!==before.translation||(before.translation&&before.translation!==result.translation))throw new Error('段落内容已变化，请同步后重试。');
        validateAlignment(before.source,result.translation,result.alignment);
        if(!before.translation)library.setTranslation({bookId,index,translation:result.translation});
        alignmentCache.set(before.source,result.translation,result.alignment);return result;
      }
      return await preparePassage({library,cache:alignmentCache,bookId,index,getCredentials:()=>({settings:settings.public(),apiKey:settings.key()}),fetchImpl:(url,options)=>net.fetch(url,options)});
    }
    finally{busy=false;}
  });
  bind('saveSettings',input=>withAccount(async()=>{validateSettings(input);return cloud.connected()?cloud.savePublic(await cloud.client.saveSettings(input)):settings.save(input);}));
  bind('importFile',async()=>{
    const original=library;
    const pick=await dialog.showOpenDialog(win,{title:'导入中文小说',properties:['openFile'],filters:[{name:'TXT 文本',extensions:['txt']}]});
    if(pick.canceled)return null;
    sameWorkspace(original);
    const file=pick.filePaths[0];if(path.extname(file).toLowerCase()!=='.txt')throw new Error('第一版支持 TXT 文件，请先将小说另存为 TXT。');
    if(fs.statSync(file).size>10*1024*1024)throw new Error('请选择 10 MB 以内的 TXT 文件。');
    library.importText({title:path.basename(file,path.extname(file)),text:decodeText(fs.readFileSync(file))});if(cloud.connected()){cloud.publishBook(library.state.activeBookId);scheduleUpload();}return state();
  });
  bind('translate',async({bookId,index}={})=>{
    if(cloud.connected())throw new Error('账号模式请使用开始连续练习，由服务器准备翻译和中文对照。');
    const segment=library.getSegment(bookId,index);
    if(segment.translation)return {translation:segment.translation,cached:true};
    if(busy)throw new Error('已有翻译请求进行中，请稍候。');
    const apiKey=settings.key();busy=true;
    try {const translation=await translateText({source:segment.source,settings:settings.public(),apiKey,fetchImpl:(url,options)=>net.fetch(url,options)});const current=library.getSegment(bookId,index);if(current.source!==segment.source||current.translation)throw new Error('段落内容已更改，请重新打开当前段落。');library.setTranslation({bookId,index,translation});return {translation,cached:false};}
    finally{busy=false;}
  });
  bind('testConnection',async()=>{if(busy)throw new Error('已有请求进行中，请稍候。');busy=true;try{return cloud.connected()?await cloud.client.testConnection():await testConnection({settings:settings.public(),apiKey:settings.key(),fetchImpl:(url,options)=>net.fetch(url,options)});}finally{busy=false;}});
  bind('exportBackup',async()=>{
    const original=library;
    const pick=await dialog.showSaveDialog(win,{title:'导出书库备份（不含密钥）',defaultPath:'NovelType-backup.json',filters:[{name:'NovelType 备份',extensions:['json']}]});
    if(pick.canceled)return null;
    sameWorkspace(original);
    fs.writeFileSync(pick.filePath,JSON.stringify(library.exportData(),null,2),'utf8');return state();
  });
  bind('importBackup',async()=>{
    const original=library;
    if(cloud.connected())throw new Error('请先退出账号，在本机模式中恢复备份；云端数据不会被备份静默覆盖。');
    if(busy)throw new Error('请等翻译完成后再导入备份。');
    const pick=await dialog.showOpenDialog(win,{title:'恢复书库备份',properties:['openFile'],filters:[{name:'NovelType 备份',extensions:['json']}]});
    if(pick.canceled)return null;
    if(fs.statSync(pick.filePaths[0]).size>80*1024*1024)throw new Error('备份过大，最多支持 80 MB。');
    let data;try{data=JSON.parse(fs.readFileSync(pick.filePaths[0],'utf8'));}catch{throw new Error('备份不是有效的 JSON 文件。');}
    const confirm=await dialog.showMessageBox(win,{type:'question',buttons:['取消','恢复备份'],defaultId:0,cancelId:0,title:'恢复书库',message:'恢复备份会替换当前书库和进度。',detail:'当前书库会先自动备份到数据目录，API 设置保持不变。'});
    if(confirm.response!==1)return null;
    sameWorkspace(original);
    fs.writeFileSync(path.join(app.getPath('userData'),'before-restore-'+Date.now()+'.json'),JSON.stringify(library.exportData()));library.importData(data);return state();
  });
  bind('openDataFolder',async()=>{const error=await shell.openPath(cloud.directory());if(error)throw new Error('无法打开数据目录。');});
}
async function create(){
  try{
    settings=new SettingsStore(app.getPath('userData'),safeStorage);
    cloud=new CloudWorkspace({directory:app.getPath('userData'),cipher:safeStorage,fetchImpl:(url,options)=>net.fetch(url,options),onSwitch:(l,g,c)=>{library=l;gameStore=g;alignmentCache=c;}});cloud.open();
    register();
    session.defaultSession.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
    win=new BrowserWindow({width:1380,height:930,minWidth:880,minHeight:680,title:'NovelType · 逐页',backgroundColor:'#f5f5f7',autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',(event,url)=>{if(url!==entryUrl)event.preventDefault();});
    win.on('close',async event=>{
      if(closing||win.webContents.isCrashed())return;
      event.preventDefault();if(closePending)return;closePending=true;
      if(accountChanging){
        await dialog.showMessageBox(win,{type:'info',message:'正在处理账号操作，请完成后再关闭。',buttons:['返回软件']});
        cancelClose();return;
      }
      if(busy){const pick=await dialog.showMessageBox(win,{type:'question',message:'AI 请求仍在进行。',detail:'建议等待结果保存。现在退出会丢失本次结果，服务商仍可能计费。',buttons:['继续等待','仍然退出'],defaultId:0,cancelId:0});if(pick.response!==1){cancelClose();return;}}
      awaitingClose=++closeAttempt;
      win.webContents.send('novel:before-close',awaitingClose);
      closeTimer=setTimeout(async()=>{
        awaitingClose=0;
        const pick=await dialog.showMessageBox(win,{type:'warning',message:'保存进度没有及时响应。',detail:'返回软件可以继续等待；直接退出可能丢失最后输入的几个字符。',buttons:['返回软件','直接退出'],defaultId:0,cancelId:0});
        if(pick.response===1){closing=true;win.close();}else cancelClose();
      },4000);
    });
    await win.loadFile(entry);
    // Foreground and online polling are renderer-owned. The main process
    // also pushes locally saved edits while background timers are throttled.
  }catch{const result=await dialog.showMessageBox({type:'error',title:'NovelType 启动失败',message:'无法读取本机书库或设置，原数据已保留。',detail:'请先复制整个数据目录备份。请成套保留 library 开头的书库、备份和进度日志文件，不要只替换单个文件；可联系维护者检查或恢复已导出的完整书库。设置损坏时可将 settings.json 改名后重新输入 Key。\n数据目录：'+app.getPath('userData'),buttons:['退出','打开数据目录'],defaultId:0});if(result.response===1)await shell.openPath(app.getPath('userData'));app.quit();}
}
if(lock)app.whenReady().then(create);
app.on('window-all-closed',()=>app.quit());

