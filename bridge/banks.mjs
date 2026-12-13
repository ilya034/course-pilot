import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { courseScope } from './learning.mjs';

const ID = /^[a-f0-9-]{36}$/;
const MAX_DOCX_BYTES = 25 * 1024 * 1024;
const MAX_XML_BYTES = 20 * 1024 * 1024;
const MAX_BANKS = 100;
const MAX_ENTRIES = 20000;

async function atomicJson(filename, value) {
  const temp = filename + '.' + crypto.randomUUID() + '.tmp';
  await fs.mkdir(path.dirname(filename), { recursive: true });
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2));
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temp, filename); break; }
      catch (e) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 6) throw e;
        await new Promise(resolve => setTimeout(resolve, 25 * 2 ** attempt));
      }
    }
  } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
}

export function courseKey(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const scope = courseScope(url);
    if (scope.type === 'edx') return `edx:${scope.id}`;
    return `moodle:${scope.url}`;
  } catch {}
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    if (u.hostname === 'practicum.yandex.ru') {
      const m = u.pathname.match(/^\/learn\/([^/]+)(?:\/|$)/);
      if (m) return `practicum:${m[1]}`;
    }
    return `site:${u.origin}${u.pathname.replace(/\/$/, '')}`;
  } catch { return null; }
}

function decodeXmlEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

export function readZipEntry(buffer, targetName) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > MAX_DOCX_BYTES) {
    throw Error('Некорректный размер файла DOCX.');
  }
  // Find End of Central Directory record (0x06054b50).
  const minOffset = Math.max(0, buffer.length - 65557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw Error('Файл не является корректным архивом DOCX.');
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buffer.length) throw Error('Повреждённый каталог DOCX.');
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  while (pos + 46 <= end) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (name !== targetName) continue;
    if (uncompSize > MAX_XML_BYTES || compSize > MAX_DOCX_BYTES) throw Error('Содержимое DOCX превышает допустимый размер.');
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw Error('Повреждённый заголовок файла в DOCX.');
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buffer.length) throw Error('Повреждённые данные в DOCX.');
    const compressed = buffer.subarray(dataStart, dataStart + compSize);
    if (method === 0) return compressed;
    if (method === 8) return zlib.inflateRawSync(compressed, { maxOutputLength: MAX_XML_BYTES });
    throw Error('Неподдерживаемый метод сжатия в DOCX.');
  }
  throw Error(`В файле DOCX не найден ${targetName}.`);
}

function paragraphLines(pXml) {
  // Split paragraph content by <w:br/> or <w:cr/>, extracting <w:t> text and <w:tab/>.
  const segments = pXml.split(/<w:(?:br|cr)\b[^>]*\/?>/i);
  const lines = [];
  for (const seg of segments) {
    let text = '';
    const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/?>/gi;
    let match;
    while ((match = tokenRe.exec(seg)) !== null) {
      text += match[1] !== undefined ? decodeXmlEntities(match[1]) : ' ';
    }
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (cleaned) lines.push(cleaned);
  }
  return lines;
}

function stripBullet(value) {
  return value.replace(/^[-–—•*·]\s+/, '').replace(/\s+/g, ' ').trim();
}

function extractTopLevelBlocks(bodyXml) {
  // Walk top-level <w:p> and <w:tbl> elements inside <w:body>.
  const blocks = [];
  const tagRe = /<(\/?)w:(p|tbl)(?=[\s/>])[^>]*>/gi;
  let depthTbl = 0;
  let currentType = null;
  let startIndex = -1;
  let match;
  while ((match = tagRe.exec(bodyXml)) !== null) {
    const closing = match[1] === '/';
    const name = match[2].toLowerCase();
    const selfClosing = !closing && match[0].endsWith('/>');
    if (name === 'tbl') {
      if (!closing && !selfClosing) {
        if (depthTbl === 0 && currentType === null) { currentType = 'tbl'; startIndex = match.index; }
        depthTbl++;
      } else if (closing) {
        depthTbl = Math.max(0, depthTbl - 1);
        if (depthTbl === 0 && currentType === 'tbl') {
          blocks.push({ type: 'tbl', xml: bodyXml.slice(startIndex, match.index + match[0].length) });
          currentType = null;
          startIndex = -1;
        }
      }
    } else if (name === 'p' && depthTbl === 0) {
      if (!closing && !selfClosing && currentType === null) {
        currentType = 'p';
        startIndex = match.index;
      } else if (closing && currentType === 'p') {
        blocks.push({ type: 'p', xml: bodyXml.slice(startIndex, match.index + match[0].length) });
        currentType = null;
        startIndex = -1;
      }
    }
  }
  return blocks;
}

function parseTableRows(tblXml) {
  const rows = [];
  const trRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gi;
  let trMatch;
  while ((trMatch = trRe.exec(tblXml)) !== null) {
    const rowXml = trMatch[1];
    const hasImage = /<a:blip\b|<v:imagedata\b/i.test(rowXml);
    const cells = [];
    const tcRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gi;
    let tcMatch;
    while ((tcMatch = tcRe.exec(rowXml)) !== null) {
      const cellXml = tcMatch[1];
      const cellHasImage = /<a:blip\b|<v:imagedata\b/i.test(cellXml);
      const lines = [];
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi;
      let pMatch;
      while ((pMatch = pRe.exec(cellXml)) !== null) {
        lines.push(...paragraphLines(pMatch[1]));
      }
      cells.push({ lines, hasImage: cellHasImage });
    }
    rows.push({ cells, hasImage });
  }
  return rows;
}

const TABLE_HEADER_RE = /^(?:вопрос|ответ|порядок|действия|методический подход|название|раздел\s*\d+)$/iu;

export function parseDocx(buffer) {
  const xml = readZipEntry(buffer, 'word/document.xml').toString('utf8');
  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
  if (!bodyMatch) throw Error('Не найдено содержимое документа DOCX.');
  const blocks = extractTopLevelBlocks(bodyMatch[1]);
  const entries = [];
  let skippedImagesCount = 0;

  for (const block of blocks) {
    if (block.type === 'tbl') {
      const rows = parseTableRows(block.xml);
      for (const row of rows) {
        if (row.cells.length < 2) continue;
        const qText = row.cells[0].lines.join(' ').replace(/\s+/g, ' ').trim();
        const rawAnswers = row.cells[1].lines.map(stripBullet).filter(Boolean);
        if (!qText || TABLE_HEADER_RE.test(qText)) continue;
        if (row.cells[0].hasImage || (row.cells[1].hasImage && !rawAnswers.length)) {
          skippedImagesCount++;
          continue;
        }
        if (!rawAnswers.length) continue;
        if (rawAnswers.length === 1 && TABLE_HEADER_RE.test(rawAnswers[0])) continue;
        entries.push({ question: qText, answers: [...new Set(rawAnswers)] });
      }
    } else if (block.type === 'p') {
      const lines = paragraphLines(block.xml);
      if (lines.length < 2) continue;
      const question = lines[0];
      const answers = [...new Set(lines.slice(1).map(stripBullet).filter(Boolean))];
      if (question && answers.length) entries.push({ question, answers });
    }
  }
  return { entries: sanitizeEntries(entries), skippedImagesCount };
}

export function parseJsonBank(text) {
  const raw = JSON.parse(text);
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : null;
  if (!list) throw Error('JSON-база должна быть массивом или объектом с полем entries.');
  const entries = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const question = String(item.question ?? item.q ?? '').replace(/\s+/g, ' ').trim();
    const rawAnswers = Array.isArray(item.answers) ? item.answers
      : Array.isArray(item.a) ? item.a
      : typeof item.answer === 'string' ? [item.answer]
      : typeof item.a === 'string' ? [item.a]
      : [];
    const answers = [...new Set(rawAnswers.map(v => stripBullet(String(v ?? ''))).filter(Boolean))];
    if (question && answers.length) entries.push({ question, answers });
  }
  return { entries: sanitizeEntries(entries), skippedImagesCount: 0 };
}

function sanitizeEntries(entries) {
  if (entries.length > MAX_ENTRIES) throw Error(`Слишком много записей в базе (максимум ${MAX_ENTRIES}).`);
  return entries.map(entry => ({
    question: entry.question.slice(0, 14000),
    answers: entry.answers.slice(0, 50).map(a => a.slice(0, 5000)),
  }));
}

export function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff\u00ad]/g, '')
    .toLocaleLowerCase('ru')
    .replaceAll('ё', 'е')
    .replace(/[«»„“”"']/g, '')
    .replace(/[–—−]/g, '-')
    .replace(/…/g, '...')
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalizeAbbreviations(value) {
  return value
    .replace(/(?<![\p{L}\p{N}])российск\p{L}*\s+федерац\p{L}*(?![\p{L}\p{N}])/gu, 'рф')
    .replace(/(?<![\p{L}\p{N}])вооруженн\p{L}*\s+сил\p{L}*\s+рф(?![\p{L}\p{N}])/gu, 'вс рф')
    .replace(/(?<![\p{L}\p{N}])федеральн\p{L}*\s+закон\p{L}*(?![\p{L}\p{N}])/gu, 'фз')
    .replace(/(?<![\p{L}\p{N}])чрезвычайн\p{L}*\s+ситуац\p{L}*(?![\p{L}\p{N}])/gu, 'чс')
    .replace(/(?<![\p{L}\p{N}])гражданск\p{L}*\s+оборон\p{L}*(?![\p{L}\p{N}])/gu, 'го')
    .replace(/(?<![\p{L}\p{N}])безопасност\p{L}*\s+жизнедеятельност\p{L}*(?![\p{L}\p{N}])/gu, 'бжд')
    .replace(/(?<![\p{L}\p{N}])нормативн\p{L}*\s+правов\p{L}*\s+акт\p{L}*(?![\p{L}\p{N}])/gu, 'нпа');
}

function normalizeQuestion(value) {
  return canonicalizeAbbreviations(normalizeText(value))
    .replace(/^(?:вопрос\s*№?\s*\d+\s*[:.)-]?\s*|\d+\s*[.)]\s+)/u, '')
    .replace(/_+/g, ' ')
    .replace(/[.…:?!,;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeOption(value) {
  return canonicalizeAbbreviations(normalizeText(value))
    .replace(/^(?:[a-zа-я0-9]{1,2}[.)]\s+|[-•*·]\s+)/u, '')
    .replace(/[.;,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokensOf(value) {
  return new Set((value.match(/[\p{L}\p{N}]{2,}/gu) || []));
}

function diceSimilarity(aTokens, bTokens) {
  if (!aTokens.size || !bTokens.size) return 0;
  let common = 0;
  for (const token of aTokens) if (bTokens.has(token)) common++;
  return (2 * common) / (aTokens.size + bTokens.size);
}

function tokenRecall(targetTokens, containerTokens) {
  if (!targetTokens.size || !containerTokens.size) return 0;
  let common = 0;
  for (const token of targetTokens) if (containerTokens.has(token)) common++;
  return common / targetTokens.size;
}

function matchOption(answerText, options) {
  const normAns = normalizeOption(answerText);
  if (!normAns) return null;
  const exact = options.filter(opt => normalizeOption(opt.text) === normAns);
  if (exact.length === 1) return exact[0].value;
  if (exact.length > 1) return null;

  const ansTokens = tokensOf(normAns);
  if (ansTokens.size < 2) return null;
  const scored = options.map(opt => ({
    value: opt.value,
    score: diceSimilarity(ansTokens, tokensOf(normalizeOption(opt.text))),
  })).sort((a, b) => b.score - a.score);
  if (!scored.length || scored[0].score < 0.86) return null;
  if (scored.length > 1 && scored[0].score - scored[1].score < 0.05) return null;
  return scored[0].value;
}

function resolveField(field, entryAnswers) {
  if (!entryAnswers.length) return null;
  if (field.type === 'radio' || field.type === 'select') {
    if (entryAnswers.length !== 1) return null;
    const val = matchOption(entryAnswers[0], field.options || []);
    return val !== null ? [val] : null;
  }
  if (field.type === 'checkbox') {
    const matched = [];
    const seen = new Set();
    for (const ans of entryAnswers) {
      const val = matchOption(ans, field.options || []);
      if (val === null || seen.has(val)) return null;
      seen.add(val);
      matched.push(val);
    }
    return matched.length ? matched : null;
  }
  if (field.type === 'text' || field.type === 'textarea') {
    if (entryAnswers.length !== 1) return null;
    const text = entryAnswers[0].trim();
    return text ? [text] : null;
  }
  if (field.type === 'number') {
    if (entryAnswers.length !== 1) return null;
    const cleaned = entryAnswers[0].trim().replace(',', '.');
    return /^-?\d+(?:\.\d+)?$/.test(cleaned) ? [cleaned] : null;
  }
  return null;
}

function splitOptionlessSlice(slice, count) {
  if (!slice || count <= 1) return null;
  const cleaned = slice.replace(/^(?:нет ответа|unanswered|верно|неверно|correct|incorrect)\s+/iu, '').trim();
  if (!cleaned) return null;

  const byStatus = cleaned
    .split(/(?:^|\s)(?:нет ответа|unanswered)(?=\s|$)/iu)
    .map(part => part.trim())
    .filter(Boolean);
  if (byStatus.length >= count && byStatus.slice(0, count).every(part => part.length >= 5)) {
    return byStatus.slice(0, count);
  }

  const byDirective = cleaned
    .split(/(?=(?:^|\s)(?:дополните|впишите|введите|укажите|заполните)(?=\s|$))/iu)
    .map(part => part.trim())
    .filter(Boolean);
  if (byDirective.length === count && byDirective.every(part => part.length >= 5)) {
    return byDirective;
  }

  return null;
}

function findOptionlessEnd(raw, segStart, nextField, nextSpanStart, runLen) {
  if (nextSpanStart === -1) return raw.length;
  const nextPrompt = typeof nextField?.prompt === 'string' ? normalizeText(nextField.prompt) : '';
  if (nextPrompt.length >= 5) {
    const maxPos = nextSpanStart - nextPrompt.length;
    if (maxPos >= segStart) {
      const idx = raw.lastIndexOf(nextPrompt, maxPos);
      if (idx >= segStart) return idx;
    }
  }

  const slice = raw.slice(segStart, nextSpanStart);
  const leadingMatch = slice.match(/^(?:(?:нет ответа|unanswered|верно|неверно|correct|incorrect)\s+)+/iu);
  const offset = leadingMatch ? leadingMatch[0].length : 0;
  const body = slice.slice(offset);
  const delimRe = /(?:^|\s)(?:нет ответа|unanswered)(?=\s|$)/giu;
  const matches = [];
  let match;
  while ((match = delimRe.exec(body)) !== null) {
    matches.push({ start: match.index, end: match.index + match[0].length });
  }
  if (matches.length >= runLen) {
    const splitEnd = offset + matches[runLen - 1].end;
    const after = slice.slice(splitEnd).trim();
    if (after.length >= 5) return segStart + splitEnd;
  }

  return nextSpanStart;
}

function splitOptionlessByPrompts(slice, runFields) {
  if (!slice || runFields.length <= 1) return null;
  const starts = [0];
  let cursor = 0;
  for (let j = 1; j < runFields.length; j++) {
    const prompt = typeof runFields[j]?.prompt === 'string' ? normalizeText(runFields[j].prompt) : '';
    if (prompt.length < 5) return null;
    const idx = slice.indexOf(prompt, cursor + 1);
    if (idx === -1) return null;
    starts.push(idx);
    cursor = idx + prompt.length;
  }
  const parts = starts.map((start, idx) =>
    slice.slice(start, idx + 1 < starts.length ? starts[idx + 1] : slice.length).trim()
  );
  return parts.every(part => part.length >= 5) ? parts : null;
}

function extractFieldSegments(question) {
  const fields = Array.isArray(question.fields) ? question.fields : [];
  const raw = normalizeText(question.text);
  if (!fields.length || !raw) return fields.map(() => ({ text: raw, shared: false }));

  if (fields.length === 1) {
    const opts = (fields[0].options || []).map(o => normalizeText(o.text)).filter(t => t.length >= 2);
    let earliest = -1;
    for (const opt of opts) {
      const idx = raw.indexOf(opt);
      if (idx >= 5 && (earliest === -1 || idx < earliest)) earliest = idx;
    }
    return [{ text: earliest >= 5 ? raw.slice(0, earliest).trim() : raw, shared: false }];
  }

  const spans = [];
  let cursor = 0;
  for (const field of fields) {
    const opts = (field.options || []).map(o => normalizeText(o.text)).filter(t => t.length >= 1);
    let firstStart = -1;
    let lastEnd = cursor;
    let searchPos = cursor;
    for (const opt of opts) {
      const idx = raw.indexOf(opt, searchPos);
      if (idx !== -1) {
        if (firstStart === -1) firstStart = idx;
        lastEnd = idx + opt.length;
        searchPos = lastEnd;
      }
    }
    spans.push({ firstStart, lastEnd });
    if (firstStart !== -1) cursor = lastEnd;
  }

  const segments = new Array(fields.length);
  let segStart = 0;
  for (let i = 0; i < fields.length; i++) {
    const span = spans[i];
    if (span.firstStart !== -1) {
      segments[i] = { text: raw.slice(segStart, span.firstStart).trim(), shared: false };
      segStart = span.lastEnd;
    } else {
      let runEnd = i + 1;
      while (runEnd < fields.length && spans[runEnd].firstStart === -1) runEnd++;
      const runLen = runEnd - i;
      const segEnd = runEnd < fields.length
        ? findOptionlessEnd(raw, segStart, fields[runEnd], spans[runEnd].firstStart, runLen)
        : raw.length;
      const slice = raw.slice(segStart, segEnd).trim();
      if (runLen === 1) {
        segments[i] = { text: slice, shared: false };
      } else {
        const parts = splitOptionlessSlice(slice, runLen) || splitOptionlessByPrompts(slice, fields.slice(i, runEnd));
        if (parts) {
          for (let j = 0; j < runLen; j++) {
            segments[i + j] = { text: parts[j], shared: false };
          }
        } else {
          for (let j = 0; j < runLen; j++) {
            segments[i + j] = { text: slice, shared: true, runIndex: j, runLength: runLen };
          }
        }
      }
      segStart = segEnd;
      i = runEnd - 1;
    }
  }
  return segments;
}

function findContainedClusters(qNorm, indexed) {
  const hits = [];
  for (const item of indexed) {
    if (item.norm.length >= 10) {
      const idx = qNorm.indexOf(item.norm);
      if (idx !== -1) {
        hits.push({ item, start: idx, end: idx + item.norm.length, len: item.norm.length });
        continue;
      }
    }
    if (qNorm.length >= 15 && item.norm.includes(qNorm)) {
      hits.push({ item, start: 0, end: qNorm.length, len: item.norm.length });
    }
  }
  if (!hits.length) return [];
  hits.sort((a, b) => a.start - b.start || b.len - a.len || a.item.idx - b.item.idx);
  const clusters = [];
  for (const hit of hits) {
    const prev = clusters[clusters.length - 1];
    if (prev && hit.start < prev.end) {
      prev.end = Math.max(prev.end, hit.end);
      prev.hits.push(hit);
    } else {
      clusters.push({ start: hit.start, end: hit.end, hits: [hit] });
    }
  }
  return clusters.map(cluster => {
    cluster.hits.sort((a, b) => b.len - a.len || a.item.idx - b.item.idx);
    const maxLen = cluster.hits[0].len;
    return {
      start: cluster.start,
      end: cluster.end,
      maxLen,
      candidates: cluster.hits.filter(h => maxLen - h.len <= 3).map(h => h.item),
    };
  });
}

function findCandidatesForPrompt(promptText, indexed, byExact) {
  const qNorm = normalizeQuestion(promptText);
  if (!qNorm) return { candidates: [], strong: false };

  const exact = byExact.get(qNorm);
  if (exact?.length) return { candidates: exact, strong: true };

  const clusters = findContainedClusters(qNorm, indexed);
  if (clusters.length === 1) {
    return { candidates: clusters[0].candidates, strong: true };
  }
  if (clusters.length > 1) {
    const substantial = clusters.filter(c => c.maxLen >= 20);
    if (substantial.length === 1) {
      return { candidates: substantial[0].candidates, strong: true };
    }
    return { candidates: [], strong: false };
  }

  const qTokens = tokensOf(qNorm);
  if (qTokens.size < 3) return { candidates: [], strong: false };

  const scored = [];
  for (const item of indexed) {
    if (item.tokens.size < 3) continue;
    const dice = diceSimilarity(qTokens, item.tokens);
    const recall = item.tokens.size >= 4 ? tokenRecall(item.tokens, qTokens) : 0;
    if (dice >= 0.84 || recall >= 0.9) {
      scored.push({ item, score: Math.max(dice, recall * 0.95), dice, recall });
    }
  }
  if (!scored.length) return { candidates: [], strong: false };
  scored.sort((a, b) => b.score - a.score || b.dice - a.dice || a.item.idx - b.item.idx);
  const topScore = scored[0].score;
  return {
    candidates: scored.filter(x => topScore - x.score <= 0.03).map(x => x.item),
    strong: false,
  };
}

function resolvedKey(field, values) {
  if (field.type === 'text' || field.type === 'textarea') {
    return JSON.stringify(values.map(v => normalizeOption(v)));
  }
  return JSON.stringify([...values].sort());
}

function extractNumericParams(value) {
  const norm = normalizeText(value);
  const params = new Set();
  const re = /(?<![\p{L}\p{N}])([\p{L}][\p{L}\p{N}_]{0,5})\s*=\s*(-?\d+(?:[.,]\d+)?)/gu;
  let match;
  while ((match = re.exec(norm)) !== null) {
    params.add(`${match[1]}=${match[2].replace(',', '.')}`);
  }
  return params;
}

function hasUnmatchedNumericParams(sourceText, candidateText) {
  const sourceParams = extractNumericParams(sourceText);
  if (!sourceParams.size) return false;
  const candidateParams = extractNumericParams(candidateText);
  for (const param of sourceParams) {
    if (!candidateParams.has(param)) return true;
  }
  return false;
}

function resolveCandidates(field, candidates, contextText = '') {
  const resolved = [];
  for (const candidate of candidates) {
    if (contextText && hasUnmatchedNumericParams(contextText, candidate.entry.question)) continue;
    const values = resolveField(field, candidate.entry.answers);
    if (values !== null) {
      resolved.push({ key: resolvedKey(field, values), values });
    }
  }
  if (!resolved.length) return null;
  const uniqueKeys = new Set(resolved.map(r => r.key));
  if (uniqueKeys.size === 1) return resolved[0].values;
  return null;
}

export function matchQuestions(questions, entries) {
  if (!Array.isArray(questions) || !questions.length || !Array.isArray(entries) || !entries.length) {
    return { matched: [], unmatched: questions || [] };
  }
  const indexed = entries.map((entry, idx) => {
    const norm = normalizeQuestion(entry.question);
    return { entry, idx, norm, tokens: tokensOf(norm) };
  }).filter(item => item.norm.length > 0);

  const byExact = new Map();
  for (const item of indexed) {
    if (!byExact.has(item.norm)) byExact.set(item.norm, []);
    byExact.get(item.norm).push(item);
  }

  const matched = [];
  const unmatched = [];

  for (const question of questions) {
    const fields = Array.isArray(question.fields) ? question.fields : [];
    if (!fields.length) {
      unmatched.push(question);
      continue;
    }
    const segments = extractFieldSegments(question);
    const matchedFields = [];
    const unmatchedFields = [];
    const sharedClusterCache = new Map();

    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const seg = segments[i] || { text: question.text, shared: false };
      const paramContext = seg.text || '';
      let values = null;

      if (typeof field.prompt === 'string' && field.prompt.trim()) {
        const { candidates } = findCandidatesForPrompt(field.prompt, indexed, byExact);
        values = resolveCandidates(field, candidates, paramContext);
      }

      if (values === null) {
        if (seg.shared) {
          let clusters = sharedClusterCache.get(seg.text);
          if (!clusters) {
            const qNorm = normalizeQuestion(seg.text);
            const allClusters = qNorm ? findContainedClusters(qNorm, indexed) : [];
            const substantial = allClusters.filter(c => c.maxLen >= 20);
            clusters = allClusters.length === seg.runLength ? allClusters
              : substantial.length === seg.runLength ? substantial
              : [];
            sharedClusterCache.set(seg.text, clusters);
          }
          if (clusters.length === seg.runLength) {
            values = resolveCandidates(field, clusters[seg.runIndex].candidates, paramContext);
          }
        } else {
          const { candidates } = findCandidatesForPrompt(seg.text || question.text, indexed, byExact);
          values = resolveCandidates(field, candidates, paramContext);
        }
      }

      if (values !== null) {
        matchedFields.push({ id: field.id, values });
      } else {
        unmatchedFields.push(field);
      }
    }

    if (matchedFields.length) {
      matched.push({ id: question.id, fields: matchedFields });
    }
    if (unmatchedFields.length) {
      unmatched.push({ ...question, fields: unmatchedFields });
    }
  }

  return { matched, unmatched };
}

export async function createBankStore({ dataDir }) {
  const dir = path.resolve(dataDir);
  const indexPath = path.join(dir, 'index.json');
  await fs.mkdir(dir, { recursive: true });

  let index = { banks: [], courses: {} };
  try {
    const parsed = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    if (Array.isArray(parsed?.banks) && parsed?.courses && typeof parsed.courses === 'object') {
      index = parsed;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const cache = new Map();
  let lock = Promise.resolve();
  const serialize = fn => { const next = lock.then(fn); lock = next.catch(() => {}); return next; };
  const saveIndex = () => atomicJson(indexPath, index);

  async function loadEntries(bankId) {
    if (cache.has(bankId)) return cache.get(bankId);
    const data = JSON.parse(await fs.readFile(path.join(dir, `${bankId}.json`), 'utf8'));
    cache.set(bankId, data);
    return data;
  }

  return {
    list({ courseURL } = {}) {
      const key = courseURL ? courseKey(courseURL) : null;
      const courseBankIds = key && index.courses[key] ? [...index.courses[key].bankIds] : [];
      const banks = index.banks.map(bank => ({
        ...bank,
        linkedCourses: Object.entries(index.courses)
          .filter(([, course]) => course.bankIds.includes(bank.id))
          .map(([cKey, course]) => ({ key: cKey, courseURL: course.courseURL, courseTitle: course.courseTitle || '' })),
      }));
      return { banks, courseKey: key, courseBankIds };
    },

    async add({ name, fileName, contentBase64, courseURL, courseTitle }) {
      const cleanName = String(name || '').trim() || String(fileName || '').replace(/\.(?:docx|json)$/i, '').trim();
      if (!cleanName || cleanName.length > 120) throw Error('Укажите название базы (до 120 символов).');
      const cleanFileName = path.basename(String(fileName || '')).trim();
      const ext = path.extname(cleanFileName).toLowerCase();
      if (!['.docx', '.json'].includes(ext)) throw Error('Поддерживаются только файлы .docx и .json.');
      if (typeof contentBase64 !== 'string' || !contentBase64.length) throw Error('Файл базы пустой.');
      const buffer = Buffer.from(contentBase64, 'base64');
      if (!buffer.length || buffer.length > MAX_DOCX_BYTES) throw Error('Размер файла базы превышает допустимый предел (25 МБ).');

      const parsed = ext === '.docx' ? parseDocx(buffer) : parseJsonBank(buffer.toString('utf8'));
      if (!parsed.entries.length) {
        throw Error(parsed.skippedImagesCount
          ? 'В файле найдены только вопросы с картинками; текстовых пар «вопрос — ответ» не найдено.'
          : 'Не удалось найти пары «вопрос — ответ» в файле.');
      }

      const key = courseURL ? courseKey(courseURL) : null;

      return serialize(async () => {
        if (index.banks.length >= MAX_BANKS) throw Error(`Достигнут предел числа баз (${MAX_BANKS}).`);
        const id = crypto.randomUUID();
        const meta = {
          id,
          name: cleanName,
          fileName: cleanFileName,
          createdAt: Date.now(),
          entriesCount: parsed.entries.length,
          skippedImagesCount: parsed.skippedImagesCount,
        };
        await atomicJson(path.join(dir, `${id}.json`), parsed.entries);
        cache.set(id, parsed.entries);
        index.banks.unshift(meta);
        if (key) {
          const course = index.courses[key] || { courseURL, courseTitle: String(courseTitle || '').slice(0, 200), bankIds: [] };
          if (courseTitle) course.courseTitle = String(courseTitle).slice(0, 200);
          course.bankIds = [id, ...course.bankIds.filter(existing => existing !== id)];
          index.courses[key] = course;
        }
        await saveIndex();
        return { bank: meta, courseKey: key };
      });
    },

    async setCourseLink({ courseURL, courseTitle, bankId, linked }) {
      if (!ID.test(bankId || '')) throw Error('Некорректный идентификатор базы.');
      const key = courseKey(courseURL);
      if (!key) throw Error('Откройте страницу курса, чтобы привязать или отвязать базу.');
      return serialize(async () => {
        if (!index.banks.some(b => b.id === bankId)) throw Error('База не найдена.');
        const course = index.courses[key] || { courseURL, courseTitle: String(courseTitle || '').slice(0, 200), bankIds: [] };
        if (courseTitle) course.courseTitle = String(courseTitle).slice(0, 200);
        if (linked) {
          course.bankIds = [bankId, ...course.bankIds.filter(id => id !== bankId)];
          index.courses[key] = course;
        } else {
          course.bankIds = course.bankIds.filter(id => id !== bankId);
          if (!course.bankIds.length) delete index.courses[key];
          else index.courses[key] = course;
        }
        await saveIndex();
        return { courseKey: key, courseBankIds: index.courses[key]?.bankIds || [] };
      });
    },

    async remove(bankId) {
      if (!ID.test(bankId || '')) throw Error('Некорректный идентификатор базы.');
      return serialize(async () => {
        if (!index.banks.some(b => b.id === bankId)) throw Error('База не найдена.');
        index.banks = index.banks.filter(b => b.id !== bankId);
        for (const [key, course] of Object.entries(index.courses)) {
          course.bankIds = course.bankIds.filter(id => id !== bankId);
          if (!course.bankIds.length) delete index.courses[key];
        }
        cache.delete(bankId);
        await fs.rm(path.join(dir, `${bankId}.json`), { force: true });
        await saveIndex();
        return { ok: true };
      });
    },

    async matchPage(page) {
      const key = courseKey(page?.courseURL) || courseKey(page?.url);
      if (!key) return null;
      const bankIds = index.courses[key]?.bankIds || [];
      if (!bankIds.length) return null;
      const allEntries = [];
      for (const bankId of bankIds) {
        try { allEntries.push(...await loadEntries(bankId)); } catch {}
      }
      if (!allEntries.length) return null;
      const result = matchQuestions(page.questions || [], allEntries);
      return { ...result, bankCount: bankIds.length, courseKey: key };
    },
  };
}
