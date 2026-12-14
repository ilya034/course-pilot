importScripts('navigation.js');
const {normalizeURL,practicumLessonURL,moodlePage,scopeOf,inScope}=globalThis.CoursePilotNavigation;
const HOSTS = new Set(['apps.openedu.ru','courses.openedu.ru','openedu.ru','learnonline.hse.ru','elearn.urfu.ru','exam1.urfu.ru']);
const BASE = 'http://127.0.0.1:17863';
const defaults = {autoNext:true, autoSubmit:false, playVideo:true, makeFiles:true,rememberLectures:true,transcribeVideo:true,skipNeedsInput:false};
const queues = new Map();
const allowed = url => {
  try {
    const u = new URL(url);
    if(u.protocol!=='https:'||u.port||u.username||u.password)return false;
    return HOSTS.has(u.hostname)||!!practicumLessonURL(url);
  } catch {return false;}
};
function siteOrigin(url){
  const normalized=normalizeURL(url);
  if(!normalized)return null;
  const {origin,pathname}=new URL(normalized);
  return /\/(?:login|signin|sign_in|oauth2|authorize)(?:[\/.]|$)/i.test(pathname)?null:origin;
}
async function courseAccess(url){
  if(allowed(url))return true;
  const origin=siteOrigin(url);
  if(!origin)return false;
  return (await siteScripts(origin)).length>0&&await chrome.permissions.contains({origins:[origin+'/*']});
}
async function siteScriptId(origin){
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(origin)));
  return 'course-moodle-'+Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
}
async function siteScripts(origin){
  if(!chrome.scripting?.getRegisteredContentScripts)return [];
  return chrome.scripting.getRegisteredContentScripts({ids:[await siteScriptId(origin)]});
}
async function registerSite(url){
  const origin=siteOrigin(url);
  if(!origin)throw Error('Откройте учебную страницу по HTTPS после входа в аккаунт.');
  const match=origin+'/*';
  if(!await chrome.permissions.contains({origins:[match]}))throw Error('Разрешите доступ к учебному сайту.');
  const [existing]=await siteScripts(origin);
  if(!existing)await chrome.scripting.registerContentScripts([{
    id:await siteScriptId(origin),matches:[match],
    js:['navigation.js','learning.js','adapter.js','content.js'],runAt:'document_idle'
  }]);
  else if(!existing.matches.includes(match))await chrome.scripting.updateContentScripts([{id:existing.id,matches:[match]}]);
}
async function bridge(path, method='GET', body) {
  const {token} = await chrome.storage.local.get('token');
  if (!token) throw Error('Сначала подключите локальный мост.');
  let r;
  try {
    r=await fetch(BASE+path, {method, headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'}, body:body === undefined ? undefined : JSON.stringify(body), signal:AbortSignal.timeout(15000)});
  } catch(error) {
    throw Error(error.name==='TimeoutError'?'Локальный мост не ответил вовремя.':'Локальный мост недоступен. Запустите bridge/START.cmd.');
  }
  if(r.status===401)throw Error('Токен не подходит. Скопируйте его из окна локального моста.');
  if(r.status===403)throw Error('Локальный мост привязан к другому расширению. Проверьте ID в настройках моста.');
  const data = await r.json();
  if (!r.ok) throw Error(data.error || `Ошибка моста ${r.status}`);
  return data;
}
async function connectPage(id,url,generic){
  const ping={type:'COURSE_PILOT_PING',url};
  const options={frameId:0};
  const present=await chrome.tabs.sendMessage(id,ping,options).catch(()=>null);
  if(present?.received)return;
  try {
    if((await chrome.tabs.get(id)).url!==url)throw Error('Страница изменилась');
    if(!generic)await chrome.scripting.executeScript({target:{tabId:id,allFrames:true},files:['video-mute.js']}).catch(()=>{});
    await chrome.scripting.executeScript({target:{tabId:id},files:['navigation.js','learning.js','adapter.js','content.js']});
    const response=await chrome.tabs.sendMessage(id,ping,options);
    if(response?.received)return;
  } catch {}
  throw Error('Не удалось подключиться к вкладке курса. Обновите страницу курса и нажмите «Запустить».');
}
const key = id => `tab:${id}`;
const edxFrames=new Map();
const edxRecovery=new Map();
const OPENEDU=new Set(['apps.openedu.ru','courses.openedu.ru','openedu.ru']);
function relatedEdxFrame(pageURL,frameURL){
  try{
    const page=new URL(pageURL), frame=new URL(frameURL);
    return page.origin===frame.origin||OPENEDU.has(page.hostname)&&OPENEDU.has(frame.hostname);
  }catch{return false;}
}
function edxUnitURL(value,kind){
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.username||url.password)return null;
    const unit=kind==='frame'
      ? decodeURIComponent(url.pathname).match(/^\/(?:xblock|container)\/(block-v1:[^/]+)/i)?.[1]
      : decodeURIComponent(url.pathname).match(/\/(block-v1:[^/]+)\/?$/i)?.[1];
    return unit||null;
  }catch{return null;}
}
function edxFrameKey(value){
  try{
    const url=new URL(value);
    if(!edxUnitURL(url.href,'frame')||url.username||url.password)return null;
    url.hash='';
    url.searchParams.sort();
    return url.origin+decodeURIComponent(url.pathname).replace(/\/$/,'')+url.search;
  }catch{return null;}
}
function selectEdxFrame(frames,pageURL,expectedURL){
  const pageUnit=edxUnitURL(pageURL,'page');
  if(!frames||!pageUnit)return null;
  if(expectedURL===undefined)return pageUnit.includes('+type@vertical+')?
    [...frames.values()].reverse().find(frame=>relatedEdxFrame(pageURL,frame.frameURL)&&edxUnitURL(frame.frameURL,'frame')===pageUnit):null;
  if(!relatedEdxFrame(pageURL,expectedURL))return null;
  const expected=edxFrameKey(expectedURL);
  const frameUnit=edxUnitURL(expectedURL,'frame');
  if(!expected||!frameUnit||frameUnit.split('+type@')[0]!==pageUnit.split('+type@')[0])return null;
  if(pageUnit.includes('+type@vertical+')&&pageUnit!==frameUnit)return null;
  const exact=frames.get(expected);
  if(exact)return exact;
  // An LMS redirect can add activation or access-check query parameters.
  const origin=new URL(expectedURL).origin;
  const matching=[...frames.values()].filter(frame=>relatedEdxFrame(pageURL,frame.frameURL)&&edxUnitURL(frame.frameURL,'frame')===frameUnit);
  const sameOrigin=matching.filter(frame=>new URL(frame.frameURL).origin===origin);
  if(sameOrigin.length)return sameOrigin.length===1?sameOrigin[0]:null;
  return matching.length===1?matching[0]:null;
}
function rememberEdxFrame(id,frame){
  const key=edxFrameKey(frame.frameURL);
  if(!key)return false;
  const frames=edxFrames.get(id)||new Map();
  for(const [oldKey,old] of frames)if(old.frameId===frame.frameId||oldKey===key)frames.delete(oldKey);
  frames.set(key,frame);
  if(frames.size>8)frames.delete(frames.keys().next().value);
  edxFrames.set(id,frames);
  return true;
}
async function recoverEdxFrame(id,pageURL,expectedURL,runGeneration){
  if(!chrome.scripting?.executeScript||!relatedEdxFrame(pageURL,expectedURL)||!edxFrameKey(expectedURL))return null;
  const expectedUnit=edxUnitURL(expectedURL,'frame');
  const pageUnit=edxUnitURL(pageURL,'page');
  if(!pageUnit||pageUnit.split('+type@')[0]!==expectedUnit.split('+type@')[0]||
    (pageUnit.includes('+type@vertical+')&&pageUnit!==expectedUnit))return null;
  const now=Date.now(), previous=edxRecovery.get(id);
  if(previous?.expectedURL===expectedURL&&previous.runGeneration===runGeneration&&now-previous.at<5000)return null;
  edxRecovery.set(id,{expectedURL,runGeneration,at:now});
  try{
    const found=await chrome.scripting.executeScript({
      target:{tabId:id,allFrames:true},
      func:()=>window.top===window?null:location.href,
    });
    const candidates=new Map();
    const duplicates=new Set();
    for(const {frameId,documentId,result:frameURL} of found){
      if(!Number.isInteger(frameId)||frameId<=0||edxUnitURL(frameURL,'frame')!==expectedUnit)continue;
      const key=edxFrameKey(frameURL);
      if(candidates.has(key))duplicates.add(key);
      candidates.set(key,{frameId,documentId,frameURL});
    }
    if(duplicates.size)return null;
    const frame=selectEdxFrame(candidates,pageURL,expectedURL);
    if(!frame)return null;
    const target=frame.documentId?{tabId:id,documentIds:[frame.documentId]}:{tabId:id,frameIds:[frame.frameId]};
    await chrome.scripting.executeScript({target,files:['learning.js','adapter.js','edx-frame.js']});
    rememberEdxFrame(id,frame);
    return frame;
  }catch{return null;}
}
let creatingOffscreen;
async function offscreen(type,tabId,extra={}){
  const result=await chrome.runtime.sendMessage({target:'offscreen',type,tabId,...extra});
  if(result?.error)throw Error(result.error);
  if(!result?.data)throw Error('Документ записи не отвечает');return result.data;
}
async function ensureOffscreen(){
  if(!chrome.offscreen||!chrome.tabCapture)throw Error('Нужен браузер Chromium 116+ с tabCapture/offscreen');
  if(await chrome.offscreen.hasDocument())return;
  if(!creatingOffscreen)creatingOffscreen=chrome.offscreen.createDocument({url:'offscreen.html',reasons:['USER_MEDIA'],justification:'Локальная расшифровка звука учебной вкладки без микрофона'}).finally(()=>{creatingOffscreen=null;});
  await creatingOffscreen;
}
async function disarm(id,state){
  if(chrome.offscreen&&await chrome.offscreen.hasDocument())await offscreen('DISARM',id).catch(()=>{});
  if(state?.learningVideo?.id && ['recording','flushing'].includes(state.learningVideo.phase))await bridge(`/recordings/${state.learningVideo.id}/cancel`,'POST',{}).catch(()=>{});
}
async function readState(id) {return (await chrome.storage.session.get(key(id)))[key(id)] || {running:false,message:'Остановлено',log:[]};}
async function writeState(id, patch) {
  const state = {...await readState(id),...patch};
  if (patch.message) state.log = [...(state.log||[]),{at:Date.now(),text:patch.message}].slice(-30);
  await chrome.storage.session.set({[key(id)]:state});
  return state;
}
const elearnOrigin='https://elearn.urfu.ru';
const examOrigin='https://exam1.urfu.ru';
function urfuQuizURL(value){
  try{
    const url=new URL(value);
    return [elearnOrigin,examOrigin].includes(url.origin)&&!url.username&&!url.password
      && /^\/mod\/quiz\/(?:view|attempt|summary|review)\.php$/.test(url.pathname)?url:null;
  }catch{return null;}
}
function canonicalActivity(value){
  try{const url=new URL(value);url.hash='';return url.href;}catch{return null;}
}
async function followUrFUQuiz(id,tab,explicit=false){
  const old=await readState(id);
  const target=urfuQuizURL(tab?.url);
  if(!target||old.origin===target.origin)return old;
  const sourceId=old.origin===elearnOrigin?id:tab.openerTabId;
  if(!Number.isInteger(sourceId))return old;
  const source=sourceId===id?old:await readState(sourceId);
  if(source.origin!==elearnOrigin||(!explicit&&!source.running)||!source.courseURL?.startsWith(elearnOrigin+'/course/view.php?')||
    !canonicalActivity(source.pageURL)?.startsWith(elearnOrigin+'/'))return old;
  const entries=source.courseEntries||[];
  const module=entries.find(entry=>canonicalActivity(entry.url)===canonicalActivity(source.pageURL))||
    entries.find(entry=>canonicalActivity(entry.url)===canonicalActivity(source.activeModuleURL));
  if(!module||!canonicalActivity(module.url)?.startsWith(elearnOrigin+'/mod/'))return old;
  const state=await writeState(id,{running:true,origin:target.origin,courseURL:source.courseURL,courseEntries:entries,
    visited:source.visited||[],activeModuleURL:module.url,externalCourseURL:source.courseURL,pageURL:target.href,
    fingerprint:null,jobId:null,applied:false,acted:null,runGeneration:crypto.randomUUID(),message:'Контекст курса УрФУ перенесён в попытку'});
  if(sourceId!==id)await writeState(sourceId,{running:false,message:'Прохождение продолжено во вкладке теста'});
  return state;
}
function isScormPopup(url){
  const page=moodlePage(url);
  return !!page&&(page.path==='/mod/scorm/player.php'||page.path.startsWith('/pluginfile.php/'));
}
function scormModuleFor(senderURL,state){
  const page=new URL(senderURL);
  const module=new URL(state.activeModuleURL||page.origin);
  const id=page.searchParams.get('cm')||module.searchParams.get('id');
  const scope=scopeOf(state.courseURL), player=moodlePage(senderURL), activity=moodlePage(module.href);
  if(scope?.type!=='moodle'||!isScormPopup(senderURL)||activity?.path!=='/mod/scorm/view.php'||
    player.origin!==activity.origin||player.basePath!==activity.basePath||!inScope(module.href,scope)||
    !/^\d+$/.test(id||'')||id!==module.searchParams.get('id')){
    throw Error('Откройте лекцию со страницы оглавления Moodle');
  }
  return module.href;
}
async function followScorm(id,tab){
  const old=await readState(id);
  if(Number.isInteger(old.scormParent)){
    const parent=await readState(old.scormParent);
    return old.running&&!parent.running?writeState(id,{running:false,message:'Пауза в исходной вкладке курса'}):old;
  }
  if(!isScormPopup(tab?.url)||!Number.isInteger(tab.openerTabId))return old;
  const parentId=tab.openerTabId;
  const parent=await readState(parentId);
  const module=canonicalActivity(parent.activeModuleURL);
  const player=moodlePage(tab.url), activity=moodlePage(module), scope=scopeOf(parent.courseURL);
  if(!parent.running||parent.scormChild||scope?.type!=='moodle'||activity?.path!=='/mod/scorm/view.php'||
    player.origin!==activity.origin||player.basePath!==activity.basePath||!inScope(module,scope))return old;
  const cm=new URL(tab.url).searchParams.get('cm');
  if(cm&&cm!==new URL(module).searchParams.get('id'))return old;
  await writeState(parentId,{scormChild:id,message:'Лекция открыта в отдельном окне'});
  return writeState(id,{running:true,origin:player.origin,courseURL:parent.courseURL,courseEntries:parent.courseEntries,
    activeModuleURL:module,visited:parent.visited,scormParent:parentId,pageURL:tab.url,
    runGeneration:parent.runGeneration,message:'Контекст курса передан в окно лекции'});
}
chrome.tabs.onRemoved.addListener(id => {
  edxFrames.delete(id);edxRecovery.delete(id);
  return readState(id).then(async state=>{
    if(Number.isInteger(state.scormParent)){
      const parent=await readState(state.scormParent);
      if(parent.scormChild===id){
        const visited=[...new Set([...(parent.visited||[]),...(state.visited||[])])].slice(-1000);
        await writeState(state.scormParent,{scormChild:null,visited,acted:null,running:parent.running&&visited.includes(state.activeModuleURL),
          message:'Окно лекции закрыто'});
      }
    }
    await disarm(id,state);
  }).finally(()=>chrome.storage.session.remove(key(id)));
});
function topPageURL(sender){
  if(sender.frameId===0&&sender.tab?.url){
    try{
      if(new URL(sender.tab.url).origin===new URL(sender.url).origin)return sender.tab.url;
    }catch{}
  }
  return sender.url;
}
chrome.runtime.onMessage.addListener((m,sender,reply) => {
  if(m.target==='offscreen')return;
  const audioDocument=!sender.tab&&sender.url===chrome.runtime.getURL('offscreen.html');
  if(audioDocument&&['AUDIO_ERROR','AUDIO_LOST'].includes(m.type)){
    readState(m.tabId).then(async state=>{await disarm(m.tabId,state);await writeState(m.tabId,{running:false,audioArmed:false,learningVideo:null,message:m.message||'Захват звука вкладки остановлен'});}).catch(()=>{});reply({data:{ok:true}});return;
  }
  const popupURL = chrome.runtime.getURL('popup.html');
  const popup = sender.url === popupURL || !!sender.url?.startsWith(popupURL + '?');
  const playerFrame=m.type==='FRAME_MEDIA'&&sender.tab&&sender.frameId>0;
  const id = popup?m.tabId:sender.tab?.id;
  if (!popup && !playerFrame && !(m.type==='EDX_FRAME_READY'&&sender.tab&&sender.frameId>0) && (!sender.tab || sender.frameId !== 0)) {reply({error:'Источник не разрешён'}); return;}
  // Serialize state mutations, including overlapping popup/content messages.
  const previous = queues.get(id) || Promise.resolve();
  const task = previous.catch(()=>{}).then(async () => {
    if(m.type==='EDX_FRAME_READY'&&sender.tab&&sender.frameId>0){
      if((sender.tab.url&&!relatedEdxFrame(sender.tab.url,sender.url))||!await courseAccess(sender.url)||
        !rememberEdxFrame(id,{frameId:sender.frameId,documentId:sender.documentId,frameURL:sender.url})){
        throw Error('Встроенный урок не соответствует открытой странице');
      }
      return true;
    }
    if(!popup&&!await courseAccess(playerFrame?sender.tab.url:sender.url))throw Error('Источник не разрешён');
    if (m.type === 'HEALTH' && popup) return bridge('/health');
    if (m.type === 'PROVIDERS' && popup) return bridge('/providers');
    if (m.type === 'ADD_PROVIDER' && popup) return bridge('/providers','POST',m.profile);
    if (m.type === 'UPDATE_PROVIDER' && popup && /^[a-f0-9-]{36}$/.test(m.providerId)) return bridge('/providers/'+m.providerId+'/update','POST',m.profile);
    if (m.type === 'REMOVE_PROVIDER' && popup && /^[a-f0-9-]{36}$/.test(m.providerId)) return bridge('/providers/'+m.providerId+'/remove','POST',{});
    if (m.type === 'BANKS' && popup) {
      const state = id ? await readState(id) : {};
      const courseURL = m.courseURL || state.courseURL || '';
      return bridge('/banks' + (courseURL ? '?courseURL=' + encodeURIComponent(courseURL) : ''));
    }
    if (m.type === 'ADD_BANK' && popup) return bridge('/banks','POST',m.bank);
    if (m.type === 'LINK_BANK' && popup && /^[a-f0-9-]{36}$/.test(m.bankId)) {
      return bridge('/banks/'+m.bankId+'/link','POST',{courseURL:m.courseURL,courseTitle:m.courseTitle,linked:m.linked!==false});
    }
    if (m.type === 'REMOVE_BANK' && popup && /^[a-f0-9-]{36}$/.test(m.bankId)) return bridge('/banks/'+m.bankId+'/remove','POST',{});
    if(m.type==='AUDIO_ARM'&&popup){
      const tab=await chrome.tabs.get(id);if(!await courseAccess(tab.url))throw Error('Откройте учебную вкладку');
      await ensureOffscreen();
      const current=await offscreen('CHECK',id);
      if(!current.armed){const streamId=await chrome.tabCapture.getMediaStreamId({targetTabId:id});await offscreen('ARM',id,{streamId});}
      return writeState(id,{audioArmed:true,message:'Разрешён звук только этой вкладки. Микрофон не используется.'});
    }
    if(m.type==='REGISTER_PLAYERS'&&popup){
      const state=await readState(id);const origins=state.requiredOrigins||[];
      if(!origins.length)throw Error('Сначала запустите урок со встроенным видео');
      if(!await chrome.permissions.contains({origins}))throw Error('Доступ к плееру не предоставлен');
      const registered=await chrome.scripting.getRegisteredContentScripts();
      const added=[];
      for(const origin of origins){
        const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(origin)))].slice(0,12).map(b=>b.toString(16).padStart(2,'0')).join('');
        const scriptId='course-player-'+digest;
        if(!registered.some(script=>script.id===scriptId))added.push({id:scriptId,matches:[origin],js:['learning.js','frame-media.js'],allFrames:true,persistAcrossSessions:true,runAt:'document_idle'});
      }
      if(added.length)await chrome.scripting.registerContentScripts(added);
      const stored=await chrome.storage.local.get('playerOrigins');const playerOrigins=[...new Set([...(stored.playerOrigins||[]),...origins])];
      await chrome.storage.local.set({playerOrigins});
      await chrome.scripting.executeScript({target:{tabId:id,allFrames:true},files:['learning.js','frame-media.js']}).catch(()=>{});
      return writeState(id,{playerGrantRevision:Date.now(),message:'Доступ к выбранному плееру предоставлен. Нажмите «Запустить».'});
    }
    if (m.type === 'STATUS') {
      const tab=!popup&&sender.tab?{...sender.tab,url:sender.url}:null;
      const state=tab?(isScormPopup(tab.url)?await followScorm(id,tab):await followUrFUQuiz(id,tab)):await readState(id);
      return {state,settings:{...defaults,...(await chrome.storage.local.get('settings')).settings}};
    }
    if (m.type === 'START' && popup) {
      const tab = await chrome.tabs.get(id);
      if(!allowed(tab.url)){
        if(m.siteURL!==tab.url)throw Error('Откройте учебную страницу по HTTPS и нажмите «Запустить».');
        await registerSite(tab.url);
      }
      await bridge('/health');
      const generic=!moodlePage(tab.url)&&scopeOf(tab.url)?.type!=='edx';
      if(chrome.scripting?.executeScript)await connectPage(id,tab.url,generic);
      const old = isScormPopup(tab.url)?await followScorm(id,tab):await followUrFUQuiz(id,tab,true);
      const origin=new URL(tab.url).origin;
      const practicum=practicumLessonURL(tab.url);
      const resetCourse=(old.origin&&old.origin!==origin)||!!old.generic!==generic;
      const samePage=practicum?practicumLessonURL(old.pageURL)===practicum:old.pageURL===tab.url;
      const state=await writeState(id,{running:true,origin,generic,message:practicum?'Практикум: расширение запущено':generic?'Запущено в универсальном режиме':'Запущено',acted:null,runGeneration:crypto.randomUUID(),
        ...(resetCourse?{courseURL:null,courseEntries:[],externalCourseURL:null,activeModuleURL:null,visited:[],savedLecture:null,learnedMediaKeys:[]}:{}),
        ...(samePage && !resetCourse ? {} : {jobId:null,fingerprint:null,applied:false})});
      if(chrome.tabs.sendMessage){
        const start={type:'COURSE_PILOT_START',url:tab.url};
        chrome.tabs.sendMessage(id,start,{frameId:0}).catch(()=>{});
      }
      return state;
    }
    if (m.type === 'STOP' && popup) {const state=await readState(id);await disarm(id,state);return writeState(id,{running:false,audioArmed:false,learningVideo:null,message:'Пауза. Задание нейросети сохраняется.'});}
    if (m.type === 'CANCEL' && popup) {
      const state = await readState(id);
      await disarm(id,state);
      if (state.jobId) await bridge(`/jobs/${encodeURIComponent(state.jobId)}/cancel`,'POST',{});
      return writeState(id,{running:false,jobId:null,applied:false,audioArmed:false,learningVideo:null,generation:crypto.randomUUID(),message:'Задание отменено'});
    }
    if (m.type === 'RETRY' && popup) {
      const state = await readState(id);
      if(state.learningVideo?.id&&state.learningVideo.phase==='transcribing'){
        const recording=await bridge(`/recordings/${state.learningVideo.id}`);
        if(recording.status==='error')await bridge(`/recordings/${state.learningVideo.id}/retry`,'POST',{});
        else if(!['queued','running','ready'].includes(recording.status))throw Error('Аудиозапись нужно записать заново');
        return writeState(id,{running:true,runGeneration:crypto.randomUUID(),message:'Повтор локальной расшифровки сохранённого аудио'});
      }
      if (!state.jobId) throw Error('Нет задания для повтора');
      const {providerId}=await chrome.storage.local.get('providerId');
      const validProviderId=/^[a-f0-9-]{36}$/.test(providerId||'')?providerId:undefined;
      const job=await bridge(`/jobs/${encodeURIComponent(state.jobId)}/retry`,'POST',{...(validProviderId?{providerId:validProviderId}:{})});
      return writeState(id,{running:true,applied:false,edxAwaitingGradeJob:null,message:'Повтор задания: '+(job.providerName||'выбранная нейросеть')});
    }
    const state = await readState(id);
    if (!state.running || state.origin !== new URL(playerFrame?sender.tab.url:sender.url).origin) throw Error('Автоматизация на паузе или переход на другой сайт');
    const senderURL=topPageURL(sender);
    if(m.type==='RETURN_URFU_COURSE'&&sender.tab&&sender.frameId===0){
      const target=canonicalActivity(m.url);
      if(!urfuQuizURL(senderURL)||!state.externalCourseURL||state.externalCourseURL!==state.courseURL||
        !target?.startsWith(elearnOrigin+'/')||!(state.courseEntries||[]).some(entry=>canonicalActivity(entry.url)===target)){
        throw Error('Не удалось подтвердить следующий пункт исходного курса УрФУ');
      }
      const previous=state.activeModuleURL;
      await writeState(id,{origin:elearnOrigin,externalCourseURL:null,activeModuleURL:target,
        visited:[...new Set([...(state.visited||[]),previous].filter(Boolean))].slice(-1000),
        message:'Возвращаюсь к следующему пункту курса УрФУ'});
      try{await chrome.tabs.update(id,{url:target});}
      catch(error){await writeState(id,{origin:state.origin,externalCourseURL:state.externalCourseURL,activeModuleURL:previous});throw error;}
      return {ok:true};
    }
    if(m.type==='EDX_UNIT'&&sender.tab&&sender.frameId===0){
      let pageURL=senderURL;
      let frame=selectEdxFrame(edxFrames.get(id),pageURL,m.expectedURL);
      if(!frame&&chrome.tabs?.get){
        const live=(await chrome.tabs.get(id).catch(()=>null))?.url;
        if(live&&live!==pageURL){
          try{
            if(new URL(live).origin===new URL(pageURL).origin){
              pageURL=live;
              frame=selectEdxFrame(edxFrames.get(id),pageURL,m.expectedURL);
            }
          }catch{}
        }
      }
      if(!frame&&!m.action){
        frame=await recoverEdxFrame(id,pageURL,m.expectedURL,state.runGeneration);
      }
      if(!frame)return {pending:true,reason:'frame_not_registered'};
      if(m.action==='submit'&&!(await chrome.storage.local.get('settings')).settings?.autoSubmit)throw Error('Автоотправка выключена');
      let response;
      try{
        const request={type:'EDX_FRAME_READ',frameURL:frame.frameURL,pageURL,
          includeContext:m.includeContext,includeLecture:m.includeLecture===true,action:m.action,result:m.result,fingerprint:m.fingerprint};
        const target=frame.documentId?{documentId:frame.documentId}:{frameId:frame.frameId};
        response=await chrome.tabs.sendMessage(id,request,target);
      }catch{
        const frames=edxFrames.get(id);
        const frameKey=edxFrameKey(frame.frameURL);
        if(frames?.get(frameKey)===frame)frames.delete(frameKey);
        return {pending:true,reason:'frame_unreachable'};
      }
      if(response?.error)throw Error(response.error);
      return response?.data?{...response.data,frameURL:frame.frameURL}:{pending:true};
    }
    if(playerFrame){
      const frameURL=new URL(sender.url);const grant=frameURL.origin+'/*';
      if(frameURL.protocol!=='https:'||m.frameURL!==sender.url||!await chrome.permissions.contains({origins:[grant]}))throw Error('Плеер не разрешён');
      const {playerOrigins=[]}=await chrome.storage.local.get('playerOrigins');if(!playerOrigins.includes(grant))throw Error('Плеер не привязан к Course Pilot');
      if(typeof m.key!=='string'||!/^[a-zA-Z0-9_:-]{1,100}$/.test(m.key)||!['ready','playing','paused','ended'].includes(m.state))throw Error('Некорректное состояние плеера');
      const frameMedia={...(state.frameMedia||{})};
      const mediaKey=sender.frameId+':'+m.key;
      if(!frameMedia[mediaKey]&&Object.keys(frameMedia).length>=20)throw Error('Слишком много плееров');
      const prior=frameMedia[mediaKey];const source=typeof m.source==='string'?m.source.slice(0,4096):'';
      frameMedia[mediaKey]={key:mediaKey,localKey:m.key,frameId:sender.frameId,frameURL:sender.url,pageURL:sender.tab.url,source,state:m.state,ended:m.state==='ended'||(m.state==='paused'&&prior?.ended===true&&prior.source===source),currentTime:Number.isFinite(m.currentTime)?m.currentTime:0,duration:Number.isFinite(m.duration)?m.duration:0,captions:m.captions?.complete===true&&typeof m.captions.text==='string'&&m.captions.text.length<=200000?{complete:true,text:m.captions.text,source:'frame-captions'}:null};
      await writeState(id,{frameMedia});return {allowed:true};
    }
    if(m.type==='REQUEST_PLAYER_HOSTS'){
      const origins=[...new Set((m.urls||[]).slice(0,8).map(value=>{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password)throw Error('Недопустимый адрес плеера');return u.origin+'/*';}))];
      const {playerOrigins=[]}=await chrome.storage.local.get('playerOrigins');
      await writeState(id,{requiredOrigins:origins});return {registered:origins.every(origin=>playerOrigins.includes(origin)),origins};
    }
    if(m.type==='FRAME_PLAY'){
      const media=state.frameMedia?.[m.key];if(!media||media.pageURL!==senderURL)throw Error('Состояние плеера устарело');
      const response=await chrome.tabs.sendMessage(id,{target:'course-pilot-frame',type:'FRAME_PLAY',key:media.localKey,restart:m.restart===true},{frameId:media.frameId});
      if(response?.error)throw Error(response.error);return response?.data||{};
    }
    if (m.type === 'PATCH') {
      const permitted = {};
      for (const k of ['running','message','pageURL','fingerprint','jobId','applied','acted','scope','visited','courseURL','courseEntries','activeModuleURL','savedLecture','learningVideo','learnedMediaKeys','edxSubmittedJob','edxAwaitingGradeJob','edxAwaitingGradeMessage']) if (k in m.patch) permitted[k]=m.patch[k];
      if(permitted.running===false){await disarm(id,state);permitted.audioArmed=false;if(['recording','flushing'].includes(state.learningVideo?.phase))permitted.learningVideo=null;}
      if(permitted.courseURL && state.courseURL && permitted.courseURL!==state.courseURL){await disarm(id,state);permitted.audioArmed=false;permitted.learningVideo=null;permitted.learnedMediaKeys=[];permitted.savedLecture=null;}
      return writeState(id,permitted);
    }
    if(m.type==='SAVE_NOTE'){
      let url=senderURL;
      if(m.note.url!==url&&chrome.tabs?.get){
        const live=(await chrome.tabs.get(id).catch(()=>null))?.url;
        if(live&&new URL(live).origin===new URL(url).origin)url=live;
      }
      if(!state.courseURL||m.note.url!==url)throw Error('Не определён курс или страница изменилась');
      if(isScormPopup(url)&&/^scorm-text(?::[a-f0-9]{64})?$/.test(m.note.source||'')){
        url=scormModuleFor(url,state);
      }
      return bridge('/learning/notes','POST',{...m.note,url,courseURL:state.courseURL});
    }
    if(m.type==='LEARNING_NOTES'){
      if(!state.courseURL)throw Error('Не определён текущий курс');
      return bridge(`/learning/notes?courseURL=${encodeURIComponent(state.courseURL)}`);
    }
    if(m.type==='AUDIO_BEGIN'){
      if(!state.courseURL||!state.audioArmed)throw Error('Для расшифровки нажмите «Запустить» в панели, разрешив звук вкладки');
      const {token}=await chrome.storage.local.get('token');
      const recording=await bridge('/recordings','POST',{courseURL:state.courseURL,url:senderURL,title:m.title,mime:'audio/webm;codecs=opus',source:m.source});
      try{await offscreen('BEGIN',id,{recordingId:recording.id,token});}catch(e){await bridge(`/recordings/${recording.id}/cancel`,'POST',{});throw e;}
      await writeState(id,{learningVideo:{id:recording.id,key:m.key,phase:'recording',pageURL:senderURL}});return recording;
    }
    if(m.type==='AUDIO_FINISH'){
      if(!state.learningVideo?.id||state.learningVideo.key!==m.key)throw Error('Запись не найдена');
      const completion=await offscreen('FINISH',id);
      if(!completion.flushed){await writeState(id,{learningVideo:{...state.learningVideo,phase:'flushing'}});return {status:'flushing'};}
      const recording=await bridge(`/recordings/${state.learningVideo.id}/finish`,'POST',{});
      await writeState(id,{learningVideo:{...state.learningVideo,phase:'transcribing'}});return recording;
    }
    if(m.type==='AUDIO_RESULT'){
      if(!state.learningVideo?.id)throw Error('Запись не найдена');
      return bridge(`/recordings/${state.learningVideo.id}`);
    }
    if(m.type==='AUDIO_DISCARD'){
      if(!state.learningVideo?.id)return {ok:true};
      await offscreen('DROP',id);
      await bridge(`/recordings/${state.learningVideo.id}/cancel`,'POST',{});
      await writeState(id,{learningVideo:null});return {ok:true};
    }
    if (m.type === 'CREATE') {
      let url=senderURL;
      if(practicumLessonURL(senderURL)){
        // MessageSender.url can still describe the document's initial SPA route.
        url=practicumLessonURL((await chrome.tabs.get(id)).url);
        if(!url||url!==practicumLessonURL(m.page.url))return {pageChanged:true};
      }else{
        if (m.page.url !== url && chrome.tabs?.get) {
          const live = (await chrome.tabs.get(id).catch(() => null))?.url;
          if (live && new URL(live).origin === new URL(url).origin) url = live;
        }
        if (m.page.url !== url) throw Error('Страница изменилась');
        if(m.scorm&&isScormPopup(url))url=scormModuleFor(url,state);
      }
      const {courseURL}=state;
      const generic=state.generic===true&&!moodlePage(url)&&scopeOf(url)?.type!=='edx';
      if(generic&&(!state.running||state.origin!==new URL(url).origin||m.kind!=='answers'))throw Error('Запустите универсальный режим на текущей странице теста.');
      const sameOriginCourse=!generic&&courseURL&&scopeOf(courseURL)?.origin===new URL(url).origin;
      const page={...m.page,url,...(sameOriginCourse?{courseURL}:{})};
      const {providerId}=await chrome.storage.local.get('providerId');
      const validProviderId=/^[a-f0-9-]{36}$/.test(providerId||'')?providerId:undefined;
      const requestKey = [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify({page,kind:m.kind,generic,providerId:validProviderId||'',generation:state.generation||''}))))].map(b=>b.toString(16).padStart(2,'0')).join('');
      const result = await bridge('/jobs','POST',{kind:m.kind,page,generic,...(validProviderId?{providerId:validProviderId}:{}),idempotencyKey:requestKey});
      const job = result.job || result;
      await writeState(id,{jobId:job.id,fingerprint:m.fingerprint,pageURL:practicumLessonURL(url)||m.page.url,applied:false,acted:null,suggestions:m.suggestions||[],filteredUnreadable:m.filteredUnreadable===true,message:'Задание передано: '+(job.providerName||'выбранная нейросеть')});
      return job;
    }
    if (m.type === 'JOB') return bridge(`/jobs/${encodeURIComponent(state.jobId)}`);
    if (m.type === 'FILE') {
      if (!state.jobId || !Number.isInteger(m.index) || m.index<0 || m.index>9) throw Error('Некорректный файл');
      return bridge(`/jobs/${encodeURIComponent(state.jobId)}/files/${m.index}`);
    }
    throw Error('Неизвестная команда');
  });
  queues.set(id,task);
  task.then(data=>reply({data}),e=>reply({error:e.message})).finally(()=>{if (queues.get(id)===task) queues.delete(id);});
  return true;
});
