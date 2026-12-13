import { spawn } from 'node:child_process';
import readline from 'node:readline';

const PROTOCOL_VERSION = '2025-11-25';
const COMPATIBLE_VERSIONS = new Set([PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05']);
const MAX_HTTP_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_RESULT_CHARS = 12000;
const MAX_TOOLS = 20;

export function parseCommandLine(spec) {
  const input = String(spec || '').trim();
  if (!input) throw Error('Укажите команду или URL MCP-сервера.');
  if (/[\u0000-\u001f\u007f]/.test(input)) throw Error('Некорректные символы в команде MCP.');
  const tokens = [];
  let current = '';
  let quote = null;
  let escaping = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (escaping || quote) throw Error('Незакрытая кавычка или экранирование в команде MCP.');
  if (current) tokens.push(current);
  if (!tokens.length) throw Error('Укажите команду или URL MCP-сервера.');
  return { executable: tokens[0], args: tokens.slice(1) };
}

export function isHttpUrl(spec) {
  return /^https?:\/\//i.test(String(spec || '').trim());
}

async function readHttpRpcBody(response, id) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    let length = 0;
    const chunks = [];
    for await (const chunk of response.body || []) {
      length += chunk.byteLength;
      if (length > MAX_HTTP_BYTES) throw Error('Ответ MCP слишком большой.');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const decoder = new TextDecoder();
  let pending = '', length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > MAX_HTTP_BYTES) throw Error('Ответ MCP слишком большой.');
    pending += decoder.decode(chunk, { stream: true });
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(pending))) {
      const event = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (data) {
        const reply = JSON.parse(data);
        if (reply.id === id) return reply;
      }
    }
  }
  throw Error('MCP завершил поток без результата.');
}

function formatToolResult(result) {
  if (result == null) return '';
  let text = '';
  if (Array.isArray(result.content)) {
    text = result.content
      .map(item => item?.type === 'text' ? item.text : JSON.stringify(item))
      .filter(Boolean)
      .join('\n');
  } else if (typeof result === 'string') {
    text = result;
  } else {
    text = JSON.stringify(result);
  }
  if (!text && result.structuredContent !== undefined) {
    text = JSON.stringify(result.structuredContent);
  }
  if (result.isError) text = 'Tool error: ' + text;
  if (text.length > MAX_TOOL_RESULT_CHARS) {
    return text.slice(0, MAX_TOOL_RESULT_CHARS) + '\n...[truncated]';
  }
  return text;
}

function filterTools(tools, allowedTools) {
  const valid = (tools || []).filter(t => t && typeof t.name === 'string' && t.name.trim());
  const allowSet = allowedTools?.length
    ? new Set(allowedTools.map(name => name.trim().toLowerCase()).filter(Boolean))
    : null;
  const filtered = allowSet
    ? valid.filter(t => allowSet.has(t.name.toLowerCase()))
    : valid;
  return filtered.slice(0, MAX_TOOLS);
}

export function toOpenAiTools(mcpTools) {
  return mcpTools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: String(tool.description || '').slice(0, 500),
      parameters: (tool.inputSchema && typeof tool.inputSchema === 'object')
        ? tool.inputSchema
        : { type: 'object', properties: {} },
    },
  }));
}

async function openHttpMcpClient(endpoint, { signal, fetcher = fetch }) {
  const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
  let sequence = 0;

  async function send(method, params, { notification = false, requestSignal = signal } = {}) {
    const id = notification ? undefined : ++sequence;
    const payload = { jsonrpc: '2.0', method, params, ...(notification ? {} : { id }) };
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers: { ...headers },
      body: JSON.stringify(payload),
      signal: requestSignal,
      redirect: 'error',
    });
    if (!response.ok) throw Error('MCP-инструменты: HTTP ' + response.status + '.');
    if (notification) {
      await response.body?.cancel();
      return;
    }
    if (method === 'initialize') {
      const session = response.headers.get('mcp-session-id');
      if (session) headers['Mcp-Session-Id'] = session;
    }
    const reply = await readHttpRpcBody(response, id);
    if (reply.id !== id || reply.jsonrpc !== '2.0') throw Error('Некорректный ответ MCP-инструментов.');
    if (reply.error) throw Error('MCP-инструменты: ' + String(reply.error.message || 'ошибка протокола').slice(0, 400));
    return reply.result;
  }

  const hello = await send('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'Course Pilot', version: '1.4.0' },
  });
  if (hello?.protocolVersion && COMPATIBLE_VERSIONS.has(hello.protocolVersion)) {
    headers['MCP-Protocol-Version'] = hello.protocolVersion;
  }
  await send('notifications/initialized', {}, { notification: true });

  return {
    send,
    async close() {
      if (headers['Mcp-Session-Id']) {
        try {
          const closed = await fetcher(endpoint, {
            method: 'DELETE',
            headers: { ...headers },
            signal: AbortSignal.timeout(1500),
            redirect: 'error',
          });
          await closed.body?.cancel();
        } catch {}
      }
    },
  };
}

async function openStdioMcpClient(spec, { signal, spawner = spawn }) {
  const { executable, args } = parseCommandLine(spec);
  const child = spawner(executable, args, {
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let closed = false;
  let stderr = '';
  const pending = new Map();
  let sequence = 0;

  const killChild = () => {
    if (closed) return;
    closed = true;
    try { child.stdin.end(); } catch {}
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
    } else {
      child.kill();
    }
  };

  const failAll = err => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };

  const onAbort = () => {
    killChild();
    failAll(signal.reason || Error('Запрос к MCP-инструментам отменён.'));
  };
  if (signal) {
    if (signal.aborted) {
      killChild();
      throw signal.reason || Error('Запрос к MCP-инструментам отменён.');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  child.stderr?.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-8000);
  });
  child.stdin?.on('error', () => {});
  child.once('error', err => {
    closed = true;
    const wrapped = err.code === 'ENOENT'
      ? Error('MCP-сервер не найден: ' + executable)
      : Error('Не удалось запустить MCP-сервер: ' + err.message);
    failAll(wrapped);
  });
  child.once('close', code => {
    closed = true;
    failAll(Error('MCP-сервер завершился (код ' + code + ')' + (stderr ? ': ' + stderr.trim().slice(-300) : '')));
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg?.id === undefined || msg.id === null) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) {
      entry.reject(Error('MCP-инструменты: ' + String(msg.error.message || 'ошибка').slice(0, 400)));
    } else {
      entry.resolve(msg.result);
    }
  });

  function send(method, params, { notification = false, timeoutMs = 45000 } = {}) {
    if (closed) return Promise.reject(Error('MCP-сервер уже остановлен.'));
    const id = notification ? undefined : ++sequence;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params, ...(notification ? {} : { id }) }) + '\n';
    if (notification) {
      child.stdin.write(payload);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('Таймаут вызова MCP-инструмента (' + method + ').'));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      child.stdin.write(payload);
    });
  }

  try {
    await send('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'Course Pilot', version: '1.4.0' },
    }, { timeoutMs: 20000 });
    await send('notifications/initialized', {}, { notification: true });
  } catch (err) {
    signal?.removeEventListener('abort', onAbort);
    rl.close();
    killChild();
    throw err;
  }

  return {
    send,
    async close() {
      signal?.removeEventListener('abort', onAbort);
      rl.close();
      killChild();
    },
  };
}

export async function openMcpTools(spec, { allowedTools, signal, fetcher = fetch, spawner = spawn } = {}) {
  const client = isHttpUrl(spec)
    ? await openHttpMcpClient(spec.trim(), { signal, fetcher })
    : await openStdioMcpClient(spec, { signal, spawner });

  try {
    const discovered = [];
    let cursor;
    for (let page = 0; page < 5; page++) {
      const result = await client.send('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(result?.tools)) break;
      discovered.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    const tools = filterTools(discovered, allowedTools);
    if (!tools.length) {
      throw Error(allowedTools?.length
        ? 'На MCP-сервере не найдены указанные инструменты: ' + allowedTools.join(', ')
        : 'MCP-сервер не вернул ни одного инструмента.');
    }
    const allowedSet = new Set(tools.map(t => t.name));

    return {
      tools,
      openAiTools: toOpenAiTools(tools),
      async callTool(name, args = {}) {
        if (!allowedSet.has(name)) {
          return 'Tool error: unknown or disallowed tool ' + name;
        }
        try {
          const result = await client.send('tools/call', { name, arguments: args || {} });
          return formatToolResult(result);
        } catch (err) {
          if (signal?.aborted) throw err;
          return 'Tool error: ' + String(err.message || err).slice(0, 500);
        }
      },
      close: () => client.close(),
    };
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}
