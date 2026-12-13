import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {mcpReply} from './mcp.mjs';
import {isHttpUrl,openMcpTools,parseCommandLine} from './mcp-tools.mjs';

const types = new Set(['mcp','codex', 'claude', 'antigravity', 'gemini-browser', 'openai-compatible']);
const uuidPattern = /^[a-f0-9-]{36}$/;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
function isLocalHost(hostname) {
  if (loopback.has(hostname) || hostname.endsWith('.local')) return true;
  const ipv4 = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ipv4) return false;
  const [a, b, c, d] = ipv4.slice(1).map(Number);
  if ([a, b, c, d].some(n => n > 255)) return false;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}
const maxOutput = 2 * 1024 * 1024;
const mimeTypes = new Map([['.txt','text/plain'],['.md','text/markdown'],['.csv','text/csv'],['.json','application/json']]);

export function providerProfile(input) {
  const {type} = input || {};
  if (!types.has(type)) throw Error('Выберите тип подключения.');
  const name = input.name?.trim();
  if (!name || name.length > 80) throw Error('Введите название длиной до 80 символов.');
  const model = input.model?.trim() || (type==='mcp'?name:'');
  if (model.length > 160 || /^-|[\u0000-\u001f]/.test(model)) throw Error('Некорректное имя модели.');
  const profile = {id:crypto.randomUUID(),name,type,model};
  if (type === 'gemini-browser') {
    const account = Number(input.account ?? 0);
    if (![0,1,2].includes(account)) throw Error('Выберите аккаунт Gemini 1, 2 или 3.');
    profile.account = account;
    if (input.configFile) {
      if (typeof input.configFile !== 'string' || !path.isAbsolute(input.configFile) || path.basename(input.configFile) !== 'config.json') {
        throw Error('Укажите полный путь к config.json Argon Bridge.');
      }
      profile.configFile = input.configFile;
    }
  }
  if (type === 'openai-compatible'||type==='mcp') {
    if (!model) throw Error('Укажите идентификатор модели.');
    const endpoint = new URL(input.endpoint?.trim() || '');
    if (!(endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && isLocalHost(endpoint.hostname)) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw Error('Укажите HTTPS-адрес API или локальный HTTP-адрес без ключа в URL.');
    }
    if (type==='mcp'&&endpoint.pathname==='/')endpoint.pathname='/mcp';
    if (type==='openai-compatible'&&!/\/chat\/completions\/?$/.test(endpoint.pathname)) endpoint.pathname = endpoint.pathname.replace(/\/$/,'')+'/chat/completions';
    profile.endpoint = endpoint.href;
    const apiKey = input.apiKey?.trim() || '';
    if (apiKey.length > 4096 || /[\u0000-\u0020\u007f]/.test(apiKey)) throw Error('Некорректный ключ API.');
    if (apiKey) profile.apiKey = apiKey;
  }
  if (type === 'openai-compatible') {
    const mcpTools = typeof input.mcpTools === 'string' ? input.mcpTools.trim() : '';
    if (mcpTools) {
      if (mcpTools.length > 500 || /[\u0000-\u001f\u007f]/.test(mcpTools)) throw Error('Некорректная команда или адрес MCP-инструментов.');
      if (isHttpUrl(mcpTools)) {
        const u = new URL(mcpTools);
        if (!(u.protocol === 'https:' || u.protocol === 'http:' && isLocalHost(u.hostname)) || u.username || u.password || u.search || u.hash) {
          throw Error('Укажите HTTPS-адрес или локальный HTTP-адрес MCP-сервера без ключа в URL.');
        }
        profile.mcpTools = u.href;
      } else {
        parseCommandLine(mcpTools);
        profile.mcpTools = mcpTools;
      }
      const mcpToolNames = typeof input.mcpToolNames === 'string'
        ? input.mcpToolNames.split(',').map(s => s.trim()).filter(Boolean).join(', ')
        : '';
      if (mcpToolNames.length > 300 || /[\u0000-\u001f\u007f]/.test(mcpToolNames)) throw Error('Некорректный список инструментов MCP.');
      if (mcpToolNames) profile.mcpToolNames = mcpToolNames;
    }
  }
  if (type === 'antigravity' && input.webSearch === true) {
    profile.webSearch = true;
  }
  const fallbackProviderId = typeof input.fallbackProviderId === 'string' ? input.fallbackProviderId.trim() : '';
  if (fallbackProviderId) {
    if (!uuidPattern.test(fallbackProviderId)) throw Error('Некорректная резервная модель.');
    profile.fallbackProviderId = fallbackProviderId;
  }
  return profile;
}

export function publicProvider({id,name,type,model,account,endpoint,apiKey,configFile,mcpTools,mcpToolNames,webSearch,fallbackProviderId}) {
  return {
    id,name,type,model,account,endpoint,
    hasApiKey:Boolean(apiKey),hasConfigFile:Boolean(configFile),
    ...(mcpTools?{mcpTools}:{}),
    ...(mcpToolNames?{mcpToolNames}:{}),
    ...(webSearch?{webSearch:true}:{}),
    ...(fallbackProviderId?{fallbackProviderId}:{}),
  };
}

function command(executable,args,{dir,signal,input}) {
  signal.throwIfAborted();
  return new Promise((resolve,reject) => {
    const child = spawn(executable,args,{cwd:dir,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
    let stdout='', stderr='', oversized=false;
    const abort = () => {
      if (process.platform === 'win32' && child.pid) {
        const kill = spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
        kill.on('error',()=>child.kill());
      } else child.kill();
    };
    signal.addEventListener('abort',abort,{once:true});
    child.stdout.setEncoding('utf8').on('data',chunk=>{
      if (oversized) return;
      stdout += chunk;
      if (stdout.length > maxOutput) {oversized=true;abort();}
    });
    child.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-20000);});
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
    child.once('error',error=>{
      signal.removeEventListener('abort',abort);
      reject(error.code==='ENOENT'?Error('CLI не найден. Установите '+executable+' и перезапустите мост.'):error);
    });
    child.once('close',code=>{
      signal.removeEventListener('abort',abort);
      if (oversized) reject(Error('Ответ модели превышает допустимый размер.'));
      else if (signal.aborted) reject(signal.reason);
      else resolve({code,stdout,stderr});
    });
  });
}

function parseResult(text) {
  if (typeof text !== 'string') return text;
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw err;
  }
}

async function writeTextFiles(result,job,dir,signal) {
  if (!Array.isArray(result?.files)) throw Error('Модель вернула ответ без списка файлов.');
  if (!result.files.length) return result;
  if (job.request.kind!=='artifact' || result.status!=='ready' || result.files.length>10) throw Error('Некорректный список файлов.');
  const artifactDir=path.join(dir,'artifacts');
  if ((await fs.lstat(artifactDir)).isSymbolicLink() || path.relative(await fs.realpath(dir),await fs.realpath(artifactDir))!=='artifacts') {
    throw Error('Папка файлов недоступна.');
  }
  const seen=new Set();
  const documents=result.files.map(file=>{
    const name=file?.name;
    const mime=typeof name==='string'&&mimeTypes.get(path.extname(name).toLowerCase());
    if (!mime || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,100}\.[a-z]{2,4}$/iu.test(name) ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i.test(name) || seen.has(name.toLowerCase()) ||
      typeof file.content!=='string' || !file.content.trim() || Buffer.byteLength(file.content)>256000) {
      throw Error('Модель должна вернуть уникальные текстовые файлы TXT, MD, CSV или JSON с корректными именами.');
    }
    seen.add(name.toLowerCase());
    return {name,mime,content:file.content};
  });
  const files=[];
  for (const {name,mime,content} of documents) {
    signal.throwIfAborted();
    const temporary=path.join(artifactDir,crypto.randomUUID()+'.tmp');
    try {
      await fs.writeFile(temporary,content,{flag:'wx'});
      await fs.rename(temporary,path.join(artifactDir,name));
    } finally {await fs.rm(temporary,{force:true});}
    files.push({path:'artifacts/'+name,mime});
  }
  return {...result,files};
}

async function readText(response) {
  let length=0;
  const chunks=[];
  for await (const chunk of response.body || []) {
    length+=chunk.byteLength;
    if (length>maxOutput) throw Error('Ответ модели превышает допустимый размер.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(response) {
  return JSON.parse(await readText(response));
}

async function argonReply({provider,prompt,job,signal,onRemoteTask,fetcher}) {
  const filename=provider.configFile || process.env.ARGON_BRIDGE_CONFIG || path.join(os.homedir(),'ArgonBridge','config.json');
  let config;
  try {config=JSON.parse(await fs.readFile(filename,'utf8'));}
  catch {throw Error('Укажите существующий config.json Argon Bridge в профиле.');}
  const port=Number(config.port ?? 8777);
  if (!Number.isInteger(port)||port<1||port>65535||typeof config.token!=='string'||!config.token) throw Error('В config.json Argon Bridge отсутствует порт или токен.');
  async function call(route,body) {
    let response;
    try {
      response=await fetcher('http://127.0.0.1:'+port+'/api'+route,{
        method:body?'POST':'GET',headers:{'X-Bridge-Token':config.token,'Content-Type':'application/json'},
        body:body?JSON.stringify(body):undefined,signal,redirect:'error'
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw Error('Argon Bridge недоступен. Запустите мост и откройте сессию Gemini.');
    }
    if (!response.ok) throw Error('Argon Bridge вернул HTTP '+response.status+'.');
    const data=await readJson(response);
    if (data.error) throw Error('Argon Bridge: '+String(data.error).slice(0,400));
    return data;
  }
  let taskId=job.remoteTaskId;
  if (!taskId) {
    const task=await call('/tasks',{
      kind:'ask',account:provider.account,prompt,source:'course-pilot',new_chat:true,
      tools:false,mode:'chat',timeout:300,send:true,...(provider.model?{model:provider.model}:{})
    });
    if (!/^[\w-]{1,100}$/.test(task.id||'')) throw Error('Argon Bridge не вернул идентификатор запроса.');
    taskId=task.id;
    await onRemoteTask(taskId);
  }
  while (true) {
    signal.throwIfAborted();
    const task=await call('/tasks/'+encodeURIComponent(taskId)+'?wait=20');
    if (task.status==='done') return task.result;
    if (task.status==='error') throw Error('Gemini в браузере: '+String(task.result||'запрос завершился ошибкой').slice(0,400));
    if (!['queued','claimed','running'].includes(task.status)) throw Error('Неизвестный статус Argon Bridge.');
    await new Promise(resolve=>setTimeout(resolve,300));
  }
}

async function openAiReply({provider,prompt,signal,fetcher,mcpToolsOpener}) {
  const headers = {'Content-Type':'application/json',...(provider.apiKey?{Authorization:'Bearer '+provider.apiKey}:{})};
  const messages = [{role:'user',content:prompt}];
  const trace = [];
  let mcpSession = null;
  try {
    if (provider.mcpTools) {
      const allowedTools = provider.mcpToolNames
        ? provider.mcpToolNames.split(',').map(s => s.trim()).filter(Boolean)
        : undefined;
      mcpSession = await mcpToolsOpener(provider.mcpTools, {allowedTools, signal, fetcher});
    }
    const maxRounds = mcpSession ? 6 : 1;
    for (let round = 0; round < maxRounds; round++) {
      signal.throwIfAborted();
      const body = {
        model: provider.model,
        messages,
        stream: false,
        temperature: 0.2,
        ...(mcpSession ? {tools: mcpSession.openAiTools, tool_choice: 'auto'} : {}),
      };
      const response = await fetcher(provider.endpoint, {
        method:'POST', headers, body: JSON.stringify(body), redirect:'error', signal
      });
      const bodyText = await readText(response).catch(()=>'');
      if (!response.ok) {
        const raw = [...trace, 'HTTP '+response.status+(bodyText?'\n'+bodyText:'')].join('\n\n');
        const err = Error('API вернул HTTP '+response.status+'.');
        err.rawResponse = raw;
        throw err;
      }
      const data = JSON.parse(bodyText);
      const message = data.choices?.[0]?.message;
      const toolCalls = mcpSession && Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      if (!toolCalls.length) {
        const content = message?.content;
        const raw = trace.length
          ? [...trace, '--- final ---', typeof content === 'string' ? content : bodyText].join('\n')
          : (typeof content === 'string' ? content : bodyText);
        return {reply: content, rawResponse: raw};
      }
      messages.push({role:'assistant', content: message.content ?? null, tool_calls: toolCalls});
      const calls = toolCalls.slice(0, 8);
      const results = await Promise.all(calls.map(async call => {
        const name = call.function?.name || '';
        let args = {};
        try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; } catch {}
        const output = await mcpSession.callTool(name, args);
        trace.push(`[tool ${name}] ${JSON.stringify(args).slice(0, 300)}\n-> ${String(output).slice(0, 400)}`);
        return {role:'tool', tool_call_id: call.id, name, content: String(output)};
      }));
      messages.push(...results);
    }
    // Exhausted tool rounds: request final JSON without tools.
    signal.throwIfAborted();
    messages.push({role:'user', content:'Return the final JSON object now without calling any more tools.'});
    const finalResp = await fetcher(provider.endpoint, {
      method:'POST', headers,
      body: JSON.stringify({model: provider.model, messages, stream: false, temperature: 0.2}),
      redirect:'error', signal
    });
    const finalText = await readText(finalResp).catch(()=>'');
    if (!finalResp.ok) {
      const err = Error('API вернул HTTP '+finalResp.status+'.');
      err.rawResponse = [...trace, 'HTTP '+finalResp.status+(finalText?'\n'+finalText:'')].join('\n');
      throw err;
    }
    const content = JSON.parse(finalText).choices?.[0]?.message?.content;
    return {
      reply: content,
      rawResponse: [...trace, '--- final ---', typeof content === 'string' ? content : finalText].join('\n'),
    };
  } finally {
    if (mcpSession) await mcpSession.close().catch(()=>{});
  }
}

export async function runProvider({provider,prompt,dir,job,schemaPath,signal,onRemoteTask,
  fetcher=fetch,execute=command,mcpToolsOpener=openMcpTools}) {
  const {type,model}=provider;
  let reply, rawResponse='';
  try {
    if (dir) await fs.writeFile(path.join(dir,'prompt.txt'),String(prompt??'')).catch(()=>{});
    if (type==='claude') {
      const schema=JSON.parse(await fs.readFile(schemaPath,'utf8'));
      if (job.request.kind==='artifact') schema.properties.files.items={
        type:'object',additionalProperties:false,required:['name','content'],
        properties:{name:{type:'string'},content:{type:'string'}}
      };
      const run=await execute(process.env.CLAUDE_EXE||'claude',[
        '-p','--safe-mode','--tools','','--strict-mcp-config','--no-session-persistence',
        '--output-format','json','--json-schema',JSON.stringify(schema),...(model?['--model',model]:[])
      ],{dir,signal,input:prompt});
      rawResponse=[run.stdout,run.stderr].filter(Boolean).join('\n--- stderr ---\n');
      if (run.code!==0) throw Error(run.stderr||run.stdout||'Claude Code завершился с ошибкой.');
      const result=JSON.parse(run.stdout);
      if (result.is_error) throw Error(result.result||'Ошибка Claude Code.');
      reply=result.structured_output??result.result;
    } else if (type==='antigravity') {
      const run=await execute(process.env.AGY_EXE||'agy',[
        '--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
        '--mode','plan','--sandbox',...(model?['--model',model]:[])
      ],{dir,signal,input:JSON.stringify({event:'user',message:{content:prompt}})+'\n'});
      rawResponse=[run.stdout,run.stderr].filter(Boolean).join('\n--- stderr ---\n');
      if (run.code!==0) throw Error(run.stderr||'Antigravity CLI завершился с ошибкой.');
      const result=run.stdout.split(/\r?\n/).flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}})
        .find(item=>item.event==='result')?.result;
      if (result?.status!=='SUCCESS') throw Error(result?.error||'Antigravity CLI не вернул ответ.');
      reply=result.response;
    } else if (type==='gemini-browser') {
      reply=await argonReply({provider,prompt,job,signal,onRemoteTask,fetcher});
      rawResponse=typeof reply==='string'?reply:JSON.stringify(reply,null,2);
    } else if(type==='mcp'){
      reply=await mcpReply({...provider,prompt,signal,fetcher});
      rawResponse=typeof reply==='string'?reply:JSON.stringify(reply,null,2);
    } else if (type==='openai-compatible') {
      const out=await openAiReply({provider,prompt,signal,fetcher,mcpToolsOpener});
      reply=out.reply;
      rawResponse=out.rawResponse;
    } else throw Error('Неизвестный тип подключения.');
    signal.throwIfAborted();
    if (reply===undefined) throw Error('Провайдер не вернул текст ответа.');
    const result=await writeTextFiles(parseResult(reply),job,dir,signal);
    await fs.writeFile(path.join(dir,'result.json'),JSON.stringify(result));
    return {code:0,text:'',rawResponse};
  } catch (error) {
    if (error?.rawResponse && !rawResponse) rawResponse = error.rawResponse;
    if (signal.aborted) throw signal.reason;
    return {code:1,text:String(error.message).slice(0,1000),rawResponse};
  } finally {
    if (dir && rawResponse) await fs.writeFile(path.join(dir,'raw-response.txt'),rawResponse).catch(()=>{});
  }
}
