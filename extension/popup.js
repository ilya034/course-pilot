const $=id=>document.getElementById(id);
let tabId, tabURL, tabTitle='', courseURL='', currentCourseKey=null, isPopup=true, actionError='', pending=false;
let providersList=[], editingProviderId=null;
const defaultConfigPlaceholder='По умолчанию ArgonBridge\\config.json в профиле Windows';
const options=['autoNext','autoSubmit','makeFiles','rememberLectures','skipNeedsInput'];
async function send(type,extra={}){const r=await chrome.runtime.sendMessage({type,tabId,...extra});if(r?.error||!r?.data)throw Error(r?.error||'Фоновый процесс не ответил. Перезагрузите расширение.');return r.data;}
async function checkBridge(){
  try{
    const health=await send('HEALTH');
    $('connection').textContent=health.capabilities?.includes('mcp-models')?'Мост подключён':'Перезапустите обновлённый мост через START.cmd.';
  }
  catch(e){$('connection').textContent=e.message;}
}
function updateProviderStatus(){
  if(!providersList.length){
    $('providerStatus').textContent='Необязательно, если подключена база ответов (ненайденные вопросы будут пропущены).';
    return;
  }
  const selected=providersList.find(profile=>profile.id===$('provider').value);
  if(!selected){$('providerStatus').textContent='';return;}
  const tags=[];
  if(selected.mcpTools)tags.push('MCP-инструменты'+(selected.mcpToolNames?' ('+selected.mcpToolNames+')':''));
  if(selected.webSearch)tags.push('веб-поиск');
  if(selected.fallbackProviderId){
    const fb=providersList.find(p=>p.id===selected.fallbackProviderId);
    if(fb)tags.push('резерв: '+fb.name);
  }
  $('providerStatus').textContent=tags.join(' · ');
}
async function loadProviders(){
  const {providerId}=await chrome.storage.local.get('providerId');
  const select=$('provider');
  try{
    const {providers}=await send('PROVIDERS');
    providersList=providers;
    const placeholder=new Option(providers.length?'Выберите нейросеть':'Список пуст','');
    select.replaceChildren(placeholder,...providers.map(profile=>new Option(profile.name+(profile.model&&profile.model!==profile.name?' · '+profile.model:''),profile.id)));
    select.value=providers.some(profile=>profile.id===providerId)?providerId:'';
    $('editProvider').disabled=!select.value;
    $('removeProvider').disabled=!select.value;
    if(editingProviderId&&!providers.some(profile=>profile.id===editingProviderId))closeProviderForm();
    updateProviderStatus();
  }catch(e){$('providerStatus').textContent=e.message;}
}
function configureProviderForm(){
  const kind=$('providerType').value;
  $('mcpFields').hidden=kind!=='mcp';
  $('apiFields').hidden=kind!=='openai-compatible';
  $('apiKeyField').hidden=kind!=='openai-compatible'&&kind!=='mcp';
  $('modelOverride').hidden=kind==='mcp';
  $('antigravityFields').hidden=kind!=='antigravity';
  $('argonFields').hidden=kind!=='gemini-browser';
  $('mcpEndpoint').required=kind==='mcp';
  $('providerName').required=kind==='mcp';
  $('providerModel').required=kind==='openai-compatible';
  $('providerEndpoint').required=kind==='openai-compatible';
}
function populateFallbackSelect(excludeId,selectedId=''){
  const others=providersList.filter(p=>p.id!==excludeId);
  const select=$('providerFallback');
  select.replaceChildren(new Option('Нет',''),...others.map(p=>new Option(p.name+(p.model&&p.model!==p.name?' · '+p.model:''),p.id)));
  select.value=others.some(p=>p.id===selectedId)?selectedId:'';
  $('fallbackField').hidden=!others.length;
}
function closeProviderForm(){
  editingProviderId=null;
  $('providerType').disabled=false;
  $('providerKey').placeholder='';
  $('providerConfig').placeholder=defaultConfigPlaceholder;
  $('providerForm').reset();
  $('providerForm').hidden=true;
}
function openProviderForm(profile=null){
  $('providerForm').reset();
  if(profile){
    editingProviderId=profile.id;
    $('providerType').value=profile.type;
    $('providerType').disabled=true;
    configureProviderForm();
    $('providerName').value=profile.name||'';
    $('providerModel').value=profile.model||'';
    $('mcpEndpoint').value=profile.type==='mcp'?(profile.endpoint||'http://127.0.0.1:17863/mcp'):'http://127.0.0.1:17863/mcp';
    $('providerEndpoint').value=profile.type==='openai-compatible'?(profile.endpoint||''):'';
    $('providerMcpTools').value=profile.type==='openai-compatible'?(profile.mcpTools||''):'';
    $('providerMcpToolNames').value=profile.type==='openai-compatible'?(profile.mcpToolNames||''):'';
    $('providerWebSearch').checked=profile.type==='antigravity'&&Boolean(profile.webSearch);
    $('providerAccount').value=String(profile.account??0);
    $('providerConfig').value='';
    $('providerConfig').placeholder=profile.hasConfigFile?'Сохранён (оставьте пустым, чтобы не менять)':defaultConfigPlaceholder;
    $('providerKey').value='';
    $('providerKey').placeholder=profile.hasApiKey?'Сохранён (оставьте пустым, чтобы не менять)':'';
    populateFallbackSelect(profile.id,profile.fallbackProviderId||'');
    $('saveProvider').textContent='Обновить профиль';
    $('providerForm').hidden=false;
    $('providerName').focus();
    return;
  }
  editingProviderId=null;
  $('providerType').disabled=false;
  configureProviderForm();
  $('providerConfig').placeholder=defaultConfigPlaceholder;
  $('providerKey').placeholder='';
  populateFallbackSelect(null,'');
  $('saveProvider').textContent='Сохранить профиль';
  $('providerForm').hidden=false;
  $('providerType').focus();
}
function bindProviders(){
  $('provider').onchange=async()=>{
    const providerId=$('provider').value;
    await chrome.storage.local.set({providerId});
    $('editProvider').disabled=!providerId;
    $('removeProvider').disabled=!providerId;
    updateProviderStatus();
    if(!$('providerForm').hidden&&editingProviderId){
      const profile=providersList.find(item=>item.id===providerId);
      if(profile)openProviderForm(profile);
      else closeProviderForm();
    }
  };
  $('addProvider').onclick=()=>openProviderForm(null);
  $('editProvider').onclick=()=>{
    const profile=providersList.find(item=>item.id===$('provider').value);
    if(profile)openProviderForm(profile);
  };
  $('closeProvider').onclick=closeProviderForm;
  $('providerType').onchange=configureProviderForm;
  $('providerForm').onsubmit=async event=>{
    event.preventDefault();
    const button=event.submitter||$('saveProvider');
    button.disabled=true;
    const type=$('providerType').value;
    const profile={type,name:$('providerName').value.trim()||$('providerType').selectedOptions[0].textContent};
    if(type==='mcp')Object.assign(profile,{endpoint:$('mcpEndpoint').value,apiKey:$('providerKey').value});
    else profile.model=$('providerModel').value;
    if(type==='openai-compatible')Object.assign(profile,{
      endpoint:$('providerEndpoint').value,
      apiKey:$('providerKey').value,
      mcpTools:$('providerMcpTools').value.trim(),
      mcpToolNames:$('providerMcpToolNames').value.trim(),
    });
    if(type==='antigravity')profile.webSearch=$('providerWebSearch').checked;
    if(type==='gemini-browser')Object.assign(profile,{account:Number($('providerAccount').value),configFile:$('providerConfig').value.trim()});
    const fallbackProviderId=$('providerFallback').value;
    if(fallbackProviderId)profile.fallbackProviderId=fallbackProviderId;
    try{
      const {id}=editingProviderId
        ? await send('UPDATE_PROVIDER',{providerId:editingProviderId,profile})
        : await send('ADD_PROVIDER',{profile});
      await chrome.storage.local.set({providerId:id});
      closeProviderForm();
      await loadProviders();
    }catch(error){$('providerStatus').textContent=error.message;$('providerStatus').scrollIntoView?.({block:'nearest'});}
    finally{button.disabled=false;}
  };
  $('removeProvider').onclick=async()=>{
    const providerId=$('provider').value;
    if(!providerId)return;
    try{
      await send('REMOVE_PROVIDER',{providerId});
      if(editingProviderId===providerId)closeProviderForm();
      await chrome.storage.local.remove('providerId');
      await loadProviders();
    }catch(error){$('providerStatus').textContent=error.message;$('providerStatus').scrollIntoView?.({block:'nearest'});}
  };
}
function fileToBase64(file){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>{
      const result=String(reader.result||'');
      const comma=result.indexOf(',');
      resolve(comma>=0?result.slice(comma+1):result);
    };
    reader.onerror=()=>reject(Error('Не удалось прочитать файл базы.'));
    reader.readAsDataURL(file);
  });
}
function activeCourseURL(){
  return courseURL || CoursePilotNavigation.scopeOf(tabURL)?.url || CoursePilotNavigation.normalizeURL(tabURL) || '';
}
async function loadBanks(){
  const list=$('bankList');
  const status=$('bankStatus');
  try{
    const targetURL=activeCourseURL();
    const {banks,courseKey,courseBankIds}=await send('BANKS',{courseURL:targetURL});
    currentCourseKey=courseKey||null;
    const linkedSet=new Set(courseBankIds||[]);
    $('bankBindCourse').disabled=!currentCourseKey;
    if(!currentCourseKey)$('bankBindCourse').checked=false;
    if(!banks.length){
      list.replaceChildren();
      status.textContent='Базы не добавлены. Можно работать по базе без нейросети (ненайденные вопросы пропускаются).';
      return;
    }
    status.textContent=currentCourseKey
      ? (linkedSet.size?`Для текущего курса подключено баз: ${linkedSet.size} (при отсутствии нейросети ненайденные вопросы пропускаются)`:'Для текущего курса базы не подключены — отметьте нужную ниже.')
      : 'Откройте страницу курса, чтобы привязать базу к курсу.';
    list.replaceChildren(...banks.map(bank=>{
      const row=document.createElement('div');row.className='bank-item';
      const label=document.createElement('label');
      const box=document.createElement('input');box.type='checkbox';
      box.checked=linkedSet.has(bank.id);
      box.disabled=!courseKey;
      box.title=courseKey?'Использовать эту базу для текущего курса':'Откройте страницу курса';
      box.onchange=async()=>{
        box.disabled=true;
        try{
          await send('LINK_BANK',{bankId:bank.id,courseURL:targetURL,courseTitle:tabTitle,linked:box.checked});
          await loadBanks();
        }catch(error){status.textContent=error.message;box.checked=!box.checked;box.disabled=false;}
      };
      const meta=document.createElement('span');meta.className='bank-meta';
      const extra=bank.skippedImagesCount?`, пропущено картинок: ${bank.skippedImagesCount}`:'';
      meta.textContent=`${bank.name} (${bank.entriesCount} вопр.${extra})`;
      meta.title=`${bank.fileName} — ${bank.entriesCount} вопр.${extra}`;
      label.append(box,meta);
      const del=document.createElement('button');del.type='button';del.className='bank-remove';del.textContent='×';del.title='Удалить базу';
      del.onclick=async()=>{
        del.disabled=true;
        try{await send('REMOVE_BANK',{bankId:bank.id});await loadBanks();}
        catch(error){status.textContent=error.message;del.disabled=false;}
      };
      row.append(label,del);
      return row;
    }));
  }catch(error){list.replaceChildren();status.textContent=error.message;}
}
function openBankForm(){
  $('bankForm').reset();
  $('bankBindCourse').checked=!!currentCourseKey;
  $('bankBindCourse').disabled=!currentCourseKey;
  $('bankForm').hidden=false;
  $('bankFile').focus();
}
function bindBanks(){
  $('addBank').onclick=()=>{
    if(isPopup&&chrome.tabs?.create){
      chrome.tabs.create({url:chrome.runtime.getURL(`popup.html?sourceTabId=${encodeURIComponent(tabId||'')}&addBank=1`)});
      return;
    }
    openBankForm();
  };
  $('closeBank').onclick=()=>{$('bankForm').reset();$('bankForm').hidden=true;};
  $('bankForm').onsubmit=async event=>{
    event.preventDefault();
    const file=$('bankFile').files?.[0];
    if(!file){$('bankStatus').textContent='Выберите файл .docx или .json.';return;}
    const button=event.submitter||$('bankForm').querySelector('[type="submit"]');
    button.disabled=true;
    $('bankStatus').textContent='Импортирую базу…';
    try{
      const contentBase64=await fileToBase64(file);
      const bind=$('bankBindCourse').checked&&!!currentCourseKey&&!!activeCourseURL();
      await send('ADD_BANK',{bank:{
        name:$('bankName').value.trim(),
        fileName:file.name,
        contentBase64,
        ...(bind?{courseURL:activeCourseURL(),courseTitle:tabTitle}:{}),
      }});
      $('bankForm').reset();$('bankForm').hidden=true;
      await loadBanks();
    }catch(error){$('bankStatus').textContent=error.message;}
    finally{button.disabled=false;}
  };
}
async function refresh(){
  try{
    const {state}=await send('STATUS');
    if(state.courseURL&&state.courseURL!==courseURL){courseURL=state.courseURL;loadBanks();}
    $('status').textContent=actionError||state.message;
    $('log').textContent=(state.log||[]).map(x=>`${new Date(x.at).toLocaleTimeString()} ${x.text}`).join('\n');
    $('start').disabled=state.running;$('stop').disabled=!state.running;
  }catch(e){$('status').textContent=e.message;}
}
async function init(){
  const ownTab=await chrome.tabs.getCurrent?.().catch(()=>null);
  isPopup=!ownTab;
  if(isPopup&&chrome.tabs?.create){
    $('openTab').hidden=false;
    $('openTab').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL(`popup.html?sourceTabId=${encodeURIComponent(tabId||'')}`)});
  }
  const params=new URLSearchParams(location.search);
  const sourceTabId=Number(params.get('sourceTabId'))||null;
  let tab=sourceTabId?await chrome.tabs.get(sourceTabId).catch(()=>null):null;
  if(!tab){const [activeTab]=await chrome.tabs.query({active:true,currentWindow:true});tab=activeTab;}
  tabId=tab?.id;tabURL=tab?.url;tabTitle=tab?.title||'';
  $('extensionId').textContent=chrome.runtime.id;
  $('version').textContent=chrome.runtime.getManifest().version;
  const {token,settings}=await chrome.storage.local.get(['token','settings']);
  $('token').value=token||'';
  for(const key of options){$(key).checked=({autoNext:true,autoSubmit:false,makeFiles:true,rememberLectures:true,skipNeedsInput:false,...settings})[key];$(key).onchange=async()=>{await chrome.storage.local.set({settings:Object.fromEntries(options.map(k=>[k,$(k).checked]))});};}
  bindProviders();
  bindBanks();
  $('save').onclick=async()=>{try{await chrome.storage.local.set({token:$('token').value.trim()});actionError='';await checkBridge();await loadProviders();await loadBanks();await refresh();}catch(e){$('connection').textContent=e.message;}};
  for(const [id,type]of [['start','START'],['stop','STOP'],['cancel','CANCEL'],['retry','RETRY']])$(id).onclick=async()=>{
    if(pending)return;
    pending=true;actionError='';
    try{
      const normalized=type==='START'&&CoursePilotNavigation.normalizeURL(tabURL);
      const extras={};
      if(normalized){
        const origin=new URL(normalized).origin+'/*';
        if(!(chrome.runtime.getManifest().host_permissions||[]).includes(origin)){
          const granted=await chrome.permissions.request({origins:[origin]});
          if(!granted)throw Error('Для запуска разрешите доступ к этому учебному сайту.');
        }
        extras.siteURL=tabURL;
      }
      await send(type,extras);
      if(type==='START')await checkBridge();
      await refresh();
    }
    catch(e){actionError=e.message;$('status').textContent=e.message;}
    finally{pending=false;}
  };
  checkBridge();
  loadProviders();
  await loadBanks();
  if(params.get('addBank')==='1')openBankForm();
  await refresh();setInterval(refresh,2000);
}
init().catch(e=>{$('status').textContent=e.message;});
