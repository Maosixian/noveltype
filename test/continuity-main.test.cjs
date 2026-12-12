'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createRequire}=require('node:module');
const {pathToFileURL}=require('node:url');
const vm=require('node:vm');
const {CloudWorkspace}=require('../app/cloud-workspace.cjs');

// Exercise real main/preload handlers with a deterministic window and clock.
// No real Electron profile, network, system dialog or keyboard is involved.
async function desktop(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'noveltype-main-handoff-'));
 t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('noveltype-main-handoff-'));fs.rmSync(root,{recursive:true,force:true});});
 const appDir=path.resolve(__dirname,'../app');
 const ipcMain=new EventEmitter(),ipcRenderer=new EventEmitter(),methods=new Map(),messages=[],timers=new Set();
 let api,win,workspace,ready;
 const wc=new EventEmitter();
 const event={sender:wc,senderFrame:{url:pathToFileURL(path.join(appDir,'index.html')).href}};
 ipcMain.handle=(name,handler)=>methods.set(name,handler);
 ipcRenderer.invoke=(name,...args)=>methods.get(name)(event,...args);
 ipcRenderer.send=(name,...args)=>ipcMain.emit(name,event,...args);
 wc.send=(name,...args)=>ipcRenderer.emit(name,{sender:wc},...args);
 wc.isCrashed=()=>false;wc.setWindowOpenHandler=()=>{};
 const app=Object.assign(new EventEmitter(),{
  isPackaged:true,getPath:()=>root,requestSingleInstanceLock:()=>true,
  setAppUserModelId(){},setName(){},whenReady:()=>({then:fn=>{ready=fn();}})
 });
 class BrowserWindow extends EventEmitter{
  constructor(options){super();win=this;this.webContents=wc;this.options=options;this.closed=false;}
  loadFile(){}
  close(){let blocked=false;this.emit('close',{preventDefault:()=>{blocked=true;}});if(!blocked)this.closed=true;}
  isDestroyed(){return false;}
 }
 const electron={app,ipcMain,ipcRenderer,BrowserWindow,contextBridge:{exposeInMainWorld:(_,value)=>{api=value;}},
  dialog:{showMessageBox:async(_,message)=>{messages.push(message);return {response:0};}},
  session:{defaultSession:{setPermissionRequestHandler(){}}},net:{fetch:()=>assert.fail('unexpected network request')}};
 class FakeWorkspace extends CloudWorkspace{constructor(args){super(args);workspace=this;}}
 for(const filename of ['main.cjs','preload.cjs']){
  const source=path.join(appDir,filename),localRequire=createRequire(source);
  vm.runInNewContext(fs.readFileSync(source,'utf8'),{
   __dirname:appDir,process:{platform:'win32',env:{}},
   require:name=>name==='electron'?electron:name==='./cloud-workspace.cjs'?{CloudWorkspace:FakeWorkspace}:localRequire(name),
   setTimeout:(fn,ms)=>{const timer={fn,ms,unref(){}};timers.add(timer);return timer;},clearTimeout:timer=>timers.delete(timer)
  },{filename:source});
 }
 await ready;
 const fire=async ms=>{
  const timer=[...timers].find(item=>item.ms===ms);assert.ok(timer,'expected timer '+ms);
  timers.delete(timer);await timer.fn();await new Promise(resolve=>setImmediate(resolve));
 };
 return {api,win,workspace,fire,messages,methods,event,ipcRenderer};
}

test('a half-finished login blocks old-account writes, additional account operations and a close-triggered save',async t=>{
 const {api,win,workspace,messages}=await desktop(t);
 const bookId=workspace.library.state.activeBookId;
 let entered,release;
 const pending=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 workspace.login=async()=>{workspace.library.saveProgress({bookId,position:0,draft:'Account B'});entered();await gate;};
 let attempts=0;
 api.onBeforeClose(async()=>{attempts++;await api.saveProgress({bookId,position:0,draft:'Account A'});});
 const switching=api.login({});await pending;
 try{
  win.close();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(attempts,0);assert.equal(win.closed,false);
  assert.match(messages[0].message,/账号/);
  await assert.rejects(api.logout(),/账号/);
  await assert.rejects(api.saveProgress({bookId,position:0,draft:'Account A'}),/账号/);
  assert.equal(workspace.library._book(bookId).draft,'Account B');
 }finally{release();await switching;}
});

test('failed and timed-out close attempts release the editor and stale replies do not close a later session',async t=>{
 const {api,win,fire}=await desktop(t);
 const attempts=[];let cancelled=0;
 api.onCloseCancelled(()=>{cancelled++;});
 api.onBeforeClose(async()=>new Promise((resolve,reject)=>attempts.push({resolve,reject})));
 win.close();attempts[0].reject();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(cancelled,1);assert.equal(win.closed,false);
 win.close();await fire(4000);
 assert.equal(cancelled,2);assert.equal(win.closed,false);
 win.close();attempts[1].resolve();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(win.closed,false);
 attempts[2].resolve();await new Promise(resolve=>setImmediate(resolve));assert.equal(win.closed,true);
});

test('automatic pushes report only public account status on success and failure and stop on expired login',async t=>{
 const {api,workspace,fire,methods,event,win}=await desktop(t);
 assert.equal(win.options.webPreferences.sandbox,true);
 assert.equal(win.options.webPreferences.contextIsolation,true);
 assert.equal(win.options.webPreferences.nodeIntegration,false);
 const foreign={...event,senderFrame:{url:'https://invalid.example'}};
 assert.equal((await methods.get('novel:pollContinuity')(foreign)).ok,false);
 assert.equal((await methods.get('novel:applyContinuity')(foreign,{})).ok,false);
 const bookId=workspace.library.state.activeBookId,statuses=[];
 api.onAccountStatus((...args)=>{assert.equal(args.length,1);statuses.push(args[0]);});
 workspace.connected=()=>true;
 workspace.client.session={user:{id:'synthetic'},serverUrl:'https://fixture.invalid',encryptedToken:'never-send'};
 workspace.client.accountDir=workspace.root;
 workspace.client.metadata={cursor:0,lastSyncedAt:null};
 workspace.client.outbox=()=>[{kind:'progress',key:bookId,value:{draft:'never-send'}}];
 workspace.client.conflicts=()=>[];
 workspace.changed=(_kind,_key,action)=>action();
 let calls=0;
 workspace.sync=async()=>{
  calls++;
  if(calls===2){workspace.client.authRequired=true;workspace.error='登录已失效';throw Error('never-send');}
  return workspace.status();
 };
 await api.saveProgress({bookId,position:0,draft:'A'});await fire(1100);
 assert.equal(statuses[0].user.id,'synthetic');assert.equal(statuses[0].error,'');
 await api.saveProgress({bookId,position:0,draft:'AB'});await fire(1100);
 assert.equal(statuses[1].authRequired,true);assert.match(statuses[1].error,/登录/);
 assert.ok(!JSON.stringify(statuses).includes('never-send'));
 await api.saveProgress({bookId,position:0,draft:'ABC'});
 assert.equal((await api.pollContinuity()).ready,false);assert.equal(calls,2);
});
