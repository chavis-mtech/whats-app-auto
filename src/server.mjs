import Fastify from 'fastify';
import { readFile,rm,mkdir } from 'node:fs/promises';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomBytes,createHash } from 'node:crypto';
import QRCode from 'qrcode';
import { openStore } from './store.mjs';
import { assert,same,passwordHash,verifyPassword,targetJid,fetchJSON,attachment } from './security.mjs';
import { WhatsAppProvider } from './provider.mjs';
import { createJobs,validateJob,nextRun } from './jobs.mjs';
import { normalizeExpectedPhone } from './phone.mjs';
import {createSessionMonitor} from './session-age.mjs';
import { createChatbot } from './chatbot/pipeline.mjs';
import { normalizeChatbotSettings, normalizeChatRule, effectiveChat } from './chatbot/settings.mjs';
import { listOllamaModels, normalizeOllamaUrl, recommendOllamaModel, createProvider } from './chatbot/providers.mjs';
import { buildPrompt, clampReply, NO_REPLY } from './chatbot/prompt.mjs';
import { readLatestSummary } from './chatbot/followup.mjs';
import { createKnowledge } from './chatbot/knowledge.mjs';
import { normalizeFolder } from './file-source.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export async function createApplication({directory=process.env.WAA_DATA_DIR||join(process.env.LOCALAPPDATA||join(homedir(),'.local','share'),'WhatsAppAuto'),port=Number(process.env.WAA_PORT||4318),providerFactory}={}) {
  assert(Number.isInteger(port)&&port>=0&&port<=65535,'Invalid WAA_PORT.');
  const store=await openStore(directory);const provider=providerFactory?providerFactory(store,directory):new WhatsAppProvider(store,directory);
  const jobs=createJobs({store,provider,fetchData:url=>fetchJSON(url,store.state.settings.allowedHosts),blockedFolders:[directory],outboxDirectory:join(directory,'outbox')});
  const sessionMonitor=createSessionMonitor({store,provider,jobs});
  const chatbot=createChatbot({store,wa:provider,jobs,directory});let chatbotTesting=false;
  const filePreviews=new Map();
  const previewHash=job=>createHash('sha256').update(JSON.stringify([provider.mode,...['name','target','source','template','url','inboxJid','schedule','minutes','time','timezone','at','folder','extensions','settleSeconds','sendOnlyChanged','dateBasis','dateLocale','fileCount','filePeriod'].map(key=>job[key]??(key==='fileCount'?1:key==='filePeriod'?'latestDay':undefined))])).digest('hex');
  const requireFilePreview=(job,input)=>{if(!['file','fileText'].includes(job.source)||!job.enabled)return;const approval=filePreviews.get(input.previewToken);assert(approval&&approval.expires>Date.now()&&approval.hash===previewHash(job),'ดูตัวอย่างไฟล์และข้อความล่าสุดก่อนเปิดใช้งาน (ตัวอย่างมีอายุ 5 นาที)',409);filePreviews.delete(input.previewToken);};
  const sessions=new Map();const attempts=new Map();let actualPort=port;let closing=false;
  const publicDir=join(root,'public');
  const parsedBodies=new WeakMap();
  async function body(req){assert(req.headers['content-type']?.startsWith('application/json'),'Use Content-Type: application/json.',415);const value=parsedBodies.get(req);assert(value&&typeof value==='object'&&!Array.isArray(value),'Invalid JSON body.');return value;}

  const secretStatus=value=>({set:Boolean(value),hint:value?`••••${String(value).slice(-4)}`:''});
  const view=()=>({provider:provider.info(),sessionAge:sessionMonitor.info(),settings:store.state.settings,targets:store.state.targets.filter(t=>t.mode===provider.mode),jobs:store.state.jobs.filter(j=>j.mode===provider.mode),runs:store.state.runs.slice(0,300).map(({hash,key,...run})=>run),contacts:store.state.contacts.filter(c=>provider.mode==='demo'?c.source==='demo':c.source!=='demo'),groups:provider.groups,messages:store.state.messages.filter(m=>m.mode===provider.mode).slice(-300),followups:(store.state.followups||[]).filter(f=>f.mode===provider.mode).slice(-50),secrets:{claudeApiKey:secretStatus(store.state.secrets?.claudeApiKey)},version:'1.0.5'});
  const dispatch=async(req,res)=>{
    const headers={'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY','referrer-policy':'no-referrer','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"};
    const send=(status,value,extra={})=>{res.writeHead(status,{...headers,...extra});res.end(typeof value==='string'?value:JSON.stringify(value));};
    try {
      assert(req.headers.host===`127.0.0.1:${actualPort}`,'Open the application using 127.0.0.1 and its configured port.',403);
      const origin=`http://127.0.0.1:${actualPort}`;
      if(req.headers.origin)assert(req.headers.origin===origin,'Cross-origin requests are blocked.',403);
      assert(!req.headers['sec-fetch-site']||!['cross-site'].includes(req.headers['sec-fetch-site']),'Cross-site requests are blocked.',403);
      const url=new URL(req.url,origin);const path=url.pathname;const method=req.method;
      if(path==='/api/health'&&method==='GET')return send(200,{ok:true,app:'whatsapp-auto',version:'1.0.5'});
      const cookie=/(?:^|;\s*)waa=([^;]+)/.exec(req.headers.cookie||'')?.[1];const session=cookie&&sessions.get(cookie);
      const browser=!!session&&session>Date.now();
      const bearer=req.headers.authorization?.startsWith('Bearer ')&&same(req.headers.authorization.slice(7),store.state.token);
      if(path==='/api/auth'&&method==='GET')return send(200,{setup:!store.state.passwordHash,authenticated:browser});
      if((path==='/api/setup'||path==='/api/login')&&method==='POST'){
        const input=await body(req);const key='local';const entry=attempts.get(key)||{count:0,until:0};assert(entry.until<=Date.now(),'Too many attempts. Wait one minute.',429);
        assert(typeof input.password==='string'&&input.password.length>=12&&input.password.length<=128,'Password must be 12–128 characters.');
        if(path==='/api/setup'){assert(!store.state.passwordHash,'Setup is already complete.',409);store.state.passwordHash=passwordHash(input.password);await store.save();}
        else if(!verifyPassword(input.password,store.state.passwordHash)){entry.count++;if(entry.count>=5){entry.until=Date.now()+60000;entry.count=0;}attempts.set(key,entry);throw Object.assign(new Error('Incorrect password.'),{status:401});}
        attempts.delete(key);const token=randomBytes(32).toString('base64url');sessions.set(token,Date.now()+8*3600000);return send(200,{ok:true},{'set-cookie':`waa=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`});
      }
      if(path.startsWith('/api/')){
        assert(browser||bearer,'Sign in or supply a Bearer API token.',401);
        if(!['GET','HEAD'].includes(method))assert(bearer||req.headers.origin===origin,'Browser changes require the application origin.',403);
        if(path==='/api/logout'&&method==='POST'){sessions.delete(cookie);return send(200,{ok:true},{'set-cookie':'waa=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'});}
        if(path==='/api/state'&&method==='GET')return send(200,view());
        if(path==='/api/chatbot/test'&&method==='POST'){
          // Dry run of the prompt against the selected AI. Sends NOTHING to WhatsApp and does not touch saved settings.
          assert(!chatbotTesting,'กำลังทดสอบอยู่ รอให้เสร็จก่อน',409);const input=await body(req);
          const message=String(input.message??'').trim();assert(message&&message.length<=2000,'ข้อความทดสอบต้องยาว 1–2000 ตัวอักษร');
          const cfg=normalizeChatbotSettings({provider:input.provider,systemRules:input.systemRules??'',maxReplyChars:input.maxReplyChars??1000,...(input.provider==='ollama'?{ollamaUrl:input.ollamaUrl,ollamaModel:input.ollamaModel,ollamaTimeoutMs:input.ollamaTimeoutMs}:{}),...(input.provider==='claude'&&typeof input.claudeModel==='string'?{claudeModel:input.claudeModel}:{})},undefined,{blockedFolders:[directory]});
          assert(['ollama','claude'].includes(cfg.provider),'เลือก Ollama หรือ Claude ก่อนทดสอบ');
          const prompt=buildPrompt({systemRules:cfg.systemRules,chunks:[],message,maxReplyChars:cfg.maxReplyChars});
          chatbotTesting=true;const started=Date.now();
          try{
            const adapter=createProvider(cfg.provider,{ollamaUrl:cfg.ollamaUrl,ollamaModel:cfg.ollamaModel,claudeApiKey:()=>store.state.secrets.claudeApiKey,claudeModel:cfg.claudeModel,timeoutMs:cfg.provider==='ollama'?cfg.ollamaTimeoutMs:undefined,maxReplyChars:cfg.maxReplyChars});
            const raw=await adapter.complete({system:prompt.system,user:prompt.user,maxReplyChars:cfg.maxReplyChars});
            const reply=raw==null?'':clampReply(raw,cfg.maxReplyChars);
            return send(200,{ok:true,reply:reply&&reply.toUpperCase()!==NO_REPLY?reply:'',noReply:!reply||reply.toUpperCase()===NO_REPLY,ms:Date.now()-started,promptChars:prompt.text.length});
          }catch(error){return send(200,{ok:false,code:String(error.code||error.name||'error').slice(0,60),ms:Date.now()-started});}
          finally{chatbotTesting=false;}
        }
        if(path.startsWith('/api/chatbot/chats/')&&(method==='PUT'||method==='DELETE')){
          // Settings of ONE chat (who may talk to the bot, which AI, prompt, follow-up). Switching a chat on also allows it as a destination.
          const jid=targetJid(decodeURIComponent(path.slice('/api/chatbot/chats/'.length)));const current=store.state.settings.chatbot;
          if(method==='DELETE'){const {[jid]:_removed,...rest}=current.chats;store.state.settings.chatbot={...current,chats:rest};await store.save();await chatbot.apply();return send(200,{ok:true});}
          const input=await body(req);const rule=normalizeChatRule(input,current.chats[jid],{blockedFolders:[directory]});const use=effectiveChat(current,rule);
          assert(use.provider!=='claude'||store.state.secrets.claudeApiKey,'ใส่ Claude API key ก่อน (หน้า ตั้งค่า → ChatBot → Claude)');
          assert(use.provider!=='ollama'||use.ollamaModel,'เลือกโมเดล Ollama ก่อนบันทึก');
          if(rule.enabled&&!store.state.targets.some(t=>t.jid===jid&&t.mode===provider.mode)){assert(store.state.targets.length<1000,'Too many destinations.');store.state.targets.push({jid,name:String(provider.groups?.find?.(g=>g.id===jid)?.name||store.state.contacts.find(c=>c.id===jid)?.name||jid).slice(0,100),mode:provider.mode});}
          store.state.settings.chatbot={...current,chats:{...current.chats,[jid]:rule}};await store.save();await chatbot.apply();return send(200,{ok:true,rule});
        }
        if(path==='/api/chatbot/claude-key'&&method==='POST'){
          const input=await body(req);const key=typeof input.key==='string'?input.key.trim():'';
          assert(/^[\x21-\x7e]{20,400}$/.test(key),'API key ไม่ถูกต้อง (ต้องเป็นอักขระ 20–400 ตัวและไม่มีช่องว่าง)');
          store.state.secrets.claudeApiKey=key;await store.save();return send(200,{ok:true,...secretStatus(key)});
        }
        if(path==='/api/chatbot/claude-key'&&method==='DELETE'){
          store.state.secrets.claudeApiKey='';
          // Without a key a Claude-backed bot cannot answer: switch it off instead of leaving it failing on every message.
          if(store.state.settings.chatbot.provider==='claude')store.state.settings.chatbot={...store.state.settings.chatbot,enabled:false};
          await store.save();await chatbot.apply();return send(200,{ok:true,...secretStatus('')});
        }
        if(path==='/api/chatbot/knowledge/inspect'&&method==='POST'){
          const input=await body(req);assert(Array.isArray(input.folders)&&input.folders.length>=1&&input.folders.length<=20&&input.folders.every(f=>typeof f==='string'&&f.length<=2048),'ระบุโฟลเดอร์ 1–20 รายการ');
          return send(200,{folders:await createKnowledge({cache:null,blockedFolders:[directory]}).inspect(input.folders.map(f=>normalizeFolder(f)))});
        }
        if(path==='/api/chatbot/summary/preview'&&method==='POST'){
          const input=await body(req);const folder=normalizeFolder(String(input.folder||''));
          const result=await readLatestSummary(folder,{blockedFolders:[directory],timezone:store.state.settings.timezone});
          return send(200,result?.error?{ok:false,error:result.error}:{ok:true,name:result.name,modifiedAt:result.modifiedAt,chars:result.chars,excerpt:result.text.slice(0,500)});
        }
        const followupMatch=/^\/api\/chatbot\/followups\/([a-f0-9]{8,64})\/feedback$/.exec(path);
        if(followupMatch&&method==='POST'){const input=await body(req);return send(200,await chatbot.feedbackFollowup(followupMatch[1],{verdict:input.verdict,note:input.note}));}
        if(path==='/api/chatbot/ollama/models'&&method==='POST'){const input=await body(req);const url=normalizeOllamaUrl(input.url);const models=await listOllamaModels({baseUrl:url});return send(200,{url,models,recommended:recommendOllamaModel(models)});}
        if(path==='/api/settings'&&method==='PUT'){
          assert(!jobs.isBusy(),'Wait for the active task to finish.',409);const input=await body(req);assert(!jobs.isBusy(),'Wait for the active task to finish.',409);
          assert(['demo','live'].includes(input.mode),'Invalid mode.');assert(Array.isArray(input.allowedHosts)&&input.allowedHosts.length<=30&&input.allowedHosts.every(h=>typeof h==='string'&&h.length<=253&&/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(h)),'Use up to 30 exact lowercase public hostnames.');
          assert(Number.isInteger(input.retention)&&input.retention>=50&&input.retention<=5000,'Message retention must be 50–5000.');
          input.expectedPhone=normalizeExpectedPhone(input.expectedPhone||'',{allowEmpty:true});
          try{new Intl.DateTimeFormat('en',{timeZone:input.timezone});}catch{assert(false,'Invalid timezone.');}
          const chatbotSettings=normalizeChatbotSettings(input.chatbot,store.state.settings.chatbot,{blockedFolders:[directory]});
          assert(input.chatbot===undefined||chatbotSettings.provider!=='claude'||store.state.secrets.claudeApiKey,'ใส่ Claude API key และกด “บันทึกคีย์” ก่อนเลือก Claude');
          const changedAccount=store.state.settings.mode!==input.mode||store.state.settings.expectedPhone!==input.expectedPhone;
          if(changedAccount)chatbotSettings.enabled=false;
          const autoResume=input.autoResume===true&&!changedAccount;
          if(autoResume)assert(input.mode==='live'&&store.state.confirmedAccount===input.expectedPhone&&(store.state.settings.autoResume||provider.status==='connected'&&provider.account===input.expectedPhone),'Connect and confirm the expected live account before enabling automatic resume.',409);
          if(changedAccount){provider.disconnect();store.state.confirmedAccount='';for(const j of store.state.jobs)j.enabled=false;}
          const sessionNotifyEnabled=input.sessionNotifyEnabled===true,sessionNotifyTarget=String(input.sessionNotifyTarget||'');if(sessionNotifyEnabled){targetJid(sessionNotifyTarget);assert(input.mode==='live'&&store.state.targets.some(target=>target.mode==='live'&&target.jid===sessionNotifyTarget),'เลือกปลายทางที่อนุญาตในโหมดจริงก่อนเปิดแจ้งเตือน',403);}
          store.state.settings={mode:input.mode,allowedHosts:input.allowedHosts,retention:input.retention,timezone:input.timezone,expectedPhone:input.expectedPhone||'',autoResume,sessionNotifyEnabled:sessionNotifyEnabled&&!changedAccount,sessionNotifyTarget,chatbot:chatbotSettings};store.state.messages=store.state.messages.slice(-input.retention);await store.save();await chatbot.apply();return send(200,{ok:true});
        }
        if(path==='/api/token'&&method==='POST'){assert(browser,'API tokens can be revealed only in the local browser.',403);const input=await body(req);assert(verifyPassword(input.password,store.state.passwordHash),'Incorrect password.',401);if(input.rotate){store.state.token=randomBytes(32).toString('base64url');await store.save();}return send(200,{token:store.state.token});}
        if(path==='/api/password'&&method==='PUT'){const input=await body(req);assert(verifyPassword(input.current,store.state.passwordHash),'Incorrect password.',401);assert(typeof input.password==='string'&&input.password.length>=12&&input.password.length<=128,'New password must be 12–128 characters.');store.state.passwordHash=passwordHash(input.password);sessions.clear();await store.save();return send(200,{ok:true});}
        if(path==='/api/connect'&&method==='POST')return send(200,await provider.connect());
        if(path==='/api/disconnect'&&method==='POST'){provider.disconnect();store.state.settings.autoResume=false;await store.save();return send(200,{ok:true});}
        if(path==='/api/session'&&method==='DELETE'){assert(!jobs.isBusy(),'Wait for the active send to finish.',409);provider.disconnect();store.state.settings.autoResume=false;store.state.settings.sessionNotifyEnabled=false;store.state.sessionInfo=null;store.state.pairingCandidate=null;store.state.sessionNotice=null;store.state.sessionNoticeMap={};store.state.confirmedAccount='';for(const j of store.state.jobs)j.enabled=false;await provider.authWrites;await rm(join(directory,'auth'),{recursive:true,force:true});await store.save();return send(200,{ok:true});}
        if(path==='/api/qr'&&method==='GET'){assert(provider.qr,'No QR is currently available.',404);return send(200,await QRCode.toString(provider.qr,{type:'svg',margin:2,width:260}),{'content-type':'image/svg+xml','cache-control':'no-store'});}
        if(path==='/api/groups/refresh'&&method==='POST')return send(200,await provider.refreshGroups());
        if(path==='/api/contacts'&&method==='GET')return send(200,{scope:provider.info().contactsScope,items:view().contacts});
        if(path==='/api/groups'&&method==='GET')return send(200,provider.groups);
        if(path==='/api/messages'&&method==='GET')return send(200,view().messages.filter(m=>!url.searchParams.get('jid')||m.jid===url.searchParams.get('jid')));
        if(path==='/api/messages'&&method==='DELETE'){store.state.messages=[];await store.save();return send(200,{ok:true});}
        if(path==='/api/demo/incoming'&&method==='POST'){assert(provider.mode==='demo','Synthetic injection is available only in demo mode.',403);const input=await body(req);const demoPhone=typeof input.sender==='string'&&/^\d{6,20}$/.test(input.sender)?input.sender:'';await provider.capture({id:randomBytes(12).toString('hex'),jid:targetJid(input.jid),text:String(input.text||'ข้อความตัวอย่างใหม่').slice(0,12000),time:Date.now(),fromMe:input.fromMe===true,mode:'demo',...(demoPhone&&input.fromMe!==true?{senderPhone:demoPhone,senderJid:`${demoPhone}@s.whatsapp.net`}:{}),...(input.senderName?{senderName:String(input.senderName).slice(0,80)}:{}),mentions:input.mentionBot===true?provider.selfIds():[],replyTo:typeof input.replyTo==='string'?input.replyTo.slice(0,80):''});return send(201,{ok:true});}
        if(path==='/api/targets'&&method==='POST'){const input=await body(req);const jid=targetJid(input.jid);assert(typeof input.name==='string'&&input.name.trim().length>0&&input.name.length<=100,'Destination name is required.');if(!store.state.targets.some(t=>t.jid===jid&&t.mode===provider.mode)){assert(store.state.targets.length<1000,'Too many destinations.');store.state.targets.push({jid,name:input.name.trim(),mode:provider.mode});await store.save();}return send(201,{ok:true});}
        if(path.startsWith('/api/targets/')&&method==='DELETE'){assert(!jobs.isBusy(),'Wait for the active send to finish.',409);const jid=decodeURIComponent(path.slice(13));store.state.targets=store.state.targets.filter(t=>!(t.jid===jid&&t.mode===provider.mode));for(const j of store.state.jobs)if(j.target===jid&&j.mode===provider.mode)j.enabled=false;await store.save();return send(200,{ok:true});}
        if(path==='/api/send'&&method==='POST'){const input=await body(req);const target=targetJid(input.target);let payload;if(input.file)payload=attachment(input.file);else{assert(typeof input.text==='string'&&input.text.trim().length>0&&input.text.length<=16000,'Text is required (maximum 16000).');payload={text:input.text};}return send(200,await jobs.submit(target,payload,{key:req.headers['idempotency-key']}));}
        if(path==='/api/jobs'&&method==='GET')return send(200,view().jobs);
        if(path==='/api/runs'&&method==='GET')return send(200,view().runs);
        if(path==='/api/export'&&method==='GET')return send(200,{...view(),exportedAt:new Date().toISOString()},{'content-disposition':'attachment; filename="whatsapp-auto-export.json"'});
        if(path==='/api/jobs/preview'&&method==='POST'){const input=await body(req),job=validateJob(input);if(input.id&&store.state.jobs.some(item=>item.id===input.id&&item.mode===provider.mode))job.id=input.id;const preview=await jobs.preview(job);if(['file','fileText'].includes(job.source)&&(preview.file||preview.files?.length)&&!preview.waiting){for(const [token,entry] of filePreviews)if(entry.expires<=Date.now())filePreviews.delete(token);if(filePreviews.size>=200)filePreviews.delete(filePreviews.keys().next().value);const token=randomBytes(24).toString('base64url');filePreviews.set(token,{hash:previewHash(job),expires:Date.now()+300000});preview.previewToken=token;}return send(200,preview);}
        if(path==='/api/jobs'&&method==='POST'){assert(store.state.jobs.length<200,'Maximum 200 tasks.');const input=await body(req),job=validateJob(input);assert(store.state.targets.some(t=>t.jid===job.target&&t.mode===provider.mode),'Allow the destination first.',403);requireFilePreview(job,input);job.mode=provider.mode;job.nextAt=nextRun(job);job.cursor=store.state.messageSequence;store.state.jobs.push(job);await store.save();return send(201,job);}
        const match=/^\/api\/jobs\/([^/]+)(?:\/(run|toggle|resume-batch|cancel-batch))?$/.exec(path);
        if(match){const job=store.state.jobs.find(j=>j.id===match[1]&&j.mode===provider.mode);assert(job,'Task not found.',404);assert(!jobs.isBusy(),'Wait for the current task to finish.',409);
          if(method==='POST'&&['resume-batch','cancel-batch'].includes(match[2])){const input=await body(req);if(match[2]==='cancel-batch')assert(input.confirm===true,'Confirm batch cancellation.',400);return send(200,await jobs.reviewBatch(job,{reviewedUnknown:input.reviewedUnknown===true,cancel:match[2]==='cancel-batch'}));}
          if(['PUT','DELETE'].includes(method))assert(!job.pendingBatch,'มีชุดไฟล์ค้าง กรุณาดำเนินต่อหรือยกเลิกชุดก่อนแก้ไข/ลบงาน',409);
          if(method==='DELETE'){store.state.jobs=store.state.jobs.filter(j=>j.id!==job.id);await store.save();return send(200,{ok:true});}
          if(method==='PUT'&&!match[2]){const input=await body(req),updated=validateJob(input);assert(!jobs.isBusy(),'Wait for the current task to finish.',409);assert(store.state.targets.some(t=>t.jid===updated.target&&t.mode===provider.mode),'Allow destination first.',403);requireFilePreview(updated,input);Object.assign(job,updated,{id:job.id,cursor:store.state.messageSequence,nextAt:nextRun(updated),failures:0,retryAt:null,waitUntil:null,mode:provider.mode});await store.save();return send(200,job);}
          if(method==='POST'&&match[2]==='run'){if(['file','fileText'].includes(job.source)&&!job.pendingBatch){const input=await body(req);assert(!jobs.isBusy(),'Wait for the current task to finish.',409);requireFilePreview({...job,enabled:true},input);}return send(200,await jobs.run(job,{manual:true}));}
          if(method==='POST'&&match[2]==='toggle'){assert(!(['file','fileText'].includes(job.source)&&!job.enabled),'แก้ไขงานไฟล์แล้วดูตัวอย่างก่อนเปิดใช้งาน',409);assert(!(job.schedule==='once'&&Date.parse(job.at)<=Date.now()),'Edit the expired one-time date before enabling.');job.enabled=!job.enabled;job.retryAt=null;job.failures=0;job.nextAt=nextRun(job);await store.save();return send(200,job);}
        }
        return send(404,{error:'API route not found.'});
      }
      assert(method==='GET'||method==='HEAD','Method not allowed.',405);
      const assets={'/':'index.html','/app.js':'app.js','/api-examples.js':'api-examples.js','/styles.css':'styles.css','/favicon.svg':'favicon.svg'};
      assert(assets[path],'Page not found.',404);const extension=assets[path].split('.').pop();const content=await readFile(join(publicDir,assets[path]));
      res.writeHead(200,{...headers,'content-type':{html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',svg:'image/svg+xml'}[extension]});res.end(method==='HEAD'?undefined:content);
    } catch(error){if(!res.headersSent)send(error.status||500,{error:error.status?error.message:'The operation could not complete. Check local storage and try again.'});else res.end();}
  };
  const web=Fastify({logger:false,bodyLimit:14500000,requestTimeout:20000,trustProxy:false,onProtoPoisoning:'error',onConstructorPoisoning:'error',ajv:{customOptions:{coerceTypes:false,removeAdditional:false}}});
  const jsonParser=web.getDefaultJsonParser('error','error');web.removeContentTypeParser('application/json');web.addContentTypeParser('application/json',{parseAs:'string'},(request,value,done)=>{if(value==='')return done(null,undefined);jsonParser(request,value,done);});
  const server=web.server;server.headersTimeout=10000;
  const frameworkHeaders={'cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY','referrer-policy':'no-referrer','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"};
  web.addHook('onRequest',async(request,reply)=>{
    reply.headers(frameworkHeaders);const req=request.raw,origin=`http://127.0.0.1:${actualPort}`;
    assert(req.headers.host===`127.0.0.1:${actualPort}`,'Open the application using 127.0.0.1 and its configured port.',403);
    if(req.headers.origin)assert(req.headers.origin===origin,'Cross-origin requests are blocked.',403);
    assert(req.headers['sec-fetch-site']!=='cross-site','Cross-site requests are blocked.',403);
    const path=new URL(req.url,origin).pathname,method=req.method;
    const publicRoute=(method==='GET'&&['/api/health','/api/auth'].includes(path))||(method==='POST'&&['/api/setup','/api/login'].includes(path));
    if(path.startsWith('/api/')&&!publicRoute){const cookie=/(?:^|;\s*)waa=([^;]+)/.exec(req.headers.cookie||'')?.[1],session=cookie&&sessions.get(cookie),browser=!!session&&session>Date.now(),bearer=req.headers.authorization?.startsWith('Bearer ')&&same(req.headers.authorization.slice(7),store.state.token);assert(browser||bearer,'Sign in or supply a Bearer API token.',401);if(!['GET','HEAD'].includes(method))assert(bearer||req.headers.origin===origin,'Browser changes require the application origin.',403);}
    if(['POST','PUT','PATCH'].includes(method)&&(Number(req.headers['content-length']||0)>0||req.headers['transfer-encoding']))assert(req.headers['content-type']?.startsWith('application/json'),'Use Content-Type: application/json.',415);
  });
  web.addHook('preValidation',async request=>{if(['POST','PUT','PATCH'].includes(request.method)&&request.body===undefined)request.body={};});
  web.setErrorHandler((error,request,reply)=>{const status=error.status||error.statusCode||500;reply.headers(frameworkHeaders).code(status>=400&&status<600?status:500).send({error:status===400?'Invalid JSON request or request schema.':status>=500?'The operation could not complete.':error.message});});
  const objectSchema={type:'object',additionalProperties:true};
  const handler=async(request,reply)=>{parsedBodies.set(request.raw,request.body);reply.hijack();await dispatch(request.raw,reply.raw);return reply;};
  web.route({method:'POST',url:'/api/send',schema:{body:{type:'object',required:['target'],properties:{target:{type:'string',minLength:1,maxLength:120},text:{type:'string',minLength:1,maxLength:16000},file:{type:'object',required:['base64'],properties:{base64:{type:'string',maxLength:13981016},fileName:{type:'string',maxLength:500},mimetype:{type:'string',maxLength:200},caption:{type:'string',maxLength:4000}},additionalProperties:true}},anyOf:[{required:['text']},{required:['file']}],additionalProperties:true}},handler});
  const routes=[
    [['GET','HEAD'],['/api/health','/api/auth','/api/state','/api/qr','/api/contacts','/api/groups','/api/messages','/api/jobs','/api/runs','/api/export']],
    ['POST',['/api/setup','/api/login','/api/logout','/api/connect','/api/disconnect','/api/token','/api/groups/refresh','/api/demo/incoming','/api/targets','/api/jobs/preview','/api/jobs','/api/chatbot/ollama/models','/api/chatbot/test','/api/chatbot/summary/preview','/api/chatbot/knowledge/inspect','/api/chatbot/claude-key']],
    ['PUT',['/api/settings','/api/password','/api/jobs/:id','/api/chatbot/chats/:jid']],
    ['DELETE',['/api/session','/api/messages','/api/targets/:jid','/api/jobs/:id','/api/chatbot/claude-key','/api/chatbot/chats/:jid']],
    ['POST',['/api/jobs/:id/:action','/api/chatbot/followups/:id/:action']]
  ];
  for(const [method,urls] of routes)for(const url of urls){const schema={};if(['POST','PUT'].includes(method))schema.body=objectSchema;if(url.includes(':')){schema.params={type:'object',properties:Object.fromEntries([...url.matchAll(/:([a-z]+)/g)].map(match=>[match[1],{type:'string',minLength:1,maxLength:120}])),required:[...url.matchAll(/:([a-z]+)/g)].map(match=>match[1]),additionalProperties:false};}web.route({method,url,schema,handler});}
  for(const url of ['/','/*']){web.route({method:['GET','HEAD','DELETE','OPTIONS'],url,handler});web.route({method:['POST','PUT','PATCH'],url,schema:{body:objectSchema},handler});}
  try{await web.listen({port,host:'127.0.0.1'});}catch(error){await store.close();throw error;}actualPort=server.address().port;
  await chatbot.apply();
  await provider.resumeOnStartup?.();
  const timer=setInterval(()=>jobs.tick().catch(()=>{}),2000);timer.unref();
  const ageTimer=setInterval(()=>sessionMonitor.tick().catch(()=>{}),60000);ageTimer.unref();
  const close=async()=>{if(closing)return;closing=true;clearInterval(timer);clearInterval(ageTimer);await chatbot.stop();provider.disconnect();await web.close();await store.close();};
  return {server,framework:web,store,provider,jobs,sessionMonitor,chatbot,port:actualPort,directory,close};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {const app=await createApplication();console.log(`WhatsApp Auto is ready: http://127.0.0.1:${app.port}\nAutomatic resume defaults off; enabled confirmed live sessions may resume scheduled jobs.\nPrivate state: ${app.directory}`);for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>app.close().then(()=>process.exit(0)));}
  catch(error){console.error(`Startup failed: ${error.message}`);process.exitCode=1;}
}
