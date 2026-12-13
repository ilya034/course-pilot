/* DOM adapters intentionally use public controls; no internal grading/progress APIs. */
(() => {
  const visible = el => !!el && !el.hidden && el.getAttribute('aria-hidden') !== 'true' && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0;
  const questionContainers='.que,.problem,.problem-block,.openassessment__response,.xblock-student_view-capa,.xblock-v1-student_view-capa,.capa_inputtype,[data-block-type="problem"]';
  const genericQuestions='[data-question-id],[data-question],[data-testid="question"],.quiz-question,.question-block,.question-item,.question,.problem,fieldset,[role="radiogroup"],[role="listitem"]';
  const genericPrompt='.question-text,.qtext,.question-title,.problem-statement,.prompt,[data-question-text],[data-testid="question-text"],legend,h2,h3,h4,[role="heading"]';
  const practicumQuestions='[data-testid="quiz-question"],[data-testid="test-question"],[role="group"][aria-labelledby]';
  const practicumQuiz='section.quiz[data-test-id^="quiz-"],form.quiz[data-test-id^="quiz-"]';
  const isPracticumLesson=location=>location?.origin==='https://practicum.yandex.ru'&&
    (location.pathname.startsWith('/trainer/')||/^\/learn\/.+\/lessons\/[^/]+\/?$/.test(location.pathname));
  const choiceVisible=el=>visible(el)||(['radio','checkbox'].includes(el.type)&&Array.from(el.labels||[]).some(visible));
  const all = (s,root=document) => [...root.querySelectorAll(s)];
  const text = el => (el?.innerText || el?.textContent || '').replace(/\s+/g,' ').trim();
  const fieldLabel = el => {
    const label=el.labels?.[0]||el.closest('label')||el.parentElement;
    const caption=text(label)||el.getAttribute('aria-label')||'';
    const images=Array.from(label?.querySelectorAll?.('img[alt]')||[])
      .map(image=>image.getAttribute('alt').trim()).filter(Boolean);
    if(!images.length)return caption;
    return [caption,...images].filter(Boolean).join(' — ');
  };
  const fieldPrompt = (el, root, type) => {
    const labelledBy = node => node?.getAttribute?.('aria-labelledby')?.split(/\s+/)
      .map(id => el.ownerDocument?.getElementById(id)).filter(visible).map(text).filter(Boolean).join(' ') || '';
    const wrapper = el.closest?.('.wrapper-problem-response,.capa_inputtype,fieldset');
    const scoped = wrapper && wrapper !== root && (!root.contains || root.contains(wrapper)) ? wrapper : null;
    if (type === 'radio' || type === 'checkbox') {
      const legend = scoped?.querySelector?.('legend,.response-fieldset-legend,.problem-group-label');
      const fromLegend = visible(legend) ? text(legend) : '';
      return (fromLegend || labelledBy(el.closest?.('[role="radiogroup"]')) || labelledBy(scoped)).slice(0, 4000);
    }
    const labelText = Array.from(el.labels || []).filter(visible).map(text).filter(Boolean).join(' ');
    if (labelText) return labelText.slice(0, 4000);
    const closestLabel = el.closest?.('label');
    if (closestLabel && visible(closestLabel)) {
      const caption = text(closestLabel);
      if (caption) return caption.slice(0, 4000);
    }
    const fromLabelledBy = labelledBy(el);
    if (fromLabelledBy) return fromLabelledBy.slice(0, 4000);
    const heading = scoped?.querySelector?.('.problem-group-label,.response-label,legend,p');
    if (visible(heading)) {
      const caption = text(heading);
      if (caption) return caption.slice(0, 4000);
    }
    return (labelledBy(scoped) || el.getAttribute?.('aria-label') || '').slice(0, 4000);
  };
  const roleChoice=el=>['radio','checkbox'].includes(el.getAttribute?.('role'))&&/^(?:true|false)$/.test(el.getAttribute('aria-checked')||'');
  const checkedChoice=el=>roleChoice(el)?el.getAttribute('aria-checked')==='true':el.checked;
  const hash = async data => [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(data))))].map(b=>b.toString(16).padStart(2,'0')).join('');
  function readQuestions(containers,unsupported,promptOf,generic=false){
    const refs=new Map();
    const questions=containers.map((root,index)=>{
      const qid=`q${index}`;
      const fields=[];
      const selector=generic?'input,select,textarea,[role="radio"][aria-checked],[role="checkbox"][aria-checked]':'input,select,textarea';
      const controls=all(selector,root).filter(el=>choiceVisible(el) && !el.disabled && !el.readOnly &&
        el.getAttribute?.('aria-disabled')!=='true' && !['hidden','button','submit','reset','password','file'].includes(el.type));
      const groups=new Map();
      for (const el of controls) {
        const type=generic&&roleChoice(el)?el.getAttribute('role'):el.type;
        if (!['radio','checkbox','text','textarea','number','select-one','select-multiple'].includes(type)) {unsupported.push(`Поле ${type}`);continue;}
        if(type==='select-multiple'){unsupported.push('Множественный список: требуется ручной выбор');continue;}
        // Moodle gives each checkbox its own name; group by sub-question container when present.
        const checkboxScope=type==='checkbox'?el.closest?.('.wrapper-problem-response,.capa_inputtype,fieldset,[role="group"]'):null;
        const checkboxGroup=checkboxScope&&checkboxScope!==root&&(!root.contains||root.contains(checkboxScope))?checkboxScope:'checkbox:choices';
        const group=type==='checkbox'?checkboxGroup:type==='radio'?
          (roleChoice(el)?el.closest('[role="radiogroup"]')||'aria-radio':`radio:${el.name||el.id}`):`single:${groups.size}`;
        if (!groups.has(group)) groups.set(group,[]);
        groups.get(group).push(el);
      }
      for (const elements of groups.values()) {
        const el=elements[0],fid=`${qid}_f${fields.length}`;
        const type=generic&&roleChoice(el)?el.getAttribute('role'):el.tagName==='SELECT'?'select':el.type;
        let options=[];
        if (type==='radio'||type==='checkbox') options=elements.map((e,i)=>({value:`o${i}`,text:generic&&roleChoice(e)?
          e.getAttribute('aria-label')||text(e)||fieldLabel(e):fieldLabel(e)}));
        if (type==='select') options=[...el.options].map((o,i)=>({value:`o${i}`,text:text(o)}));
        const fPrompt=fieldPrompt(el,root,type);
        fields.push(fPrompt?{id:fid,type,prompt:fPrompt,options}:{id:fid,type,options});
        refs.set(fid,{type,elements,options,root});
      }
      const prompt=promptOf(root);
      if (root.querySelector('canvas, .drag-container')) unsupported.push('Графический вопрос');
      if (root.querySelector('img') && !prompt) unsupported.push('Вопрос только на изображении');
      return {id:qid,text:prompt.slice(0,14000),fields};
    }).filter(q=>q.fields.length);
    return {questions,refs};
  }
  function scanGeneric(){
    const page={url:location.href,title:document.title,context:'',questions:[]};
    const refs=new Map(), unsupported=[];
    const main=document.querySelector('main,[role="main"],#content,#main')||document.body;
    if(!main)return {page,refs,unsupported};
    const title=text(main.querySelector('h1'))+' '+document.title;
    const quiz=/\b(?:quiz|assessment|questionnaire|exam)\b|(?:^|[^\p{L}])(?:тест|викторина|контрольная|опрос|экзамен)(?:$|[^\p{L}])/iu.test(title);
    const practicum=isPracticumLesson(location);
    const practicumBlocks=practicum?all(practicumQuiz).filter(visible):[];
    const candidates=(practicumBlocks.length?practicumBlocks:
      all(practicum?`${genericQuestions},${practicumQuestions}`:genericQuestions,main)).filter(root=>visible(root)&&!root.closest('header,nav,footer,aside')&&
      !root.querySelector('input[type="password"],input[type="email"],input[type="tel"],input[autocomplete^="cc-"]'));
    const prompts=new Map();
    for(const root of candidates){
      if(practicumBlocks.length){
        if(root.matches('.quiz_answered'))continue;
        const prompt=all(':scope > .quiz__content,:scope > .quiz__question',root).filter(visible).map(text).filter(Boolean).join('\n');
        if(prompt)prompts.set(root,prompt);
        continue;
      }
      const node=root.querySelector(practicum?`${genericPrompt},[data-testid="question-title"],[data-testid="question-description"]`:genericPrompt);
      const label=root.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)).filter(visible).map(text).join(' ');
      const prompt=(visible(node)?text(node):'')||label||root.getAttribute('aria-label')||'';
      const practicumQuestion=practicum&&(root.matches(practicumQuestions)||root.matches('[role="radiogroup"][aria-labelledby]'));
      if(prompt.trim()&&(quiz||practicumQuestion||root.matches('[data-question-id],[data-question],.quiz-question,.question-item,.question-block,.question')||prompt.includes('?')))prompts.set(root,prompt.trim());
    }
    const roots=[...prompts.keys()].filter(root=>{
      for(let parent=root.parentElement;parent&&parent!==main;parent=parent.parentElement)if(prompts.has(parent))return false;
      return true;
    });
    const result=readQuestions(roots,unsupported,root=>prompts.get(root),true);
    if(result.questions.some(question=>question.fields.some(field=>field.options.some(option=>!option.text)))){
      unsupported.push('Вариант ответа без текстовой подписи');
    }
    return {page:{...page,questions:result.questions},refs:result.refs,unsupported};
  }
  function practicumSubmit(snapshot){
    if(!isPracticumLesson(location))return null;
    const roots=new Set(Array.from(snapshot.refs.values(),ref=>ref.root));
    for(const root of roots){
      if(!root?.matches(practicumQuiz)||root.matches('.quiz_answered'))continue;
      const buttons=all('button.quiz__submit',root).filter(el=>visible(el)&&!el.disabled&&
        el.getAttribute('aria-disabled')!=='true'&&/^(?:Сохранить|Проверить)$/.test(text(el)));
      if(buttons.length===1)return buttons[0];
    }
    return null;
  }
  function practicumNext(){
    if(!isPracticumLesson(location))return null;
    const quizzes=all(practicumQuiz).filter(visible);
    if(quizzes.some(root=>root.matches('.quiz_blocking:not(.quiz_answered)')))return null;
    if(!quizzes.some(root=>root.matches('.quiz_answered'))&&
      !document.querySelector('.sidebar__lesson_current.sidebar__lesson_status_solved'))return null;
    const buttons=all('.lesson .next-lesson-control_state_ready .next-lesson-control__button').filter(el=>
      visible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true');
    return buttons.length===1?buttons[0]:null;
  }
  function scan({includeContext=true,generic=false}={}) {
    if(generic)return scanGeneric();
    const containers = all(questionContainers).filter(visible).filter(el=>!el.parentElement.closest(questionContainers));
    const unsupported=[];
    if (all('.ddimageortext,.ddwtos,.ddmarker,.stack,.coderunner,.qtype_essay_response iframe').some(visible)) unsupported.push('Перетаскивание, программирование или редактор во фрейме');
    const {questions,refs}=readQuestions(containers,unsupported,root=>text(root.querySelector('.qtext')||
      root.querySelector('.problem-statement,.prompt,.problem-text,.problem-description,[data-testid="question-text"]')||root));
    const assignment = document.querySelector('.submissionstatustable,.assignmentintro,#intro') && /\/mod\/assign\//.test(location.pathname);
    // An edit assignment page may contain only an online-text field.
    if (!questions.length && assignment) {
      const editors=all('textarea[name*="onlinetext"],textarea[name*="submission"]');
      if (editors.length===1 && visible(editors[0])) {
        questions.push({id:'assignment',text:text(document.querySelector('#intro')).slice(0,14000),fields:[{id:'assignment_text',type:'textarea',options:[]}]});
        refs.set('assignment_text',{type:'textarea',elements:editors,options:[]});
      } else if (editors.length) unsupported.push('Визуальный редактор: требуется ручное заполнение');
    }
    let context='';
    if(assignment || (includeContext && questions.length)){
      const main=document.querySelector('main,#region-main,.course-wrapper') || document.body;
      // Only main learning content: no cookies, passwords, sidebar/profile or hidden input values.
      const clone=main.cloneNode(true);
      all('nav,header,footer,aside,script,style,input,textarea,[contenteditable],.userprofile,.usermenu,#quiz-timer',clone).forEach(n=>n.remove());
      context=text(clone).slice(0,40000);
    }
    const needsFiles=!!assignment && !!document.querySelector('.filemanager,input[type="file"]');
    if(assignment&&!needsFiles&&!questions.length)unsupported.push('Откройте форму редактирования ответа на задание');
    return {page:{url:location.href,title:document.title,context,questions},refs,assignment:!!assignment,needsFiles,unsupported};
  }
  function scanScorm(documents,url){
    const active=documents.filter(doc=>all('input,textarea,select',doc).some(el=>
      choiceVisible(el)&&!el.disabled&&!el.readOnly&&['text','number','textarea','radio','checkbox','select-one'].includes(el.type)));
    if(active.length!==1)return null;
    const doc=active[0];
    const root=doc.querySelector('main,[role="main"]')||doc.body;
    const screen=text(root);
    const position=screen.match(/(?:вопрос\s*\d+\s*из\s*\d+|question\s*\d+\s*(?:of|\/)\s*\d+)/iu)?.[0]||'';
    const prompt=root.querySelector('.qtext,.question-text,.problem-statement,[data-testid="question-text"],fieldset legend');
    if(!prompt&&!position)return null;
    const unsupported=[];
    const {questions,refs}=readQuestions([root],unsupported,()=>text(prompt)||screen
      .replace(/список вопросов|question list/giu,'')
      .replace(/(?:вопрос\s*\d+\s*из\s*\d+|question\s*\d+\s*(?:of|\/)\s*\d+)/giu,'')
      .replace(/(?:набрано баллов|score)\s*:\s*\d+(?:[.,]\d+)?\s*(?:из|of|\/)\s*\d+(?:[.,]\d+)?/giu,'')
      .replace(/\s+(?:ответить|отправить ответ|проверить|submit|check answer)\s*$/iu,'').trim());
    if(unsupported.length||!questions.length||questions.some(q=>!q.text||q.fields.some(f=>f.options.some(o=>!o.text))))return null;
    return {page:{url,title:text(doc.querySelector('h1'))||doc.title||'SCORM',context:position,questions},refs};
  }
  function setValue(el,value) {
    const view=el.ownerDocument?.defaultView||globalThis;
    const proto=el.tagName==='TEXTAREA'?view.HTMLTextAreaElement.prototype:el.tagName==='SELECT'?view.HTMLSelectElement.prototype:view.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);
    el.dispatchEvent(new view.Event('input',{bubbles:true})); el.dispatchEvent(new view.Event('change',{bubbles:true}));
  }
  function apply(snapshot,result,{partial=false}={}) {
    const expected=new Map(snapshot.page.questions.map(q=>[q.id,q]));
    const plan=[];
    const seen=new Set();
    for (const answer of result.answers||[]) {
      const q=expected.get(answer.id); if(!q)throw Error('Ответ на неизвестный вопрос');
      for (const field of answer.fields) {
        if(seen.has(field.id)||!q.fields.some(f=>f.id===field.id))throw Error('Повтор или неизвестное поле');
        seen.add(field.id);
        const ref=snapshot.refs.get(field.id); if(!ref)throw Error('Поле исчезло');
        const values=field.values;
        if(!Array.isArray(values) || values.some(v=>typeof v!=='string'))throw Error('Неверный формат ответа');
        if(ref.type!=='checkbox' && values.length!==1)throw Error('Ожидается один ответ');
        if(ref.options.length && values.some(v=>!ref.options.some(o=>o.value===v)))throw Error('Вариант ответа отсутствует');
        plan.push({ref,values});
      }
    }
    if(!partial&&seen.size!==snapshot.refs.size)throw Error('Получены ответы не на все поля. Автозаполнение остановлено.');
    // Validate the entire response before changing any DOM element.
    for (const {ref,values} of plan) {
      if(['radio','checkbox'].includes(ref.type)) {
        ref.elements.forEach((el,i)=>{
          const checked=values.includes(`o${i}`);
          if(checkedChoice(el)===checked||(ref.type==='radio'&&!checked))return;
          const label=Array.from(el.labels||[]).find(visible);
          if(label&&!visible(el))label.click();
          else el.click();
        });
        if(ref.elements.some((el,i)=>checkedChoice(el)!==values.includes(`o${i}`)))throw Error('Страница не приняла выбор');
      } else if(ref.type==='select') {
        const i=Number(values[0].slice(1));
        setValue(ref.elements[0],ref.elements[0].options[i].value);
        if(ref.elements[0].selectedIndex!==i)throw Error('Страница не приняла список');
      } else {
        setValue(ref.elements[0],values[0]);
        if(ref.elements[0].value!==values[0])throw Error('Страница не приняла текст');
      }
    }
    return plan.length;
  }
  function syncShareAnswers(snapshot){
    if(!/\/mod\/quiz\/attempt\.php$/.test(location.pathname))return [];
    const shadow=el=>el && (globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el)||el.shadowRoot);
    const host=document.getElementById('syncshare-root');
    const menus=[shadow(document.body),shadow(host)||host].filter(Boolean).flatMap(root=>all('.syncshare-cm',root));
    if(!menus.length)return [];
    const normalize=value=>String(value||'').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g,'').replace(/\s+/g,' ').trim().toLowerCase().replace(/^[a-zа-я]\.\s+/u,'');
    const answers=[];
    for(const question of snapshot.page.questions){
      const [field]=question.fields;
      if(question.fields.length!==1||!['radio','select','text','number'].includes(field.type))continue;
      const questionElement=snapshot.refs.get(field.id)?.elements[0]?.closest('.que');
      if(!questionElement)continue;
      const wands=[questionElement,...all('*',questionElement)]
        .flatMap(host=>{const root=shadow(host);return root?all('span.icon',root).filter(icon=>icon.style.cursor==='pointer'):[];});
      if(!wands.length||menus.some(menu=>!menu.hidden))continue;
      for(const wand of wands){
      wand.click();
      const opened=menus.filter(menu=>!menu.hidden);
      if(opened.length!==1)continue;
      const menu=opened[0];
      const section=all(':scope > .menu-item',menu).find(item=>/^(рекомендации|suggestions|recommendations)$/i.test(text(item.querySelector(':scope > .item-label'))));
      const ranked=section?all(':scope > .sub-menu > .menu-item',section).flatMap(item=>{
        const percentage=text(item.querySelector(':scope > .postfix > .content')).replace(',','.');
        if(!/^\d+(?:\.\d+)?%$/.test(percentage))return [];
        const score=Number.parseFloat(percentage);
        const label=text(item.querySelector(':scope > .item-label'));
        return score>0&&score<=100&&label?[{score,label}]:[];
      }).sort((first,second)=>second.score-first.score):[];
      document.dispatchEvent(new MouseEvent('click'));
      if(!ranked.length||ranked[0].score===ranked[1]?.score)continue;
      const label=ranked[0].label;
      const options=field.options.filter(option=>normalize(option.text)===normalize(label));
      const value=options.length===1?options[0].value:field.type==='text'?label:field.type==='number'&&Number.isFinite(Number(label))?label:null;
      if(value!==null){
        answers.push({id:question.id,fields:[{id:field.id,values:[value]}]});
        break;
      }
      }
    }
    return answers;
  }
  function nextControl(accept=()=>true) {
    const edxNext=all('#courseware-sequence-navigation .next-btn,.sequence-navigation .next-btn')
      .find(el=>visible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&accept(el));
    if(edxNext)return edxNext;
    if(/^\/learning\/course\//.test(location.pathname)){
      const labeled=all('main a[href],main button,.sequence-bottom-navigation a[href],.sequence-bottom-navigation button')
        .find(el=>visible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&accept(el)&&
          /^(?:далее|next(?: (?:unit|section|lesson|page))?|следующ(?:ий|ая|ее) (?:урок|раздел|страница|задание))(?:\s*[:›→]|\s*$)/i
            .test(el.getAttribute('aria-label')||text(el)));
      if(labeled)return labeled;
    }
    const candidates=all('#next-activity-link,a.sequence-nav-button-next,button.sequence-nav-button-next,.sequence-nav .next,.seq_next,#jump-to-next-question,a[rel="next"]').filter(el=>visible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&accept(el));
    const unique=[...new Set(candidates)];
    if(unique.length===1) return unique[0];
    return null;
  }
  const submittedButtons=new WeakSet();
  function submitAnswered(snapshot,answers){
    const byQuestion=new Map(answers.map(answer=>[answer.id,new Set(answer.fields.map(field=>field.id))]));
    let submitted=0;
    for(const question of snapshot.page.questions){
      const covered=byQuestion.get(question.id);
      if(!covered||!question.fields.length||!question.fields.every(field=>covered.has(field.id)))continue;
      const root=snapshot.refs.get(question.fields[0].id)?.root;
      if(!root?.isConnected||root.querySelector('.notification-submit .success,.notification-submit .notification-success,.submission-status .correct'))continue;
      const buttons=all('button.submit,button[type="submit"],input[type="submit"]',root).filter(el=>
        visible(el)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&
        (el.classList.contains('submit')||/^(отправить(?: ответ)?|проверить(?: ответ)?|submit(?: answer)?|check(?: answer)?)$/i.test(el.value||text(el))));
      if(buttons.length!==1||submittedButtons.has(buttons[0]))continue;
      submittedButtons.add(buttons[0]);
      buttons[0].click();
      submitted++;
    }
    return submitted;
  }
  function submitControl() {
    const candidates=all('input[name="next"],button[name="next"],input[name="finishattempt"],button[name="finishattempt"],.problem button.submit,.problem-block button.submit,.xblock-student_view-capa button.submit,button.submit.btn-brand,input[name="submitbutton"]').filter(el=>visible(el)&&!el.disabled);
    return candidates.length===1?candidates[0]:null;
  }
  function finalControl() {
    if (!/\/mod\/quiz\/summary\.php$/.test(location.pathname)) return null;
    return all('form input[type="submit"],form button[type="submit"]').find(el=>visible(el)&&/отправить всё|отправить все|submit all/i.test(el.value||text(el)));
  }
  function gate(document=globalThis.document,location=globalThis.location) {
    const path=String(location?.pathname||'').replace(/%(?:2B|3A)/gi,value=>value.toLowerCase()==='%2b'?'+':':');
    if (document.querySelector('input[type="password"]')) return 'Требуется вход или пароль теста';
    if (all('iframe',document).some(el=>visible(el)&& /recaptcha|hcaptcha|proctor|exammonitor/i.test(el.src))) return 'CAPTCHA или прокторинг: требуется участие пользователя';
    if (all('input[name*="quizpassword"],.quizaccess_proctoring,.safeexambrowser',document).some(visible)) return 'Защищённый тест: требуется участие пользователя';
    const examHost=location.hostname==='exam1.urfu.ru';
    const moodleQuiz=/\/mod\/quiz\/(?:view|attempt|summary)\.php$/.test(path);
    if(moodleQuiz||examHost||isPracticumLesson(location)||/(?:^|\.)openedu\.ru$/i.test(location.hostname||'')||document.querySelector(genericQuestions)){
      const verification=/прокторинг|proctor(?:ed|ing)?|exammonitor|проверк[аи] (?:личности|документ)|verify (?:your )?identity|identity verification|предъявите (?:паспорт|документ)|(?:показ|покажите|обзор) (?:комнат|помещен)|room (?:scan|check)|(?:включите|разрешите|проверьте) (?:доступ к )?(?:веб[- ]?)?камер|(?:enable|allow|check) (?:your |the )?(?:webcam|camera)/i;
      const notices=all('[role="dialog"],[role="alert"],.modal,.alert,.proctored-exam,.proctored-exam-instructions,.exam-instructions,.quizaccess_proctoring,.identity-verification,.room-scan',document);
      if(notices.some(el=>visible(el)&&verification.test(text(el)))||
        all('input[type="file"][name*="identity"],[data-testid*="proctor"],[data-testid*="identity-verification"],[data-testid*="room-scan"],video[autoplay][muted]',document).some(el=>visible(el)&&
          (el.tagName!=='VIDEO'||!!el.srcObject?.getVideoTracks?.().length))){
        return 'Пауза перед проверкой: прокторинг, подтверждение личности, камера или показ комнаты. Пройдите проверку вручную.';
      }
      const controls=all('main button,main a[href],main input[type="submit"],#region-main button,#region-main input[type="submit"]',document);
      const examEntry=controls.some(el=>visible(el)&&/^(?:начать|приступить к|запустить) (?:итогов[^ ]* )?экзамен|^(?:start|begin|launch) (?:the )?(?:final )?exam/i.test(el.value||text(el)));
      const examHostEntry=examHost&&moodleQuiz&&/\/(?:view|attempt)\.php$/.test(path);
      const heading=text(document.querySelector('main h1,#region-main h1,main h2,#region-main h2'))+' '+document.title;
      const currentAssessment=examHostEntry
        && !/экзамен|итогов\p{L}* (?:контрол|аттестац)|\b(?:exam|final assessment)\b/iu.test(heading)
        && /^Текущий контроль$/iu.test(text(document.querySelector('nav ol.breadcrumb > li.breadcrumb-item:nth-last-child(2)')));
      const standardQuiz=examHostEntry
        && (currentAssessment||/^Тестовое задание\s*№\s*\d+(?=\s|\(|\||$)/iu.test(document.title||''))
        && !!document.querySelector(path.endsWith('/attempt.php')
          ? '#page-mod-quiz-attempt #responseform'
          : '#page-mod-quiz-view .quizstartbuttondiv,#page-mod-quiz-view .quizattemptsummary');
      if(examEntry||(examHostEntry&&!standardQuiz&&!/рубежн|промежуточн|самоконтрол|practice|unproctored|без прокторинга/i.test(heading))){
        if(moodleQuiz&&path.endsWith('/attempt.php')){
          return 'Попытка уже открыта. Условия проверки не удалось определить. Выполните эту попытку вручную.';
        }
        if(moodleQuiz&&path.endsWith('/view.php')){
          return 'Пауза перед входом в экзамен: условия проверки не удалось определить. Откройте и выполните попытку вручную.';
        }
        return 'Пауза перед входом в экзамен: условия проверки не удалось определить. Откройте попытку вручную.';
      }
    }
    return null;
  }
  function assessmentComplete() {
    if(/\/mod\/quiz\/review\.php$/.test(location.pathname))return true;
    if(/\/mod\/quiz\/view\.php$/.test(location.pathname))return all('.quizattemptsummary tbody tr').some(row=>{
      if(!row.querySelector('a[href*="review.php"]'))return false;
      const status=text(row.querySelector('.state')||row);
      return /finished|заверш[её]н|закончен/i.test(status)&&!/не\s+заверш|not\s+finished|in progress|в процессе/i.test(status);
    });
    if(/\/mod\/assign\//.test(location.pathname))return all('.submissionstatussubmitted,.submissionstatusgraded').some(visible);
    const problems=all(questionContainers).filter(visible).filter(el=>!el.parentElement?.closest(questionContainers));
    return problems.length>0 && problems.every(problem=>{
      if(all('.notification-submit .success,.notification-submit .notification-success,.submission-status .correct,.status.correct,.problem-status.correct,[data-correctness="correct"]',problem).some(visible))return true;
      const progress=problem.querySelector('.problem-progress');
      if(!visible(progress))return false;
      const score=text(progress).match(/^(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)(?=\s|$)/);
      if(!score)return false;
      const earned=Number(score[1].replace(',','.'));
      const possible=Number(score[2].replace(',','.'));
      return possible>0 && earned===possible;
    });
  }
  function entryControl() {
    if(/\/mod\/quiz\/view\.php$/.test(location.pathname)){
      const controls=all('.quizstartbuttondiv input[type="submit"],.quizstartbuttondiv button[type="submit"],.quizstartbuttondiv a.btn,form[action*="/mod/quiz/startattempt.php"] button[type="submit"],form[action*="/mod/quiz/startattempt.php"] input[type="submit"]').filter(visible);
      return controls.length===1?controls[0]:null;
    }
    if(/\/mod\/assign\/view\.php$/.test(location.pathname)){
      const controls=all('a[href*="action=editsubmission"],form button[type="submit"],form input[type="submit"]').filter(el=>visible(el)&&/добавить ответ|редактировать ответ|add submission|edit submission/i.test(el.value||text(el)));
      return controls.length===1?controls[0]:null;
    }
    return null;
  }
  globalThis.CoursePilotAdapter={scan,scanScorm,apply,hash,visible,text,nextControl,submitControl,finalControl,gate,all,assessmentComplete,entryControl,syncShareAnswers,submitAnswered,practicumSubmit,practicumNext};
})();
