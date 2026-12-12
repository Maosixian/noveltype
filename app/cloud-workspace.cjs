'use strict';
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {CloudClient}=require('./cloud-client.cjs');
const {Library}=require('./library.cjs');
const {GameStore}=require('./game-store.cjs');
const {AlignmentCache}=require('./alignment.cjs');
const {getDemoAlignment}=require('./demo-alignment.cjs');
const {libraryEntities,hydrateLibrary,applyChanges,progress,chunk,planContinuity,applyContinuityPlan}=require('./cloud-library.cjs');
function save(file,value){const tmp=file+'.tmp';let fd;try{fs.mkdirSync(path.dirname(file),{recursive:true});fd=fs.openSync(tmp,'w',0o600);fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,file);}finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}}
class CloudWorkspace{
 constructor({directory,cipher,fetchImpl,onSwitch,allowHttpForTests=false}){
  this.root=directory;this.client=new CloudClient({directory:path.join(directory,'cloud-account'),cipher,fetchImpl,allowHttpForTests});this.onSwitch=onSwitch||(()=>{});this.error='';this.syncing=null;
 }
 connected(){return !!this.client.session;}
 get authRequired(){return this.connected()&&!!this.client.authRequired;}
 directory(){return this.connected()?this.client.accountDirectory():this.root;}
 status(){
  const p=this.client.public();
  const conflictItems=p.connected?this.client.conflicts().map(({mutationId,kind,key,current})=>{
   const item={mutationId,kind,key};
   if(kind==='progress'){
    const local=this.library.state.books.find(book=>book.id===key);
    let remote=current?.value;
    try{remote=this.client.getEntity(kind,key)?.value??remote;}catch{/* Keep the conflict visible even if the staging cache is damaged. */}
    for(const [name,record] of [['local',local],['remote',remote]]){
     item[name+'Position']=Number.isInteger(record?.position)?record.position:null;
     item[name+'DraftLength']=typeof record?.draft==='string'?Array.from(record.draft).length:null;
    }
   }
   return item;
  }):[];
  return {...p,authRequired:this.authRequired,error:this.authRequired?'登录已失效，请重新登录。本机记录已保留。':this.error,conflictItems};
 }
 open(){
  this.continuityOffer=null;
  const dir=this.directory();this.library=new Library(dir);this.games=new GameStore(dir);const disk=new AlignmentCache(dir);
  this.cache={get:(s,t)=>disk.get(s,t)||getDemoAlignment(s,t),set:(...args)=>disk.set(...args)};
  this.settingsFile=path.join(dir,'server-settings.json');const settingsSaved=fs.existsSync(this.settingsFile);
  this.settings=settingsSaved?JSON.parse(fs.readFileSync(this.settingsFile,'utf8')):{provider:'glm',baseUrl:'https://open.bigmodel.cn/api/paas/v4',model:'glm-5.3',hasKey:false};
  this.persistedSettings=settingsSaved?JSON.stringify(this.settings):null;
  // This index belongs to the opened Library, not the remote staging cache.
  // Load it once per account so draft saves never parse the whole sync history.
  const appliedFile=path.join(dir,'cloud-applied.json');
  this.appliedRevisions=fs.existsSync(appliedFile)?JSON.parse(fs.readFileSync(appliedFile,'utf8')):{};
  this.onSwitch(this.library,this.games,this.cache);this.recoverDirty();
 }
 savePublic(settings){
  const next={provider:settings.provider,baseUrl:settings.baseUrl,model:settings.model,hasKey:!!settings.hasKey},serialized=JSON.stringify(next);
  // Track the last successful commit, not the mutable public settings object.
  // Polling unchanged settings needs no disk write, but a missing file still does.
  if(serialized!==this.persistedSettings||!fs.existsSync(this.settingsFile)){save(this.settingsFile,next);this.persistedSettings=serialized;}
  this.settings=next;return this.settings;
 }
 dirtyFile(){return path.join(this.directory(),'cloud-dirty.json');}
 appliedFile(){return path.join(this.directory(),'cloud-applied.json');}
 applied(){return this.appliedRevisions;}
 saveApplied(revisions){save(this.appliedFile(),revisions);this.appliedRevisions=revisions;}
 enqueue(kind,key,value){return this.client.enqueue(kind,key,value,{baseRevision:this.applied()[`${kind}/${key}`]||0});}
 mark(kind,key){if(!this.connected())return;this.continuityOffer=null;const file=this.dirtyFile(),rows=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[];if(!rows.some(e=>e.kind===kind&&e.key===key)){rows.push({kind,key,baseRevision:this.applied()[`${kind}/${key}`]||0});save(file,rows);}}
 value(kind,key){
  if(kind==='selection')return {bookId:this.library.state.activeBookId};
  if(kind==='games')return this.games.get(key);
  if(kind==='chunk'){const cut=key.lastIndexOf(':'),id=key.slice(0,cut),index=Number(key.slice(cut+1))*128;return chunk(this.library._book(id),index);}
  if(kind==='progress')return progress(this.library._book(key));
  throw new Error('同步记录类型不正确。');
 }
 recoverDirty(){if(!this.connected()||!fs.existsSync(this.dirtyFile()))return;const rows=JSON.parse(fs.readFileSync(this.dirtyFile(),'utf8'));for(const row of rows)this.client.enqueue(row.kind,row.key,this.value(row.kind,row.key),{baseRevision:row.baseRevision??this.applied()[`${row.kind}/${row.key}`]??0});fs.unlinkSync(this.dirtyFile());}
 changed(kind,key,action){this.mark(kind,key);const result=action();this.recoverDirty();return result;}
 publishAlignments(book){for(const [index,segment] of book.segments.entries()){if(!segment.translation)continue;const alignment=this.cache.get(segment.source,segment.translation);if(alignment)this.enqueue('alignment',`${book.id}:${index}`,{source:segment.source,translation:segment.translation,alignment});}}
 publishLocal(){for(const e of libraryEntities(this.library.exportData(),this.games))this.enqueue(e.kind,e.key,e.value);this.enqueue('games','sample',this.games.get('sample'));for(const book of this.library.state.books)this.publishAlignments(book);}
 publishBook(bookId){const book=this.library._book(bookId);for(const e of libraryEntities({books:[book],activeBookId:bookId},this.games))this.enqueue(e.kind,e.key,e.value);this.publishAlignments(book);}
 async sync({apply=false}={}){
  if(!this.connected())return this.status();if(this.syncing)return this.syncing;
  this.continuityOffer=null;
  this.syncing=(async()=>{
   this.recoverDirty();let response,turns=0;
   do{response=await this.client.sync(async incoming=>{if(incoming.accepted.length){const applied={...this.applied()};for(const e of incoming.accepted)applied[`${e.kind}/${e.key}`]=Math.max(applied[`${e.kind}/${e.key}`]||0,e.revision);this.saveApplied(applied);}});if(++turns>3000)throw new Error('本轮同步内容较多，请再次同步。');}while(response.hasMore||this.client.outbox().some(op=>!op.dependsOn));
   if(apply&&this.client.conflicts().length){
    // One unresolved book must not hide another book's explicit choice.
    // This is a paused manual operation, so no renderer offer is needed.
    const plan=planContinuity(this.library,this.client,this.applied());
    if(plan.entities.length)this.commitContinuity(plan);
   }else if(apply){
    const entities=this.client.entities(),books=entities.filter(e=>e.kind==='book');
    const newBook=books.some(e=>!this.library.state.books.some(b=>b.id===e.key));
    const appliedFile=this.appliedFile();
    const applied={...this.applied()};
    const unseen=entities.filter(e=>(applied[`${e.kind}/${e.key}`]||0)<e.revision);
    if(newBook||!fs.existsSync(appliedFile))hydrateLibrary(this.library,this.games,this.cache,entities);else applyChanges(this.library,this.games,this.cache,unseen);
    for(const e of entities)applied[`${e.kind}/${e.key}`]=e.revision;
    this.saveApplied(applied);
   }
   this.savePublic(await this.client.settings());this.error='';return this.status();
  })().catch(error=>{this.error=error.message;throw error;}).finally(()=>{this.syncing=null;});return this.syncing;
 }
 // Polling never moves a live editor. Only the renderer can confirm it is
 // idle, using an opaque one-use offer bound to this account and bookmark.
 async pollContinuity(){
  this.continuityOffer=null;
  const epoch=this.client.epoch;
  const empty=()=>({account:this.status(),ready:false,token:null,needsRefresh:false});
  if(!this.connected()||this.authRequired)return empty();
  await this.sync();
  if(!this.connected()||this.client.epoch!==epoch||this.syncing)return empty();
  let plan;
  try{plan=planContinuity(this.library,this.client,this.applied());}
  catch(error){this.error='无法核对云端进度，已保留本机内容。';throw error;}
  const token=plan.entities.length?randomUUID():null;
  if(token){
   const {activeBookId}=this.library.state;
   const {position,draft}=this.library._book(activeBookId);
   this.continuityOffer={token,epoch,plan,bookId:activeBookId,position,draft};
  }
  return {...empty(),ready:!!token,token,needsRefresh:plan.needsRefresh,settings:this.publicSettings()};
 }
 publicSettings(){
  const {provider,baseUrl,model,hasKey}=this.settings;
  return {provider,baseUrl,model,hasKey:!!hasKey};
 }
 commitContinuity(plan){
  const delta=applyContinuityPlan(this.library,this.games,this.cache,plan);
  const applied={...this.applied()};
  for(const e of plan.entities)applied[e.kind+'/'+e.key]=e.revision;
  this.saveApplied(applied);
  return delta;
 }
 applyContinuity(input){
  const offer=this.continuityOffer;
  const active=this.library._book(this.library.state.activeBookId);
  const skipped=()=>({account:this.status(),applied:false,activeBookId:active.id,progress:[],games:[],translations:[],alignments:[],needsRefresh:false});
  if(!offer||input?.token!==offer.token)return skipped();
  this.continuityOffer=null;
  if(!this.connected()||this.authRequired||offer.epoch!==this.client.epoch||this.syncing||this.client.inFlight||fs.existsSync(this.dirtyFile())
   ||active.id!==offer.bookId||active.position!==offer.position||active.draft!==offer.draft
   ||input.bookId!==offer.bookId||input.position!==offer.position||input.draft!==offer.draft)return skipped();
  const {plan}=offer;
  const pending=new Set([...this.client.outbox(),...this.client.conflicts()].map(op=>op.kind+'/'+op.key));
  if(plan.entities.some(e=>pending.has(e.kind+'/'+e.key)))return skipped();
  try{
   const delta=this.commitContinuity(plan);
   return {...delta,account:this.status(),applied:true,settings:this.publicSettings(),needsRefresh:plan.needsRefresh};
  }catch(error){this.error='接续进度未能完全保存，请重新同步。';throw error;}
 }
 async login(input){
  const migrateLocal=!this.connected(),old=this.library,oldGames=this.games,oldCache=this.cache;
  const checkpoint=this.client.sessionCheckpoint(),authRequired=this.authRequired;
  try{
   await this.client.login(input);this.open();await this.sync();
   if(!this.client.entities().some(e=>e.kind==='book')){
    if(migrateLocal){this.library.importData(old.exportData());for(const book of old.state.books){this.games.importProgress(book.id,oldGames.get(book.id));for(const segment of book.segments){if(!segment.translation)continue;const alignment=oldCache.get(segment.source,segment.translation);if(alignment)this.cache.set(segment.source,segment.translation,alignment);}}this.games.importProgress('sample',oldGames.get('sample'));}
    this.publishLocal();
   }
   await this.sync({apply:true});return this.status();
  }catch(error){
   this.client.restoreSession(checkpoint);this.client.authRequired=authRequired;this.open();this.error=error.message;throw error;
  }
 }
 async logout(){if(this.syncing)await this.syncing;await this.client.logout();this.open();this.error='';return this.status();}
 resolve({mutationId,choice}){if(choice==='local')return this.client.resolveLocal(mutationId);if(choice==='remote')return this.client.resolveRemote(mutationId);throw new Error('请选择要保留的进度。');}
}
module.exports={CloudWorkspace};
