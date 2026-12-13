(() => {
  if(window.top===window||globalThis.coursePilotEdxFrameMounted)return;
  const A=globalThis.CoursePilotAdapter;
  if(!A)return;
  globalThis.coursePilotEdxFrameMounted=true;
  const register=()=>{
    if(!chrome.runtime.id){clearInterval(registration);return;}
    chrome.runtime.sendMessage({type:'EDX_FRAME_READY'}).catch(()=>{});
  };
  const registration=setInterval(register,2000);
  register();
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if(sender.id!==chrome.runtime.id||sender.tab||message.type!=='EDX_FRAME_READ'||message.frameURL!==location.href)return;
    (async()=>{
      const gate=A.gate();
      if(gate)return {gate};
      if(A.assessmentComplete())return {completed:true};
      const snapshot=A.scan({includeContext:message.includeContext});
      if(!snapshot.page.questions.length && A.all('.problem,.problem-block,.openassessment__response').some(A.visible)){
        snapshot.unsupported.push('Не найдены доступные поля задания OpenEdu');
      }
      snapshot.page.url=message.pageURL;
      const identity={url:message.pageURL,questions:snapshot.page.questions,assignment:snapshot.assignment?snapshot.page.context:null,frameURL:location.href};
      if(message.action){
        if(await A.hash(identity)!==message.fingerprint)throw Error('Задание OpenEdu изменилось');
        if(message.action==='apply'){A.apply(snapshot,message.result,{partial:message.result.status==='needs_input'});return {applied:true};}
        if(message.action==='submit'){
          return {submitted:A.submitAnswered(snapshot,message.result?.answers||[])};
        }
      }
      const lecture=message.includeLecture&&!snapshot.page.questions.length&&!snapshot.assignment&&!snapshot.unsupported.length
        ? globalThis.CoursePilotLearning?.extractLecture(document,location,{embedded:true}) : null;
      return {snapshot:{page:snapshot.page,assignment:snapshot.assignment,needsFiles:snapshot.needsFiles,unsupported:snapshot.unsupported},lecture};
    })().then(data=>reply({data}),error=>reply({error:error.message}));
    return true;
  });
})();
