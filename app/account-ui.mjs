export function setupAccount({api,changeAccount,bookTitle,settingsChanged,beforeOpen=()=>{}}){
 const dialog=document.createElement('dialog');dialog.id='account-dialog';
 dialog.innerHTML='<form id="account-form"><div class="modal-heading"><h2>账号与同步</h2><button type="button" id="account-close" class="icon-button" aria-label="关闭">×</button></div><p id="account-summary" class="modal-intro"></p><div id="account-login-fields"><label for="account-server">服务器</label><input id="account-server" type="url" value="https://noveltype.kinoraworks.com" required><label for="account-name">账号</label><input id="account-name" autocomplete="username" required><label for="account-password">密码</label><input id="account-password" type="password" autocomplete="current-password" required><p class="field-help">登录后可在其他电脑接着练习。首次创建空账号书库时，会上传这台电脑已有的小说和进度。</p></div><p id="account-message" class="form-message" role="status"></p><div id="account-conflicts"></div><div class="modal-actions"><button type="button" id="account-reauth" class="button secondary">重新登录</button><button type="button" id="account-upload-key" class="button secondary">使用本机已保存的 API</button><button type="button" id="account-logout" class="button secondary">退出账号</button><button type="button" id="account-sync" class="button primary">同步并刷新</button><button id="account-login" class="button primary">登录</button></div></form>';
 document.body.append(dialog);const $=id=>document.getElementById(id);let running=false;
 const button=document.createElement('button');button.id='open-account';button.className='toolbar-button';button.textContent='登录 / 同步';document.querySelector('.appbar-tools').prepend(button);
 let latest,waiting=false,needsRefresh=false;
 function pending(){
  if(button.dataset.state!=='ok')return;
  button.dataset.state='pending';button.textContent='待同步';button.title='当前输入尚未收到服务器确认';
 }
 function render(status,flags={}){
  latest=status;
  if('needsRefresh' in flags||!status?.connected)needsRefresh=!!flags.needsRefresh;
  if('waiting' in flags||!status?.connected)waiting=!!flags.waiting;
  const connected=status?.connected,conflicts=status?.conflictItems?.length,expired=status?.authRequired||/登录已失效|重新登录/.test(status?.error||'');
  const label=!connected?'登录 / 同步':expired?'重新登录':conflicts?'处理冲突':status.error?'同步异常':needsRefresh?'刷新书库':status.pending?'待同步':waiting?'待接续':status.lastSyncAt?'已同步':'同步中';
  button.textContent=label;
  button.title=connected?status.user.username+' · '+label+' · 账号与同步':label;
  button.dataset.state=!connected?'guest':status.error||conflicts?'error':label==='已同步'?'ok':'pending';
  $('account-login-fields').hidden=!!connected;$('account-login').hidden=!!connected;
  for(const id of ['account-reauth','account-upload-key','account-logout','account-sync'])$(id).hidden=!connected;
  for(const input of $('account-login-fields').querySelectorAll('input'))input.disabled=!!connected;
  $('account-summary').textContent=connected?
    status.user.username+' · '+(status.user.role==='admin'?'管理员':'用户')+' · '+status.pending+' 项待同步'+(status.lastSyncAt?' · 上次同步 '+new Date(status.lastSyncAt).toLocaleString():'')+
    (needsRefresh?'。书架有变动，请点「同步并刷新」载入。':'。另一台电脑停笔并上传后，空闲的阅读页会自动接续。连续练习中可先暂停。'):
    '登录同一账号，书库、译文、输入位置和游戏进度会在多台电脑间同步。离线时先保存到本机。';
  $('account-conflicts').hidden=false;$('account-conflicts').replaceChildren();
  for(const item of status?.conflictItems||[]){const row=document.createElement('div');row.className='privacy-note';const text=document.createElement('p');text.textContent=`${({progress:'打字进度',games:'游戏进度',chunk:'小说译文',selection:'当前书籍'})[item.kind]||'书库内容'}在另一台电脑上也有修改，请选择保留哪一份。`;row.append(text);
   if(item.kind==='progress'){
    const details=document.createElement('p');
    const format=side=>Number.isInteger(item[side+'Position'])?'第 '+(item[side+'Position']+1)+' 段，已输入 '+item[side+'DraftLength']+' 字符':'无记录';
    details.textContent=(bookTitle(item.key)||'当前书目')+' · 本机 '+format('local')+' · 云端 '+format('remote');
    row.append(details);
   }
   for(const [choice,label] of [['local','保留这台电脑'],['remote','使用云端']]){const b=document.createElement('button');b.type='button';b.className='button secondary';b.textContent=label;b.onclick=()=>run(()=>changeAccount(()=>api.resolveSync({mutationId:item.mutationId,choice})),()=>latest.conflictItems.some(other=>other.key===item.key&&other.kind===item.kind)?'另一台电脑又有修改，请重新核对。':'冲突已处理。');row.append(b);}$('account-conflicts').append(row);}
  if(status?.error)$('account-message').textContent=status.error;
 }
 async function refresh(){render(await api.getAccount(),running?{needsRefresh:false,waiting:false}:{});}
 async function run(action,message){if(running)return;running=true;dialog.querySelectorAll('button').forEach(b=>b.disabled=true);$('account-message').textContent='正在处理，请稍候…';try{await action();await refresh();$('account-message').textContent=typeof message==='function'?message():message;}catch(e){$('account-message').textContent=e.message;}finally{running=false;dialog.querySelectorAll('button').forEach(b=>b.disabled=false);}}
 button.onclick=async()=>{
  beforeOpen();$('account-message').textContent='';dialog.showModal();
  try{await refresh();}catch(error){$('account-message').textContent=error.message;}
 };
 $('account-reauth').onclick=()=>{
  $('account-server').value=latest.serverUrl;$('account-name').value=latest.user.username;
  $('account-login-fields').hidden=false;$('account-login').hidden=false;
  for(const input of $('account-login-fields').querySelectorAll('input'))input.disabled=false;
  for(const id of ['account-reauth','account-upload-key','account-logout','account-sync','account-conflicts'])$(id).hidden=true;
  $('account-password').focus();
 };
 dialog.addEventListener('close',()=>{$('account-password').value='';$('account-conflicts').hidden=false;});$('account-close').onclick=()=>{if(!running)dialog.close();};dialog.addEventListener('cancel',e=>{if(running)e.preventDefault();});
 $('account-form').onsubmit=e=>{e.preventDefault();const payload={serverUrl:$('account-server').value,username:$('account-name').value,password:$('account-password').value};$('account-password').value='';void run(()=>changeAccount(()=>api.login(payload)),'已登录，同步结果已载入。');};
 $('account-sync').onclick=()=>run(()=>changeAccount(()=>api.syncAccount()),'已同步。若有冲突，请先选择保留的记录。');
 $('account-logout').onclick=()=>run(()=>changeAccount(()=>api.logout()),'已退出，返回原来的本机书库。');
 $('account-upload-key').onclick=()=>run(async()=>settingsChanged(await api.uploadLocalSettings()),'API 配置已加密保存在服务器，其他电脑无需再填写。');
 return {refresh,render,pending};
}
