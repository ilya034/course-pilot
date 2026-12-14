import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Navigation = require('../extension/navigation.js');
const source = await fs.readFile(new URL('../extension/content.js', import.meta.url), 'utf8');
const origin = 'https://elearn.urfu.ru';
const courseURL = `${origin}/course/view.php?id=6736`;
const currentURL = `${origin}/mod/quiz/view.php?id=17787`;
const copy = value => structuredClone(value);
const question = id => ({ id, text: `Вопрос ${id}`, fields: [{ id: `${id}-field`, type: 'text', options: [] }] });

async function harness(overrides = {}) {
  let clock = 10000, interval;
  const messages = [], clicks = [], assigned = [], applied = [];
  const state = {
    running: true, origin, pageURL: currentURL, jobId: null, fingerprint: null,
    applied: false, acted: null, courseURL, courseEntries: [], visited: [],
    activeModuleURL: currentURL, ...overrides.state,
  };
  const settings = { autoNext: true, autoSubmit: false, playVideo: true, makeFiles: true, ...overrides.settings };
  const page = { url: currentURL, title: 'Тест', context: '', questions: [] };
  const model = {
    completed: false, entry: null, next: null, submit: null, videos: [],
    snapshot: { page, unsupported: [], assignment: false, needsFiles: false },
    job: { status: 'running' }, ...overrides.model,
  };
  const hash = value => JSON.stringify(value);
  const signature = () => hash({ url: model.snapshot.page.url, questions: model.snapshot.page.questions, assignment: model.snapshot.assignment ? model.snapshot.page.context : null });
  if (overrides.signatureFromSnapshot) state.fingerprint = signature();
  const location = { href: currentURL, origin, pathname: '/mod/quiz/view.php', ...overrides.location, assign: url => assigned.push(url) };
  const A = {
    gate: () => model.gate, assessmentComplete: () => model.completed,
    entryControl: () => model.entry, nextControl: accept => model.next&&accept(model.next)?model.next:null,
    submitControl: () => model.submit, finalControl: () => null,
    practicumNext: () => model.practicumNext,
    practicumSubmit: () => model.practicumSubmit,
    scan: () => copy(model.snapshot), hash: async value => hash(value),
    apply: (snapshot, result) => applied.push({ snapshot, result }),
    submitAnswered: (snapshot, answers) => model.submitAnswered ? model.submitAnswered(snapshot, answers) : 0,
    syncShareAnswers: () => model.suggestions || [],
    all: selector => selector === 'video' ? model.videos : selector.startsWith('#unit-iframe') && model.iframe ? [model.iframe] : [],
    visible: () => true, text: el => el.textContent || '',
  };
  const N = {
    scopeOf: Navigation.scopeOf, inScope: Navigation.inScope,
    activityKey: Navigation.activityKey, completionStatus: Navigation.completionStatus,
    normalizeURL: Navigation.normalizeURL,
    practicumLessonURL: Navigation.practicumLessonURL,
    chooseNext: value => Navigation.chooseNext(value),
    collect: () => ({ courseURL: overrides.courseURL || courseURL, scope: Navigation.scopeOf(overrides.courseURL || courseURL), entries: overrides.collectedEntries || [], error: null }),
  };
  const runtime = {
    async sendMessage(message) {
      messages.push(copy(message));
      switch (message.type) {
        case 'STATUS': return { data: { state: copy(state), settings: copy(settings) } };
        case 'PATCH': Object.assign(state, copy(message.patch)); return { data: copy(state) };
        case 'CREATE': Object.assign(state, { jobId: 'new-job', fingerprint: message.fingerprint, filteredUnreadable: message.filteredUnreadable, applied: false }); return { data: { id: 'new-job' } };
        case 'JOB': return { data: { job: copy(model.job) } };
        case 'FILE': return { data: { name: 'answer.txt', mime: 'text/plain', base64: 'b2s=' } };
        case 'EDX_UNIT': return { data: copy(model.frame) };
        case 'SAVE_NOTE': return { data: { id: 'saved-note' } };
        default: throw Error(`Unexpected runtime message: ${message.type}`);
      }
    },
  };
  class ClockDate extends Date { static now() { return clock; } }
  const context = vm.createContext({
    CoursePilotAdapter: A, CoursePilotNavigation: N, location,
    chrome: { runtime }, document: { hidden: false, addEventListener() {}, querySelector: () => null },
    Date: ClockDate, URL, console, Uint8Array,
    setTimeout, clearTimeout, setInterval: fn => { interval = fn; return 1; },
    atob: value => Buffer.from(value, 'base64').toString('binary'),
  });
  vm.runInContext(source, context, { filename: 'content.js' });
  // Finish the first automatic tick, which is deliberately held by the 4s mount gate.
  await new Promise(resolve => setImmediate(resolve));
  const control = (name, onClick) => ({ tagName: 'BUTTON', click() { clicks.push(name); onClick?.(); } });
  return {
    state, settings, model, location, messages, clicks, assigned, applied, signature, control,
    async tick(advanceMs = 4000) { clock += advanceMs; await interval(); },
  };
}

test('a verification gate prevents any automatic course action',async()=>{
  const h=await harness({model:{completed:true,gate:'Пауза перед проверкой личности'}});
  h.model.next=h.control('next');
  await h.tick();
  assert.deepEqual(h.clicks,[]);
  assert.deepEqual(h.assigned,[]);
  assert.equal(h.state.running,false);
  assert.match(h.state.message,/Пауза перед проверкой/);
});

test('a universal quiz fills recognized answers and leaves navigation and submission to the user',async()=>{
  const origin='https://quiz.example', url=origin+'/tests/first';
  const snapshot={page:{url,title:'Quiz',context:'',questions:[question('q1')]},unsupported:[]};
  const job={status:'ready',result:{status:'ready',answers:[{id:'q1',fields:[{id:'q1-field',values:['one']}]}],files:[]}};
  const h=await harness({state:{origin,pageURL:url,generic:true},location:{origin,href:url,pathname:'/tests/first'},
    model:{snapshot,job},settings:{autoSubmit:true}});
  h.model.submit=h.control('submit');
  await h.tick();await h.tick();
  assert.equal(h.messages.filter(message=>message.type==='CREATE').length,1);
  assert.equal(h.applied.length,1);
  assert.deepEqual(h.clicks,[]);
  assert.deepEqual(h.assigned,[]);
  assert.match(h.state.message,/вручную/);
});

test('Practicum saves once, waits for confirmation and continues to the next SPA lesson',async()=>{
  const origin='https://practicum.yandex.ru';
  const url=origin+'/learn/demo/lessons/one/';
  const nextURL=url.replace('/one/','/two/');
  const snapshot={page:{url,title:'Урок',context:'',questions:[question('q1')]},unsupported:[]};
  const job={status:'ready',result:{status:'ready',answers:[{id:'q1',fields:[{id:'q1-field',values:['one']}]}],files:[]}};
  const h=await harness({state:{origin,pageURL:url,generic:true},location:{origin,href:url,pathname:'/learn/demo/lessons/one/'},
    model:{snapshot,job},settings:{autoSubmit:true}});
  h.model.practicumSubmit=h.control('save');
  await h.tick();await h.tick();await h.tick();
  assert.deepEqual(h.clicks,['save']);
  assert.equal(h.applied.length,1);
  h.model.practicumNext=h.control('next',()=>{
    h.location.href=nextURL+'#task';
    h.model.snapshot.page={...snapshot.page,url:h.location.href,questions:[question('q2')]};
    h.model.practicumNext=null;
  });
  h.settings.autoNext=false;
  await h.tick();
  assert.deepEqual(h.clicks,['save']);
  h.settings.autoNext=true;
  await h.tick();await h.tick();await h.tick();
  assert.deepEqual(h.clicks,['save','next']);
  assert.equal(h.state.pageURL,nextURL);
  assert.equal(h.messages.filter(message=>message.type==='CREATE').length,2);
});

test('Moodle uses the full outline when the activity sidebar and next button omit a lecture', async () => {
  const lecture = { url: `${origin}/mod/page/view.php?id=24`, title: 'Лекция' };
  const quiz = { url: `${origin}/mod/quiz/view.php?id=25`, title: 'Тест' };
  const h = await harness({
    state: { courseEntries: [{ url: currentURL }, lecture, quiz] },
    collectedEntries: [quiz],
    model: { completed: true, next: { tagName: 'A', id: 'next-activity-link', href: quiz.url, click: () => assert.fail('Skipped lecture') } },
  });
  await h.tick();
  assert.deepEqual(h.assigned, [lecture.url]);
});

test('Moodle does not enter a completed quiz opened directly', async () => {
  const next = origin + '/mod/scorm/view.php?id=24';
  const h = await harness({
    settings: {autoSubmit:true},
    state: {courseEntries:[{url:currentURL+'&forceview=1',completed:true},{url:next}]},
  });
  h.model.entry=h.control('start quiz');
  await h.tick();
  assert.deepEqual(h.clicks,[]);
  assert.deepEqual(h.assigned,[next]);
});

test('Moodle rejects a completed lecture from the native next link even when the outline has no next item', async () => {
  const lecture=origin+'/mod/scorm/view.php?id=24';
  const h=await harness({state:{courseEntries:[{url:currentURL},{url:lecture,completed:true}]},model:{completed:true}});
  h.model.next={tagName:'A',id:'next-activity-link',href:lecture+'&forceview=1',click:()=>assert.fail('Opened the completed lecture')};
  await h.tick();
  assert.deepEqual(h.assigned,[courseURL]);
});

test('OpenEdu saves the current frame lecture before opening the next unit', async () => {
  const root = 'https://apps.openedu.ru/learning/course/course-v1:test+ABC+2026';
  const home = root + '/home';
  const url = root + '/block-v1:test+ABC+2026+type@vertical+block@lecture';
  const frameURL = 'https://courses.openedu.ru/xblock/block-v1:test+ABC+2026+type@vertical+block@lecture?volatile=1';
  const lecture = { title: 'Лекция', text: 'Текст из встроенного блока', complete: true };
  const snapshot = { page: { url, questions: [] }, unsupported: [], assignment: false };
  for (const rememberLectures of [true, false]) {
    const h = await harness({
      courseURL: home,
      state: { origin: new URL(root).origin, pageURL: url, courseURL: home },
      location: { href: url, origin: new URL(root).origin, pathname: new URL(url).pathname },
      settings: { rememberLectures },
      model: { snapshot, iframe: { src: frameURL }, frame: { frameURL, snapshot, lecture } },
    });
    h.model.next = h.control('next', () => {
      assert.equal(h.messages.some(m => m.type === 'SAVE_NOTE'), rememberLectures);
    });
    await h.tick();
    assert.deepEqual(h.clicks, ['next']);
    assert.equal(h.messages.find(m => m.type === 'EDX_UNIT').includeLecture, rememberLectures);
    if (rememberLectures) {
      assert.deepEqual(h.messages.find(m => m.type === 'SAVE_NOTE').note, {
        ...lecture, url, source: frameURL.split('?')[0], kind: 'lecture',
      });
    }
  }
});

test('course page can advance after the shorter render delay', async () => {
  const h = await harness({ model: { completed: true } });
  h.model.next = h.control('next');
  await h.tick(1200);
  assert.deepEqual(h.clicks, ['next']);
});

test('unreadable choices do not block filling text or cause automatic submission',async()=>{
  const unreadable={id:'q2',text:'Choose a screenshot',fields:[{id:'image',type:'radio',options:[{text:'',value:'o0'}]}]};
  const snapshot={page:{url:currentURL,title:'Test',context:'',questions:[question('q1'),unreadable]},unsupported:[],assignment:false,needsFiles:false};
  const h=await harness({settings:{autoSubmit:true},model:{snapshot}});
  h.model.submit=h.control('submit');
  await h.tick();
  assert.equal(h.messages.find(message=>message.type==='CREATE').page.questions.length,1);
  h.model.job={status:'ready',result:{status:'ready',answers:[{id:'q1',fields:[{id:'q1-field',values:['Progress']}]}],files:[]}};
  await h.tick();
  assert.equal(h.applied[0].result.answers[0].fields[0].values[0],'Progress');
  assert.deepEqual(h.clicks,[]);
  assert.match(h.state.message,/Остальные поля заполните вручную/);
});

test('OpenEdu uses visible question fields on the main page even when it also embeds a frame', async () => {
  const home = 'https://apps.openedu.ru/learning/course/course-v1:test+ABC+2026/home';
  const pathname = '/learning/course/course-v1:test+ABC+2026/block-v1:test+ABC+2026+type@vertical+block@first';
  const lesson = 'https://apps.openedu.ru'+pathname;
  const snapshot = {page:{url:lesson,title:'Test',context:'',questions:[question('q1')]},unsupported:[],assignment:false,needsFiles:false};
  const h = await harness({courseURL:home,location:{href:lesson,origin:'https://apps.openedu.ru',pathname},state:{origin:'https://apps.openedu.ru',pageURL:lesson,courseURL:home},model:{iframe:{},snapshot}});
  await h.tick();
  assert.equal(h.messages.find(message=>message.type==='CREATE').page.questions[0].id,'q1');
  assert.equal(h.messages.some(message=>message.type==='EDX_UNIT'),false);
  h.model.job={status:'ready',result:{status:'ready',answers:[{id:'q1',fields:[{id:'q1-field',values:['test answer']}]}],files:[]}};
  await h.tick();
  assert.equal(h.applied[0].result.answers[0].fields[0].values[0],'test answer');
  assert.equal(h.state.applied,true);
});

test('OpenEdu stays on the lesson if the next course unit is unavailable', async () => {
  const home = 'https://apps.openedu.ru/learning/course/course-v1:test+ABC+2026/home';
  const lesson = home.replace('/home', '/unit/first');
  const h = await harness({ courseURL: home, location: { href: lesson, origin: 'https://apps.openedu.ru' }, state: { origin: 'https://apps.openedu.ru', pageURL: lesson, courseURL: home }, model: { completed: true } });
  await h.tick();
  assert.deepEqual(h.assigned, []);
  assert.match(h.state.message, /следующий пункт курса не найден/);
});

test('SyncShare suggestions are used first, with only missing questions sent to Codex', async () => {
  const answer = { id: 'q1', fields: [{ id: 'q1-field', values: ['o0'] }] };
  const makeSnapshot = questions => ({ page: { url: currentURL, title: 'Test', context: '', questions }, unsupported: [], assignment: false, needsFiles: false });
  const all = await harness({ model: { suggestions: [answer], snapshot: makeSnapshot([question('q1')]) } });
  await all.tick();
  assert.deepEqual(all.applied[0].result.answers, [answer]);
  assert.equal(all.messages.some(message => message.type === 'CREATE'), false);
  const partial = await harness({ model: { suggestions: [answer], snapshot: makeSnapshot([question('q1'), question('q2')]) } });
  await partial.tick();
  const request = partial.messages.find(message => message.type === 'CREATE');
  assert.deepEqual(request.page.questions.map(item => item.id), ['q2']);
  assert.deepEqual(request.suggestions, [answer]);
});

test('completed quiz advances to the ordered eligible module from saved course scope', async () => {
  const next = `${origin}/mod/assign/view.php?id=22`;
  const h = await harness({
    model: { completed: true },
    state: { courseEntries: [
      { url: `${origin}/mod/page/view.php?id=11`, completed: true },
      { url: currentURL },
      { url: `${origin}/mod/page/view.php?id=12`, available: false },
      { url: 'https://attacker.test/mod/page/view.php?id=13' },
      { url: next, title: 'Следующая работа' },
      { url: `${origin}/mod/quiz/view.php?id=23` },
    ] },
  });
  await h.tick();
  assert.deepEqual(h.assigned, [next]);
  assert.equal(h.state.activeModuleURL, next);
  assert.ok(h.state.visited.includes(currentURL));
  assert.equal(h.messages.filter(m => m.type === 'CREATE').length, 0);
});

test('autoNext disabled pauses completed quiz without moving or clicking', async () => {
  const h = await harness({ model: { completed: true }, settings: { autoNext: false }, state: { courseEntries: [{ url: `${origin}/mod/assign/view.php?id=22` }] } });
  h.model.next = h.control('next');
  await h.tick();
  assert.deepEqual(h.assigned, []); assert.deepEqual(h.clicks, []);
  assert.equal(h.state.running, false);
  assert.match(h.state.message, /Автопереход выключен/);
});

test('pending Codex rate-limit job never applies answers or advances', async () => {
  const h = await harness({
    state: { jobId: 'old-job' }, signatureFromSnapshot: true,
    model: {
      snapshot: { page: { url: currentURL, title: 'Тест', context: '', questions: [question('q1')] }, unsupported: [], assignment: false, needsFiles: false },
      job: { status: 'waiting_limit', providerName:'Codex', nextRun: 200000 },
    },
  });
  h.model.submit = h.control('submit'); h.model.next = h.control('next');
  await h.tick(); await h.tick();
  assert.deepEqual(h.applied, []); assert.deepEqual(h.clicks, []); assert.deepEqual(h.assigned, []);
  assert.equal(h.state.running, true); assert.equal(h.state.jobId, 'old-job');
  assert.match(h.state.message, /Лимит Codex/);
});

test('unfinished video is skipped without playback', async () => {
  const video = { ended: false, paused: true, play() { throw Error('Video must not play'); } };
  const h = await harness({ model: { videos: [video] } });
  h.model.next = h.control('next');
  await h.tick();
  assert.deepEqual(h.clicks, ['next']);
});

test('manual submission can trigger auto-next without restarting the runner', async () => {
  const next = `${origin}/mod/page/view.php?id=24`;
  const snapshot = { page: { url: currentURL, title: 'Test', context: '', questions: [question('q1')] }, unsupported: [], assignment: false, needsFiles: false };
  const h = await harness({ state: { jobId: 'existing', applied: true, courseEntries: [{ url: next }] }, model: { snapshot }, signatureFromSnapshot: true });
  await h.tick();
  assert.equal(h.state.running, true);
  assert.deepEqual(h.assigned, []);
  h.model.completed = true;
  await h.tick();
  assert.deepEqual(h.assigned, [next]);
});

test('automatic submission waits for grading without submitting twice', async () => {
  const snapshot = { page: { url: currentURL, title: 'Test', context: '', questions: [question('q1')] }, unsupported: [], assignment: false, needsFiles: false };
  const h = await harness({ settings: { autoSubmit: true }, state: { jobId: 'existing', applied: true }, model: { snapshot }, signatureFromSnapshot: true });
  h.model.submit = h.control('submit');
  h.model.next = h.control('next');
  await h.tick();
  await h.tick();
  assert.equal(h.state.running, true);
  assert.deepEqual(h.clicks, ['submit']);
  h.model.completed = true;
  await h.tick();
  assert.deepEqual(h.clicks, ['submit', 'next']);
});

test('quiz entry does not click when autoSubmit is disabled', async () => {
  const h = await harness();
  h.model.entry = h.control('start-attempt');
  await h.tick();
  assert.deepEqual(h.clicks, []); assert.deepEqual(h.assigned, []);
  assert.equal(h.state.running, false);
  assert.equal(h.messages.filter(m => m.type === 'CREATE').length, 0);
});

test('SPA next clears applied prior job and creates a fresh job for new questions', async () => {
  const firstSnapshot = { page: { url: currentURL, title: 'Тест', context: '', questions: [question('q1')] }, unsupported: [], assignment: false, needsFiles: false };
  const h = await harness({ state: { jobId: 'old-job', applied: true }, signatureFromSnapshot: true, model: { completed: true, snapshot: firstSnapshot } });
  h.model.next = h.control('spa-next', () => {
    h.model.completed = false;
    h.model.next = null;
    h.model.snapshot = { ...firstSnapshot, page: { ...firstSnapshot.page, questions: [question('q2')] } };
  });
  await h.tick();
  assert.deepEqual(h.clicks, ['spa-next']);
  assert.match(h.state.acted, /следующее задание/);
  await h.tick();
  assert.equal(h.state.jobId, 'new-job'); assert.equal(h.state.applied, false);
  assert.equal(h.state.acted, null); assert.equal(h.state.fingerprint, h.signature());
  const creates = h.messages.filter(m => m.type === 'CREATE');
  assert.equal(creates.length, 1); assert.equal(creates[0].page.questions[0].id, 'q2');
  assert.deepEqual(h.applied, []); assert.deepEqual(h.assigned, []);
  assert.equal(h.messages.filter(m => m.type === 'JOB').length, 0);
  assert.equal(h.state.running, true);
});

test('skipNeedsInput skips pages with empty needs_input result and advances', async () => {
  const next = `${origin}/mod/page/view.php?id=31`;
  const snapshot = { page: { url: currentURL, title: 'Тест', context: '', questions: [question('q1')] }, unsupported: [], assignment: false, needsFiles: false };
  const job = { status: 'needs_input', message: 'Недостаточно данных', result: { status: 'needs_input', message: 'Недостаточно данных', answers: [], files: [] } };
  const h = await harness({
    settings: { autoNext: true, skipNeedsInput: true },
    state: { jobId: 'job-1', courseEntries: [{ url: currentURL }, { url: next }] },
    signatureFromSnapshot: true,
    model: { snapshot, job },
  });
  await h.tick();
  assert.deepEqual(h.applied, []);
  assert.deepEqual(h.assigned, [next]);
  assert.equal(h.state.running, true);
});

test('skipNeedsInput fills partial answers on Moodle and skips without submitting', async () => {
  const next = `${origin}/mod/page/view.php?id=32`;
  const snapshot = { page: { url: currentURL, title: 'Тест', context: '', questions: [question('q1'), question('q2')] }, unsupported: [], assignment: false, needsFiles: false };
  const job = { status: 'needs_input', result: { status: 'needs_input', message: 'q2 не найден', answers: [{ id: 'q1', fields: [{ id: 'q1-field', values: ['A'] }] }], files: [] } };
  const h = await harness({
    settings: { autoNext: true, autoSubmit: true, skipNeedsInput: true },
    state: { jobId: 'job-2', courseEntries: [{ url: currentURL }, { url: next }] },
    signatureFromSnapshot: true,
    model: { snapshot, job },
  });
  h.model.submit = h.control('submit');
  await h.tick();
  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].result.answers[0].fields[0].values[0], 'A');
  assert.deepEqual(h.clicks, []);
  assert.deepEqual(h.assigned, [next]);
  assert.equal(h.state.running, true);
});

test('skipNeedsInput submits answered OpenEdu questions and advances instead of waiting for grading', async () => {
  const home = 'https://apps.openedu.ru/learning/course/course-v1:test+ABC+2026/home';
  const pathname = '/learning/course/course-v1:test+ABC+2026/block-v1:test+ABC+2026+type@vertical+block@u1';
  const lesson = 'https://apps.openedu.ru' + pathname;
  const snapshot = { page: { url: lesson, title: 'Тест', context: '', questions: [question('q1'), question('q2')] }, unsupported: [], assignment: false, needsFiles: false };
  const job = { status: 'needs_input', result: { status: 'needs_input', message: 'q2 не найден', answers: [{ id: 'q1', fields: [{ id: 'q1-field', values: ['A'] }] }], files: [] } };
  let submittedCount = 0;
  const h = await harness({
    courseURL: home,
    location: { href: lesson, origin: 'https://apps.openedu.ru', pathname },
    state: { origin: 'https://apps.openedu.ru', pageURL: lesson, courseURL: home, jobId: 'job-edx' },
    settings: { autoNext: true, autoSubmit: true, skipNeedsInput: true },
    signatureFromSnapshot: true,
    model: {
      snapshot,
      job,
      submitAnswered: (_snap, answers) => { submittedCount += answers.length; return answers.length; },
    },
  });
  h.model.next = h.control('next', () => {
    h.model.snapshot = { ...snapshot, page: { ...snapshot.page, questions: [question('q3')] } };
  });
  await h.tick();
  assert.equal(h.applied.length, 1);
  assert.equal(submittedCount, 1);
  assert.equal(h.state.edxSubmittedJob, 'job-edx');
  assert.equal(h.state.edxAwaitingGradeJob, undefined);
  assert.deepEqual(h.clicks, ['next']);
  assert.equal(h.state.running, true);
  // Next tick after in-place SPA advance creates a fresh job for q3.
  await h.tick();
  const creates = h.messages.filter(m => m.type === 'CREATE');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].page.questions[0].id, 'q3');
});

test('skipNeedsInput pauses when autoNext is disabled', async () => {
  const next = `${origin}/mod/page/view.php?id=33`;
  const snapshot = { page: { url: currentURL, title: 'Тест', context: '', questions: [question('q1')] }, unsupported: [], assignment: false, needsFiles: false };
  const job = { status: 'needs_input', message: 'Нужен ввод', result: { status: 'needs_input', message: 'Нужен ввод', answers: [], files: [] } };
  const h = await harness({
    settings: { autoNext: false, skipNeedsInput: true },
    state: { jobId: 'job-3', courseEntries: [{ url: currentURL }, { url: next }] },
    signatureFromSnapshot: true,
    model: { snapshot, job },
  });
  await h.tick();
  assert.deepEqual(h.assigned, []);
  assert.equal(h.state.running, false);
  assert.match(h.state.message, /Нужен ввод/);
});
