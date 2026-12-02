import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {StudentActivity} from '../src/student-activity.mjs';
import {LocalStore} from '../src/store.mjs';

test('시청 신호 전송 실패 뒤 학생 기록을 처음부터 순서대로 다시 전송한다',async()=>{
 const source=await readFile(new URL('../public/presence.js',import.meta.url),'utf8');
 const requests=[];
 let respond;
 const storage=new Map();
 const ctx={crypto:{randomUUID:()=> 'client-test-123'},Date,document:{hidden:false,addEventListener(){}},window:{addEventListener(){}},
  signedStudent:{id:1},studentMode:true,accountReady:false,sessionStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
  fetch:(path,options)=>{requests.push({path,data:JSON.parse(options.body)});return new Promise(resolve=>{respond=resolve})}};
 runInNewContext(source,ctx);
 const sent=ctx.sendStudentPresence();
 ctx.sendStudentPresence();
 assert.equal(requests.length,1);
 respond({ok:false,status:503});
 await sent;
 const retry=ctx.flushStudentActivity();
 assert.deepEqual(requests.map(r=>r.data.sequence),[1,1]);
 respond({ok:true});
 await new Promise(setImmediate);
 assert.deepEqual(requests.map(r=>r.data.sequence),[1,1,2]);
 respond({ok:true});
 await retry;
 assert.equal(storage.size,0);
});

test('응답이 늦게 도착해도 재생 시간과 전체 누적이 수집된 시각을 기준으로 남는다',async()=>{
 const store=new LocalStore(':memory:');
 const now=Date.parse('2026-12-02T00:02:00Z');
 const activity=new StudentActivity(store,()=>now);
 const student={id:1,name:'학생',class_name:'A'},video={id:'WatchVid001',title:'강의'},session={digest:'test'};
 try {
  const d={client_id:'client-test',sequence:1,state:'playing',visible:true,online:true,sampled_at:now-60000};
  await activity.mutate(session,student,d,video);
  await activity.mutate(session,student,{...d,sequence:2,state:'paused',sampled_at:now-40000},video);
  const report=await activity.report({scope:'all'});
  assert.equal(report.students[0].watched_seconds,20);
  assert.equal(report.from,'2026-12-02');
  await store.put('settings',{key:'youtube_student_activity_2026-10-27_1_test',value:{day:'2026-10-27',student_id:1,name:'학생',class_name:'A',visits:[]}});
  assert.equal((await activity.report({scope:'all'})).from,'2026-10-27');
 } finally {store.close()}
});

test('종료 시 전송 중인 신호와 마지막 시청 신호를 한 요청에 보낸다',async()=>{
 const source=await readFile(new URL('../public/presence.js',import.meta.url),'utf8'),requests=[],handlers={};
 const ctx={crypto:{randomUUID:()=> 'client-test-123'},Date,document:{hidden:false,addEventListener(){}},
  window:{addEventListener:(name,handler)=>handlers[name]=handler},signedStudent:{id:1},studentMode:true,accountReady:false,
  fetch:(path,options)=>{requests.push({path,options,data:JSON.parse(options.body)});return new Promise(()=>{})}};
 runInNewContext(source,ctx);
 ctx.sendStudentPresence();
 handlers.pagehide();
 assert.equal(requests.length,2);
 assert.equal(requests[1].options.keepalive,true);
 assert.deepEqual(requests[1].data.items.map(item=>[item.sequence,item.student_id,item.online]),[[1,1,true],[2,1,false]]);
});

test('느린 기기 시계에서도 로그인 학생과 일치하는 재생만 종료 일괄 요청으로 저장한다',async()=>{
 const {createApp}=await import('../src/server.mjs');
 const store=new LocalStore(':memory:'),cfg={origin:'http://127.0.0.1',sessionSecret:'test',adminCode:'2424',driver:'sqlite'};
 const app=createApp(cfg,store);
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 cfg.origin='http://127.0.0.1:'+app.address().port;
 const post=(path,body,cookie)=>fetch(cfg.origin+path,{method:'POST',headers:{'Content-Type':'application/json','Origin':cfg.origin,'X-AXIS-Request':'1',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});
 try{
  await store.put('students',{id:1,name:'테스트',class_name:'A',phone:'01011112222',active:true});
  const video_id='WatchVid001';
  await store.saveVideo({id:video_id,title:'테스트 영상',published:true,timeline:[],added_at:1},['A']);
  const cookie=(await post('/api/login',{phone:'01011112222'})).headers.get('set-cookie');
  const now=Date.now()-11*60000;
  const d={student_id:1,client_id:'client-test',sequence:1,state:'playing',visible:true,online:true,video_id,sampled_at:now-20000,sample_age_ms:20000};
  assert.equal((await post('/api/presence',{...d,student_id:2},cookie)).status,403);
  const items=[{...d,student_id:2},d,{...d,sequence:2,sampled_at:now,sample_age_ms:0,online:false}];
  for(let i=0;i<2;i++)assert.equal((await post('/api/presence',{items},cookie)).status,200);
  const saved=await new StudentActivity(store).report({scope:'all'});
  assert.equal(saved.total_visits,1);
  assert.equal(saved.students[0].watched_seconds,20);
  assert.equal(saved.visits[0].end_reason,'closed');
 }finally{
  await new Promise(resolve=>app.close(resolve));
  store.close();
 }
});
