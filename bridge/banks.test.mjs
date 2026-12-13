import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createBridge } from './server.mjs';
import { courseKey, createBankStore, matchQuestions, parseDocx, parseJsonBank } from './banks.mjs';

const EXT = 'a'.repeat(32);

function makeSyntheticDocx(documentXml) {
  const name = Buffer.from('word/document.xml', 'utf8');
  const raw = Buffer.from(documentXml, 'utf8');
  const data = zlib.deflateRawSync(raw);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);

  const cd = Buffer.alloc(46 + name.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt32LE(0, 42);
  name.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(local.length + data.length, 16);

  return Buffer.concat([local, data, cd, eocd]);
}

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'course-pilot-banks-'));
}

test('parseDocx extracts table, paragraph-break entries and counts skipped images', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>Пространство деятельности человека</w:t><w:br/><w:t>гомосфера</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Вопрос</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Ответ</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Караулы бывают:</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>- гарнизонные</w:t></w:r></w:p><w:p><w:r><w:t>- внутренние</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Вопрос с картинкой</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><a:blip/></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      </w:body>
    </w:document>`;
  const res = parseDocx(makeSyntheticDocx(xml));
  assert.equal(res.skippedImagesCount, 1);
  assert.deepEqual(res.entries, [
    { question: 'Пространство деятельности человека', answers: ['гомосфера'] },
    { question: 'Караулы бывают:', answers: ['гарнизонные', 'внутренние'] },
  ]);
});

test('parseDocx extracts entries from example DOCX files when present', async t => {
  const fullTextPath = path.resolve('example/База БЖД.docx');
  const keysPath = path.resolve('example/бжд_keys_ответы_на_online_курс_прости_господи.docx');
  try { await fs.access(fullTextPath); await fs.access(keysPath); }
  catch { t.skip('Local example DOCX files not present'); return; }

  const fullText = parseDocx(await fs.readFile(fullTextPath));
  assert.ok(fullText.entries.length > 250);
  assert.equal(fullText.skippedImagesCount, 0);
  assert.ok(fullText.entries.some(e => e.question.includes('гомосфера') === false && e.answers.includes('гомосфера')));

  const keys = parseDocx(await fs.readFile(keysPath));
  assert.ok(keys.entries.length > 450);
  assert.equal(keys.skippedImagesCount, 19);
  const multi = keys.entries.find(e => e.question.includes('Караулы бывают'));
  assert.deepEqual(multi?.answers, ['гарнизонные', 'внутренние']);
});

test('parseJsonBank accepts array and object formats and normalizes bullets', () => {
  const res = parseJsonBank(JSON.stringify({
    entries: [
      { question: 'Вопрос 1', answers: ['- Вариант А', '• Вариант Б'] },
      { q: 'Вопрос 2', a: 'Ответ 2' },
    ],
  }));
  assert.equal(res.entries.length, 2);
  assert.deepEqual(res.entries[0].answers, ['Вариант А', 'Вариант Б']);
  assert.deepEqual(res.entries[1].answers, ['Ответ 2']);
});

test('matchQuestions resolves radio, checkbox, text, number and leaves uncertain ones unmatched', () => {
  const entries = [
    { question: 'Пространство, в котором осуществляется деятельность человека, называется…', answers: ['гомосфера'] },
    { question: 'Караулы бывают:', answers: ['гарнизонные', 'внутренние'] },
    { question: 'За одно отличие военнослужащий может быть поощрен ____ раз', answers: ['1'] },
    { question: 'Безопасность – это состояние деятельности, при котором с определенной ____ исключено появление опасностей', answers: ['вероятностью'] },
  ];
  const questions = [
    {
      id: 'q0',
      text: '1. Пространство, в котором осуществляется деятельность человека, называется:',
      fields: [{ id: 'q0_f0', type: 'radio', options: [{ value: 'o0', text: 'ноксосфера' }, { value: 'o1', text: 'а) Гомосфера' }] }],
    },
    {
      id: 'q1',
      text: 'Караулы бывают:',
      fields: [{ id: 'q1_f0', type: 'checkbox', options: [{ value: 'o0', text: 'гарнизонные' }, { value: 'o1', text: 'внешние' }, { value: 'o2', text: 'внутренние' }] }],
    },
    {
      id: 'q2',
      text: 'За одно отличие военнослужащий может быть поощрен ___ раз',
      fields: [{ id: 'q2_f0', type: 'number', options: [] }],
    },
    {
      id: 'q3',
      text: 'Безопасность — это состояние деятельности, при котором с определённой _____ исключено появление опасностей',
      fields: [{ id: 'q3_f0', type: 'text', options: [] }],
    },
    {
      id: 'q4',
      text: 'Неизвестный вопрос которого нет в базе?',
      fields: [{ id: 'q4_f0', type: 'radio', options: [{ value: 'o0', text: 'Да' }, { value: 'o1', text: 'Нет' }] }],
    },
  ];
  const { matched, unmatched } = matchQuestions(questions, entries);
  assert.equal(matched.length, 4);
  assert.deepEqual(matched[0], { id: 'q0', fields: [{ id: 'q0_f0', values: ['o1'] }] });
  assert.deepEqual(matched[1], { id: 'q1', fields: [{ id: 'q1_f0', values: ['o0', 'o2'] }] });
  assert.deepEqual(matched[2], { id: 'q2', fields: [{ id: 'q2_f0', values: ['1'] }] });
  assert.deepEqual(matched[3], { id: 'q3', fields: [{ id: 'q3_f0', values: ['вероятностью'] }] });
  assert.deepEqual(unmatched.map(q => q.id), ['q4']);
});

test('matchQuestions resolves multi-field OpenEdu problems with embedded options and Russian abbreviations', () => {
  const entries = [
    {
      question: 'Военная доктрина Российской Федерации – это…',
      answers: ['система официально принятых в государстве взглядов'],
    },
    {
      question: 'Устав внутренней службы Вооруженных Сил Российской Федерации определяет…',
      answers: ['права и обязанности военнослужащих ВС РФ и взаимоотношения между ними'],
    },
  ];
  const questions = [{
    id: 'q0',
    text: 'Тесты для самоконтроля 3 points possible Выберите правильный вариант ответа Военная доктрина Российской Федерации – это… система официально принятых в государстве взглядов другой вариант нет ответа Выберите правильный вариант ответа Устав внутренней службы Вооруженных Сил Российской Федерации определяет… иной ответ права и обязанности военнослужащих Вооруженных Сил Российской Федерации и взаимоотношения между ними нет ответа Выберите правильный вариант ответа Вопрос которого нет в базе вариант А вариант Б Отправить',
    fields: [
      { id: 'q0_f0', type: 'radio', options: [{ value: 'o0', text: 'система официально принятых в государстве взглядов' }, { value: 'o1', text: 'другой вариант' }] },
      { id: 'q0_f1', type: 'radio', options: [{ value: 'o0', text: 'иной ответ' }, { value: 'o1', text: 'права и обязанности военнослужащих Вооруженных Сил Российской Федерации и взаимоотношения между ними' }] },
      { id: 'q0_f2', type: 'radio', options: [{ value: 'o0', text: 'вариант А' }, { value: 'o1', text: 'вариант Б' }] },
    ],
  }];
  const { matched, unmatched } = matchQuestions(questions, entries);
  assert.deepEqual(matched, [{
    id: 'q0',
    fields: [
      { id: 'q0_f0', values: ['o0'] },
      { id: 'q0_f1', values: ['o1'] },
    ],
  }]);
  assert.equal(unmatched.length, 1);
  assert.deepEqual(unmatched[0].fields.map(f => f.id), ['q0_f2']);
});

test('matchQuestions resolves multiple consecutive text fields in one OpenEdu problem without duplicating the longest match', () => {
  const entries = [
    {
      question: 'Закон Йеркса-Додсона характеризует зависимость между...',
      answers: ['активацией нервной системы и работоспособностью человека'],
    },
    {
      question: 'Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека.',
      answers: ['Мотивационной'],
    },
    {
      question: 'Несоответствие психофизических возможностей человека требованиям данной работы является нарушением __________ части действий человека.',
      answers: ['Исполнительской'],
    },
    {
      question: 'Незнание норм и способов обеспечения безопасности является нарушением __________ части действий человека.',
      answers: ['Ориентировочной'],
    },
  ];
  const radioField = {
    id: 'q0_f0',
    type: 'radio',
    options: [
      { value: 'o0', text: 'силой тока, напряжением и сопротивлением участка электрической цепи' },
      { value: 'o1', text: 'активацией нервной системы и работоспособностью человека' },
    ],
  };

  // 1. OpenEdu multi-field problem with "нет ответа" boundaries and no per-field prompt.
  const withStatus = [{
    id: 'q0',
    text: 'Тесты для самоконтроля 4 points possible (graded) Выберите правильный вариант ответа Закон Йеркса-Додсона характеризует зависимость между... силой тока, напряжением и сопротивлением участка электрической цепи активацией нервной системы и работоспособностью человека нет ответа Дополните Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека нет ответа Дополните Несоответствие психофизических возможностей человека требованиям данной работы является нарушением __________ части действий человека нет ответа Дополните Незнание норм и способов обеспечения безопасности является нарушением __________ части действий человека нет ответа Отправить',
    fields: [
      radioField,
      { id: 'q0_f1', type: 'text', options: [] },
      { id: 'q0_f2', type: 'text', options: [] },
      { id: 'q0_f3', type: 'text', options: [] },
    ],
  }];
  const resStatus = matchQuestions(withStatus, entries);
  assert.equal(resStatus.unmatched.length, 0);
  assert.deepEqual(resStatus.matched, [{
    id: 'q0',
    fields: [
      { id: 'q0_f0', values: ['o1'] },
      { id: 'q0_f1', values: ['Мотивационной'] },
      { id: 'q0_f2', values: ['Исполнительской'] },
      { id: 'q0_f3', values: ['Ориентировочной'] },
    ],
  }]);

  // 2. Without status or directive delimiters: aligns non-overlapping clusters by order of appearance.
  const plain = [{
    id: 'q0',
    text: 'Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека. Несоответствие психофизических возможностей человека требованиям данной работы является нарушением __________ части действий человека. Незнание норм и способов обеспечения безопасности является нарушением __________ части действий человека.',
    fields: [
      { id: 'q0_f0', type: 'text', options: [] },
      { id: 'q0_f1', type: 'text', options: [] },
      { id: 'q0_f2', type: 'text', options: [] },
    ],
  }];
  const resPlain = matchQuestions(plain, entries);
  assert.equal(resPlain.unmatched.length, 0);
  assert.deepEqual(resPlain.matched, [{
    id: 'q0',
    fields: [
      { id: 'q0_f0', values: ['Мотивационной'] },
      { id: 'q0_f1', values: ['Исполнительской'] },
      { id: 'q0_f2', values: ['Ориентировочной'] },
    ],
  }]);

  // 3. When only one of several unsplit text fields exists in the bank, never duplicate it to all fields.
  const partialEntries = [entries[2]];
  const resPartial = matchQuestions(plain, partialEntries);
  assert.equal(resPartial.matched.length, 0);
  assert.deepEqual(resPartial.unmatched[0].fields.map(f => f.id), ['q0_f0', 'q0_f1', 'q0_f2']);

  // 4. Per-field prompt resolves each field directly regardless of question.text ordering.
  const withPrompts = [{
    id: 'q0',
    text: 'Общий заголовок теста',
    fields: [
      { id: 'q0_f0', type: 'text', prompt: 'Незнание норм и способов обеспечения безопасности является нарушением __________ части действий человека', options: [] },
      { id: 'q0_f1', type: 'text', prompt: 'Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека', options: [] },
    ],
  }];
  const resPrompts = matchQuestions(withPrompts, entries);
  assert.equal(resPrompts.unmatched.length, 0);
  assert.deepEqual(resPrompts.matched, [{
    id: 'q0',
    fields: [
      { id: 'q0_f0', values: ['Ориентировочной'] },
      { id: 'q0_f1', values: ['Мотивационной'] },
    ],
  }]);
});

test('matchQuestions rejects conflicting bank answers for identical situational prompts but allows case-only duplicates', () => {
  const entries = [
    { question: 'Какие виды ущерба принесло данное опасное явление?', answers: ['экономический ущерб', 'ущерб здоровью'] },
    { question: 'Какие виды ущерба принесло данное опасное явление?', answers: ['экономический ущерб', 'экологический ущерб', 'социальный ущерб', 'ущерб здоровью'] },
    { question: 'Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека', answers: ['мотивационной'] },
    { question: 'Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека.', answers: ['Мотивационной'] },
  ];
  const questions = [{
    id: 'q0',
    text: 'Ситуация в Пекине',
    fields: [
      {
        id: 'q0_f0',
        type: 'checkbox',
        prompt: '6. Какие виды ущерба принесло данное опасное явление:',
        options: [
          { value: 'o0', text: 'экономический ущерб' },
          { value: 'o1', text: 'экологический ущерб' },
          { value: 'o2', text: 'социальный ущерб' },
          { value: 'o3', text: 'ущерб здоровью' },
          { value: 'o4', text: 'психические заболевания' },
        ],
      },
      {
        id: 'q0_f1',
        type: 'text',
        prompt: 'Недооценка опасности, склонность к риску связана с нарушением __________ части действий человека',
        options: [],
      },
    ],
  }];
  const { matched, unmatched } = matchQuestions(questions, entries);
  assert.deepEqual(matched, [{ id: 'q0', fields: [{ id: 'q0_f1', values: ['мотивационной'] }] }]);
  assert.equal(unmatched.length, 1);
  assert.deepEqual(unmatched[0].fields.map(f => f.id), ['q0_f0']);
});

test('matchQuestions keeps optionless field segments before next field prompt and skips parameterized calculation bank entries', () => {
  const entries = [
    {
      question: 'Рассчитайте удельную пожарную нагрузку \\((g_у, \\ МДж/м^2)\\) материалов и горючих веществ и определите по Таблице 1 пожарную категорию помещения. Удельная пожарная нагрузка \\((g_у, \\ МДж/м^2)\\) =',
      answers: ['40.21'],
    },
    {
      question: 'Выберите пожарную категорию помещения:',
      answers: ['B4'],
    },
    {
      question: 'В помещении площадью S=75 м2, размещены материалы G1=180 кг. Найдите массу:',
      answers: ['180'],
    },
  ];

  // 1. Text field followed by radio field with prompt: never copy radio answer into text field,
  // and reject static bank number when problem has unmatched numeric parameters (S=75, G1=180, ...).
  const fireLoad = [{
    id: 'q0',
    text: 'Задача: В помещении площадью S=75 м2, размещены горючие материалы в количестве G1=180 кг и G2=10 кг Теплота сгорания горючих материалов Qp1=23.8 МДж/кг и Qp2=43.7 МДж/кг Рассчитайте удельную пожарную нагрузку (gу, МДж/м2) материалов и горючих веществ и определите по Таблице 1 пожарную категорию помещения. Удельная пожарная нагрузка (gу, МДж/м2) = нет ответа Выберите пожарную категорию помещения: B1 B2 B3 B4 нет ответа Отправить',
    fields: [
      { id: 'q0_f0', type: 'text', prompt: 'Удельная пожарная нагрузка (gу, МДж/м2) =', options: [] },
      {
        id: 'q0_f1',
        type: 'radio',
        prompt: 'Выберите пожарную категорию помещения:',
        options: [
          { value: 'o0', text: 'B1' },
          { value: 'o1', text: 'B2' },
          { value: 'o2', text: 'B3' },
          { value: 'o3', text: 'B4' },
        ],
      },
    ],
  }];
  const resWithPrompt = matchQuestions(fireLoad, entries);
  assert.deepEqual(resWithPrompt.matched, [{ id: 'q0', fields: [{ id: 'q0_f1', values: ['o3'] }] }]);
  assert.equal(resWithPrompt.unmatched.length, 1);
  assert.deepEqual(resWithPrompt.unmatched[0].fields.map(f => f.id), ['q0_f0']);

  // 2. Same layout without field.prompt: status delimiter ("нет ответа") still separates text and radio segments.
  const fireLoadNoPrompts = [{
    ...fireLoad[0],
    fields: fireLoad[0].fields.map(({ prompt: _prompt, ...rest }) => rest),
  }];
  const resNoPrompts = matchQuestions(fireLoadNoPrompts, entries);
  assert.deepEqual(resNoPrompts.matched, [{ id: 'q0', fields: [{ id: 'q0_f1', values: ['o3'] }] }]);
  assert.equal(resNoPrompts.unmatched.length, 1);
  assert.deepEqual(resNoPrompts.unmatched[0].fields.map(f => f.id), ['q0_f0']);

  // 3. When bank entry contains the exact same numeric parameters, it still matches.
  const sameParams = [{
    id: 'q1',
    text: 'В помещении площадью S=75 м2, размещены материалы G1=180 кг. Найдите массу:',
    fields: [{ id: 'q1_f0', type: 'text', options: [] }],
  }];
  const resSameParams = matchQuestions(sameParams, entries);
  assert.deepEqual(resSameParams.matched, [{ id: 'q1', fields: [{ id: 'q1_f0', values: ['180'] }] }]);
  assert.equal(resSameParams.unmatched.length, 0);
});

test('courseKey unifies OpenEdu hosts for the same course', () => {
  const a = courseKey('https://apps.openedu.ru/learning/course/course-v1:urfu+LIFE+spring_2026/block-v1:urfu+LIFE+spring_2026+type@vertical+block@123');
  const b = courseKey('https://courses.openedu.ru/courses/course-v1:urfu+LIFE+spring_2026/courseware/1/2/');
  assert.equal(a, 'edx:course-v1:urfu+LIFE+spring_2026');
  assert.equal(a, b);
});

test('bank store keeps course-to-bank mapping separate and only searches linked courses', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createBankStore({ dataDir: dir });
    const courseA = 'https://apps.openedu.ru/learning/course/course-v1:urfu+LIFE+1/home';
    const courseB = 'https://apps.openedu.ru/learning/course/course-v1:urfu+OTHER+1/home';
    const contentBase64 = Buffer.from(JSON.stringify([
      { question: 'Столица Франции?', answers: ['Париж'] },
    ])).toString('base64');

    const { bank } = await store.add({ name: 'БЖД', fileName: 'bjd.json', contentBase64, courseURL: courseA, courseTitle: 'БЖД' });
    assert.deepEqual(store.list({ courseURL: courseA }).courseBankIds, [bank.id]);
    assert.deepEqual(store.list({ courseURL: courseB }).courseBankIds, []);

    const q = [{ id: 'q0', text: 'Столица Франции?', fields: [{ id: 'q0_f0', type: 'text', options: [] }] }];
    const hitA = await store.matchPage({ courseURL: courseA, url: courseA, questions: q });
    assert.equal(hitA.matched.length, 1);
    const hitB = await store.matchPage({ courseURL: courseB, url: courseB, questions: q });
    assert.equal(hitB, null);

    await store.setCourseLink({ courseURL: courseB, bankId: bank.id, linked: true });
    assert.equal((await store.matchPage({ courseURL: courseB, url: courseB, questions: q })).matched.length, 1);

    await store.setCourseLink({ courseURL: courseA, bankId: bank.id, linked: false });
    assert.equal(await store.matchPage({ courseURL: courseA, url: courseA, questions: q }), null);

    await store.remove(bank.id);
    assert.equal(store.list({ courseURL: courseB }).banks.length, 0);
    assert.equal(store.list({ courseURL: courseB }).courseBankIds.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('bridge answers from bank without LLM on full match and merges partial match with LLM', async () => {
  const dir = await makeTempDir();
  let llmCalls = [];
  const bridge = await createBridge({
    dataDir: dir,
    extensionId: EXT,
    pollMs: 50,
    runner: async ({ dir: jobDir, job }) => {
      llmCalls.push(job.request.page.questions.map(q => q.id));
      const answers = job.request.page.questions.map(q => ({
        id: q.id,
        fields: [{ id: q.fields[0].id, values: ['ответ-от-модели'] }],
      }));
      await fs.writeFile(path.join(jobDir, 'result.json'), JSON.stringify({
        status: 'ready', message: 'Готово моделью', answers, files: [],
      }));
      return { code: 0, text: '' };
    },
  });
  const port = await bridge.listen(0);
  const api = async (route, method = 'GET', body) => {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { Authorization: `Bearer ${bridge.config.token}`, Origin: `chrome-extension://${EXT}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };

  try {
    const courseURL = 'https://apps.openedu.ru/learning/course/course-v1:urfu+BJD+2026/home';
    const lessonURL = 'https://apps.openedu.ru/learning/course/course-v1:urfu+BJD+2026/block-v1:urfu+BJD+2026+type@vertical+block@1';
    const contentBase64 = Buffer.from(JSON.stringify([
      { question: 'Пространство деятельности человека', answers: ['гомосфера'] },
    ])).toString('base64');

    const added = await api('/banks', 'POST', { name: 'БЖД тест', fileName: 'bjd.json', contentBase64, courseURL });
    assert.equal(added.status, 200);

    // 1. Full hit: no provider needed, 0 LLM calls.
    const full = await api('/jobs', 'POST', {
      idempotencyKey: 'bank-full-1',
      kind: 'answers',
      page: {
        url: lessonURL,
        courseURL,
        title: 'Тест 1',
        context: '',
        questions: [{
          id: 'q0',
          text: 'Пространство деятельности человека',
          fields: [{ id: 'q0_f0', type: 'radio', options: [{ value: 'o0', text: 'ноксосфера' }, { value: 'o1', text: 'гомосфера' }] }],
        }],
      },
    });
    assert.equal(full.status, 200);
    assert.equal(full.body.status, 'ready');
    assert.equal(full.body.providerName, 'База ответов');
    assert.deepEqual(full.body.result.answers, [{ id: 'q0', fields: [{ id: 'q0_f0', values: ['o1'] }] }]);
    assert.equal(llmCalls.length, 0);

    // 2. Partial hit: add provider, send 2 questions (1 in bank, 1 not in bank).
    const provider = (await api('/providers', 'POST', { type: 'codex', name: 'Codex' })).body;
    const partial = await api('/jobs', 'POST', {
      idempotencyKey: 'bank-partial-1',
      kind: 'answers',
      providerId: provider.id,
      page: {
        url: lessonURL,
        courseURL,
        title: 'Тест 2',
        context: '',
        questions: [
          {
            id: 'q0',
            text: 'Пространство деятельности человека',
            fields: [{ id: 'q0_f0', type: 'radio', options: [{ value: 'o0', text: 'ноксосфера' }, { value: 'o1', text: 'гомосфера' }] }],
          },
          {
            id: 'q1',
            text: 'Новый вопрос вне базы',
            fields: [{ id: 'q1_f0', type: 'text', options: [] }],
          },
        ],
      },
    });
    assert.equal(partial.status, 200);

    let finalJob;
    for (let i = 0; i < 40; i++) {
      finalJob = (await api(`/jobs/${partial.body.id}`)).body;
      if (finalJob.status === 'ready') break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(finalJob.status, 'ready');
    // LLM only received q1, not q0!
    assert.deepEqual(llmCalls, [['q1']]);
    assert.deepEqual(finalJob.result.answers, [
      { id: 'q0', fields: [{ id: 'q0_f0', values: ['o1'] }] },
      { id: 'q1', fields: [{ id: 'q1_f0', values: ['ответ-от-модели'] }] },
    ]);

    // 3. No provider selected: partial match skips unmatched questions and returns needs_input.
    const noLlmPartial = await api('/jobs', 'POST', {
      idempotencyKey: 'bank-no-llm-partial',
      kind: 'answers',
      page: {
        url: lessonURL,
        courseURL,
        title: 'Тест 3',
        context: '',
        questions: [
          {
            id: 'q0',
            text: 'Пространство деятельности человека',
            fields: [{ id: 'q0_f0', type: 'radio', options: [{ value: 'o0', text: 'ноксосфера' }, { value: 'o1', text: 'гомосфера' }] }],
          },
          {
            id: 'q1',
            text: 'Новый вопрос вне базы',
            fields: [{ id: 'q1_f0', type: 'text', options: [] }],
          },
        ],
      },
    });
    assert.equal(noLlmPartial.status, 200);
    assert.equal(noLlmPartial.body.status, 'needs_input');
    assert.equal(noLlmPartial.body.providerName, 'База ответов');
    assert.deepEqual(noLlmPartial.body.result.answers, [{ id: 'q0', fields: [{ id: 'q0_f0', values: ['o1'] }] }]);

    // 4. No provider selected: 0 matches returns needs_input with empty answers instead of failing.
    const noLlmMiss = await api('/jobs', 'POST', {
      idempotencyKey: 'bank-no-llm-miss',
      kind: 'answers',
      page: {
        url: lessonURL,
        courseURL,
        title: 'Тест 4',
        context: '',
        questions: [
          {
            id: 'q1',
            text: 'Совсем неизвестный вопрос',
            fields: [{ id: 'q1_f0', type: 'text', options: [] }],
          },
        ],
      },
    });
    assert.equal(noLlmMiss.status, 200);
    assert.equal(noLlmMiss.body.status, 'needs_input');
    assert.deepEqual(noLlmMiss.body.result.answers, []);
  } finally {
    await bridge.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
