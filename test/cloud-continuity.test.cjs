'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomBytes}=require('node:crypto');
const {CloudWorkspace}=require('../app/cloud-workspace.cjs');
const {saveReadingProgress}=require('../app/progress-save.cjs');
const {createService}=require('../server/service.cjs');
const cipher={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
const reading=(w,token)=>{
 const book=w.library._book(w.library.state.activeBookId);
 return {token,bookId:book.id,position:book.position,draft:book.draft};
};
const write=(w,bookId,draft,position=0)=>saveReadingProgress({library:w.library,cloud:w,input:{bookId,draft,position}});

async function devices(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'noveltype-continuity-'));
 const service=createService({directory:path.join(root,'server'),masterKey:randomBytes(32),allowedBaseUrls:['https://provider.invalid/v1']});
 t.after(async()=>{await service.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('noveltype-continuity-'));fs.rmSync(root,{recursive:true,force:true});});
 await service.store.createUser({username:'fixture-a',password:'fixture-password-a',role:'admin'});
 await service.store.createUser({username:'fixture-b',password:'fixture-password-b',role:'user'});
 await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
 const serverUrl='http://127.0.0.1:'+service.server.address().port;
 let offline=false;
 const workspace=name=>{
  const w=new CloudWorkspace({directory:path.join(root,name),cipher,allowHttpForTests:true,fetchImpl:(url,options)=>{
   assert.ok(url.startsWith(serverUrl+'/v1/'));assert.ok(!url.endsWith('/prepare'));
   if(offline)throw Error('offline');
   // The local server shares a thread with synchronous fixture writes. On a
   // busy Windows runner a pooled socket can expire while that thread is busy.
   // Use a fresh loopback connection per request. Never retry failed requests.
   return fetch(url,{...options,headers:{...options.headers,connection:'close'}});
  }});w.open();return w;
 };
 const login=(w,user='a')=>w.login({serverUrl,username:'fixture-'+user,password:'fixture-password-'+user});
 const a=workspace('a'),b=workspace('b');
 const first=a.library.state.activeBookId;
 a.library.importText({title:'Synthetic second',text:'光。'});const second=a.library.state.activeBookId;
 a.library.selectBook(first);
 await login(a);await login(b);
 return {a,b,first,second,workspace,login,setOffline:value=>{offline=value;}};
}

test('handoff recovers already-pulled changes after restart without scanning entities, sending a library or requesting translation',async t=>{
 const {a,b,second,first,workspace}=await devices(t);
 a.changed('selection','active',()=>a.library.selectBook(second));
 a.changed('chunk',second+':0',()=>a.library.setTranslation({bookId:second,index:0,translation:'Light.'}));
 const alignment={version:1,spans:[{englishStart:0,englishEnd:6,sourceStart:0,sourceEnd:2}]};
 a.enqueue('alignment',second+':0',{source:'光。',translation:'Light.',alignment});
 write(a,second,'lI');
 a.changed('games',second,()=>a.games.save({bookId:second,runId:'demo-two',mode:'defense',levelId:null,passageId:null,stars:0,score:20,seconds:2,accuracy:100,wpm:0,won:false}));
 await a.sync();await b.sync();
 assert.equal(b.library.state.activeBookId,first);
 const next=workspace('b');
 next.client.entities=()=>assert.fail('must not list alignment history');
 next.library.getState=()=>assert.fail('must not clone all books for a compact update');
 const offer=await next.pollContinuity();
 assert.ok(offer.ready);assert.equal(offer.needsRefresh,false);
 assert.equal(next.library.state.activeBookId,first,'polling alone never changes the active text');
 const input=reading(next,offer.token),delta=next.applyContinuity(input);
 assert.ok(delta.applied);assert.equal(delta.activeBookId,second);assert.deepEqual(delta.games,[second]);
 assert.deepEqual(delta.translations,[{bookId:second,index:0,translation:'Light.'}]);
 assert.deepEqual(delta.alignments,[{bookId:second,index:0}]);
 assert.equal(delta.progress[0].draft,'lI');assert.ok(!Object.hasOwn(delta,'books'));
 assert.deepEqual(next.cache.get('光。','Light.'),alignment);
 assert.equal(next.games.get(second).recent[0].score,20);
 assert.equal(next.applyContinuity(input).applied,false,'one-shot offer');
 const saved=workspace('b');assert.equal(saved.library.state.activeBookId,second);assert.equal(saved.library._book(second).draft,'lI');
 assert.equal((await saved.pollContinuity()).ready,false);
 assert.equal(saved.client.outbox().length,0);
});

test('renderer input, a newer local save, another poll and account switching invalidate a stale offer',async t=>{
 const {a,b,first,login}=await devices(t);
 write(a,first,'Other');await a.sync();
 const firstPoll=await b.pollContinuity();
 assert.equal(b.applyContinuity({...reading(b,firstPoll.token),draft:'unsafe'}).applied,false);
 const older=await b.pollContinuity(),latest=await b.pollContinuity();
 assert.equal(b.applyContinuity(reading(b,older.token)).applied,false);
 const stale=reading(b,latest.token);write(b,first,'Local');
 assert.equal(b.applyContinuity(stale).applied,false);assert.equal(b.library._book(first).draft,'Local');
 await login(b,'b');
 assert.equal(b.applyContinuity(stale).applied,false);
 assert.equal(b.library._book(first).draft,'');
});

test('a conflict preserves both drafts, offers numeric conflict details and permits unrelated game and progress updates',async t=>{
 const {a,b,first,second}=await devices(t);
 write(b,first,'My😊');
 write(a,first,'Other',2);write(a,second,'');a.changed('games',second,()=>a.games.save({bookId:second,runId:'other-device',mode:'defense',levelId:null,passageId:null,stars:0,score:50,seconds:1,accuracy:100,wpm:0,won:false}));
 a.changed('chunk',second+':0',()=>a.library.setTranslation({bookId:second,index:0,translation:'safe'}));
 write(a,second,'safe');await a.sync();
 const offer=await b.pollContinuity();assert.ok(offer.ready);
 const info=offer.account.conflictItems[0];
 assert.deepEqual([info.localPosition,info.remotePosition,info.localDraftLength,info.remoteDraftLength],[0,2,3,5]);
 assert.ok(!JSON.stringify(info).includes('Other'));assert.ok(!JSON.stringify(info).includes('My'));
 const delta=b.applyContinuity(reading(b,offer.token));
 assert.ok(delta.applied);assert.deepEqual(delta.games,[second]);
 assert.equal(b.library._book(first).draft,'My😊');assert.equal(b.library._book(second).draft,'safe');
 assert.equal(b.status().conflicts.length,1);
});

test('network failures leave local typing durable and queued; successful reconnect clears the error',async t=>{
 const {a,b,first,setOffline}=await devices(t);
 setOffline(true);write(a,first,'offline');
 await assert.rejects(a.pollContinuity(),/连接/);
 assert.ok(a.status().error);assert.equal(a.status().pending,1);
 setOffline(false);await a.pollContinuity();assert.equal(a.status().error,'');assert.equal(a.status().pending,0);
 const offer=await b.pollContinuity();assert.ok(b.applyContinuity(reading(b,offer.token)).applied);
 assert.equal(b.library._book(first).draft,'offline');
 write(b,first,'offline');assert.equal(b.status().pending,0,'unchanged blur flush creates no stale CAS write');
});

test('new selections requiring a missing book request a full refresh instead of corrupting the current library',async t=>{
 const {a,b,first}=await devices(t);
 a.library.importText({title:'Synthetic third',text:'第三本。'});a.publishBook(a.library.state.activeBookId);await a.sync();
 const offer=await b.pollContinuity();assert.equal(offer.needsRefresh,true);assert.equal(offer.ready,false);
 assert.equal(b.library.state.activeBookId,first);
 await b.sync({apply:true});assert.equal(b.library.state.activeBookId,a.library.state.activeBookId);
 assert.equal((await b.pollContinuity()).needsRefresh,false);
});

test('going offline with an unaccepted offer and restarting preserves the old CAS baseline and both drafts',async t=>{
 const {a,b,first,setOffline,workspace}=await devices(t);
 const key='progress/'+first,baseline=b.applied()[key];
 write(a,first,'Other draft');await a.sync();
 const offer=await b.pollContinuity(),stale=reading(b,offer.token);
 assert.ok(offer.ready);assert.ok(b.client.getEntity('progress',first).revision>baseline);
 setOffline(true);write(b,first,'Mine');
 assert.equal(b.applyContinuity(stale).applied,false);
 assert.equal(b.client.outbox()[0].baseRevision,baseline);
 await assert.rejects(b.pollContinuity(),/连接/);
 const restarted=workspace('b');
 assert.equal(restarted.applied()[key],baseline);assert.equal(restarted.client.outbox()[0].baseRevision,baseline);
 setOffline(false);
 const blocked=await restarted.pollContinuity();
 assert.equal(blocked.ready,false);
 assert.equal(blocked.account.conflictItems.length,1);
 assert.equal(restarted.library._book(first).draft,'Mine');
 assert.equal(restarted.client.getEntity('progress',first).value.draft,'Other draft');
 assert.equal(restarted.applied()[key],baseline);
 restarted.resolve({mutationId:blocked.account.conflictItems[0].mutationId,choice:'remote'});
 const retry=await restarted.pollContinuity();assert.ok(retry.ready);
 const delta=restarted.applyContinuity(reading(restarted,retry.token));assert.ok(delta.applied);
 assert.equal(restarted.library._book(first).draft,'Other draft');
 assert.equal(restarted.applied()[key],restarted.client.getEntity('progress',first).revision);
});

test('a delayed ACK does not discard new typing and the other device receives the latest durable draft',async t=>{
 const {a,b,first}=await devices(t);
 const send=a.client.fetchImpl;
 let release,arrived;
 const waiting=new Promise(resolve=>{arrived=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 a.client.fetchImpl=async(url,options)=>{
  const result=await send(url,options);
  if(url.endsWith('/v1/sync')){arrived();await gate;}
  return result;
 };
 write(a,first,'A');
 const inFlight=a.pollContinuity();await waiting;
 write(a,first,'A long');write(a,first,'A longer draft');release();
 await inFlight;
 assert.equal(a.status().pending,0);assert.equal(a.status().conflicts.length,0);
 assert.equal(a.library._book(first).draft,'A longer draft');
 const offer=await b.pollContinuity();assert.ok(offer.ready);
 assert.equal(b.applyContinuity(reading(b,offer.token)).progress[0].draft,'A longer draft');
});

test('failed revision commits never advance the baseline and repeated handoff after restart is safe',async t=>{
 const {a,b,first,workspace}=await devices(t);
 const key='progress/'+first,baseline=b.applied()[key];
 saveReadingProgress({library:a.library,cloud:a,input:{bookId:first,position:1,draft:'Next',completed:0,session:{characters:10,seconds:2,accuracy:100,wpm:60}}});
 await a.sync();
 const offer=await b.pollContinuity();assert.ok(offer.ready);
 const rename=fs.renameSync;
 const fail=t.mock.method(fs,'renameSync',function(from,to){
  if(to===b.appliedFile())throw Error('simulated revision commit failure');
  return rename.call(this,from,to);
 });
 assert.throws(()=>b.applyContinuity(reading(b,offer.token)),/simulated revision commit failure/);
 fail.mock.restore();
 assert.ok(b.status().error);assert.equal(b.applied()[key],baseline);
 const restarted=workspace('b');
 assert.equal(restarted.applied()[key],baseline);
 const retry=await restarted.pollContinuity();assert.ok(retry.ready);
 const delta=restarted.applyContinuity(reading(restarted,retry.token));assert.ok(delta.applied);
 assert.deepEqual(delta.progress[0].stats,{sessions:1,characters:10,seconds:2});
 assert.equal((await restarted.pollContinuity()).ready,false);
});

test('a missing staged chunk defers the related progress and selection, never starting a translation',async t=>{
 const {a,b,first,second}=await devices(t);
 a.changed('selection','active',()=>a.library.selectBook(second));
 a.changed('chunk',second+':0',()=>a.library.setTranslation({bookId:second,index:0,translation:'Light.'}));
 write(a,second,'Li');await a.sync();await b.sync();
 const read=b.client.getEntity.bind(b.client);
 b.client.getEntity=(kind,key)=>kind==='chunk'&&key===second+':0'?null:read(kind,key);
 const offer=await b.pollContinuity();
 assert.equal(offer.needsRefresh,true);assert.equal(offer.ready,false);
 assert.equal(b.library.state.activeBookId,first);assert.equal(b.library._book(second).draft,'');
});

test('damaged staged records report a failed continuity check instead of a successful sync',async t=>{
 const {a,b,first}=await devices(t);
 write(a,first,'Hand off');await a.sync();await b.sync();
 const read=b.client.getEntity.bind(b.client);
 b.client.getEntity=(kind,key)=>kind==='progress'?{...read(kind,key),key:'another-book'}:read(kind,key);
 await assert.rejects(b.pollContinuity(),/进度/);assert.ok(b.status().error);
 assert.equal(b.library._book(first).draft,'');
});

test('an expired session pauses automatic requests and keeps the outbox until the correct account signs in again',async t=>{
 const {a,b,first,login}=await devices(t);
 const send=a.client.fetchImpl;let requests=0;
 a.client.fetchImpl=async()=>{requests++;return new Response('{"code":"EXPIRED"}',{status:401});};
 write(a,first,'not lost');
 await assert.rejects(a.pollContinuity(),/登录/);
 assert.equal(a.status().authRequired,true);assert.ok(a.status().error);
 assert.equal((await a.pollContinuity()).ready,false);
 assert.equal(a.status().pending,1);assert.equal(requests,1);
 await assert.rejects(login(a,'b'),/登录/);
 assert.equal(a.status().authRequired,true);
 assert.equal((await a.pollContinuity()).ready,false);assert.equal(requests,2);
 a.client.fetchImpl=send;
 await login(a);
 assert.equal(a.status().authRequired,false);assert.equal(a.status().pending,0);
 const offer=await b.pollContinuity();
 assert.equal(b.applyContinuity(reading(b,offer.token)).progress[0].draft,'not lost');
});

test('choosing one remote draft manually applies it immediately without disturbing a second conflict',async t=>{
 const {a,b,first,second}=await devices(t);
 a.changed('chunk',second+':0',()=>a.library.setTranslation({bookId:second,index:0,translation:'Light.'}));
 write(a,first,'Remote A');write(a,second,'Remote B');await a.sync();
 write(b,first,'Local A');write(b,second,'Local B');await b.sync();
 assert.equal(b.status().conflictItems.length,2);
 b.resolve({mutationId:b.status().conflictItems.find(row=>row.key===first).mutationId,choice:'remote'});
 await b.sync({apply:true});
 assert.equal(b.library._book(first).draft,'Remote A');assert.equal(b.library._book(second).draft,'Local B');
 assert.equal(b.status().conflictItems.length,1);
});
