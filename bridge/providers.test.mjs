import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createBridge} from './server.mjs';
import {providerProfile,publicProvider,runProvider} from './providers.mjs';
import {openMcpTools,parseCommandLine} from './mcp-tools.mjs';

const schemaPath=fileURLToPath(new URL('./schema.json',import.meta.url));
const response={status:'ready',message:'Готово',answers:[{id:'q1',fields:[{id:'f1',values:['A']}]}],files:[]};

async function workspace(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pilot-provider-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.mkdir(path.join(dir,'artifacts'));
  return dir;
}

test('model profiles start empty and HTTP jobs are bound to the selected provider',async t=>{
  const dataDir=await workspace(t);
  const extensionId='a'.repeat(32);
  let upstream;
  const bridge=await createBridge({dataDir,extensionId,pollMs:999999,
    providerRunner:args=>runProvider({...args,fetcher:async(url,request)=>{
      upstream={url,request};
      return Response.json({choices:[{message:{content:JSON.stringify(response)}}]});
    }})
  });
  const port=await bridge.listen(0);
  try{
    const api=async(route,body)=>{
      const request=await fetch('http://127.0.0.1:'+port+route,{
        method:body?'POST':'GET',headers:{Authorization:'Bearer '+bridge.config.token,'Content-Type':'application/json'},
        body:body?JSON.stringify(body):undefined
      });
      return {status:request.status,value:await request.json()};
    };
    assert.deepEqual((await api('/providers')).value.providers,[]);
    const input={idempotencyKey:'quiz-1',generic:true,kind:'answers',
      page:{url:'https://school.example/exercises/one?token=private#section',title:'Quiz',context:'',
        questions:[{id:'q1',text:'Question?',fields:[{id:'f1',type:'text',options:[]}]}]}};
    assert.equal((await api('/jobs',input)).status,400);
    const preset=(await api('/providers',{type:'codex',name:'Codex'})).value;
    const provider=(await api('/providers',{
      type:'openai-compatible',name:'My Model',model:'my-model',endpoint:'https://ai.example/v1',apiKey:'local-test-key'
    })).value;
    assert.equal(provider.apiKey,undefined);
    assert.equal((await api('/providers')).value.providers.length,2);
    const job=(await api('/jobs',{...input,providerId:provider.id})).value;
    assert.equal(job.providerId,provider.id);
    assert.notEqual(job.providerId,preset.id);
    let completed;
    for(let i=0;i<50;i++){
      completed=(await api('/jobs/'+job.id)).value;
      if(completed.status==='ready')break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(completed.status,'ready',completed.message);
    assert.deepEqual(completed.result.answers,response.answers);
    assert.equal(upstream.url,'https://ai.example/v1/chat/completions');
    assert.equal(upstream.request.headers.Authorization,'Bearer local-test-key');
    const message=JSON.parse(upstream.request.body).messages[0].content;
    assert.doesNotMatch(message,/token=private|local-test-key/);
    assert.doesNotMatch(JSON.stringify(bridge.jobs.get(job.id)),/local-test-key/);
    assert.equal((await api('/providers/'+preset.id+'/remove',{})).status,200);
  }finally{await bridge.close();}
  const reopened=await createBridge({dataDir,extensionId});
  const persisted=JSON.parse(await fs.readFile(path.join(dataDir,'providers.json'),'utf8'));
  assert.deepEqual(persisted.map(item=>item.name),['My Model']);
  await reopened.close();
});

test('Claude and Antigravity read the task from stdin and return model output',async t=>{
  const dir=await workspace(t);
  const common={dir,job:{request:{kind:'answers'}},schemaPath,signal:AbortSignal.timeout(3000),prompt:'Fixture question'};
  for(const type of ['claude','antigravity']){
    const provider=providerProfile({type,name:type,model:'fixture-model'});
    const result=await runProvider({...common,provider,execute:async(executable,args,{input})=>{
      assert.equal(args.includes('fixture-model'),true);
      assert.equal(args.includes(common.prompt),false);
      if(type==='claude'){
        assert.equal(input,common.prompt);
        assert.equal(args[args.indexOf('--tools')+1],'');
        return {code:0,stdout:JSON.stringify({structured_output:response})};
      }
      assert.equal(JSON.parse(input).message.content,common.prompt);
      assert.equal(args.includes('--sandbox'),true);
      return {code:0,stdout:JSON.stringify({event:'result',result:{status:'SUCCESS',response:JSON.stringify(response)}})};
    }});
    assert.equal(result.code,0,result.text);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir,'result.json'),'utf8')),response);
  }
});

test('Gemini in the browser sends text only to the loopback Argon Bridge and resumes by task ID',async t=>{
  const dir=await workspace(t);
  const configFile=path.join(dir,'config.json');
  await fs.writeFile(configFile,JSON.stringify({token:'test-bridge-token',port:9877}));
  const provider=providerProfile({type:'gemini-browser',name:'Gemini',account:2,configFile});
  assert.equal(publicProvider(provider).configFile,undefined);
  const calls=[];
  const job={request:{kind:'answers'}};
  const args={provider,dir,job,schemaPath,signal:AbortSignal.timeout(3000),prompt:'Fixture question',
    onRemoteTask:async id=>{job.remoteTaskId=id;},fetcher:async(url,request)=>{
      calls.push(url);
      assert.equal(request.headers['X-Bridge-Token'],'test-bridge-token');
      if(request.method==='POST'){
        const body=JSON.parse(request.body);
        assert.equal(body.account,2);
        assert.equal(body.tools,false);
        assert.equal(body.prompt,'Fixture question');
        return Response.json({id:'local-task'});
      }
      return Response.json({status:'done',result:JSON.stringify(response)});
    }};
  assert.equal((await runProvider(args)).code,0);
  assert.equal((await runProvider(args)).code,0);
  assert.deepEqual(calls,[
    'http://127.0.0.1:9877/api/tasks','http://127.0.0.1:9877/api/tasks/local-task?wait=20',
    'http://127.0.0.1:9877/api/tasks/local-task?wait=20'
  ]);
});

test('providers can return text deliverables but cannot choose paths outside artifacts',async t=>{
  const dir=await workspace(t);
  const provider=providerProfile({type:'openai-compatible',name:'Local',model:'test',endpoint:'http://127.0.0.1:11434/v1'});
  const job={request:{kind:'artifact'}};
  const run=name=>runProvider({provider,dir,job,schemaPath,signal:AbortSignal.timeout(3000),prompt:'Fixture',
    fetcher:async()=>Response.json({choices:[{message:{content:JSON.stringify({...response,files:[{name,content:'test result'}]})}}]})});
  assert.equal((await run('../out.txt')).code,1);
  assert.equal((await run('answer.txt')).code,0);
  assert.equal(await fs.readFile(path.join(dir,'artifacts','answer.txt'),'utf8'),'test result');
});

test('openai-compatible provider accepts private LAN HTTP endpoints and strips think blocks',async t=>{
  const dir=await workspace(t);
  const provider=providerProfile({type:'openai-compatible',name:'Local Qwen',model:'qwen3',endpoint:'http://192.168.31.110:8095/v1'});
  assert.equal(provider.endpoint,'http://192.168.31.110:8095/v1/chat/completions');
  assert.throws(()=>providerProfile({type:'openai-compatible',name:'Public HTTP',model:'m',endpoint:'http://8.8.8.8:8095/v1'}));
  const result=await runProvider({provider,dir,job:{request:{kind:'answers'}},schemaPath,signal:AbortSignal.timeout(3000),prompt:'Fixture',
    fetcher:async()=>Response.json({choices:[{message:{content:'<think>reasoning</think>\n'+JSON.stringify(response)}}]})});
  assert.equal(result.code,0,result.text);
});

test('providers can be updated in place while keeping type and existing secret when omitted',async t=>{
  const dataDir=await workspace(t);
  const extensionId='b'.repeat(32);
  const bridge=await createBridge({dataDir,extensionId,pollMs:999999});
  const port=await bridge.listen(0);
  try{
    const api=async(route,body)=>{
      const request=await fetch('http://127.0.0.1:'+port+route,{
        method:body?'POST':'GET',headers:{Authorization:'Bearer '+bridge.config.token,'Content-Type':'application/json'},
        body:body?JSON.stringify(body):undefined
      });
      return {status:request.status,value:await request.json()};
    };
    const created=(await api('/providers',{
      type:'openai-compatible',name:'Old Name',model:'model-a',endpoint:'https://ai.example/v1',apiKey:'secret-1'
    })).value;
    assert.equal(created.hasApiKey,true);
    const badType=await api('/providers/'+created.id+'/update',{
      type:'codex',name:'Changed Type',model:'model-b',endpoint:'https://ai.example/v1'
    });
    assert.equal(badType.status,400);
    const updated=await api('/providers/'+created.id+'/update',{
      type:'openai-compatible',name:'New Name',model:'model-b',endpoint:'https://ai.example/v2',apiKey:''
    });
    assert.equal(updated.status,200);
    assert.equal(updated.value.id,created.id);
    assert.equal(updated.value.name,'New Name');
    assert.equal(updated.value.model,'model-b');
    assert.equal(updated.value.endpoint,'https://ai.example/v2/chat/completions');
    assert.equal(updated.value.hasApiKey,true);
    const persisted=JSON.parse(await fs.readFile(path.join(dataDir,'providers.json'),'utf8'));
    assert.equal(persisted.length,1);
    assert.equal(persisted[0].id,created.id);
    assert.equal(persisted[0].apiKey,'secret-1');
  }finally{await bridge.close();}
});

test('LLM requests and raw responses are saved to job files and llm.log.jsonl without secrets',async t=>{
  const dataDir=await workspace(t);
  const extensionId='c'.repeat(32);
  let callCount=0;
  const bridge=await createBridge({dataDir,extensionId,pollMs:999999,
    providerRunner:args=>runProvider({...args,fetcher:async()=>{
      callCount++;
      if(callCount===1)return new Response('upstream bad gateway',{status:502});
      return Response.json({choices:[{message:{content:'<think>ok</think>\n'+JSON.stringify(response)}}]});
    }})
  });
  const port=await bridge.listen(0);
  try{
    const api=async(route,body)=>{
      const request=await fetch('http://127.0.0.1:'+port+route,{
        method:body?'POST':'GET',headers:{Authorization:'Bearer '+bridge.config.token,'Content-Type':'application/json'},
        body:body?JSON.stringify(body):undefined
      });
      return {status:request.status,value:await request.json()};
    };
    const provider=(await api('/providers',{
      type:'openai-compatible',name:'Log Model',model:'qwen3',endpoint:'http://127.0.0.1:11434/v1',apiKey:'super-secret-key'
    })).value;
    const waitTerminal=async id=>{
      for(let i=0;i<50;i++){
        const current=(await api('/jobs/'+id)).value;
        if(['ready','error','needs_input'].includes(current.status))return current;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      throw Error('Timed out waiting for job');
    };
    const page={url:'https://school.example/quiz/1',title:'Quiz',context:'',
      questions:[{id:'q1',text:'Question?',fields:[{id:'f1',type:'text',options:[]}]}]};
    const failedJob=(await api('/jobs',{idempotencyKey:'log-fail',generic:true,kind:'answers',providerId:provider.id,page})).value;
    assert.equal((await waitTerminal(failedJob.id)).status,'error');
    const failedDir=path.join(dataDir,'jobs',failedJob.id);
    assert.match(await fs.readFile(path.join(failedDir,'prompt.txt'),'utf8'),/Question\?/);
    assert.match(await fs.readFile(path.join(failedDir,'raw-response.txt'),'utf8'),/HTTP 502\nupstream bad gateway/);

    const okJob=(await api('/jobs',{idempotencyKey:'log-ok',generic:true,kind:'answers',providerId:provider.id,page})).value;
    assert.equal((await waitTerminal(okJob.id)).status,'ready');
    const okDir=path.join(dataDir,'jobs',okJob.id);
    assert.match(await fs.readFile(path.join(okDir,'raw-response.txt'),'utf8'),/<think>ok<\/think>/);

    const logText=await fs.readFile(path.join(dataDir,'llm.log.jsonl'),'utf8');
    assert.doesNotMatch(logText,/super-secret-key/);
    const lines=logText.trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(lines.length,2);
    assert.equal(lines[0].ok,false);
    assert.match(lines[0].rawResponse,/upstream bad gateway/);
    assert.equal(lines[1].ok,true);
    assert.equal(lines[1].provider.name,'Log Model');
    assert.deepEqual(lines[1].result.answers,response.answers);
  }finally{await bridge.close();}
});

test('retrying a job picks up a newly selected provider and bypasses previous provider rate limit',async t=>{
  const dataDir=await workspace(t);
  const extensionId='d'.repeat(32);
  let clock=1000000;
  const called=[];
  const bridge=await createBridge({dataDir,extensionId,pollMs:999999,now:()=>clock,
    providerRunner:async({dir,provider,job})=>{
      called.push({providerId:provider.id,name:provider.name,threadId:job.threadId||null});
      if(provider.name==='Model A')return {code:1,text:'usage limit reached; retry-after: 7200'};
      await fs.writeFile(path.join(dir,'result.json'),JSON.stringify(response));
      return {code:0,text:''};
    }
  });
  const port=await bridge.listen(0);
  try{
    const api=async(route,body)=>{
      const request=await fetch('http://127.0.0.1:'+port+route,{
        method:body!==undefined?'POST':'GET',headers:{Authorization:'Bearer '+bridge.config.token,'Content-Type':'application/json'},
        body:body!==undefined?JSON.stringify(body):undefined
      });
      return {status:request.status,value:await request.json()};
    };
    const modelA=(await api('/providers',{
      type:'openai-compatible',name:'Model A',model:'model-a',endpoint:'http://127.0.0.1:11434/v1',apiKey:'key-a'
    })).value;
    const modelB=(await api('/providers',{
      type:'openai-compatible',name:'Model B',model:'model-b',endpoint:'http://127.0.0.1:11434/v1',apiKey:'key-b'
    })).value;
    const page={url:'https://school.example/quiz/retry-provider',title:'Quiz',context:'',
      questions:[{id:'q1',text:'Question?',fields:[{id:'f1',type:'text',options:[]}]}]};
    const created=(await api('/jobs',{idempotencyKey:'retry-switch',generic:true,kind:'answers',providerId:modelA.id,page})).value;
    for(let i=0;i<50;i++){
      const current=(await api('/jobs/'+created.id)).value;
      if(current.status==='waiting_limit')break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    const job=bridge.jobs.get(created.id);
    assert.equal(job.status,'waiting_limit');
    job.threadId='old-thread';

    // Retrying with the same provider keeps waiting_limit and threadId.
    const sameRetry=await api('/jobs/'+created.id+'/retry',{providerId:modelA.id});
    assert.equal(sameRetry.status,200);
    assert.equal(sameRetry.value.status,'waiting_limit');
    assert.equal(job.threadId,'old-thread');
    await bridge.tick();
    assert.equal(called.length,1);

    // Invalid or unknown provider is rejected.
    assert.equal((await api('/jobs/'+created.id+'/retry',{providerId:'not-a-uuid'})).status,400);
    assert.equal((await api('/jobs/'+created.id+'/retry',{providerId:'00000000-0000-0000-0000-000000000000'})).status,400);

    // Switching to Model B queues immediately, clears threadId, and runs on Model B.
    const switched=await api('/jobs/'+created.id+'/retry',{providerId:modelB.id});
    assert.equal(switched.status,200);
    assert.equal(switched.value.providerId,modelB.id);
    assert.equal(switched.value.providerName,'Model B');
    assert.equal(switched.value.status,'queued');
    assert.equal(switched.value.nextRun,null);
    for(let i=0;i<50;i++){
      const current=(await api('/jobs/'+created.id)).value;
      if(current.status==='ready')break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    const done=(await api('/jobs/'+created.id)).value;
    assert.equal(done.status,'ready');
    assert.equal(done.providerId,modelB.id);
    assert.equal(done.providerName,'Model B');
    assert.deepEqual(called,[
      {providerId:modelA.id,name:'Model A',threadId:null},
      {providerId:modelB.id,name:'Model B',threadId:null}
    ]);
  }finally{await bridge.close();}
});

test('openMcpTools supports stdio MCP servers, tool filtering, and tool calls',async t=>{
  assert.deepEqual(parseCommandLine('node "my script.js" --flag=\'a b\''),{
    executable:'node',args:['my script.js','--flag=a b']
  });
  assert.throws(()=>parseCommandLine('node "unterminated'),/кавычка/);

  const dir=await workspace(t);
  const serverScript=path.join(dir,'fake-mcp.mjs');
  await fs.writeFile(serverScript,`
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:msg.id, result:{ protocolVersion:'2025-11-25', capabilities:{ tools:{} } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:msg.id, result:{ tools:[
          { name:'web_search', description:'Search web', inputSchema:{ type:'object', properties:{ query:{ type:'string' } }, required:['query'] } },
          { name:'weather', description:'Weather', inputSchema:{ type:'object', properties:{} } }
        ] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:msg.id, result:{ content:[{ type:'text', text:'found:' + msg.params.arguments.query }] } }) + '\\n');
      }
    });
  `);
  const session=await openMcpTools(`"${process.execPath}" "${serverScript}"`,{allowedTools:['web_search']});
  try{
    assert.deepEqual(session.tools.map(item=>item.name),['web_search']);
    assert.equal(session.openAiTools[0].function.name,'web_search');
    assert.equal(await session.callTool('web_search',{query:'ст 47 ДУ'}),'found:ст 47 ДУ');
    assert.match(await session.callTool('weather',{}),/disallowed tool/);
  }finally{
    await session.close();
  }
});

test('openai-compatible provider runs MCP tool-calling loop and logs trace',async t=>{
  const dir=await workspace(t);
  const provider=providerProfile({
    type:'openai-compatible',name:'Local Search',model:'qwen4',endpoint:'http://192.168.1.10:8095/v1',
    mcpTools:'http://127.0.0.1:9999/mcp',mcpToolNames:'web_search, web_fetch'
  });
  assert.equal(provider.mcpTools,'http://127.0.0.1:9999/mcp');
  assert.equal(provider.mcpToolNames,'web_search, web_fetch');

  let turn=0;
  const seenRequests=[];
  const run=await runProvider({
    provider,prompt:'Solve',dir,job:{request:{kind:'answers'}},schemaPath,
    signal:AbortSignal.timeout(5000),
    mcpToolsOpener:async(spec,{allowedTools})=>{
      assert.equal(spec,'http://127.0.0.1:9999/mcp');
      assert.deepEqual(allowedTools,['web_search','web_fetch']);
      return {
        tools:[{name:'web_search'}],
        openAiTools:[{type:'function',function:{name:'web_search',description:'Search',parameters:{type:'object',properties:{q:{type:'string'}}}}}],
        async callTool(name,args){return `result for ${name}:${args.q}`;},
        async close(){}
      };
    },
    fetcher:async(_url,init)=>{
      const body=JSON.parse(init.body);
      seenRequests.push(body);
      turn++;
      if(turn===1){
        return new Response(JSON.stringify({
          choices:[{message:{role:'assistant',content:null,tool_calls:[
            {id:'call_1',type:'function',function:{name:'web_search',arguments:'{"q":"ДУ ст 47"}'}}
          ]}}]
        }),{status:200});
      }
      return new Response(JSON.stringify({
        choices:[{message:{role:'assistant',content:'<think>verified</think>\n'+JSON.stringify(response)}}]
      }),{status:200});
    }
  });
  assert.equal(run.code,0);
  assert.equal(seenRequests.length,2);
  assert.equal(seenRequests[0].tools[0].function.name,'web_search');
  assert.equal(seenRequests[1].messages.at(-1).role,'tool');
  assert.match(seenRequests[1].messages.at(-1).content,/result for web_search:ДУ ст 47/);
  assert.match(await fs.readFile(path.join(dir,'raw-response.txt'),'utf8'),/\[tool web_search\]/);
});

test('fallback provider completes unanswered fields and respects tool prompt modes',async t=>{
  const dataDir=await workspace(t);
  const extensionId='e'.repeat(32);
  const calls=[];
  const bridge=await createBridge({dataDir,extensionId,pollMs:999999,
    providerRunner:async({dir,provider,job,prompt})=>{
      calls.push({name:provider.name,qIds:job.request.page.questions.map(q=>q.id),prompt});
      if(provider.name==='Local'){
        await fs.writeFile(path.join(dir,'result.json'),JSON.stringify({
          status:'needs_input',message:'Не уверен в q2',
          answers:[{id:'q1',fields:[{id:'f1',values:['A']}]}],files:[]
        }));
      }else{
        await fs.writeFile(path.join(dir,'result.json'),JSON.stringify({
          status:'ready',message:'Готово',
          answers:[{id:'q2',fields:[{id:'f2',values:['B']}]}],files:[]
        }));
      }
      return {code:0,text:''};
    }
  });
  const port=await bridge.listen(0);
  try{
    const api=async(route,body)=>{
      const request=await fetch('http://127.0.0.1:'+port+route,{
        method:body!==undefined?'POST':'GET',headers:{Authorization:'Bearer '+bridge.config.token,'Content-Type':'application/json'},
        body:body!==undefined?JSON.stringify(body):undefined
      });
      return {status:request.status,value:await request.json()};
    };
    const fb=(await api('/providers',{
      type:'antigravity',name:'Hydrogen',model:'gemini-4-hydrogen-medium',webSearch:true
    })).value;
    assert.equal(fb.webSearch,true);

    const primary=(await api('/providers',{
      type:'openai-compatible',name:'Local',model:'qwen4',endpoint:'http://127.0.0.1:8095/v1',
      mcpTools:'http://127.0.0.1:9999/mcp',fallbackProviderId:fb.id
    })).value;
    assert.equal(primary.fallbackProviderId,fb.id);

    // Self-fallback is rejected on update.
    const selfErr=await api('/providers/'+primary.id+'/update',{
      name:'Local',model:'qwen4',endpoint:'http://127.0.0.1:8095/v1',fallbackProviderId:primary.id
    });
    assert.equal(selfErr.status,400);

    const page={url:'https://school.example/quiz/fb',title:'Quiz',context:'',questions:[
      {id:'q1',text:'Q1?',fields:[{id:'f1',type:'text',options:[]}]},
      {id:'q2',text:'Q2?',fields:[{id:'f2',type:'text',options:[]}]}
    ]};
    const created=(await api('/jobs',{idempotencyKey:'fb-1',generic:true,kind:'answers',providerId:primary.id,page})).value;
    let done;
    for(let i=0;i<50;i++){
      done=(await api('/jobs/'+created.id)).value;
      if(done.status==='ready')break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(done.status,'ready');
    assert.equal(done.message,'Local (1) + Hydrogen (1)');
    assert.deepEqual(done.result.answers,[
      {id:'q1',fields:[{id:'f1',values:['A']}]},
      {id:'q2',fields:[{id:'f2',values:['B']}]}
    ]);
    assert.equal(calls.length,2);
    assert.deepEqual(calls[0].qIds,['q1','q2']);
    assert.match(calls[0].prompt,/available tools \(such as web search\)/);
    assert.deepEqual(calls[1].qIds,['q2']);
    assert.match(calls[1].prompt,/search_web, read_url_content/);

    // Removing fallback profile clears dangling fallbackProviderId on primary.
    assert.equal((await api('/providers/'+fb.id+'/remove',{})).status,200);
    const after=(await api('/providers')).value.providers;
    assert.equal(after.length,1);
    assert.equal(after[0].fallbackProviderId,undefined);
  }finally{await bridge.close();}
});
