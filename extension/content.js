(() => {
  if(globalThis.coursePilotContentMounted)return;
  globalThis.coursePilotContentMounted=true;
  const A=globalThis.CoursePilotAdapter;
  const N=globalThis.CoursePilotNavigation;
  const L=globalThis.CoursePilotLearning;
  const practicumPage=()=>location.origin==='https://practicum.yandex.ru'?N.practicumLessonURL(location.href):null;
  const pageIdentity=()=>practicumPage()||location.href;
  let startURL=null, syncShareRetried=null, frameWaitSince=null;
  let activeFrameURL=null, previousFrameURL=null;
  const scormPlayback=new WeakMap();
  let scormActivation=null;
  let scormSubmission=null;
  const unitFrame=()=>A.all('#unit-iframe,iframe[src*="/xblock/"],iframe[src*="/container/"]').find(A.visible);
  let busy=false, lastMessage='', sessionURL=pageIdentity(), mountedAt=Date.now();
  let settleTimer=null, completionTimer=null, watchingCompletion=false;
  const renderDelay=1200;
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  async function send(type,more={}){const r=await chrome.runtime.sendMessage({type,...more});if(r.error)throw Error(r.error);return r.data;}
  async function patch(patch){return send('PATCH',{patch});}
  async function report(message){if(lastMessage===message)return;lastMessage=message;await patch({message});}
  async function pause(message){await patch({running:false,message});lastMessage=message;}
  async function assertRunning(){const {state}=await send('STATUS');if(!state.running||state.origin!==location.origin)throw Error('Работа на паузе');return state;}
  async function clickOnce(el,state,tag){
    const page=pageIdentity();
    const action=`${page}:${tag}`;
    if(state.acted===action){await pause('Действие уже выполнено. Проверьте страницу и нажмите «Запустить», если нужен следующий шаг.');return false;}
    if(el.tagName==='A'){
      const url=new URL(el.href,location.href);
      if(url.origin!==location.origin)throw Error('Переход на другой сайт остановлен');
    }
    await assertRunning();
    const gate=A.gate();
    if(gate){
      await pause(gate);
      return false;
    }
    const stillCurrent=()=>pageIdentity()===page&&el.isConnected!==false&&!el.disabled;
    const practicum=practicumPage();
    if(practicum&&!stillCurrent())return false;
    await patch({acted:action,message:`Действие: ${tag}`});
    if(practicum&&!stillCurrent())return false;
    el.click();return true;
  }
  async function waitFor(fn,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){await assertRunning();const result=fn();if(result)return result;await sleep(600);}throw Error('Не получено подтверждение страницы');}
  async function syncCourse(state){
    const collected=N.collect(document,location);
    if(collected.error==='ambiguous_course')throw Error('Найдено несколько курсов: автоматический переход остановлен');
    if(collected.courseURL){
      const moodle=collected.scope?.type==='moodle';
      const current=moodle?N.activityKey(location.href,collected.scope):null;
      const discovered=current?collected.entries.map(entry=>N.activityKey(entry.url,collected.scope)===current?
        {...entry,completed:false,completionKnown:false}:entry):collected.entries;
      if(state.courseURL && state.courseURL!==collected.courseURL){
        state=await patch({courseURL:collected.courseURL,courseEntries:discovered,visited:[],activeModuleURL:null});
      }else{
        const previous=state.courseEntries||[];
        let entries=discovered.length?discovered:previous;
        if(moodle&&previous.length&&!location.pathname.endsWith('/course/view.php')){
          const updates=new Map(discovered.map(entry=>[N.activityKey(entry.url,collected.scope),entry]));
          entries=previous.map(entry=>{
            const key=N.activityKey(entry.url,collected.scope);
            const update=key===current?null:updates.get(key);
            if(!update)return entry;
            return {...entry,...update,completed:update.completionKnown||update.completed?update.completed:entry.completed,
              completionKnown:entry.completionKnown||update.completionKnown};
          });
        }
        if(state.courseURL!==collected.courseURL||JSON.stringify(entries)!==JSON.stringify(state.courseEntries))state=await patch({courseURL:collected.courseURL,courseEntries:entries});
      }
    }
    return state;
  }
  async function advance(state,settings){
    if(!settings.autoNext){await pause('Задание завершено. Автопереход выключен.');return;}
    const visited=[...new Set([...(state.visited||[]),N.normalizeURL(location.href),state.activeModuleURL].filter(Boolean))].slice(-1000);
    const scope=N.scopeOf?.(state.courseURL);
    const openEdx=scope?.type==='edx';
    if(openEdx && N.scopeOf(location.href)?.id!==scope.id){
      await pause('OpenEdu: откройте материалы текущего курса и нажмите «Запустить».');return;
    }
    if(state.externalCourseURL){
      const entry=N.chooseNext({currentURL:state.activeModuleURL,entries:state.courseEntries||[],visited,courseURL:state.externalCourseURL});
      if(entry){await send('RETURN_URFU_COURSE',{url:entry.url});return;}
      await pause('В исходном оглавлении УрФУ больше нет доступных пунктов.');return;
    }
    const entry=N.chooseNext({currentURL:state.activeModuleURL||location.href,entries:state.courseEntries||[],visited,courseURL:state.courseURL});
    const next=A.nextControl(control=>{
      if(control.tagName!=='A'||!scope)return true;
      const target=N.activityKey(control.href,scope);
      const current=N.activityKey(location.href,scope);
      if(target&&(target!==current||control.id==='next-activity-link')){
        if(visited.some(url=>N.activityKey(url,scope)===target)||
          (state.courseEntries||[]).some(item=>N.activityKey(item.url,scope)===target&&(item.completed||item.available===false)))return false;
      }
      if(openEdx)return !!target;
      // The outline has the module order. Keep native controls for pages within a module.
      return control.id!=='next-activity-link'||!!target&&(!entry||target===N.activityKey(entry.url,scope));
    });
    if(next){
      const url=next.tagName==='A'?N.normalizeURL(next.href,location.href):null;
      if(!url||(!visited.includes(url)&&new URL(url).origin===location.origin)){
        await patch({visited,activeModuleURL:url||null});
        await clickOnce(next,state,'следующее задание');return;
      }
    }
    if(entry){
      await assertRunning();
      await patch({visited,activeModuleURL:entry.url,acted:`${location.href}:следующее задание`,message:`Следующее задание: ${entry.title||entry.url}`});
      location.assign(entry.url);return;
    }
    if(openEdx){
      await pause('OpenEdu: следующий пункт курса не найден. Откройте его вручную и нажмите «Запустить».');return;
    }
    if(state.courseURL && N.normalizeURL(location.href)!==N.normalizeURL(state.courseURL)){
      await assertRunning();await patch({visited,message:'Возвращаюсь к оглавлению курса'});location.assign(state.courseURL);return;
    }
    await pause(state.courseURL?'В оглавлении больше нет доступных непросмотренных заданий. Это не подтверждение сдачи курса.':'Не найдено оглавление текущего курса. Откройте страницу курса и запустите снова.');
  }
  async function rememberLecture(state,settings,frame){
    if(settings.rememberLectures===false||/\/course\/view\.php$|\/learning\/course\/[^/]+\/(home|outline)\/?$/.test(location.pathname))return false;
    const lecture=frame?frame.lecture:L?.extractLecture(document,location);
    if(!lecture?.text)return false;
    if(lecture.complete===false){await pause('Текст лекции превышает 200000 знаков. Полная лекция не сохранена; требуется разделение материала.');return true;}
    if(!state.courseURL){await pause('Для сохранения лекций откройте оглавление курса и запустите расширение.');return true;}
    const url=location.href;
    const frameURL=frame?new URL(frame.frameURL):null;
    const source=frame?.source||(frameURL?frameURL.origin+frameURL.pathname:'page-text');
    const fingerprint=await A.hash({course:state.courseURL,url,source,text:lecture.text});
    if(state.savedLecture!==fingerprint){
      await assertRunning();
      if(location.href!==url)return true;
      await send('SAVE_NOTE',{note:{...lecture,url,kind:'lecture',complete:true,source}});
      await patch({savedLecture:fingerprint,message:`Текст лекции сохранён: ${lecture.text.length} знаков`});
      if(location.href!==url)return true;
    }
    return false;
  }
  function readScormMedia(element){
    const source=element.currentSrc||element.src||element.querySelector?.('source[src]')?.src||'';
    let playback=scormPlayback.get(element);
    if(!playback){
      playback={source,ended:false,playRequested:false};
      scormPlayback.set(element,playback);
      element.addEventListener('ended',event=>{
        if(event.isTrusted!==false){
          playback.ended=true;
          setTimeout(tick,0);
        }
      },true);
    }else if(source&&source!==playback.source){
      if(playback.source){playback.ended=false;playback.playRequested=false;}
      playback.source=source;
    }
    if(element.ended)playback.ended=true;
    return playback;
  }
  async function runScormQuestion(state,settings,doc,screen,current){
    const snapshot=A.scanScorm(screen.documents,location.href);
    if(!snapshot){await report('SCORM: этот вопрос SCORM нужно заполнить вручную.');return true;}
    const questionKey=await A.hash({url:snapshot.page.url,question:snapshot.page.context||snapshot.page.questions.map(q=>q.text)});
    const submitted=`${snapshot.page.url}:scorm-answer:${questionKey}`;
    const signature=await A.hash(snapshot.page);
    if(state.acted===submitted){
      if(!screen.submit&&screen.next)return false;
      const attempt=scormSubmission;
      if(!attempt||attempt.key!==submitted||attempt.doc!==doc||Date.now()-attempt.at<6000)return true;
      if(attempt.retried||attempt.signature!==signature||!screen.submit||screen.feedback){
        await report('SCORM: плеер ещё не подтвердил переход. Проверьте ответ и кнопку «Ответить».');
        return true;
      }
      const {state:fresh,settings:latestSettings}=await send('STATUS');
      if(!fresh.running||fresh.acted!==submitted||!latestSettings.autoSubmit||!current())return true;
      const latestScreen=L.scormScreen(doc);
      const latest=A.scanScorm(latestScreen.documents,location.href);
      if(!latestScreen.submit||latestScreen.feedback||!latest||await A.hash(latest.page)!==signature)return true;
      attempt.retried=true;
      attempt.at=Date.now();
      if(L.activateScormControl(latestScreen.submit,{pointer:true}))await report('SCORM: повторно нажимаю «Ответить» и проверяю переход.');
      else await report('SCORM: кнопка «Ответить» недоступна. Нажмите её вручную.');
      return true;
    }
    if(!current())return true;
    if(!state.jobId||state.fingerprint!==signature){
      await send('CREATE',{kind:'answers',scorm:true,page:snapshot.page,fingerprint:signature});
      return true;
    }
    if(!state.applied){
      const response=await send('JOB');
      const job=response.job||response;
      if(['queued','running','waiting_limit'].includes(job.status)){
        await report(job.status==='waiting_limit'?'SCORM: вопрос ждёт возобновления очереди.':'SCORM: '+(job.providerName||'нейросеть')+' готовит ответ на вопрос лекции.');
        return true;
      }
      if(job.result?.status!=='ready'){
        await report('SCORM: готов неполный ответ. Заполните вопрос вручную.');
        return true;
      }
      await assertRunning();
      if(!current())return true;
      const latest=A.scanScorm(L.scormScreen(doc).documents,location.href);
      if(!latest||await A.hash(latest.page)!==signature)return true;
      const textField=[...latest.refs.values()].find(ref=>['text','textarea','number'].includes(ref.type))?.elements[0];
      textField?.focus({preventScroll:true});
      A.apply(latest,job.result);
      textField?.blur();
      await patch({applied:true,message:'SCORM: ответ на вопрос лекции заполнен.'});
    }
    if(!settings.autoSubmit){
      await report('SCORM: ответ заполнен. Отправьте его в плеере или включите автоотправку.');
      return true;
    }
    const {state:fresh,settings:latestSettings}=await send('STATUS');
    if(!fresh.running||fresh.runGeneration!==state.runGeneration||!latestSettings.autoSubmit||!current())return true;
    const latestScreen=L.scormScreen(doc);
    const latest=A.scanScorm(latestScreen.documents,location.href);
    if(!latest||await A.hash(latest.page)!==signature)return true;
    if(!latestScreen.submit){
      await report('SCORM: ответ заполнен. Нажмите кнопку отправки в плеере.');
      return true;
    }
    await patch({acted:submitted,message:'SCORM: нажимаю кнопку отправки ответа.'});
    if(!current()||!latestScreen.submit.isConnected)return true;
    scormSubmission={key:submitted,doc,signature,at:Date.now(),retried:false};
    if(!L.activateScormControl(latestScreen.submit)){
      await patch({acted:null});
      await report('SCORM: кнопка отправки недоступна. Нажмите её вручную.');
    }
    return true;
  }
  async function readScorm(state,settings){
    const page=new URL(location.href);
    const moodle=N.moodlePage(page.href);
    if(!Number.isInteger(state.scormParent)&&state.visited?.includes(state.activeModuleURL)){
      await advance(state,settings);
      return;
    }
    const iframe=document.querySelector('#scorm_object');
    if(page.pathname.endsWith('/view.php')&&!iframe){
      if(state.visited?.includes(N.normalizeURL(page.href))){
        await advance(state,settings);
        return;
      }
      const id=page.searchParams.get('id');
      if(!/^\d+$/.test(id||''))return;
      const moduleURL=page.origin+moodle.basePath+'/mod/scorm/view.php?id='+id;
      if(state.activeModuleURL!==moduleURL)await patch({activeModuleURL:moduleURL});
      const enter=L?.scormEntry(document,page);
      if(!enter){
        await report('SCORM: откройте лекцию в плеере Moodle.');
        return;
      }
      if(state.acted===location.href+':открытие лекции SCORM')return;
      await clickOnce(enter,state,'открытие лекции SCORM');
      return;
    }
    const doc=iframe?.contentDocument||(moodle.path.startsWith('/pluginfile.php/')?document:null);
    if(doc?.readyState!=='complete'||!L){await report('SCORM: ожидаю загрузку плеера SCORM.');return;}
    const frameURL=new URL(doc.URL);
    if(frameURL.origin!==page.origin)return;
    const screen=L.scormScreen(doc);
    const media=screen.media.map(element=>({element,playback:readScormMedia(element)}));
    const documents=screen.documents||[doc];
    const current=()=>location.href===page.href&&(iframe?iframe.contentDocument===doc:document===doc);
    for(const content of documents){
      const gate=A.gate(content,new URL(content.URL));
      if(gate){await pause(gate);return;}
    }
    if(screen.interactive&&await runScormQuestion(state,settings,doc,{...screen,documents},current))return;
    const notes=screen.interactive?[]:documents.map(content=>L.extractLecture(content,content.URL,{bodyFallback:true})).filter(Boolean);
    const text=[...new Set(notes.map(note=>note.text))].join('\n');
    const lecture=text?{title:document.title||notes[0].title,text,complete:notes.every(note=>note.complete!==false)&&text.length<=200000}:null;
    const screenId=await A.hash({pages:documents.map(content=>content.URL),text,media:media.map(item=>item.playback.source)});
    if(!current())return;
    if(lecture&&await rememberLecture(state,settings,{lecture,frameURL:doc.URL,source:'scorm-text:'+screenId}))return;
    if(!settings.autoNext||!current())return;
    const start=screen.start;
    if(screen.embedded&&!start){
      await report('SCORM: встроенный плеер или интерактив требует ручного перехода.');
      return;
    }
    const pending=start?null:media.find(({element,playback})=>!playback.ended&&
      !(screen.next&&(element.error||element.networkState===3)));
    if(pending){
      const {element,playback}=pending;
      if(settings.playVideo!==false&&element.paused&&!playback.playRequested){
        await assertRunning();
        if(!current())return;
        playback.playRequested=true;
        if(element.tagName==='VIDEO')element.muted=true;
        Promise.resolve(element.play()).catch(()=>{});
      }
      await report('SCORM: ожидаю окончания видео или аудио. Если плеер остановлен, нажмите «Воспроизвести».');
      return;
    }
    const finish=!start&&!screen.next&&!!screen.finish;
    const control=start||screen.next||screen.finish;
    if(!control){await report('SCORM: ожидаю кнопку перехода в плеере SCORM.');return;}
    const action=`${page.href}:scorm-${start?'start':finish?'finish':'next'}:${screenId}`;
    const target=control.tagName==='A'?new URL(control.href,doc.URL):null;
    if(target&&target.origin!==page.origin&&!/^javascript:void\(0\);?$/i.test(target.href)){
      await report('SCORM: переход из плеера требует ручного действия.');return;
    }
    const previous=scormActivation;
    const sameAction=state.acted===action&&previous?.action===action&&previous.doc===doc;
    if(sameAction&&!finish){
      if(Date.now()-previous.at<4000)return;
      if(previous.retried){
        await report('SCORM: после нажатия экран не сменился. Нажмите кнопку в плеере один раз вручную.');
        return;
      }
      await assertRunning();
      if(!current()||!control.isConnected)return;
      previous.retried=true;
      previous.at=Date.now();
      if(L.activateScormControl(control,{pointer:true}))await report('SCORM: повторно нажимаю кнопку и проверяю переход.');
      else await report('SCORM: кнопка плеера перекрыта. Нажмите её один раз вручную.');
      return;
    }
    if(state.acted===action&&(finish||!previous))return;
    const fresh=await assertRunning();
    if(!current()||!control.isConnected)return;
    const visited=fresh.visited||[];
    const moduleURL=fresh.activeModuleURL;
    const patchNext={acted:action,message:start?'SCORM: нажимаю «Начать».':finish?'SCORM: нажимаю «Закрыть».':'SCORM: нажимаю «Продолжить» и проверяю переход.'};
    if(finish&&moduleURL&&!visited.includes(moduleURL))patchNext.visited=[...visited,moduleURL].slice(-1000);
    await patch(patchNext);
    if(!current()||!control.isConnected)return;
    if(finish){control.click();return;}
    scormActivation={action,doc,at:Date.now(),retried:false};
    if(!L.activateScormControl(control))await report('SCORM: кнопка плеера перекрыта. Проверю ещё раз перед повтором.');
  }
  async function files(result){
    const returned=result.files||[];
    if(!returned.length)return;
    for(let index=0;index<returned.length;index++){
      await assertRunning();
      const data=await send('FILE',{index});
      if(!data.name||typeof data.base64!=='string')throw Error('Мост вернул повреждённый файл');
      const bytes=Uint8Array.from(atob(data.base64),c=>c.charCodeAt(0));
      const file=new File([bytes],data.name,{type:data.mime||'application/octet-stream'});
      let input=A.all('input[type="file"]').filter(el=>!el.disabled);
      const managers=A.all('.filemanager').filter(A.visible);
      if(managers.length>1)throw Error('Несколько областей загрузки: выберите вручную');
      if(managers.length===1){
        const manager=managers[0];
        if([...manager.querySelectorAll('.fp-filename')].some(el=>A.text(el)===file.name))continue;
        const add=manager.querySelector('.fp-btn-add a,.fp-btn-add button');
        if(!add)throw Error('Кнопка добавления файла Moodle не найдена');
        await assertRunning();add.click();
        let picker=await waitFor(()=>A.all('.file-picker,.filepicker').find(A.visible));
        const upload=A.all('.fp-repo a',picker).find(el=>/загрузить файл|upload a file/i.test(A.text(el)));
        if(!upload)throw Error('Репозиторий загрузки Moodle не найден');
        await assertRunning();upload.click();
        input=[await waitFor(()=>picker.querySelector('input[type="file"]'))];
        await assertRunning();
        const dt=new DataTransfer();dt.items.add(file);input[0].files=dt.files;input[0].dispatchEvent(new Event('change',{bubbles:true}));
        const submit=picker.querySelector('.fp-upload-btn');
        if(!submit)throw Error('Кнопка загрузки Moodle не найдена');
        await assertRunning();submit.click();
        await waitFor(()=>[...manager.querySelectorAll('.fp-filename')].some(el=>A.text(el)===file.name),45000);
      }else{
        if(input.length!==1)throw Error('Не найдена единственная область загрузки файлов');
        if(returned.length>1&&!input[0].multiple)throw Error('Страница принимает только один файл');
        await assertRunning();const dt=new DataTransfer();
        for(const existing of input[0].files)dt.items.add(existing);
        if(![...input[0].files].some(f=>f.name===file.name))dt.items.add(file);
        input[0].files=dt.files;input[0].dispatchEvent(new Event('change',{bubbles:true}));
        if(![...input[0].files].some(f=>f.name===file.name))throw Error('Браузер не принял файл');
      }
    }
  }
  async function tick(){
    if(busy)return;busy=true;
    let active=false;
    const practicum=practicumPage();
    try{
      let {state,settings}=await send('STATUS');active=state.running;
      if(practicum&&pageIdentity()!==practicum)return;
      const pageURL=practicum||location.href;
      watchingCompletion=active&&state.origin===location.origin;
      if(!watchingCompletion){startURL=null;return;}
      if(state.scormChild)return;
      const gate=A.gate();
      if(gate){await pause(gate);return;}
      if(pageURL!==sessionURL){
        sessionURL=pageURL;mountedAt=Date.now();frameWaitSince=null;
        previousFrameURL=activeFrameURL;activeFrameURL=null;
      }
      // Give course widgets time to render, without waiting for the next queue poll.
      const remaining=renderDelay-(Date.now()-mountedAt);
      if(startURL!==location.href && remaining>0){
        if(settleTimer===null)settleTimer=setTimeout(async()=>{
          try{await tick();}finally{settleTimer=null;}
        },remaining);
        return;
      }
      if(settleTimer!==null){globalThis.clearTimeout?.(settleTimer);settleTimer=null;}
      startURL=null;
      if(state.pageURL!==pageURL){
        state=await patch({pageURL,jobId:null,fingerprint:null,applied:false,acted:null,message:'Открыта следующая страница'});
      }
      const beforeSync=state;
      const generic=state.generic===true&&!N.moodlePage?.(location.href)&&N.scopeOf?.(location.href)?.type!=='edx';
      if(!generic&&!state.externalCourseURL)state=await syncCourse(state);
      if(practicum){
        const next=A.practicumNext();
        if(next){
          if(!settings.autoNext){await report('Практикум: урок завершён. Автопереход выключен.');return;}
          if(next.tagName==='A'&&(!N.practicumLessonURL(next.href)||N.practicumLessonURL(next.href)===pageURL))return;
          if(state.acted!==`${pageURL}:следующий урок Практикума`)await clickOnce(next,state,'следующий урок Практикума');
          return;
        }
      }
      const scope=N.scopeOf?.(state.courseURL);
      if(!state.externalCourseURL&&scope?.type==='moodle'){
        const current=N.activityKey(location.href,scope);
        if(current){
          const prior=beforeSync.courseURL===state.courseURL&&(beforeSync.courseEntries||[])
            .some(item=>item.completed&&N.activityKey(item.url,scope)===current);
          const movedInPlace=state.acted===`${location.href}:следующее задание`;
          const visited=!movedInPlace&&(state.visited||[]).some(url=>N.activityKey(url,scope)===current);
          const statusRoot=document.querySelector('[data-region="activity-information"],#region-main > .activity-information');
          const completed=N.completionStatus(statusRoot,{ignoreViewOnly:true})===true;
          if(prior||visited||completed){
            await advance({...state,activeModuleURL:current},settings);
            return;
          }
        }
      }
      if(/^(?:\/mod\/scorm\/(?:view|player)\.php$|\/pluginfile\.php\/)/.test(N.moodlePage?.(location.href)?.path||'')){
        await readScorm(state,settings);return;
      }
      if(!generic&&A.assessmentComplete()){
        await advance(state,settings);return;
      }
      const advancedInPlace=(state.applied&&generic)||/следующ(?:ий урок|ее задание)/.test(state.acted||'');
      const includeContext=!state.jobId||advancedInPlace;
      const edxScope=N.scopeOf?.(location.href);
      const direct=edxScope?.type==='edx'?A.scan({includeContext}):null;
      const embedded=edxScope?.type==='edx' && !direct.page.questions.length && !direct.assignment && !direct.unsupported.length &&
        /block-v1(?::|%3a)/i.test(location.pathname) && unitFrame();
      const expectedURL=embedded?.src||null;
      if(expectedURL&&expectedURL!==previousFrameURL)activeFrameURL=expectedURL;
      const switchingSection=expectedURL&&expectedURL===previousFrameURL&&!/type(?:@|%40)vertical/i.test(location.pathname);
      const frame=embedded?(switchingSection?{pending:true}:await send('EDX_UNIT',{includeContext,expectedURL,includeLecture:settings.rememberLectures!==false})):null;
      if(pageIdentity()!==sessionURL||(embedded&&(unitFrame()?.src||null)!==expectedURL))return;
      if(frame?.pending){
        frameWaitSince??=Date.now();
        if(Date.now()-frameWaitSince>=15000){
          frameWaitSince=null;
          const detail=frame.reason==='frame_not_registered'?'Урок открыт, но браузер не подключил его к расширению.':
            frame.reason==='frame_unreachable'?'Браузер потерял связь со встроенным уроком.':'OpenEdu ещё не заменил встроенную страницу после перехода.';
          await pause(`OpenEdu: ${detail} Откройте урок заново и нажмите «Запустить».`);
        }else await report('OpenEdu: ожидаю загрузку встроенного задания.');
        return;
      }
      frameWaitSince=null;
      if(frame?.gate){await pause(frame.gate);return;}
      if(frame?.completed){
        await advance(state,settings);return;
      }
      const entry=generic?null:A.entryControl();
      if(entry){
        if(!settings.autoSubmit){await pause('Следующее задание открыто. Для начала/продолжения теста включите автоотправку или откройте попытку вручную.');return;}
        if(/\/mod\/quiz\/view\.php$/.test(location.pathname))await patch({activeModuleURL:location.href});
        await clickOnce(entry,state,'открытие задания');return;
      }
      const snapshot=frame?.snapshot||direct||A.scan({includeContext,generic});
      if(edxScope?.type==='edx'&&state.jobId&&state.edxAwaitingGradeJob===state.jobId){
        await report(state.edxAwaitingGradeMessage||'OpenEdu: ожидаю подтверждения выполнения.');return;
      }
      if(snapshot.unsupported.length){await pause(`Требуется ручной шаг: ${snapshot.unsupported.join('; ')}`);return;}
      const signature=await A.hash({url:practicum||snapshot.page.url,questions:snapshot.page.questions,assignment:snapshot.assignment? snapshot.page.context:null,...(embedded?{frameURL:frame.frameURL}:{})});
      if((state.jobId||state.applied)&&state.fingerprint!==signature){
        if(advancedInPlace||practicum){
          state=await patch({jobId:null,fingerprint:null,applied:false,acted:null,message:'Следующий шаг загружен'});
        }else{await pause('Содержимое задания изменилось. Старый ответ не будет применён. Нажмите «Отменить задание», затем запустите заново.');return;}
      }
      const needsWork=snapshot.page.questions.length>0 || snapshot.assignment;
      const readableQuestions=snapshot.page.questions.flatMap(question=>{
        const fields=question.fields.filter(field=>!field.options?.some(option=>!option.text.trim()));
        return fields.length?[{...question,fields}]:[];
      });
      const hasUnreadableFields=readableQuestions.reduce((count,question)=>count+question.fields.length,0)<
        snapshot.page.questions.reduce((count,question)=>count+question.fields.length,0);
      if(needsWork){
        if(snapshot.needsFiles&&!settings.makeFiles){await pause('Задание требует файла. Включите подготовку файлов или выполните вручную.');return;}
        if(!state.jobId&&!state.applied){
          const suggestions=generic||embedded||snapshot.assignment?[]:A.syncShareAnswers?.(snapshot)||[];
          if(suggestions.length<snapshot.page.questions.length && /\/mod\/quiz\/attempt\.php$/.test(location.pathname) && syncShareRetried!==signature){
            syncShareRetried=signature;
            setTimeout(tick,650);
            return;
          }
          const suggestedIds=new Set(suggestions.map(answer=>answer.id));
          const questions=(snapshot.assignment?snapshot.page.questions:readableQuestions).filter(question=>!suggestedIds.has(question.id));
          if(!questions.length&&hasUnreadableFields&&!snapshot.assignment){
            if(suggestions.length){
              await assertRunning();
              A.apply(snapshot,{answers:suggestions},{partial:true});
            }
            if(settings.skipNeedsInput===true&&settings.autoNext&&!generic&&!practicum){
              state=await patch({message:'Варианты без текстового описания. Пропускаю страницу.'});
              await advance(state,settings);return;
            }
            await pause('Варианты без текстового описания требуют ручного ответа.');return;
          }
          if(!suggestions.length||questions.length){
            const page={...snapshot.page,questions};
            await send('CREATE',{page,kind:snapshot.needsFiles?'artifact':'answers',fingerprint:signature,suggestions,filteredUnreadable:hasUnreadableFields&&!snapshot.assignment});return;
          }
          await assertRunning();
          A.apply(snapshot,{answers:suggestions});
          state=await patch({applied:true,fingerprint:signature,message:'Ответы заполнены по рекомендациям SyncShare'});
        }
        const openEdx=edxScope?.type==='edx';
        if(!state.applied||(openEdx&&settings.autoSubmit&&state.jobId&&state.edxSubmittedJob!==state.jobId)){
          const response=await send('JOB');const job=response.job||response;
          if(job.status==='blocked'||job.result?.status==='blocked'){
            const message='Задание требует ручного выполнения.';
            if(settings.autoNext){
              await report(message+' После подтверждения на платформе Course Pilot откроет следующий раздел.');
            }else{
              await pause(message);
            }
            return;
          }
          if(['queued','running','waiting_limit'].includes(job.status)){
            const next=job.nextRun?new Date(job.nextRun).toLocaleString():'';
            await report(job.status==='waiting_limit'?'Лимит '+(job.providerName||'нейросети')+'. Следующий запуск '+next:job.status==='running'?(job.providerName||'Нейросеть')+' готовит результат.':'Задание в очереди.');return;
          }
          if(job.status==='needs_input'&&hasUnreadableFields&&!state.filteredUnreadable&&!snapshot.assignment&&!job.result?.answers?.some(answer=>answer.fields.length)){
            await patch({jobId:null,applied:false,message:'Повторю запрос только для читаемых полей'});return;
          }
          if(!job.result||!['ready','needs_input'].includes(job.result.status)){await pause(job.message||job.status);return;}
          await assertRunning();
          const answers=[...(job.result.answers||[]),...(state.suggestions||[])].map(answer=>({
            ...answer,fields:answer.fields.filter(field=>field.values.length||snapshot.page.questions
              .find(question=>question.id===answer.id)?.fields.find(spec=>spec.id===field.id)?.type==='checkbox')
          })).filter(answer=>answer.fields.length);
          const partial=job.result.status==='needs_input'||state.filteredUnreadable===true;
          const skipPartial=partial&&settings.skipNeedsInput===true&&settings.autoNext&&!generic&&!practicum;
          if(partial&&!answers.length){
            if(skipPartial){
              state=await patch({message:'Есть вопросы, требующие ввода. Пропускаю страницу.'});
              await advance(state,settings);return;
            }
            await pause(job.message||'Нет готовых ответов');return;
          }
          const result={...job.result,answers,status:partial?'needs_input':'ready'};
          let current=null;
          if(embedded){
            if(result.files?.length)throw Error('Файлы во встроенном задании нужно прикрепить вручную.');
            if(location.href!==sessionURL||unitFrame()?.src!==expectedURL)return;
            if(!(await send('EDX_UNIT',{action:'apply',fingerprint:signature,result,expectedURL})).applied)return;
          }else{
            if(practicum&&pageIdentity()!==pageURL)return;
            current=A.scan({includeContext:false,generic});const currentSignature=await A.hash({url:practicum||current.page.url,questions:current.page.questions,assignment:current.assignment?current.page.context:null});
            if(practicum&&(pageIdentity()!==pageURL||currentSignature!==signature))return;
            if(currentSignature!==signature)throw Error('Страница изменилась во время ожидания');
            A.apply(current,result,{partial});
            if(!partial)await files(job.result);
          }
          let submitted=0;
          if(openEdx&&settings.autoSubmit&&state.edxSubmittedJob!==state.jobId){
            const latest=await send('STATUS');
            if(latest.state.running&&latest.settings.autoSubmit&&latest.state.jobId===state.jobId){
              if(embedded){
                if(location.href!==sessionURL||unitFrame()?.src!==expectedURL)return;
                const reply=await send('EDX_UNIT',{action:'submit',fingerprint:signature,result,expectedURL});
                if(reply.pending)return;
                submitted=reply.submitted||0;
              }else submitted=A.submitAnswered(current,answers);
              if(submitted){
                state=await patch(skipPartial
                  ? {edxSubmittedJob:state.jobId,message:`OpenEdu: отправлено ответов — ${submitted}. Пропускаю страницу с вопросами, требующими ввода.`}
                  : {edxSubmittedJob:state.jobId,edxAwaitingGradeJob:state.jobId,edxAwaitingGradeMessage:'OpenEdu: ответы отправлены. Ожидаю подтверждения выполнения.'});
              }
            }
          }
          if(skipPartial){
            if(submitted){
              await sleep(600);
              if(pageIdentity()!==sessionURL)return;
            }
            if(!submitted)state=await patch({message:'Готовые ответы вписаны. Пропускаю страницу с вопросами, требующими ввода.'});
            await advance(state,settings);return;
          }
          if(partial&&openEdx){
            const message=submitted?`OpenEdu: отправлено ответов — ${submitted}. Заполните и отправьте остальные поля вручную.`:'OpenEdu: готовые ответы вписаны. Заполните и отправьте остальные поля вручную.';
            await patch({edxAwaitingGradeJob:state.jobId,edxAwaitingGradeMessage:message,message});return;
          }
          if(partial){
            await pause(submitted?`OpenEdu: отправлено ответов — ${submitted}. Остальные поля заполните вручную.`:'Готовые ответы вписаны. Остальные поля заполните вручную.');
            return;
          }
          if(openEdx&&settings.autoSubmit&&!submitted&&state.edxSubmittedJob!==state.jobId){
            await patch({edxSubmittedJob:state.jobId});
          }
          state=await patch({applied:true,message:'Ответы заполнены; готовые файлы прикреплены, если они были возвращены'});
        }
        if(practicum){
          const submit=settings.autoSubmit?A.practicumSubmit(snapshot):null;
          const action=`сохранение ответа Практикума:${signature}`;
          if(state.acted===`${pageURL}:${action}`){await report('Практикум: ожидаю подтверждение ответа.');return;}
          if(submit&&pageIdentity()===pageURL){await clickOnce(submit,state,action);return;}
          await report('Практикум: проверьте заполненный ответ и сохраните его на странице.');return;
        }
        if(generic){await report('Ответы заполнены. Проверьте их и нажмите «Далее» или отправьте тест вручную.');return;}
        if(!settings.autoSubmit){await report('Ответы готовы. После ручной отправки дождусь подтверждения и перейду дальше.');return;}
        if(openEdx){
          await report('OpenEdu: готовые ответы обработаны. Ожидаю подтверждения или ручной отправки.');
          return;
        }
        const submit=A.submitControl();
        if(!submit&&!embedded){await report('Ответы готовы. Отправьте их вручную, чтобы продолжить.');return;}
        const submissionAction=`отправка:${signature}`;
        if(state.acted===`${location.href}:${submissionAction}`){
          await report('Ответы отправлены. Ожидаю подтверждение выполнения.');return;
        }
        await clickOnce(submit,state,submissionAction);return;
      }
      if(practicum){await report('Практикум: ожидаю задание или подтверждение завершения урока.');return;}
      if(generic){await report('Универсальный режим: откройте страницу со стандартными полями теста.');return;}
      // The underlying summary submit remains visible behind Moodle's modal.
      const confirm=A.all('.modal.show button,.moodle-dialogue button').filter(A.visible).filter(el=>/^(отправить всё и завершить тест|отправить все и завершить тест|submit all and finish)$/i.test(A.text(el)));
      if(confirm.length===1&&settings.autoSubmit){await clickOnce(confirm[0],state,'подтверждение завершения');return;}
      const final=A.finalControl();
      if(final){
        if(!settings.autoSubmit){await report('Завершите попытку вручную. После подтверждения перейду дальше.');return;}
        await clickOnce(final,state,'завершение попытки');return;
      }
      if(await rememberLecture(state,settings,frame))return;
      await advance(state,settings);
    }catch(e){startURL=null;if(active&&(!practicum||pageIdentity()===practicum)){try{await pause(e.message==='Failed to fetch'?'Локальный мост недоступен. Запустите bridge/start.ps1 и возобновите.':e.message);}catch{}}}
    finally{
      busy=false;
      if(startURL===location.href){setTimeout(tick,0);}
    }
  }
  chrome.runtime.onMessage?.addListener((message,sender,reply)=>{
    if(sender.id!==chrome.runtime.id||sender.tab||message.url!==location.href)return;
    if(message.type==='COURSE_PILOT_PING'){reply({received:true});return;}
    if(message.type!=='COURSE_PILOT_START')return;
    startURL=message.url;
    reply({received:true});
    tick();
  });
  if(typeof MutationObserver==='function'){
    const completionArea='.problem,.problem-block,.submissionstatustable,.quizattemptsummary';
    const observer=new MutationObserver(records=>{
      if(!watchingCompletion||completionTimer!==null)return;
      if(!records.some(({target,addedNodes})=>target.closest?.(completionArea) ||
        Array.from(addedNodes).some(node=>node.matches?.(completionArea)||node.querySelector?.(completionArea))))return;
      completionTimer=setTimeout(()=>{
        completionTimer=null;
        if(watchingCompletion&&!busy&&(A.gate()||A.assessmentComplete()))tick();
      },150);
    });
    observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['class','aria-hidden']});
  }
  setInterval(tick,3500);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)tick();});
  tick();
})();
