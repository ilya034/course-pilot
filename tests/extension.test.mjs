import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs/promises';
const root=new URL('../extension/',import.meta.url);
const practicumLessonPath='/learn/cloud-academy/courses/course/sprints/1/topics/topic/lessons/lesson/';
async function adapter(overrides={}){
  const sandbox={crypto:globalThis.crypto,TextEncoder,Event,HTMLInputElement:class{},HTMLSelectElement:class{},HTMLTextAreaElement:class{},...overrides};
  vm.createContext(sandbox);vm.runInContext(await fs.readFile(new URL('adapter.js',root),'utf8'),sandbox);
  return sandbox.CoursePilotAdapter;
}
test('adapter validates entire reply before making any page changes',async()=>{
  const a=await adapter();let clicks=0;
  const el={checked:false,click(){clicks++;this.checked=!this.checked;}};
  const snapshot={page:{questions:[{id:'q0',fields:[{id:'q0_f0'},{id:'q0_f1'}]}]},refs:new Map([['q0_f0',{type:'radio',elements:[el],options:[{value:'o0'}]}],['q0_f1',{type:'radio',elements:[el],options:[{value:'o0'}]}]])};
  assert.throws(()=>a.apply(snapshot,{answers:[{id:'q0',fields:[{id:'q0_f0',values:['o0']},{id:'q0_f1',values:['invented']}]}]}),/отсутствует/);
  assert.equal(clicks,0);
  assert.throws(()=>a.apply(snapshot,{answers:[{id:'q0',fields:[{id:'q0_f0',values:['o0']}]}]}),/не на все/);
  assert.equal(clicks,0);
});
test('adapter choice mapping uses current original choices and verifies checked state',async()=>{
  const a=await adapter();
  const one={checked:false,click(){this.checked=!this.checked;}},two={checked:false,click(){this.checked=!this.checked;}};
  const snapshot={page:{questions:[{id:'q0',fields:[{id:'f0'}]}]},refs:new Map([['f0',{type:'checkbox',elements:[one,two],options:[{value:'o0'},{value:'o1'}]}]])};
  assert.equal(a.apply(snapshot,{answers:[{id:'q0',fields:[{id:'f0',values:['o1']}]}]}),1);
  assert.equal(one.checked,false);assert.equal(two.checked,true);
});

test('generic scanning uses labeled ARIA question controls and ignores unrelated fields',async()=>{
  const rendered={getClientRects:()=>[{}],getAttribute:()=>null};
  const heading={...rendered,textContent:'Which number comes first?'};
  const group={...rendered};
  const choices=['One','Two'].map(label=>({...rendered,tagName:'DIV',textContent:label,
    checked:false,closest:()=>group,getAttribute(name){
      return name==='role'?'radio':name==='aria-checked'?String(this.checked):null;
    },click(){for(const other of choices)other.checked=other===this;}
  }));
  const root={...rendered,matches:()=>true,closest:()=>null,
    querySelector:selector=>selector.startsWith('.question-text')?heading:null,
    querySelectorAll:()=>choices};
  const unrelated={...root,querySelector:selector=>selector.startsWith('input[type="password"]')?{}:null};
  const main={querySelector:()=>({textContent:'Quiz'}),querySelectorAll:()=>[root,unrelated]};
  root.parentElement=main;unrelated.parentElement=main;
  const a=await adapter({document:{title:'Quiz',querySelector:()=>main},
    location:{href:'https://quiz.example/test'},getComputedStyle:()=>({visibility:'visible'})});
  const scan=a.scan({generic:true});
  assert.equal(scan.page.questions.length,1);
  assert.equal(scan.page.questions[0].fields[0].options[1].text,'Two');
  const applied=a.apply(scan,{answers:[{id:'q0',fields:[{id:'q0_f0',values:['o1']}]}]});
  assert.equal(applied,1);assert.equal(choices[1].checked,true);
});
test('Practicum trainer scans a labeled question group only on its own lesson URLs',async()=>{
  const rendered={getClientRects:()=>[{}],getAttribute:()=>null};
  const heading={...rendered,textContent:'Выберите правильное утверждение'};
  const caption={...rendered,textContent:'Первый вариант'};
  const choice={...rendered,type:'radio',name:'answer',labels:[caption],checked:false,click(){this.checked=true;}};
  const group={...rendered,closest:()=>null,matches:selector=>selector.includes('[role="group"][aria-labelledby]'),
    getAttribute:name=>name==='aria-labelledby'?'question-title':null,
    querySelector:()=>null,querySelectorAll:()=>[choice]};
  const main={querySelector:()=>heading,querySelectorAll:selector=>group.matches(selector)?[group]:[]};
  group.parentElement=main;
  const document={title:'Урок',querySelector:()=>main,querySelectorAll:()=>[],getElementById:()=>heading};
  const getComputedStyle=()=>({visibility:'visible'});
  for(const [url,expected] of [
    ['https://practicum.yandex.ru/trainer/demo/lesson/one/',1],
    ['https://practicum.yandex.ru/courses/demo/',0],
    ['https://practicum.yandex.ru.example/trainer/demo/lesson/one/',0]
  ]){
    const a=await adapter({document,getComputedStyle,location:new URL(url)});
    const snapshot=a.scan({generic:true});
    assert.equal(snapshot.page.questions.length,expected,url);
    if(!expected)continue;
    const [question]=snapshot.page.questions;
    assert.equal(question.text,heading.textContent);
    assert.equal(question.fields[0].options[0].text,caption.textContent);
    assert.equal(a.apply(snapshot,{answers:[{id:'q0',fields:[{id:'q0_f0',values:['o0']}]}]}),1);
    assert.equal(choice.checked,true);
  }
});
test('Practicum Learn reads and fills the required textarea inside an inline quiz',async()=>{
  const rendered={getClientRects:()=>[{}],getAttribute:()=>null};
  const events=[];
  class Textarea {
    tagName='TEXTAREA';
    type='textarea';
    #value='';
    get value(){return this.#value;}
    set value(value){this.#value=value;}
    dispatchEvent(event){events.push([event.type,event.bubbles]);}
  }
  const answer=Object.assign(new Textarea(),rendered);
  const stem={...rendered,textContent:'Объясните свой выбор в одном предложении.'};
  const quiz={...rendered,matches:()=>false,closest:()=>null,querySelector:()=>null,querySelectorAll(selector){
    return selector===':scope > .quiz__content,:scope > .quiz__question'?[stem,{...rendered,textContent:''}]:[answer];
  }};
  const main={querySelector:()=>null,querySelectorAll:()=>[]};
  const document={title:'Введение',querySelector:()=>main,
    querySelectorAll:selector=>selector.includes('section.quiz[data-test-id^="quiz-"]')?[quiz]:[]};
  for(const [origin,expected] of [['https://practicum.yandex.ru',1],['https://other.example',0]]){
    const a=await adapter({document,getComputedStyle:()=>({visibility:'visible'}),
      location:new URL(practicumLessonPath,origin),HTMLTextAreaElement:Textarea});
    const scan=a.scan({generic:true});
    assert.equal(scan.page.questions.length,expected);
    if(!expected)continue;
    assert.equal(scan.page.questions[0].text,stem.textContent);
    assert.equal(scan.page.questions[0].fields[0].type,'textarea');
    assert.equal(scan.refs.get('q0_f0').elements[0],answer);
    assert.equal(a.apply(scan,{answers:[{id:'q0',fields:[{id:'q0_f0',values:['Тестовый ответ']}]}]}),1);
    assert.equal(answer.value,'Тестовый ответ');
    assert.deepEqual(events,[['input',true],['change',true]]);
  }
});

test('Practicum detects a radio quiz form after an answered text section',async()=>{
  const rendered={getClientRects:()=>[{}],getAttribute:()=>null};
  const prompt={...rendered,textContent:'Выберите один вариант.'};
  const check={...rendered,textContent:'Проверить',disabled:true};
  const choices=['Первый','Второй','Третий','Четвёртый'].map(textContent=>({
    ...rendered,tagName:'INPUT',type:'radio',name:'quiz-id',labels:[{...rendered,textContent}],checked:false,
    click(){for(const choice of choices)choice.checked=choice===this;check.disabled=false;}
  }));
  const form={...rendered,closest:()=>null,querySelector:()=>null,
    matches:selector=>selector.split(',').includes('form.quiz[data-test-id^="quiz-"]')||selector==='.quiz_blocking:not(.quiz_answered)',
    querySelectorAll:selector=>selector==='button.quiz__submit'?[check]:selector.startsWith(':scope')?[prompt]:choices};
  const answered={...form,matches:selector=>selector.split(',').includes('section.quiz[data-test-id^="quiz-"]')||selector==='.quiz_answered'};
  const next={...rendered};
  const main={querySelector:()=>null,querySelectorAll:()=>[]};
  const document={title:'Урок',querySelector:()=>main,
    querySelectorAll:selector=>selector.includes('data-test-id')?[answered,form].filter(node=>node.matches(selector)):[next]};
  const a=await adapter({document,getComputedStyle:()=>({visibility:'visible'}),
    location:new URL(practicumLessonPath,'https://practicum.yandex.ru')});
  const snapshot=a.scan({generic:true});
  assert.equal(snapshot.page.questions.length,1);
  assert.equal(snapshot.page.questions[0].text,prompt.textContent);
  const [field]=snapshot.page.questions[0].fields;
  assert.equal(field.type,'radio');
  assert.deepEqual(Array.from(field.options,option=>option.text),choices.map(choice=>choice.labels[0].textContent));
  assert.equal(a.practicumSubmit(snapshot),null);
  assert.equal(a.apply(snapshot,{answers:[{id:'q0',fields:[{id:field.id,values:['o2']}]}]}),1);
  assert.equal(choices[2].checked,true);
  assert.equal(a.practicumSubmit(snapshot),check);
  assert.equal(a.practicumNext(),null);
});

test('SCORM extracts the displayed short-answer question without copying player status',async()=>{
  const field={tagName:'INPUT',type:'text',getAttribute:()=>null,getClientRects:()=>[{}]};
  const body={innerText:'Список вопросов Вопрос 1 из 3 Набрано баллов: 0 из 1 Назовите основные объекты. Ответить',
    querySelector:()=>null,querySelectorAll:()=>[field]};
  const doc={title:'Лекция',body,querySelector:()=>null,querySelectorAll:()=>[field]};
  const a=await adapter({getComputedStyle:()=>({visibility:'visible'})});
  const result=a.scanScorm([doc],'https://elearn.urfu.ru/mod/scorm/player.php?cm=7');
  assert.equal(result.page.context,'Вопрос 1 из 3');
  assert.equal(result.page.questions[0].text,'Назовите основные объекты.');
  assert.equal(result.page.questions[0].fields[0].type,'text');
  assert.equal(result.refs.get('q0_f0').elements[0],field);
});
test('playback events mute videos without muting separate audio elements',async()=>{
  const events={};
  const playing={tagName:'VIDEO',muted:false,paused:false};
  const paused={tagName:'VIDEO',muted:false,paused:true};
  const audio={tagName:'AUDIO',muted:false};
  const context={document:{querySelectorAll:()=>[playing,paused],addEventListener(name,fn,capture){
    assert.equal(capture,true);events[name]=fn;
  }}};
  vm.runInNewContext(await fs.readFile(new URL('video-mute.js',root),'utf8'),context);
  assert.equal(playing.muted,true);
  assert.equal(paused.muted,false);
  events.play({target:paused});
  events.playing({target:audio});
  assert.equal(paused.muted,true);
  assert.equal(audio.muted,false);
});
test('OpenEdu recognizes a full visible score on every problem',async()=>{
  const rendered={getAttribute:()=>null,getClientRects:()=>[{}]};
  const progress=[{...rendered,innerText:'5/5 points (graded)'},{...rendered,innerText:'1 / 2 баллов'}];
  const problems=progress.map(score=>({...rendered,querySelectorAll:()=>[],querySelector:selector=>selector==='.problem-progress'?score:null}));
  const a=await adapter({location:{pathname:'/xblock/block-v1:unit'},document:{querySelectorAll:()=>problems},getComputedStyle:()=>({visibility:'visible'})});
  assert.equal(a.assessmentComplete(),false);
  progress[1].innerText='2 / 2 баллов';
  assert.equal(a.assessmentComplete(),true);
  progress[1].innerText='0/0 points';
  assert.equal(a.assessmentComplete(),false);
});
test('OpenEdu submits only fully answered questions and never clicks the same button twice',async()=>{
  const clicks=[];
  const root=id=>({isConnected:true,querySelector:()=>null,querySelectorAll:()=>[{
    hidden:false,disabled:false,getAttribute:()=>null,getClientRects:()=>[{}],
    classList:{contains:()=>true},click:()=>clicks.push(id),
  }]});
  const first=root('q1'),second=root('q2');
  const button=first.querySelectorAll()[0];
  first.querySelectorAll=()=>[button];
  const adapterUnderTest=await adapter({getComputedStyle:()=>({visibility:'visible'})});
  const snapshot={page:{questions:[{id:'q1',fields:[{id:'a'}]},{id:'q2',fields:[{id:'b'},{id:'c'}]}]},
    refs:new Map([['a',{root:first}],['b',{root:second}]])};
  const answers=[{id:'q1',fields:[{id:'a'}]},{id:'q2',fields:[{id:'b'}]}];
  assert.equal(adapterUnderTest.submitAnswered(snapshot,answers),1);
  assert.equal(adapterUnderTest.submitAnswered(snapshot,answers),0);
  assert.deepEqual(clicks,['q1']);
});
test('adapter extracts per-field prompts for multiple text inputs inside one OpenEdu problem',async()=>{
  const rendered={hidden:false,getAttribute:()=>null,getClientRects:()=>[{}]};
  const makeTextField=labelText=>{
    const label={...rendered,innerText:labelText};
    return {...rendered,tagName:'INPUT',type:'text',disabled:false,readOnly:false,labels:[label],closest:()=>null};
  };
  const f1=makeTextField('Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека');
  const f2=makeTextField('Несоответствие психофизических возможностей человека требованиям данной работы является нарушением __________ части действий человека');
  const f3=makeTextField('Незнание норм и способов обеспечения безопасности является нарушением __________ части действий человека');
  const problem={
    ...rendered,
    innerText:'Тесты для самоконтроля',
    parentElement:{closest:()=>null},
    querySelector:()=>null,
    querySelectorAll:sel=>sel==='input,select,textarea'?[f1,f2,f3]:[],
  };
  const doc={
    title:'Тест',
    body:{cloneNode:()=>({innerText:'',querySelectorAll:()=>[]})},
    querySelector:()=>null,
    querySelectorAll:sel=>sel.includes('.problem')?[problem]:[],
  };
  const a=await adapter({document:doc,location:{href:'https://apps.openedu.ru/xblock/1',pathname:'/xblock/1'},getComputedStyle:()=>({visibility:'visible'})});
  const snap=a.scan({includeContext:false});
  assert.equal(snap.page.questions.length,1);
  assert.deepEqual(Array.from(snap.page.questions[0].fields,f=>f.prompt),[
    'Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека',
    'Несоответствие психофизических возможностей человека требованиям данной работы является нарушением __________ части действий человека',
    'Незнание норм и способов обеспечения безопасности является нарушением __________ части действий человека',
  ]);
});
test('adapter keeps separate checkbox sub-questions in one OpenEdu problem as separate fields',async()=>{
  const rendered={hidden:false,getAttribute:()=>null,getClientRects:()=>[{}]};
  const makeCheckboxGroup=(legendText,labels)=>{
    const legend={...rendered,innerText:legendText};
    const wrapper={...rendered,querySelector:sel=>sel.includes('legend')?legend:null};
    return labels.map(text=>{
      const label={...rendered,innerText:text,querySelectorAll:()=>[]};
      return {...rendered,tagName:'INPUT',type:'checkbox',disabled:false,readOnly:false,labels:[label],
        closest:sel=>sel.includes('.wrapper-problem-response')?wrapper:null};
    });
  };
  const g1=makeCheckboxGroup('5. Какие опасные последствия для здоровья населения вызвала данная ситуация:',['опасность травм','опасность смерти']);
  const g2=makeCheckboxGroup('6. Какие виды ущерба принесло данное опасное явление:',['экономический ущерб','экологический ущерб','социальный ущерб']);
  const problem={
    ...rendered,
    innerText:'Ситуация',
    parentElement:{closest:()=>null},
    contains:()=>true,
    querySelector:()=>null,
    querySelectorAll:sel=>sel==='input,select,textarea'?[...g1,...g2]:[],
  };
  const doc={
    title:'Тест',
    body:{cloneNode:()=>({innerText:'',querySelectorAll:()=>[]})},
    querySelector:()=>null,
    querySelectorAll:sel=>sel.includes('.problem')?[problem]:[],
  };
  const a=await adapter({document:doc,location:{href:'https://apps.openedu.ru/xblock/1',pathname:'/xblock/1'},getComputedStyle:()=>({visibility:'visible'})});
  const snap=a.scan({includeContext:false});
  assert.equal(snap.page.questions.length,1);
  assert.equal(snap.page.questions[0].fields.length,2);
  assert.deepEqual(Array.from(snap.page.questions[0].fields,f=>f.prompt),[
    '5. Какие опасные последствия для здоровья населения вызвала данная ситуация:',
    '6. Какие виды ущерба принесло данное опасное явление:',
  ]);
  assert.deepEqual(Array.from(snap.page.questions[0].fields[1].options,o=>o.text),[
    'экономический ущерб',
    'экологический ущерб',
    'социальный ущерб',
  ]);
});
test('SyncShare picks a unique highest percentage and ignores a tie',async()=>{
  const leaf=textContent=>({textContent});
  const recommendation=(label,score)=>({querySelector:selector=>leaf(selector.includes('item-label')?label:score)});
  let items=[recommendation('First','42%'),recommendation('Second','85%')];
  const section={querySelector:()=>leaf('Рекомендации'),querySelectorAll:()=>items};
  const menu={hidden:true,querySelectorAll:()=>[section]};
  const icon={style:{cursor:'pointer'},click(){menu.hidden=false;}};
  const question={querySelectorAll:()=>[{shadowRoot:{querySelectorAll:()=>[icon]}}]};
  const document={body:{shadowRoot:{querySelectorAll:()=>[menu]}},getElementById:()=>null,dispatchEvent(){menu.hidden=true;}};
  const a=await adapter({document,location:{pathname:'/mod/quiz/attempt.php'},MouseEvent:class{}});
  const field={id:'f1',type:'radio',options:[{text:'First',value:'o0'},{text:'Second',value:'o1'}]};
  const snapshot={page:{questions:[{id:'q1',fields:[field]}]},refs:new Map([['f1',{elements:[{closest:()=>question}]}]])};
  assert.equal(a.syncShareAnswers(snapshot)[0].fields[0].values[0],'o1');
  items=[recommendation('First','85%'),recommendation('Second','85%')];
  assert.equal(a.syncShareAnswers(snapshot).length,0);
});
test('page fingerprint changes when options reorder or prompt changes',async()=>{
  const a=await adapter();
  const x={text:'Choose',options:['yes','no']};
  assert.notEqual(await a.hash(x),await a.hash({...x,options:['no','yes']}));
  assert.notEqual(await a.hash(x),await a.hash({...x,text:'Other'}));
});
async function background(options={}){
  const session={},local={token:'test-token',providerId:'ab'.repeat(18),playerOrigins:['https://player.example/*'],...options.local};let listener,onRemoved;
  const makeStore=store=>({async get(key){return Object.fromEntries((Array.isArray(key)?key:[key]).map(k=>[k,store[k]]));},async set(data){Object.assign(store,data);},async remove(key){delete store[key];}});
  let requests=0;
  const sandbox={crypto:globalThis.crypto,TextEncoder,Uint8Array,chrome:{scripting:options.scripting,permissions:{async contains({origins}){return origins.every(origin=>local.playerOrigins.includes(origin));}},storage:{session:makeStore(session),local:makeStore(local)},tabs:{update:options.updateTab,sendMessage:options.sendMessage,onRemoved:{addListener(fn){onRemoved=fn;}},async get(){return {url:options.tabURL||'https://elearn.urfu.ru/mod/quiz/attempt.php?id=1'};}},runtime:{getURL:p=>'chrome-extension://'+'a'.repeat(32)+'/'+p,onMessage:{addListener(fn){listener=fn;}}}},URL,AbortSignal,Map,Set,Promise,Date,Error,async fetch(url,request){requests++;if(options.fetchError)throw options.fetchError;return {ok:true,async json(){return options.respond?.(url,request)||{ok:true};}};}};
  const navigation=await fs.readFile(new URL('navigation.js',root),'utf8');
  sandbox.importScripts=filename=>{assert.equal(filename,'navigation.js');vm.runInContext(navigation,sandbox);};
  vm.createContext(sandbox);vm.runInContext(await fs.readFile(new URL('background.js',root),'utf8'),sandbox);
  return {session,local,onRemoved,requests:()=>requests,send:(m,sender)=>new Promise(resolve=>listener(m,sender,resolve))};
}
const content={tab:{id:3},frameId:0,url:'https://elearn.urfu.ru/mod/quiz/attempt.php?id=1'};
const popup={url:'chrome-extension://'+'a'.repeat(32)+'/popup.html'};
test('background rejects foreign sites, subframes and page attempts to start automation',async()=>{
  const b=await background();
  assert.ok((await b.send({type:'STATUS'},{...content,url:'https://evil.test'})).error);
  assert.ok((await b.send({type:'STATUS'},{...content,frameId:2})).error);
  assert.ok((await b.send({type:'START'},content)).error);
  assert.equal(b.requests(),0);
});
test('eLearn SCORM popup inherits its opener course and can save a lecture',async()=>{
  let request;
  const b=await background({respond(url,options){
    if(url.endsWith('/jobs')){request=JSON.parse(options.body);return {job:{id:'scorm-job'}};}
  }});
  const origin='https://elearn.urfu.ru';
  const module=origin+'/mod/scorm/view.php?id=176078';
  const course=origin+'/course/view.php?id=12';
  b.session['tab:3']={running:true,origin,courseURL:course,pageURL:module,activeModuleURL:module,visited:[]};
  const sender=url=>({url,frameId:0,tab:{id:4,url,openerTabId:3}});
  const unrelated=await b.send({type:'STATUS'},sender(origin+'/mod/scorm/player.php?cm=999'));
  assert.equal(unrelated.data.state.running,false);
  const player=origin+'/mod/scorm/player.php?cm=176078';
  const result=await b.send({type:'STATUS'},sender(player));
  assert.equal(result.data.state.courseURL,course);
  assert.equal(b.session['tab:3'].scormChild,4);
  const saved=await b.send({type:'SAVE_NOTE',note:{url:player,source:'scorm-text:'+'a'.repeat(64)}},sender(player));
  assert.equal(saved.data.ok,true);
  const job=await b.send({type:'CREATE',scorm:true,fingerprint:'question',kind:'answers',page:{url:player,questions:[]}},sender(player));
  assert.equal(job.data.id,'scorm-job');
  assert.equal(request.page.url,module);
  assert.equal(request.page.courseURL,course);
  assert.equal(b.session['tab:4'].pageURL,player);
  await b.send({type:'PATCH',patch:{visited:[module]}},sender(player));
  await b.onRemoved(4);
  assert.equal(b.session['tab:3'].running,true);
  assert.equal(b.session['tab:3'].scormChild,null);
  assert.deepEqual(Array.from(b.session['tab:3'].visited),[module]);
});
test('background starts only from popup, and pause prevents further job operations',async()=>{
  const b=await background();
  const started=await b.send({type:'START',tabId:3},popup);
  assert.equal(started.data.running,true);
  await b.send({type:'PATCH',patch:{message:'test',token:'leak',origin:'https://evil.test'}},content);
  assert.equal(b.session['tab:3'].origin,'https://elearn.urfu.ru');
  assert.equal(b.session['tab:3'].token,undefined);
  await b.send({type:'STOP',tabId:3},popup);
  assert.ok((await b.send({type:'JOB'},content)).error);
  assert.equal(b.requests(),1);
});
test('UrFU quiz inherits its opener course and returns to the next source activity',async()=>{
  const origin='https://elearn.urfu.ru';
  const courseURL=origin+'/course/view.php?id=15';
  const first=origin+'/mod/lti/view.php?id=31';
  const next=origin+'/mod/page/view.php?id=32';
  const opened=[];
  const b=await background({updateTab:async(id,change)=>opened.push({id,change})});
  b.session['tab:3']={running:true,origin,pageURL:first,courseURL,courseEntries:[{url:first},{url:next}],visited:[courseURL]};
  const url='https://exam1.urfu.ru/mod/quiz/attempt.php?attempt=88';
  const child={url,frameId:0,tab:{id:4,url,openerTabId:3}};
  const status=(await b.send({type:'STATUS'},child)).data.state;
  assert.equal(status.externalCourseURL,courseURL);
  assert.equal(status.activeModuleURL,first);
  assert.equal(b.session['tab:3'].running,false);
  assert.ok((await b.send({type:'RETURN_URFU_COURSE',url:origin+'/mod/page/view.php?id=999'},child)).error);
  await b.send({type:'RETURN_URFU_COURSE',url:next},child);
  assert.equal(opened[0].change.url,next);
  assert.equal(b.session['tab:4'].origin,origin);
  assert.ok(b.session['tab:4'].visited.includes(first));
});

test('exam verification gates stop before action but an ordinary checkpoint is accepted',async()=>{
  const notice={hidden:false,getAttribute:()=>null,getClientRects:()=>[{}],textContent:'Покажите комнату и разрешите доступ к камере'};
  const document={title:'Рубежный контроль',querySelector:()=>null,querySelectorAll:selector=>
    selector.startsWith('[role="dialog"]')?[notice]:[]};
  const options={document,location:{hostname:'exam1.urfu.ru',pathname:'/mod/quiz/view.php'},getComputedStyle:()=>({visibility:'visible'})};
  const a=await adapter(options);
  assert.match(a.gate(),/Пауза перед проверкой/);
  notice.hidden=true;
  assert.equal(a.gate(),null);
  document.title='Итоговый экзамен';
  assert.match(a.gate(),/условия проверки не удалось определить/);
  options.location.pathname='/mod/quiz/attempt.php';
  assert.match(a.gate(),/Попытка уже открыта/);
  options.location.hostname='lms.example';
  options.location.pathname='/moodle/mod/quiz/attempt.php';
  notice.hidden=false;
  assert.match(a.gate(),/Пауза перед проверкой/);
});

test('the URFU numbered Moodle quiz requires its native form and still honors verification',async()=>{
  const notice={hidden:true,getAttribute:()=>null,getClientRects:()=>[{}],textContent:'Включите веб-камеру'};
  let nativeForm=true;
  const document={
    title:'Тестовое задание №21 (30.11.20265) (страница 10 из 10) | ЦНОРО УрФУ',
    querySelector:selector=>nativeForm&&selector==='#page-mod-quiz-attempt #responseform'?{}:null,
    querySelectorAll:selector=>selector.startsWith('[role="dialog"]')?[notice]:[]
  };
  const a=await adapter({document,location:{hostname:'exam1.urfu.ru',pathname:'/mod/quiz/attempt.php'},getComputedStyle:()=>({visibility:'visible'})});
  assert.equal(a.gate(),null);
  nativeForm=false;
  assert.match(a.gate(),/Попытка уже открыта/);
  nativeForm=true;
  notice.hidden=false;
  assert.match(a.gate(),/Пауза перед проверкой/);
});

test('URFU Moodle uses the current-assessment breadcrumb on both quiz pages',async()=>{
  const section={textContent:'Текущий контроль'};
  const notice={hidden:true,getAttribute:()=>null,getClientRects:()=>[{}],textContent:'Подтвердите личность: включите веб-камеру'};
  const location={hostname:'exam1.urfu.ru',pathname:'/mod/quiz/view.php'};
  let nativeQuiz=true;
  const document={
    title:'БЖД: БЖД в условиях производства и Чрезвычайные ситуации | ЦНОРО УрФУ',
    querySelector(selector){
      if(selector==='nav ol.breadcrumb > li.breadcrumb-item:nth-last-child(2)')return section;
      const nativeSelector=location.pathname.endsWith('/attempt.php')
        ? '#page-mod-quiz-attempt #responseform'
        : '#page-mod-quiz-view .quizstartbuttondiv,#page-mod-quiz-view .quizattemptsummary';
      return nativeQuiz&&selector===nativeSelector?{}:null;
    },
    querySelectorAll:selector=>selector.startsWith('[role="dialog"]')?[notice]:[]
  };
  const a=await adapter({document,location,getComputedStyle:()=>({visibility:'visible'})});

  assert.equal(a.gate(),null);
  location.pathname='/mod/quiz/attempt.php';
  document.title='БЖД в условиях производства и Чрезвычайные ситуации (страница 3 из 20) | ЦНОРО УрФУ';
  assert.equal(a.gate(),null);

  notice.hidden=false;
  assert.match(a.gate(),/Пауза перед проверкой/);
  notice.hidden=true;
  nativeQuiz=false;
  assert.match(a.gate(),/Попытка уже открыта/);
  nativeQuiz=true;
  section.textContent='Итоговый контроль';
  assert.match(a.gate(),/Попытка уже открыта/);
  section.textContent='Текущий контроль';
  document.title='Итоговый экзамен | ЦНОРО УрФУ';
  assert.match(a.gate(),/Попытка уже открыта/);
});

test('a newly authorized Moodle origin starts and stays connected on subsequent pages',async()=>{
  const origin='https://lms.example';
  const url=origin+'/campus/course/view.php?id=42';
  const scripts=[];
  const b=await background({tabURL:url,local:{playerOrigins:[origin+'/*']},scripting:{
    async getRegisteredContentScripts({ids}){return scripts.filter(script=>ids.includes(script.id));},
    async registerContentScripts(items){scripts.push(...items);},
    async executeScript(){}
  },async sendMessage(){return {received:true};}});
  const sender={...content,url};
  assert.match((await b.send({type:'STATUS'},sender)).error,/Источник не разрешён/);
  assert.equal((await b.send({type:'START',tabId:3,siteURL:url},popup)).data.running,true);
  assert.equal(scripts.length,1);
  assert.ok(scripts[0].matches.includes(origin+'/*'));
  const activity={...sender,url:origin+'/campus/mod/quiz/attempt.php?attempt=17&cmid=3'};
  assert.equal((await b.send({type:'STATUS'},activity)).data.state.running,true);
  assert.ok((await b.send({type:'STATUS'},{...sender,url:origin+'/login/index.php'})).error);
});

test('a standard public quiz sends a provider-bound job only on a granted site',async()=>{
  const origin='https://quiz.example', url=origin+'/assessments/unit-one';
  const scripts=[];
  let request;
  const b=await background({tabURL:url,local:{playerOrigins:[origin+'/*']},scripting:{
    async getRegisteredContentScripts({ids}){return scripts.filter(script=>ids.includes(script.id));},
    async registerContentScripts(items){scripts.push(...items);},
    async executeScript(){}
  },async sendMessage(){return {received:true};},respond(target,args){
    if(target.endsWith('/jobs')){request=JSON.parse(args.body);return {id:'test-job',providerName:'Test Model'};}
  }});
  const sender={...content,url};
  const message={type:'CREATE',kind:'answers',fingerprint:'test',page:{url,title:'Quiz',questions:[]}};
  assert.match((await b.send(message,sender)).error,/Источник не разрешён/);
  assert.equal((await b.send({type:'START',tabId:3,siteURL:url},popup)).data.generic,true);
  assert.equal((await b.send(message,sender)).data.id,'test-job');
  assert.equal(request.generic,true);
  assert.equal(request.providerId,'ab'.repeat(18));
});

test('RETRY sends the currently selected providerId to the bridge',async()=>{
  const origin='https://quiz.example', url=origin+'/assessments/unit-retry';
  const scripts=[];
  const newProviderId='12345678-1234-1234-1234-1234567890ab';
  let retryBody=null;
  const b=await background({tabURL:url,local:{playerOrigins:[origin+'/*']},scripting:{
    async getRegisteredContentScripts({ids}){return scripts.filter(script=>ids.includes(script.id));},
    async registerContentScripts(items){scripts.push(...items);},
    async executeScript(){}
  },async sendMessage(){return {received:true};},respond(target,args){
    if(target.endsWith('/jobs'))return {id:'retry-job',providerName:'Old Model'};
    if(target.endsWith('/jobs/retry-job/retry')){
      retryBody=JSON.parse(args.body);
      return {id:'retry-job',providerId:retryBody.providerId,providerName:'New Model',status:'queued'};
    }
  }});
  assert.equal((await b.send({type:'START',tabId:3,siteURL:url},popup)).data.running,true);
  assert.equal((await b.send({type:'CREATE',kind:'answers',fingerprint:'test',page:{url,title:'Quiz',questions:[]}},{...content,url})).data.id,'retry-job');
  b.local.providerId=newProviderId;
  const retried=await b.send({type:'RETRY',tabId:3},popup);
  assert.equal(retried.error,undefined);
  assert.deepEqual(retryBody,{providerId:newProviderId});
  assert.equal(retried.data.running,true);
  assert.equal(retried.data.applied,false);
  assert.match(retried.data.message,/New Model/);
});

test('Practicum lessons connect using the built-in script and send answer-only jobs',async()=>{
  const origin='https://practicum.yandex.ru';
  const manifest=JSON.parse(await fs.readFile(new URL('manifest.json',root),'utf8'));
  assert.ok(manifest.host_permissions.includes(origin+'/*'));
  const script=manifest.content_scripts.find(script=>script.matches.includes(origin+'/trainer/*'));
  assert.ok(script.matches.includes(origin+'/learn/*/lessons/*'));
  assert.deepEqual(script.js,
    ['navigation.js','learning.js','adapter.js','content.js']);
  for(const path of ['/trainer/demo/lesson/one/',practicumLessonPath]){
    const url=origin+path;
    let request;
    const b=await background({tabURL:url,respond(target,args){
      if(target.endsWith('/jobs')){request=JSON.parse(args.body);return {id:'practicum-job'};}
    }});
    assert.equal((await b.send({type:'START',tabId:3},popup)).data.generic,true);
    const message={type:'CREATE',kind:'answers',fingerprint:'test',page:{url,title:'Урок',questions:[]}};
    assert.equal((await b.send(message,{...content,url})).data.id,'practicum-job');
    assert.equal(request.generic,true);
    assert.equal(request.kind,'answers');
  }
  const b=await background();
  for(const other of [origin+'/',origin+'/learn/cloud-academy/courses/course/','https://practicum.yandex.ru.example'+practicumLessonPath]){
    assert.match((await b.send({type:'STATUS'},{...content,url:other})).error,/Источник не разрешён/);
  }
});

test('Practicum accepts the actual SPA lesson URL and ignores a request from a previous lesson',async()=>{
  const origin='https://practicum.yandex.ru';
  const first=origin+practicumLessonPath;
  const second=first.replace('/lessons/lesson/','/lessons/next/');
  const sent=[];
  const b=await background({tabURL:second+'#start',respond(target,args){
    if(target.endsWith('/jobs')){sent.push(JSON.parse(args.body));return {id:'spa-job'};}
  }});
  await b.send({type:'START',tabId:3},popup);
  const create=url=>b.send({type:'CREATE',kind:'answers',fingerprint:'test',page:{url,title:'Урок',questions:[]}},
    {...content,url:first});
  assert.equal((await create(first)).data.pageChanged,true);
  assert.equal(sent.length,0);
  assert.equal((await create(second+'#question')).data.id,'spa-job');
  assert.equal(sent[0].page.url,second);
});

test('Practicum follows its ready next control only after a blocking quiz is answered',async()=>{
  const rendered={getClientRects:()=>[{}],getAttribute:()=>null};
  const next={...rendered};
  const submit={...rendered,textContent:'Сохранить'};
  const quiz={...rendered,answered:false,querySelectorAll:()=>[submit],matches(selector){
    if(selector==='.quiz_answered')return this.answered;
    if(selector==='.quiz_blocking:not(.quiz_answered)')return !this.answered;
    return selector.includes('section.quiz[data-test-id^="quiz-"]');
  }};
  const document={querySelectorAll:selector=>selector.startsWith('section.quiz')?[quiz]:[next],querySelector:()=>null};
  const a=await adapter({document,getComputedStyle:()=>({visibility:'visible'}),
    location:new URL(practicumLessonPath,'https://practicum.yandex.ru')});
  assert.equal(a.practicumNext(),null);
  assert.equal(a.practicumSubmit({refs:new Map([['answer',{root:quiz}]])}),submit);
  quiz.answered=true;
  assert.equal(a.practicumNext(),next);
  assert.equal(a.practicumSubmit({refs:new Map([['answer',{root:quiz}]])}),null);
  next.disabled=true;
  assert.equal(a.practicumNext(),null);
});

test('OpenEdu recognizes a labeled next-section control',async()=>{
  const next={textContent:'Далее : Аннотация',getAttribute:()=>null,getClientRects:()=>[{}]};
  const a=await adapter({location:{pathname:'/learning/course/course-v1:test+ABC+2026/unit/1'},
    document:{querySelectorAll:selector=>selector.startsWith('main a[href]')?[next]:[]},
    getComputedStyle:()=>({visibility:'visible'})});
  assert.equal(a.nextControl(),next);
});

test('OpenEdu only reads the registered frame for the current unit',async()=>{
  const id='block-v1:test+ABC+2026+type@vertical+block@unit';
  const url='https://apps.openedu.ru/learning/course/course-v1:test+ABC+2026/'+id;
  const frameURL='https://courses.openedu.ru/xblock/'+id+'?show_title=0';
  const read=[];
  const b=await background({tabURL:url,sendMessage:async(tab,message,target)=>{
    if(message.type==='EDX_FRAME_READ')read.push({tab,message,target});
    return {data:{completed:true}};
  }});
  const top={tab:{id:3,url},url,frameId:0};
  const frame={...top,url:frameURL,frameId:2,documentId:'unit-document'};
  await b.send({type:'START',tabId:3},popup);
  const other={...frame,frameId:3,documentId:'other-document',url:frameURL.replace('@unit','@different')};
  assert.equal((await b.send({type:'EDX_FRAME_READY'},other)).data,true);
  assert.equal((await b.send({type:'EDX_UNIT'},top)).data.pending,true);
  assert.equal((await b.send({type:'EDX_FRAME_READY'},{...frame,tab:{id:3,url:url.replace('@unit','@previous')}})).data,true);
  await b.send({type:'EDX_FRAME_READY'},other);
  assert.equal((await b.send({type:'EDX_UNIT',includeLecture:true},top)).data.completed,true);
  assert.equal(read[0].target.documentId,'unit-document');
  assert.equal(read[0].message.includeLecture,true);
  assert.ok((await b.send({type:'EDX_UNIT',action:'submit'},top)).error);
  assert.equal(read.length,1);
});
test('OpenEdu section navigation reads the visible unit iframe instead of the section ID',async()=>{
  const course='test+ABC+2026';
  const section='block-v1:'+course+'+type@sequential+block@next-section';
  const url='https://apps.openedu.ru/learning/course/course-v1:'+course+'/'+section;
  const frameURL='https://courses.openedu.ru/xblock/block-v1:'+course+'+type@vertical+block@new-unit?b=2&a=1';
  const reads=[];
  const b=await background({tabURL:url,sendMessage:async(tab,message,target)=>{
    if(message.type==='EDX_FRAME_READ')reads.push(target.documentId);
    return {data:{completed:true}};
  }});
  const top={tab:{id:3,url},url,frameId:0};
  await b.send({type:'START',tabId:3},popup);
  await b.send({type:'EDX_FRAME_READY'},{...top,url:frameURL,frameId:2,documentId:'current-frame'});
  await b.send({type:'EDX_FRAME_READY'},{...top,url:frameURL.replace('new-unit','previous-unit'),frameId:3,documentId:'previous-frame'});
  assert.equal((await b.send({type:'EDX_UNIT',expectedURL:frameURL.replace('new-unit','unknown')},top)).data.pending,true);
  assert.equal((await b.send({type:'EDX_UNIT',expectedURL:frameURL.replace('b=2&a=1','a=1&b=2')},top)).data.completed,true);
  assert.equal((await b.send({type:'EDX_UNIT',expectedURL:frameURL+'&recheck_access=1'},top)).data.completed,true);
  assert.deepEqual(reads,['current-frame','current-frame']);
});
test('OpenEdu SPA navigation uses live tab URL when sender.url still holds the initial unit',async()=>{
  const course='test+ABC+2026';
  const unit1='block-v1:'+course+'+type@vertical+block@unit-1';
  const unit2='block-v1:'+course+'+type@vertical+block@unit-2';
  const url1='https://apps.openedu.ru/learning/course/course-v1:'+course+'/'+unit1;
  const url2='https://apps.openedu.ru/learning/course/course-v1:'+course+'/'+unit2;
  const frame2='https://courses.openedu.ru/xblock/'+unit2+'?show_title=0';
  const reads=[];
  const created=[];
  const b=await background({
    tabURL:url2,
    sendMessage:async(tab,message,target)=>{
      if(message.type==='EDX_FRAME_READ')reads.push({message,target});
      return {data:{completed:true}};
    },
    respond:(target,args)=>{
      if(target.endsWith('/jobs'))created.push(JSON.parse(args.body));
      return {id:'job-spa-2',status:'ready',providerName:'База ответов'};
    },
  });
  await b.send({type:'START',tabId:3},popup);
  await b.send({type:'EDX_FRAME_READY'},{tab:{id:3,url:url2},url:frame2,frameId:2,documentId:'unit2-doc'});
  // Chrome keeps sender.url at url1 after history.pushState(), while sender.tab.url is url2.
  const staleTop={tab:{id:3,url:url2},url:url1,frameId:0};
  const unitResp=await b.send({type:'EDX_UNIT',expectedURL:frame2},staleTop);
  assert.equal(unitResp.data.completed,true);
  assert.equal(reads[0].target.documentId,'unit2-doc');
  assert.equal(reads[0].message.pageURL,url2);
  const createResp=await b.send({type:'CREATE',kind:'answers',fingerprint:'fp2',page:{url:url2,title:'T2',context:'',questions:[]}},staleTop);
  assert.equal(createResp.data.id,'job-spa-2');
  assert.equal(created[0].page.url,url2);
});
test('OpenEdu recovers an unregistered unit after reload and follows a redirect to a permitted LMS origin',async()=>{
  const unit='block-v1:test+ABC+2026+type@vertical+block@unit';
  const url='https://apps.openedu.ru/learning/course/course-v1:test+ABC+2026/'+unit;
  const expectedURL='https://apps.openedu.ru/xblock/'+unit;
  const finalURL='https://courses.openedu.ru/container/'+unit;
  const injected=[],reads=[];
  const b=await background({
    tabURL:url,
    scripting:{async executeScript(command){
      injected.push(command.target);
      if(command.target.allFrames)return [
        {frameId:2,documentId:'other-unit',result:finalURL+'-different'},
        {frameId:4,documentId:'correct-unit',result:finalURL},
      ];
      assert.deepEqual([...command.files],['learning.js','adapter.js','edx-frame.js']);
      return [];
    }},
    async sendMessage(id,command,target){
      if(command.type==='EDX_FRAME_READ'){reads.push({command,target});return {data:{completed:true}};}
      return {received:true};
    },
  });
  const sender={tab:{id:3,url},url,frameId:0};
  await b.send({type:'START',tabId:3},popup);
  assert.equal((await b.send({type:'EDX_UNIT',expectedURL,action:'apply'},sender)).data.pending,true);
  assert.equal(injected.length,0);
  assert.equal((await b.send({type:'EDX_UNIT',expectedURL},sender)).data.frameURL,finalURL);
  assert.equal(injected[0].allFrames,true);
  assert.deepEqual([...injected[1].documentIds],['correct-unit']);
  assert.equal(reads[0].target.documentId,'correct-unit');
  assert.equal(reads[0].command.frameURL,finalURL);
});
test('authorized player frames are scoped to active course and new sources reset completion',async()=>{
  const b=await background();await b.send({type:'START',tabId:3},popup);
  const frame={tab:{id:3,url:content.url},frameId:2,url:'https://player.example/embed/1'};
  const message={type:'FRAME_MEDIA',key:'frame:1',frameURL:frame.url,source:'https://player.example/a.webm',state:'ended'};
  assert.equal((await b.send(message,frame)).data.allowed,true);
  assert.equal(b.session['tab:3'].frameMedia['2:frame:1'].ended,true);
  await b.send({...message,state:'ready',source:'https://player.example/b.webm'},frame);
  assert.equal(b.session['tab:3'].frameMedia['2:frame:1'].ended,false);
  assert.ok((await b.send({...message,frameURL:'https://evil.test/'},frame)).error);
  await b.send({type:'STOP',tabId:3},popup);
  assert.ok((await b.send(message,frame)).error);
});
test('ungranted player cannot report playback or receive course state',async()=>{
  const b=await background({local:{playerOrigins:[]}});await b.send({type:'START',tabId:3},popup);
  const frame={tab:{id:3,url:content.url},frameId:2,url:'https://player.example/embed/1'};
  assert.ok((await b.send({type:'FRAME_MEDIA',frameURL:frame.url,key:'frame:1',state:'ended'},frame)).error);
  assert.ok((await b.send({type:'STATUS'},frame)).error);
});

test('OpenEdu connects a container frame scoped to the current unit',async()=>{
  const unit='block-v1:test+ABC+2026+type@vertical+block@unit';
  const url='https://apps.openedu.ru/learning/course/course-v1:test+ABC+2026/'+unit;
  const frameURL='https://courses.openedu.ru/container/'+unit;
  const b=await background({tabURL:url,sendMessage:async()=>({data:{completed:true}})});
  const top={tab:{id:3,url},url,frameId:0};
  await b.send({type:'START',tabId:3},popup);
  assert.equal((await b.send({type:'EDX_FRAME_READY'},{...top,url:frameURL,frameId:2})).data,true);
  assert.equal((await b.send({type:'EDX_UNIT',expectedURL:frameURL.replace('@unit','@other')},top)).data.pending,true);
  assert.equal((await b.send({type:'EDX_UNIT',expectedURL:frameURL},top)).data.completed,true);
});

test('start explains a disconnected bridge without marking the tab as running',async()=>{
  const b=await background({fetchError:new TypeError('Failed to fetch')});
  assert.match((await b.send({type:'START',tabId:3},popup)).error,/Локальный мост недоступен/);
  assert.equal(b.session['tab:3'],undefined);
});
test('start reinjects the page script after extension reload and requires an acknowledgement',async()=>{
  let injected=false;
  const b=await background({
    scripting:{async executeScript(){injected=true;}},
    async sendMessage(id,message){assert.equal(id,3);if(!injected)throw Error('No receiver');return {received:true};},
  });
  assert.equal((await b.send({type:'START',tabId:3},popup)).data.running,true);
  assert.equal(injected,true);
  const blocked=await background({
    scripting:{async executeScript(){throw Error('Script not allowed');}},
    async sendMessage(){throw Error('No receiver');},
  });
  assert.match((await blocked.send({type:'START',tabId:3},popup)).error,/Обновите страницу курса/);
  assert.equal(blocked.session['tab:3'],undefined);
});
