'use strict';
const CHUNK_SIZE=128;
function progress(book){return {position:book.position,draft:book.draft,completed:[...book.completed],stats:{...book.stats}};}
function chunk(book,index){const start=Math.floor(index/CHUNK_SIZE)*CHUNK_SIZE;return {bookId:book.id,start,segments:structuredClone(book.segments.slice(start,start+CHUNK_SIZE))};}
function libraryEntities(data,games){
 const entities=[];
 for(const book of data.books){
  entities.push({kind:'book',key:book.id,value:{id:book.id,title:book.title,demo:book.demo,segmentCount:book.segments.length}});
  for(let index=0;index<book.segments.length;index+=CHUNK_SIZE)entities.push({kind:'chunk',key:`${book.id}:${index/CHUNK_SIZE}`,value:chunk(book,index)});
  entities.push({kind:'progress',key:book.id,value:progress(book)},{kind:'games',key:book.id,value:games.get(book.id)});
 }
 entities.push({kind:'selection',key:'active',value:{bookId:data.activeBookId}});return entities;
}
function hydrateLibrary(library,games,cache,entities){
 const values=new Map(entities.map(e=>[`${e.kind}/${e.key}`,e.value]));
 const books=entities.filter(e=>e.kind==='book').map(({key,value:meta})=>{
  if(meta.id!==key||!Number.isInteger(meta.segmentCount)||meta.segmentCount<1||meta.segmentCount>100000)throw new Error('云端书籍格式不正确。');
  const segments=[];
  for(let start=0;start<meta.segmentCount;start+=CHUNK_SIZE){const c=values.get(`chunk/${key}:${start/CHUNK_SIZE}`);if(!c||c.bookId!==key||c.start!==start||!Array.isArray(c.segments)||c.segments.length!==Math.min(CHUNK_SIZE,meta.segmentCount-start))throw new Error('云端小说尚未同步完整，请再次同步。');segments.push(...c.segments);}
  const p=values.get(`progress/${key}`)||{position:0,draft:'',completed:[],stats:{sessions:0,characters:0,seconds:0}};
  return {id:meta.id,title:meta.title,demo:meta.demo,segments,...p};
 });
 if(!books.length)return false;
 const selected=values.get('selection/active')?.bookId;
 library.importData({version:1,books,activeBookId:books.some(b=>b.id===selected)?selected:books[0].id});
 for(const e of entities){if(e.kind==='games')games.importProgress(e.key,e.value);if(e.kind==='alignment')cache.set(e.value.source,e.value.translation,e.value.alignment);}
 return true;
}
function applyChanges(library,games,cache,entities){
 // Only called at a paused UI boundary. Importing a new book uses hydrateLibrary once.
 const order={chunk:0,alignment:1,progress:2,games:3,selection:4,book:5};
 for(const e of [...entities].sort((a,b)=>order[a.kind]-order[b.kind])){
  const v=e.value;
  if(e.kind==='chunk')for(let j=0;j<v.segments.length;j++){
   const index=v.start+j,old=library.getSegment(v.bookId,index),next=v.segments[j];
   if(old.source!==next.source)throw new Error('云端原文与本机不同，请保留备份后重新同步。');
   if(next.translation&&next.translation!==old.translation)library.setTranslation({bookId:v.bookId,index,translation:next.translation});
  }
  if(e.kind==='progress')library.applySyncedProgress({bookId:e.key,...v});
  if(e.kind==='games')games.importProgress(e.key,v);
  if(e.kind==='alignment')cache.set(v.source,v.translation,v.alignment);
  if(e.kind==='selection')library.selectBook(v.bookId);
 }
}
// Existing synchronized books already have stable keys. Probe only those
// keys in durable staging, including when this pull returned no new rows.
// Enumerating the entire account would also load tens of thousands of maps.
function planContinuity(library,client,applied){
 const {books,activeBookId}=library.state;
 const blocked=new Set([...client.outbox(),...client.conflicts()].map(op=>op.kind+'/'+op.key));
 const pending=(kind,key)=>blocked.has(kind+'/'+key);
 const entities=[];
 let needsRefresh=false;
 function unseen(kind,key){
  if(pending(kind,key))return null;
  const entity=client.getEntity(kind,key);
  if(!entity||entity.revision<=(applied[kind+'/'+key]||0))return null;
  if(entity.kind!==kind||entity.key!==key||!Number.isSafeInteger(entity.revision)||!entity.value)throw Error('无法核对缓存的进度，原数据已保留。');
  return entity;
 }
 const selection=unseen('selection','active');
 let selected=selection?.value.bookId??activeBookId;
 if(!books.some(book=>book.id===selected)){needsRefresh=true;selected=activeBookId;}
 if(pending('progress',selected)||pending('progress',activeBookId))selected=activeBookId;
 let canSelect=true;
 let translationBudget=64;
 for(const book of books){
  const id=book.id,game=unseen('games',id);
  if(game)entities.push(game);
  if(pending('progress',id))continue;
  const update=unseen('progress',id);
  if(!update&&id!==selected)continue;
  const position=update?.value.position??book.position;
  if(!Number.isInteger(position)||!book.segments[position]||(update&&!Array.isArray(update.value.completed)))throw Error('云端进度不可用，本机书库已保留。');
  const required=new Set();
  if(update?.value.draft&&!book.segments[position].translation)required.add(position);
  for(const index of update?.value.completed||[]){
   if(!Number.isInteger(index)||!book.segments[index])throw Error('云端完成段落无效。');
   if(!book.segments[index].translation)required.add(index);
  }
  const window=[];
  for(let index=position;index<Math.min(position+4,book.segments.length);index++)window.push(index);
  const chunks=new Set([...window,...required].map(index=>Math.floor(index/CHUNK_SIZE)));
  const candidate=[],translations=new Map();
  let safe=chunks.size<=8;
  for(const part of chunks){
   if(!safe)break;
   const key=id+':'+part;
   if(pending('chunk',key)){safe=false;break;}
   const e=unseen('chunk',key);if(!e)continue;
   const {bookId,start,segments}=e.value;
   if(bookId!==id||start!==part*CHUNK_SIZE||!Array.isArray(segments)||segments.length!==Math.min(CHUNK_SIZE,book.segments.length-start)){
    safe=false;break;
   }
   for(const [j,segment] of segments.entries()){
    const index=start+j,local=book.segments[index];
    if(local.source!==segment.source||typeof segment.translation!=='string'){safe=false;break;}
    if(local.translation===segment.translation)continue;
    // Never invalidate an unrelated local draft to apply an edited target.
    if(!segment.translation||(!update&&book.position===index&&book.draft)){safe=false;break;}
    translations.set(index,segment.translation);
   }
   candidate.push(e);
  }
  if(!safe||translations.size>translationBudget||[...required].some(index=>!translations.has(index))){
   needsRefresh=true;if(id===selected)canSelect=false;
   continue;
  }
  translationBudget-=translations.size;
  for(const index of window){
   const e=unseen('alignment',id+':'+index);if(!e)continue;
   const local=book.segments[index],translation=translations.get(index)??local.translation;
   if(e.value.source===local.source&&translation&&e.value.translation===translation)candidate.push(e);
  }
  entities.push(...candidate);
  if(update)entities.push(update);
 }
 const sample=unseen('games','sample');if(sample)entities.push(sample);
 if(selection&&canSelect&&selection.value.bookId===selected)entities.push(selection);
 return {entities,needsRefresh};
}

function applyContinuityPlan(library,games,cache,{entities}){
 const delta={progress:[],games:[],translations:[],alignments:[]};
 // Commit translations before progress that references them. Preserve the
 // server's original whitespace (manual translation normalizes typography).
 for(const {kind,value:v} of entities){
  if(kind!=='chunk')continue;
  for(const [j,segment] of v.segments.entries()){
   const index=v.start+j,bookId=v.bookId,translation=segment.translation;
   if(library.getSegment(bookId,index).translation===translation)continue;
   library._change({type:'translation',bookId,index,translation,clearDraft:false});
   delta.translations.push({bookId,index,translation});
  }
 }
 for(const {kind,key,value:v} of entities){
  if(kind==='games'){games.importProgress(key,v);delta.games.push(key);}
  if(kind==='alignment'){
   cache.set(v.source,v.translation,v.alignment);
   const split=key.lastIndexOf(':');
   delta.alignments.push({bookId:key.slice(0,split),index:Number(key.slice(split+1))});
  }
  if(kind==='progress')delta.progress.push(library.applySyncedProgress({...v,bookId:key}));
  if(kind==='selection'&&library.state.activeBookId!==v.bookId)library._change({type:'select',bookId:v.bookId});
 }
 return {...delta,activeBookId:library.state.activeBookId};
}
module.exports={CHUNK_SIZE,progress,chunk,libraryEntities,hydrateLibrary,applyChanges,planContinuity,applyContinuityPlan};
