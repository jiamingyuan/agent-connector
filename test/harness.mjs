// Runs the real bridge against a fake lark-cli and a fake Claude Code in a temporary directory.
// Events are delivered one at a time: each waits until every earlier event has been answered.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

// The entry file plus the hub and every adapter folder (<name>-agent/, <name>-channel/).
const sourceDir = path.dirname(fileURLToPath(new URL('../bridge.mjs', import.meta.url)));
export const sources = ['bridge.mjs', 'core', ...(await fs.readdir(sourceDir)).filter(name => /-(agent|channel)$/.test(name))];

export async function copySources(root) {
  for (const name of sources) await fs.cp(path.join(sourceDir, name), path.join(root, name), { recursive: true });
}

// A fake CLI the bridge can start on any system: a script with a Node.js shebang, or on Windows
// (which has no shebangs) a .cjs file, which the bridge runs under Node.js.
export async function fakeBin(root, name, source) {
  const file = path.join(root, process.platform === 'win32' ? `${name}.cjs` : name);
  await fs.writeFile(file, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  return file;
}

// Stops a bridge that was started with an 'ipc' channel. Windows has no SIGTERM: kill() there would
// leave the bridge's own child processes running in the test folder.
export async function stopBridge(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  if (process.platform === 'win32' && child.connected) child.send({ type: 'shutdown' }); else child.kill('SIGTERM');
  await closed;
}
export const removeDir = dir => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

export const privateEvent = { type: 'im.message.receive_v1', sender_type: 'user', sender_id: 'ou_owner', message_type: 'text',
  chat_type: 'p2p', chat_id: 'oc_private' };

// build(root) writes any fixtures and returns { events, config, state, env, failSummary }. Events get
// message IDs om_step_<index> and a fresh create_time; an event with `profile` reaches only the bot
// that listens with that lark-cli profile (default: fake), and each reply records the profile that sent it. Returns what the bridge sent and ran.
export async function runBridge(t, build) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lark-bridge-test-')));
  let child;
  t.after(async () => {
    await stopBridge(child);
    await removeDir(root);
  });
  const { events, config = {}, state = { sessions: {}, seen: [], outbox: [] }, env = {}, failSummary = [], driveDenied = false, expectReplies = events.length } = await build(root);
  await copySources(root);
  await fs.mkdir(path.join(root, 'runtime'), { recursive: true });
  await fs.writeFile(path.join(root, 'runtime/state.json'), JSON.stringify(state));
  await fs.writeFile(path.join(root, 'events.json'), JSON.stringify(events.map((event, index) => ({ message_id: `om_step_${index}`, ...event }))));
  await fs.writeFile(path.join(root, 'fake.json'), JSON.stringify({ failSummary, driveDenied }));
  const fakeLark = await fakeBin(root, 'lark', `const fs=require('fs'),path=require('path'),root=__dirname,args=process.argv.slice(2),profile=args[args.indexOf('--profile')+1];
if(args.includes('consume')){
 process.stderr.write('[event] ready event_key=im.message.receive_v1\\n');
 const events=JSON.parse(fs.readFileSync(path.join(root,'events.json'),'utf8'));let next=0;
 setInterval(()=>{
  let answered=0;try{answered=fs.readFileSync(path.join(root,'replies.jsonl'),'utf8').trim().split('\\n').filter(Boolean).length;}catch{}
  if(next<events.length&&answered>=next){const {profile:to='fake',...event}=events[next];if(to===profile)console.log(JSON.stringify({...event,create_time:String(Date.now())}));next++;}
 },25);
 process.stdin.resume();process.stdin.on('end',()=>process.exit(0));
}else{
 if(args.includes('reactions')&&args.includes('create')){fs.appendFileSync(path.join(root,'reactions.jsonl'),JSON.stringify({id:JSON.parse(args[args.indexOf('--params')+1]).message_id,emoji:JSON.parse(args[args.indexOf('--data')+1]).reaction_type.emoji_type})+'\\n');}
 if(args.includes('im')&&args.includes('images')&&args.includes('create')){
  // Uploads a message image; the fake key carries the image's content, so tests can tell them apart.
  const spec=args[args.indexOf('--file')+1],name=spec.slice(spec.indexOf('=')+1);
  if(path.isAbsolute(name)||process.cwd().startsWith('/root'))return console.log(JSON.stringify({ok:false,error:{type:'validation',subtype:'invalid_argument'}}));
  const content=fs.readFileSync(name,'utf8');
  if(content.startsWith('BAD-'))return console.log(JSON.stringify({ok:false,error:{type:'api',code:234011,message:'image format not supported'}}));
  fs.appendFileSync(path.join(root,'uploads.jsonl'),JSON.stringify({fileType:'image',fileName:name,content:content.slice(0,40)})+'\\n');
  return console.log(JSON.stringify({ok:true,data:{image_key:'img_v3_fake_'+content.slice(0,10)}}));
 }
 if(args.includes('im')&&args.includes('files')&&args.includes('create')){
  // Uploads a file for a later message; like lark-cli, the path is cwd-relative and outside /root.
  const spec=args[args.indexOf('--file')+1],name=spec.slice(spec.indexOf('=')+1),data=JSON.parse(args[args.indexOf('--data')+1]);
  if(path.isAbsolute(name)||process.cwd().startsWith('/root'))return console.log(JSON.stringify({ok:false,error:{type:'validation',subtype:'invalid_argument'}}));
  fs.appendFileSync(path.join(root,'uploads.jsonl'),JSON.stringify({fileType:data.file_type,fileName:data.file_name,content:fs.readFileSync(name,'utf8').slice(0,40)})+'\\n');
  return console.log(JSON.stringify({ok:true,data:{file_key:'file_v3_fake_'+data.file_name}}));
 }
 if(args.includes('+messages-reply')&&args.includes('--file')){
  // Like lark-cli: the file must be cwd-relative and outside /root, or an uploaded file's key.
  const name=args[args.indexOf('--file')+1];
  if(name.startsWith('file_')){fs.appendFileSync(path.join(root,'replies.jsonl'),JSON.stringify({id:args[args.indexOf('--message-id')+1],profile,format:'file',text:name,byKey:true})+'\\n');return console.log(JSON.stringify({ok:true,data:{}}));}
  if(path.isAbsolute(name)||name.includes('..')||process.cwd().startsWith('/root'))return console.log(JSON.stringify({ok:false,error:{type:'validation',subtype:'invalid_argument'}}));
  // Like lark-cli 1.0.99: a progress line on stderr, then the error. It uploads .mp4 as a video,
  // which Feishu refuses in a file message; FLAKY files stand for a failure that does not go away.
  const fail=error=>{fs.writeSync(2,'uploading file: '+name+'\\n'+JSON.stringify({ok:false,identity:'bot',error},null,2)+'\\n');process.exit(1);};
  if(/\\.(mp4|opus)$/i.test(name))fail({type:'api',subtype:'unknown',code:230055,message:'The type of file upload does not match the type of message being sent.'});
  if(name.startsWith('FLAKY'))fail({type:'network',subtype:'unknown',code:99991400,message:'connection reset'});
  if(name.startsWith('REFUSED'))fail({type:'api',subtype:'unknown',code:230055,message:'The type of file upload does not match the type of message being sent.'});
  fs.appendFileSync(path.join(root,'replies.jsonl'),JSON.stringify({id:args[args.indexOf('--message-id')+1],profile,...(args.includes('--reply-in-thread')?{thread:true}:{}),format:'file',text:name,cwd:process.cwd(),content:fs.readFileSync(name,'utf8').slice(0,40)})+'\\n');
  return console.log(JSON.stringify({ok:true,data:{}}));
 }
 if(args.includes('+messages-reply')&&args.includes('--msg-type')){
  const card=JSON.parse(args[args.indexOf('--content')+1]);
  if(card.header?.title?.content==='REJECT-CARD')return console.log(JSON.stringify({ok:false,error:{type:'api',code:230099,subtype:'invalid_card'}}));
  fs.appendFileSync(path.join(root,'replies.jsonl'),JSON.stringify({id:args[args.indexOf('--message-id')+1],profile,...(args.includes('--reply-in-thread')?{thread:true}:{}),format:'card',card,text:card.body.elements.filter(e=>e.tag==='markdown').map(e=>e.content).join('\\n')})+'\\n');
  return console.log(JSON.stringify({ok:true,data:{}}));
 }
 if(args.includes('+messages-reply')){const flag=args.includes('--markdown')?'--markdown':'--text';
  fs.appendFileSync(path.join(root,'replies.jsonl'),JSON.stringify({id:args[args.indexOf('--message-id')+1],profile,...(args.includes('--reply-in-thread')?{thread:true}:{}),format:flag.slice(2),text:args[args.indexOf(flag)+1]})+'\\n');}
 if(args.includes('+upload')&&args.includes('drive')){
  // Like lark-cli: cwd-relative file outside /root; the app may lack the Drive scopes.
  const name=args[args.indexOf('--file')+1];
  if(path.isAbsolute(name)||process.cwd().startsWith('/root'))return console.log(JSON.stringify({ok:false,error:{type:'validation',subtype:'invalid_argument'}}));
  const denied=JSON.parse(fs.readFileSync(path.join(root,'fake.json'),'utf8')).driveDenied;
  if(denied==='size')return console.log(JSON.stringify({ok:false,error:{type:'api',subtype:'quota_exceeded',code:1061043,message:'file size beyond limit.'}}));
  if(denied)return console.log(JSON.stringify({ok:false,error:{type:'authorization',subtype:'app_scope_not_applied',message:'missing drive:file:upload'}}));
  fs.appendFileSync(path.join(root,'drive.jsonl'),JSON.stringify({op:'upload',name,size:fs.statSync(name).size,cwd:process.cwd()})+'\\n');
  return console.log(JSON.stringify({ok:true,data:{file_token:'boxcnfake',file_name:name,url:'https://example.feishu.cn/file/boxcnfake'}}));
 }
 if(args.includes('permission.members')){
  fs.appendFileSync(path.join(root,'drive.jsonl'),JSON.stringify({op:'grant',params:JSON.parse(args[args.indexOf('--params')+1]),data:JSON.parse(args[args.indexOf('--data')+1]),yes:args.includes('--yes')})+'\\n');
  return console.log(JSON.stringify({ok:true,data:{}}));
 }
 if(args.includes('+messages-mget')){
  // Messages a test put in quoted.json, rendered the way lark-cli renders them.
  const ids=args[args.indexOf('--message-ids')+1].split(',');let known={};try{known=JSON.parse(fs.readFileSync(path.join(root,'quoted.json'),'utf8'));}catch{}
  return console.log(JSON.stringify({ok:true,data:{messages:ids.filter(id=>known[id]).map(id=>({message_id:id,...known[id]}))}}));
 }
 if(args.includes('+messages-resources-download')){
  // Like lark-cli 1.0.98: relative --output under the working directory, absolute saved_path, refuses /root.
  if(process.cwd().startsWith('/root'))return console.log(JSON.stringify({ok:false,error:{type:'validation',subtype:'invalid_argument',message:'protected by the built-in denylist'}}));
  const type=args[args.indexOf('--type')+1],key=args[args.indexOf('--file-key')+1];
  const saved=path.join(process.cwd(),args[args.indexOf('--output')+1]+(type==='file'?'.bin':'.png'));
  fs.writeFileSync(saved,type==='file'?Buffer.from('content of '+key):Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]));
  fs.appendFileSync(path.join(root,'downloads.jsonl'),JSON.stringify({key,type,cwd:process.cwd()})+'\\n');
  return console.log(JSON.stringify({ok:true,data:{saved_path:saved,size_bytes:12}}));
 }
 console.log(JSON.stringify({ok:true,data:{}}));
}
`);
  const fakeAgent = await fakeBin(root, 'claude', `const fs=require('fs'),path=require('path'),root=__dirname,args=process.argv.slice(2);let input='';
const {failSummary}=JSON.parse(fs.readFileSync(path.join(root,'fake.json'),'utf8'));
process.stdin.on('data',x=>input+=x);process.stdin.on('end',()=>{
 const index=args.indexOf('--resume'),resumed=index<0?null:args[index+1],summary=args.includes('--fork-session');
 const mode=args.includes('--permission-mode')?args[args.indexOf('--permission-mode')+1]:null;
 if(args.includes('--system-prompt')&&input==='Reply with OK only.'){const model=args[args.indexOf('--model')+1];fs.appendFileSync(path.join(root,'checks.jsonl'),JSON.stringify({model,args})+'\\n');if(/no-such|\\./.test(model)){const t="There's an issue with the selected model ("+model+"). It may not exist or you may not have access to it.";console.log(JSON.stringify({type:'assistant',error:'model_not_found',api_error_status:404,message:{model:'<synthetic>',content:[{type:'text',text:t}]}}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:true,api_error_status:404,result:t}));process.exit(1);}console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));return;}
 if(!args.includes('--permission-mode')&&!summary&&input==='/usage'){fs.appendFileSync(path.join(root,'usage.jsonl'),JSON.stringify({args,cwd:process.cwd()})+'\\n');console.log(JSON.stringify({type:'result',subtype:'success',session_id:'u',result:'Current session: 14% used'}));return;}
 if(input.startsWith('/rename')){
  // Like Claude Code: '/rename <name>' sets it, a bare '/rename' generates one.
  const name=input.slice('/rename'.length).trim()||'auto-name';
  fs.appendFileSync(path.join(root,'renames.jsonl'),JSON.stringify({args,resumed,input,cwd:process.cwd()})+'\\n');
  console.log(JSON.stringify({type:'system',subtype:'init',session_id:resumed}));
  console.log(JSON.stringify({type:'system',subtype:'session_title_changed',session_id:resumed}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:resumed,result:'Session renamed to: '+name,local_command:'rename'}));return;
 }
 if(input.startsWith('/compact')){
  fs.appendFileSync(path.join(root,'compacts.jsonl'),JSON.stringify({args,resumed,input,cwd:process.cwd()})+'\\n');
  console.log(JSON.stringify({type:'system',subtype:'init',session_id:resumed}));
  console.log(JSON.stringify({type:'system',subtype:'compact_boundary',session_id:resumed,compact_metadata:{trigger:'manual',pre_tokens:22102,post_tokens:7304}}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:resumed,result:''}));return;
 }
 const session=summary?'fork-'+process.pid:(resumed||'new-'+process.pid);
 // With --input-format stream-json the input is one user message whose content carries the images.
 let images=0,text=input;
 if(args.includes('--input-format')){const m=JSON.parse(input).message;images=m.content.filter(b=>b.type==='image').length;text=m.content.find(b=>b.type==='text').text;}
 fs.appendFileSync(path.join(root,'calls.jsonl'),JSON.stringify({args,resumed,summary,mode,cwd:process.cwd(),input:text,images,entrypoint:process.env.CLAUDE_CODE_ENTRYPOINT})+'\\n');
 const outbox=(/\\[桥接回传文件\\]\\n[^\\n]*?请保存到这个目录：([^\\n]+?)。本轮结束后/.exec(text)||[])[1];
 if(outbox&&text.startsWith('MAKE-FILES')){
  fs.writeFileSync(path.join(outbox,'report.md'),'# report');fs.writeFileSync(path.join(outbox,'empty.txt'),'');
  fs.writeFileSync(path.join(outbox,'big.bin'),'');fs.truncateSync(path.join(outbox,'big.bin'),31*1024*1024);
  fs.symlinkSync('/etc/hostname',path.join(outbox,'link'));
 }
 if(outbox&&text.startsWith('MAKE-SIX'))for(let i=1;i<=6;i++)fs.writeFileSync(path.join(outbox,'f'+i+'.txt'),'file '+i);
 if(outbox&&text.startsWith('MAKE-VIDEO'))fs.writeFileSync(path.join(outbox,'clip.mp4'),'fake video');
 if(outbox&&text.startsWith('MAKE-PICS')){fs.writeFileSync(path.join(outbox,'a.png'),'pic-a');fs.writeFileSync(path.join(outbox,'b.png'),'pic-b');fs.writeFileSync(path.join(outbox,'c.png'),'BAD-c');fs.writeFileSync(path.join(outbox,'notes.md'),'# notes');}
 if(outbox&&text.startsWith('MAKE-FLAKY'))fs.writeFileSync(path.join(outbox,'FLAKY.bin'),'never goes out');
 if(outbox&&text.startsWith('MAKE-REFUSED'))fs.writeFileSync(path.join(outbox,'REFUSED.pdf'),'refused by Feishu');
 if(text.startsWith('LIMIT-ME')){
  console.log(JSON.stringify({type:'system',subtype:'init',session_id:session}));
  console.log(JSON.stringify({type:'assistant',error:'rate_limit',session_id:session,message:{role:'assistant',content:[{type:'text',text:"You've hit your 5-hour limit · resets 5am (UTC)"}]}}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:true,session_id:session,result:"You've hit your 5-hour limit · resets 5am (UTC)"}));
  process.exit(1);
 }
 if(summary&&failSummary.some(prefix=>resumed.startsWith(prefix)))process.exit(1);
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:session,model:'claude-opus-5-5'}));
 if(!summary){
  console.log(JSON.stringify({type:'rate_limit_event',rate_limit_info:{unifiedWindows:{five_hour:{utilization:0.3,resetsAt:4102487400},seven_day:{utilization:0.85,resetsAt:4102693200}}}}));
  console.log(JSON.stringify({type:'assistant',parent_tool_use_id:null,session_id:session,message:{model:'claude-opus-5-5',usage:{input_tokens:2,cache_creation_input_tokens:14743,cache_read_input_tokens:41832,output_tokens:4},content:[{type:'text',text:'…'}]}}));
 }
 console.log(JSON.stringify({type:'result',subtype:'success',session_id:session,usage:summary?undefined:{input_tokens:4,cache_creation_input_tokens:14800,cache_read_input_tokens:60129,output_tokens:1234},result:summary?'- 目标：重构 alpha':text.startsWith('MAKE-PICS')?'看图：![图一](a.png) 结束':'answer in '+path.basename(process.cwd())}));
});
`);
  await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({
    backend: 'claude', profile: 'fake', ownerOpenId: 'ou_owner', botName: 'Cora', larkBin: fakeLark, claudeBin: fakeAgent,
    replyFormat: 'markdown', workspace: root, sessionDir: root, maxEventAgeMs: 300_000, turnTimeoutMs: 10_000, offerSelfTest: false, ...config,
  }));
  child = spawn(process.execPath, [path.join(root, 'bridge.mjs')], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, ...env } });
  let diagnostic = '';
  child.stdout.on('data', d => diagnostic += d);
  child.stderr.on('data', d => diagnostic += d);
  const readLines = async file => {
    try { return (await fs.readFile(path.join(root, file), 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  };
  let replies = [];
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    replies = await readLines('replies.jsonl');
    if (replies.length >= expectReplies) break;
    if (child.exitCode !== null) assert.fail(diagnostic);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(replies.length, expectReplies, diagnostic);
  // One reply per event, in order, unless the test expects extra replies (such as files sent back).
  if (expectReplies === events.length) assert.deepEqual(replies.map(r => r.id), events.map((_, index) => `om_step_${index}`));
  // Split each reply into its header line (session name and mode) and the body.
  replies = replies.map(reply => {
    const match = /^(\*\*[^\n]*\*\*(?: -- [^\n]*)?|【[^\n]*】(?: -- [^\n]*)?)\n([\s\S]*)$/.exec(reply.text);
    return match ? { ...reply, head: match[1], text: match[2], raw: reply.text } : { ...reply, head: null, raw: reply.text };
  });
  return { root, replies, calls: await readLines('calls.jsonl'), drive: await readLines('drive.jsonl'), uploads: await readLines('uploads.jsonl'), reactions: await readLines('reactions.jsonl'), checks: await readLines('checks.jsonl'), state: JSON.parse(await fs.readFile(path.join(root, 'runtime/state.json'), 'utf8')) };
}
