import {StudentTools} from './student-tools.mjs';
import {AIUsage} from './ai-usage.mjs';
import {LearningWorkspace} from './learning-workspace.mjs';
import {StudentActivity} from './student-activity.mjs';
import { YouTubeTimelineComments,timelineCommentText } from './youtube-comments.mjs';
import { StudentPresence } from './presence.mjs';
import { TimelineQueue } from './timeline-queue.mjs';
import http from 'node:http';
import { createHash,createHmac,randomBytes,timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { TextbookLibrary,LocalBookFiles,SupabaseBookFiles,MAX_PDF_BYTES } from './textbooks.mjs';
import { resolve,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';
import { LocalStore,SupabaseStore,StoreError } from './store.mjs';
import { cleanCurriculum,buildCurriculum,curriculumKey,koreaToday } from './curriculum.mjs';
import { summarizeTeachingStyles } from './teaching-style.mjs';
import { normalizeSchedule,daysForSchedule } from './schedules.mjs';
import { canonicalClassName,mergeClassAliases,titleClassAlias } from './classes.mjs';
import { YouTubeConnection,publicSettings,youtubeYear } from './youtube.mjs';
import { TimelineAI,timelineFingerprint,parseCaptions,withoutSmalltalk } from './timeline-ai.mjs';
import { YouTubeAutoImport } from './youtube-auto.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../public');
const assets=new Map([['/','index.html'],...['index.html','motion-vendor.js','motion-LICENSE.txt','ui-motion.js','search.js','app.js','accounts.js','teacher.js','workbench.js','production.js','timeline-ai.js','presence.js','student-records.js','student-tools.js','learning.js','timeline-batch.js','curriculum.js','textbooks.js','style.css'].map(f=>['/'+f,f])]);
const hash=s=>createHash('sha256').update(s).digest('hex');
const clean=(v,max=300)=>String(v??'').trim().slice(0,max);
const check=(ok,message='입력 내용을 확인해주세요.',status=400)=>{if(!ok){const e=new Error(message);e.status=status;throw e}};
const phone=v=>{const p=clean(v).replace(/[^0-9]/g,'');check(/^010\d{8}$/.test(p),'휴대폰 번호 11자리를 입력해주세요.');return p};
function publicVideo(v,favorite=false){return Object.fromEntries([...['id','title','class_name','book','subject','unit','added_at','timeline','youtube_published_at'].map(k=>[k,k==='timeline'?withoutSmalltalk(v[k]):v[k]]),['favorite',favorite],['is_new',Date.now()/1000-v.added_at<604800]])}
function cleanRows(rows){check(Array.isArray(rows)&&rows.length<=500);return withoutSmalltalk(rows).map(r=>{check(Array.isArray(r)&&r.length===5);const [n,p,t,,sec]=r;check(clean(t)&&Number.isInteger(sec)&&sec>=0&&sec<=86400&&Number.isInteger(Number(p||0))&&Number(p||0)>=0&&Number(p||0)<=10000);const label=sec>=3600?`${Math.floor(sec/3600)}:${String(Math.floor(sec%3600/60)).padStart(2,'0')}:${String(sec%60).padStart(2,'0')}`:`${String(Math.floor(sec/60)).padStart(2,'0')}:${String(sec%60).padStart(2,'0')}`;return[clean(n,30),Number(p||0),clean(t,200),label,sec]})}
async function body(req,max=100000){let n=0;const chunks=[];for await(const c of req){n+=c.length;check(n<=max,'입력 내용이 너무 길어요.',413);chunks.push(c)}let d;try{d=JSON.parse(Buffer.concat(chunks).toString()||'{}')}catch{check(false,'입력 형식을 확인해주세요.')}check(d&&typeof d==='object'&&!Array.isArray(d));return d}
function cookieToken(req,role){const name=role==='teacher'?'axis_admin':'axis_student';return (req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1)||''}

export function createApp(cfg,store,options={}){
 const youtube=new YouTubeConnection(cfg,store,options.youtubeFetch);
 const youtubeAuto=new YouTubeAutoImport(cfg,store,youtube);
 const aiUsage=new AIUsage(store),studentTools=new StudentTools(store);
 const timelineAI=new TimelineAI(cfg,aiUsage.wrap(options.aiFetch),{cache:{get:async key=>(await store.all('settings',{key:'youtube_timeline_chunk_'+key}))[0]?.value,set:async(key,value)=>store.put('settings',{key:'youtube_timeline_chunk_'+key,value})}});
 const presence=new StudentPresence();
 const activity=new StudentActivity(store);
 const timelineComments=new YouTubeTimelineComments(store,youtube);
 async function analyzeTimeline(d){
    const id=clean(d.id,11),video=(await store.all('videos',{id}))[0];check(video,'영상을 찾을 수 없어요.',404);
    check(!video.timeline_draft?.length||d.replace_draft===true,'기존 초안 교체에 동의한 뒤 다시 실행해주세요.');
    const fingerprint=timelineFingerprint(video),result=await timelineAI.analyze(d.captions,video);
    const latest=(await store.all('videos',{id}))[0];check(latest,'분석 중 영상이 삭제됐어요. 결과를 저장하지 않았어요.',404);
    check(timelineFingerprint(latest)===fingerprint,'분석 중 타임라인이 변경되어 결과를 덮어쓰지 않았어요.',412);
    const analysis={created_at:new Date().toISOString(),model:result.model,source:d.source==='youtube'?'youtube':'file',evidence:result.evidence,needs_check:result.needs_check,cue_count:result.cue_count,chunk_count:result.chunk_count,api_calls:result.api_calls,cached_chunk_count:result.cached_chunk_count,split_count:result.split_count,skipped_count:result.skipped_count||0,aligned_count:result.aligned_count||0,usage:result.usage};
    await store.patch('videos',{id},{timeline_draft:result.rows,reviewed:false});
    await store.put('settings',{key:'youtube_timeline_analysis_'+id,value:analysis});
    return {rows:result.rows,analysis};
 }
 const timelineQueue=new TimelineQueue(store,async job=>{
  const video=(await store.all('videos',{id:job.video_id}))[0];
  if(!video)return {skipped:true,reason:'삭제된 영상이라 건너뛰었어요.'};
  if(video.timeline_draft?.length||video.timeline?.length)return {skipped:true,reason:'이미 타임라인이나 초안이 있어 건너뛰었어요.'};
  await aiUsage.available();
  const caption=await youtube.downloadCaptions(video.id);
  return analyzeTimeline({id:video.id,captions:caption.text,source:'youtube'});
 },()=>timelineAI.busy);
 const books=new TextbookLibrary(store,options.bookFiles||(cfg.driver==='supabase'?new SupabaseBookFiles(cfg.supabaseUrl,cfg.supabaseKey,options.storageFetch):new LocalBookFiles(resolve(dirname(cfg.dbPath||resolve('.private/pulilog.sqlite3')),'textbooks'))));
 const learning=new LearningWorkspace(cfg,store,youtube,books,aiUsage.wrap(options.learningFetch||options.aiFetch),()=>timelineAI.busy||timelineQueue.running);
 const oauthCookie=(value,expire=false)=>`pl_youtube_state=${value}; Path=/api/youtube/callback; HttpOnly; SameSite=Lax; Max-Age=${expire?0:600}${cfg.production?'; Secure':''}`;
 const send=(res,status,data,cookie)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8',...(cookie?{'Set-Cookie':cookie}:{})});res.end(JSON.stringify(data))};
 const cookie=(role,token,remember=false,expire=false)=>`${role==='teacher'?'axis_admin':'axis_student'}=${token}; Path=/; HttpOnly; SameSite=Strict${cfg.production?'; Secure':''}${expire?'; Max-Age=0':remember?'; Max-Age=2592000':''}`;
 async function session(req,role){const token=cookieToken(req,role);if(!token)return null;const row=(await store.all('sessions',{digest:hash(token),role}))[0];if(!row||row.expires<=Date.now()/1000){if(row)await store.del('sessions',{digest:row.digest});return null}if(role==='teacher')return row;const s=(await store.all('students',{id:row.student_id}))[0];return s?.active?s:null}
 async function sessionRecord(req){return {digest:hash(cookieToken(req,'student'))}}
 async function requireRole(req,role='student'){const s=await session(req,role);check(s,'로그인이 필요해요.',401);return s}
 async function newSession(role,student_id=null,remember=false){const token=randomBytes(32).toString('base64url');await store.put('sessions',{digest:hash(token),role,student_id,expires:Date.now()/1000+(remember?2592000:43200)});return cookie(role,token,remember)}
 async function rate(req,path){const remote=cfg.trustProxy?clean(req.headers['x-forwarded-for']).split(',').at(-1).trim():req.socket.remoteAddress;const key=createHmac('sha256',cfg.sessionSecret).update(path+':'+remote).digest('hex');check(await store.consumeRate(key,15,60),'잠시 후 다시 시도해주세요.',429)}
 async function allowedVideos(s){
  const [relations,videos,settings]=await Promise.all([store.all('video_classes',{class_name:s.class_name}),store.all('videos'),store.all('settings',{key:'youtube_video_dates'})]);
  const ids=new Set(relations.map(r=>r.video_id)),dates=settings[0]?.value||{};
  const publishedTime=v=>{const time=Date.parse(dates[v.id]);return Number.isFinite(time)?time:0};
  return videos.filter(v=>v.published&&ids.has(v.id)).sort((a,b)=>publishedTime(b)-publishedTime(a)||b.added_at-a.added_at||a.id.localeCompare(b.id)).map(v=>({...v,youtube_published_at:Number.isFinite(Date.parse(dates[v.id]))?dates[v.id]:null}));
 }
 const app=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');res.setHeader('X-Frame-Options','DENY');res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' https://www.youtube.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://i.ytimg.com; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  if(cfg.production)res.setHeader('Strict-Transport-Security','max-age=31536000');
  try{
   const url=new URL(req.url,cfg.origin),path=url.pathname;
   if(req.method==='GET'&&path==='/api/youtube/callback'){
    const state=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('pl_youtube_state='))?.slice(17)||'';
    let outcome='connected';try{await youtube.finish(url.searchParams,state)}catch{outcome='failed'}
    if(outcome==='connected'){
     try{await youtubeAuto.resumeAfterAuthorization()}catch{/* The import error is recorded in the automatic import status. */}
    }
    res.writeHead(303,{Location:cfg.origin+'/?youtube='+outcome+'#settings','Set-Cookie':oauthCookie('',true)});return res.end();
   }
   if(req.method==='GET'&&path==='/healthz'){await store.all('settings',{key:'schema_version'});return send(res,200,{ok:true})}
   if(req.method==='POST'&&path==='/api/jobs/youtube-import'){
    check(req.headers.host===new URL(cfg.origin).host,'허용되지 않은 주소예요.',403);
    return send(res,200,await youtubeAuto.run(req.headers.authorization));
   }
   if(req.method==='GET'&&path==='/api/status')return send(res,200,{name:'풀이로그',database:cfg.driver,environment:cfg.production?'production':'development',youtube_connected:(await youtube.status()).connected,video_analysis_connected:false,timeline_analysis_configured:timelineAI.status().configured,demo_data:false});
   if(req.method==='GET'&&path==='/api/student/resume'){
    const student=await requireRole(req),id=url.searchParams.get('id');check((await allowedVideos(student)).some(v=>v.id===id),'이 반에서 볼 수 없는 영상이에요.',403);
    const resume=await studentTools.resume(student,id);return send(res,200,{resume:resume?{position_seconds:resume.position_seconds,ended:resume.ended,updated_at:resume.updated_at}:null});
   }
   if(req.method==='GET'&&path==='/api/teacher/questions'){await requireRole(req,'teacher');return send(res,200,{questions:await studentTools.questions()})}
   if(req.method==='GET'&&path==='/api/teacher/ai-usage'){await requireRole(req,'teacher');return send(res,200,await aiUsage.report())}
   if(req.method==='GET'&&path==='/api/session'){const s=await session(req,'student');return send(res,200,{student:s?{id:s.id,name:s.name,class_name:s.class_name}:null,teacher:!!await session(req,'teacher')})}
   if(req.method==='GET'&&path==='/api/videos'){const s=await requireRole(req);const fav=new Set((await store.all('favorites',{student_id:s.id})).map(f=>f.video_id));return send(res,200,{videos:(await allowedVideos(s)).map(v=>publicVideo(v,fav.has(v.id)))})}
   const pdfRoute=path.match(/^\/api\/teacher\/textbooks\/([0-9a-f-]+)\/file$/);
   if(req.method==='GET'&&pdfRoute){
    await requireRole(req,'teacher');const {book,bytes}=await books.download(pdfRoute[1]);
    const headers={'Content-Type':'application/pdf','Content-Disposition':(url.searchParams.get('download')==='1'?'attachment':'inline')+'; filename="textbook.pdf"; filename*=UTF-8\'\''+encodeURIComponent(book.filename),'Accept-Ranges':'bytes','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'"};
    if(req.headers.range){
     const match=req.headers.range.match(/^bytes=(\d*)-(\d*)$/);let start=0,end=bytes.length-1;
     if(!match||!match[1]&&!match[2]){res.writeHead(416,{'Content-Range':'bytes */'+bytes.length});return res.end()}
     if(match[1]){start=Number(match[1]);if(match[2])end=Math.min(Number(match[2]),end)}else start=Math.max(0,bytes.length-Number(match[2]));
     if(start>=bytes.length||end<start){res.writeHead(416,{'Content-Range':'bytes */'+bytes.length});return res.end()}
     res.writeHead(206,{...headers,'Content-Length':end-start+1,'Content-Range':`bytes ${start}-${end}/${bytes.length}`});return res.end(bytes.subarray(start,end+1));
    }
    res.writeHead(200,{...headers,'Content-Length':bytes.length});return res.end(bytes);
   }
   if(req.method==='GET'&&path==='/api/teacher/learning'){await requireRole(req,'teacher');learning.kick();return send(res,200,await learning.state())}
   if(req.method==='GET'&&path==='/api/teacher/student-records'){await requireRole(req,'teacher');return send(res,200,await activity.report(Object.fromEntries(url.searchParams)))}
   if(req.method==='GET'&&path==='/api/teacher/presence'){
    await requireRole(req,'teacher');const [students,videos,sessions,relations]=await Promise.all([store.all('students',{},['id','name','class_name','active']),store.all('videos',{},['id','title','published']),store.all('sessions',{},['digest','role','expires']),store.all('video_classes')]);
    return send(res,200,{students:presence.snapshot(students,videos,sessions,relations)});
   }
   if(req.method==='GET'&&path==='/api/teacher/timeline/jobs'){await requireRole(req,'teacher');const jobs=await timelineQueue.list();timelineQueue.kick();return send(res,200,{jobs})}
   if(req.method==='GET'&&path==='/api/teacher/textbooks'){await requireRole(req,'teacher');return send(res,200,{books:await books.list({deleted:url.searchParams.get('deleted')==='1'})})}
   if(req.method==='GET'&&path==='/api/teacher/state'){
    await requireRole(req,'teacher');const [students,videos,relations,class_info,settings]=await Promise.all(['students','videos','video_classes','classes','settings'].map(t=>store.all(t)));
    const videoDates=settings.find(row=>row.key==='youtube_video_dates')?.value||{};
    const curricula=settings.filter(row=>row.key.startsWith('youtube_curriculum_')).map(row=>({...row.value,calculated:buildCurriculum(row.value,daysForSchedule(class_info.find(c=>c.name===row.value.class_name)?.schedule))}));
    const teachingStyles=summarizeTeachingStyles(settings.find(row=>row.key==='youtube_teaching_style_observations')?.value||[]);
    return send(res,200,{learning:await learning.state(),unclassified_count_since:settings.find(r=>r.key==='youtube_unclassified_count_since')?.value||null,textbooks:await books.list(),curricula,teaching_styles:teachingStyles,students:students.sort((a,b)=>a.id-b.id),classes:class_info.map(c=>c.name).sort(),class_info,settings:publicSettings(settings),youtube:{...await youtube.status(),timeline_comments_auto:await timelineComments.enabled(),auto_import:await youtubeAuto.status()},ai:timelineAI.status(),videos:videos.sort((a,b)=>b.added_at-a.added_at).map(v=>({...v,youtube_comment:settings.find(row=>row.key==='youtube_timeline_comment_'+v.id)?.value||null,ai_analysis:settings.find(row=>row.key==='youtube_timeline_analysis_'+v.id)?.value||null,youtube_year:youtubeYear(videoDates[v.id]),youtube_published_at:Number.isFinite(Date.parse(videoDates[v.id]))?videoDates[v.id]:null,is_new:Date.now()/1000-v.added_at<604800,classes:relations.filter(r=>r.video_id===v.id).map(r=>r.class_name),has_draft:v.timeline_draft!==null,timeline_draft:v.timeline_draft??v.timeline}))});
   }
   if(req.method==='GET'&&assets.has(path)){const file=assets.get(path);const contents=await readFile(resolve(ROOT,file));res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8'});return res.end(contents)}
   if(req.method!=='POST')return send(res,404,{error:'없는 페이지예요.'});
   check(req.headers['x-axis-request']==='1','앱에서 다시 시도해주세요.',403);
   check(!req.headers.origin||req.headers.origin===cfg.origin,'허용되지 않은 요청이에요.',403);
   check(req.headers.host===new URL(cfg.origin).host,'허용되지 않은 주소예요.',403);
   if(path==='/api/teacher/textbooks/upload'){
    await requireRole(req,'teacher');check(!books.uploading,'다른 PDF를 저장 중이에요. 잠시 후 다시 시도해주세요.',429);
    check(req.headers['content-type']?.split(';')[0]==='application/pdf','PDF 파일을 선택해주세요.');
    check(!req.headers['content-length']||Number(req.headers['content-length'])<=MAX_PDF_BYTES,'PDF는 50MB 이하로 선택해주세요.',413);
    books.uploading=true;try{let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;check(size<=MAX_PDF_BYTES,'PDF는 50MB 이하로 선택해주세요.',413);chunks.push(chunk)}return send(res,200,{book:await books.upload(Object.fromEntries(url.searchParams),Buffer.concat(chunks))})}finally{books.uploading=false}
   }
   const d=await body(req,path==='/api/teacher/timeline/analyze'?6*1024*1024:100000);
   if(path==='/api/login'||path==='/api/teacher/login'){
    await rate(req,path);
    if(path==='/api/teacher/login'){check(timingSafeEqual(Buffer.from(hash(String(d.code||''))),Buffer.from(hash(cfg.adminCode))),'선생님 접속 코드를 확인해주세요.',401);return send(res,200,{ok:true},await newSession('teacher'))}
    const s=(await store.all('students',{phone:phone(d.phone),active:true}))[0];check(s,'등록된 번호를 확인해주세요.',401);return send(res,200,{student:{id:s.id,name:s.name,class_name:s.class_name}},await newSession('student',s.id,d.remember===true));
   }
   if(path==='/api/student/question'){
    const student=await requireRole(req),video=(await allowedVideos(student)).find(v=>v.id===d.video_id);check(video,'이 반에서 볼 수 없는 영상이에요.',403);
    return send(res,200,await studentTools.ask(student,video,d));
   }
   if(path==='/api/presence'||path==='/api/student/youtube-open'){
    const student=await requireRole(req),studentSession=await sessionRecord(req),videosById=new Map();
    async function recordActivity(input,external){
     check(input&&typeof input==='object'&&!Array.isArray(input),'재생 정보가 올바르지 않아요.');
     check(input.student_id===undefined||input.student_id===student.id,'접속 학생이 바뀌었어요.',403);
     const videoId=String(input.video_id||'');let video=null;
     if(videoId){
      if(!videosById.has(videoId)){
       const [videos,relations]=await Promise.all([store.all('videos',{id:videoId},['id','title','published']),store.all('video_classes',{video_id:videoId,class_name:student.class_name})]);
       videosById.set(videoId,videos[0]?.published&&relations.length?videos[0]:null);
      }
      video=videosById.get(videoId);check(video,'이 반에서 볼 수 없는 영상이에요.',403);
     }
     if(external){
      check(video,'영상을 선택해주세요.');
      await activity.mutate(studentSession,student,input,video,{external:true});
     }else{
      presence.update(studentSession,student,input);
      await activity.mutate(studentSession,student,input,video);
      if(video)await studentTools.saveResume(student,input);
     }
    }
    if(path==='/api/presence'&&Array.isArray(d.items)){
     check(d.items.length<=300,'시청 기록을 다시 보내주세요.');
     for(const item of d.items){
      if(item?.student_id!==student.id)continue;
      try{await recordActivity(item,typeof item.event_id==='string')}
      catch(error){if(![400,403,404].includes(error.status))throw error}
     }
    }else await recordActivity(d,path==='/api/student/youtube-open');
    return send(res,200,{ok:true});
   }
   if(path==='/api/logout'||path==='/api/teacher/logout'){const role=path.includes('/teacher/')?'teacher':'student';const token=cookieToken(req,role);if(token){if(role==='student')await activity.logout({digest:hash(token)});presence.removeSession(hash(token));await store.del('sessions',{digest:hash(token)})}return send(res,200,{ok:true},cookie(role,'',false,true))}
   if(path==='/api/favorite'){const s=await requireRole(req);check((await allowedVideos(s)).some(v=>v.id===d.video_id),'이 반에서 볼 수 없는 영상이에요.',404);const value={student_id:s.id,video_id:d.video_id};if(d.favorite===true)await store.put('favorites',value);else await store.del('favorites',value);return send(res,200,{favorite:d.favorite===true})}
   const teacherSession=await requireRole(req,'teacher');
   if(path==='/api/teacher/learning/teacher')return send(res,200,{teacher:await learning.createTeacher(d.name)});
   if(path==='/api/teacher/learning/analyze')return send(res,202,await learning.enqueue(d.type,d));
   if(path==='/api/teacher/youtube/timeline-comments-setting'){check(typeof d.enabled==='boolean');await store.put('settings',{key:'youtube_timeline_comments_auto',value:d.enabled});return send(res,200,{ok:true})}
   if(path==='/api/teacher/youtube/timeline-comment'){
    const video=(await store.all('videos',{id:clean(d.id,11)}))[0];check(video,'영상을 찾지 못했어요.',404);
    if(d.preview===true)return send(res,200,{text:timelineCommentText(video.timeline||[])});
    return send(res,200,{comment:await timelineComments.sync(video)});
   }
   if(path==='/api/teacher/courses/count-since'){
    check(typeof d.since==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d.since)&&Number.isFinite(Date.parse(d.since))&&new Date(d.since).toISOString().slice(0,10)===d.since,'기준 날짜를 확인해주세요.');
    await store.put('settings',{key:'youtube_unclassified_count_since',value:d.since});return send(res,200,{ok:true});
   }
   if(path==='/api/teacher/textbooks/setup'){await books.files.ensure();return send(res,200,{ok:true,...(d.verify===true?await books.verifyStorage():{})})}
   if(path==='/api/teacher/textbooks/update')return send(res,200,{book:await books.update(d.id,d)});
   if(path==='/api/teacher/textbooks/delete')return send(res,200,{book:await books.archive(d.id)});
   if(path==='/api/teacher/textbooks/restore')return send(res,200,{book:await books.archive(d.id,true)});
   if(path==='/api/teacher/videos/recover-deletion-history'){
    const extra=d.ids??[];check(Array.isArray(extra)&&extra.length<=5000&&extra.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)));
    const dates=(await store.all('settings',{key:'youtube_video_dates'}))[0]?.value||{};
    const current=new Set((await store.all('videos')).map(v=>v.id));
    const candidates=[...new Set([...Object.keys(dates),...extra])].filter(id=>/^[A-Za-z0-9_-]{11}$/.test(id));
    const absent=candidates.filter(id=>!current.has(id)).sort();
    if(d.execute!==true)return send(res,200,{known_count:candidates.length,absent_count:absent.length,current_count:current.size,ids:absent});
    check(Array.isArray(d.confirmed_ids)&&d.confirmed_ids.length===absent.length&&new Set(d.confirmed_ids).size===absent.length&&absent.every(id=>d.confirmed_ids.includes(id)),'삭제 이력이 변경됐어요. 목록을 다시 확인해주세요.',409);
    return send(res,200,{recorded:await youtube.rememberDeletedVideos(absent)});
   }
   if(path==='/api/teacher/videos/apply-title-aliases'){
    const registered=(await store.all('classes')).map(g=>g.name),relations=await store.all('video_classes');
    const targets=(await store.all('videos')).map(video=>({video,alias:titleClassAlias(video.title,registered)})).filter(({video,alias})=>alias&&!relations.some(r=>r.video_id===video.id&&r.class_name===alias.name));
    if(d.execute!==true)return send(res,200,{assign_count:targets.length,ids:targets.map(({video})=>video.id)});
    for(const {video,alias} of targets){const groups=[...new Set([...relations.filter(r=>r.video_id===video.id).map(r=>r.class_name),alias.name])];await store.saveVideo({...video,class_name:video.class_name||alias.name},groups)}
    return send(res,200,{updated:targets.length});
   }
   if(path==='/api/teacher/videos/delete'){
    check(Array.isArray(d.ids)&&d.ids.length>0&&d.ids.length<=5000&&d.ids.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)));
    const ids=[...new Set(d.ids)],known=new Set((await store.all('videos')).map(v=>v.id));check(ids.every(id=>known.has(id)),'영상 목록을 다시 확인해주세요.');
    if(d.execute!==true)return send(res,200,{delete_count:ids.length,ids});
    return send(res,200,{deleted:await youtube.removeVideos(ids)});
   }
   if(path==='/api/teacher/videos/visibility'){
    check(Array.isArray(d.ids)&&d.ids.length<=5000&&d.ids.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id))&&typeof d.published==='boolean');
    const ids=[...new Set(d.ids)],known=new Set((await store.all('videos')).map(v=>v.id));check(ids.every(id=>known.has(id)),'영상 목록을 다시 확인해주세요.');
    await store.setVideosVisibility(ids,d.published);return send(res,200,{updated:ids.length,published:d.published});
   }
   if(path==='/api/teacher/videos/remove-outside-year'){
    const year=d.keep_year;check(Number.isInteger(year)&&year>=2005&&year<=2100,'유지할 연도를 확인해주세요.');
    const dates=(await store.all('settings',{key:'youtube_video_dates'}))[0]?.value||{};
    const videos=await store.all('videos'),targets=videos.filter(v=>youtubeYear(dates[v.id])!==null&&youtubeYear(dates[v.id])!==year);
    const unknown=videos.filter(v=>youtubeYear(dates[v.id])===null).length;
    if(d.execute!==true)return send(res,200,{keep_year:year,delete_count:targets.length,unknown_date:unknown,ids:targets.map(v=>v.id)});
    check(Array.isArray(d.ids)&&d.ids.length===targets.length&&new Set(d.ids).size===targets.length&&targets.every(v=>d.ids.includes(v.id)),'삭제 대상이 변경됐어요. 목록을 다시 확인해주세요.',409);
    await youtube.removeVideos(targets.map(v=>v.id));
    return send(res,200,{deleted:targets.length,kept:videos.length-targets.length,unknown_date:unknown});
   }
   if(path==='/api/teacher/youtube/connect'){const started=await youtube.start(teacherSession,{captions:d.captions===true});return send(res,200,{url:started.url},oauthCookie(started.state))}
   if(path==='/api/teacher/curriculum/preview'||path==='/api/teacher/curriculum/save'){
    const classes=await store.all('classes'),plan=cleanCurriculum(d,classes.map(c=>c.name));if(plan.teacher_id)await learning.teacher(plan.teacher_id);
    const calculated=buildCurriculum(plan,daysForSchedule(classes.find(c=>c.name===plan.class_name)?.schedule));
    if(path.endsWith('/preview'))return send(res,200,{plan,calculated});
    const key=curriculumKey(plan.class_name,plan.teacher_id),old=(await store.all('settings',{key}))[0]?.value;
    check(Number(d.revision||0)===Number(old?.revision||0),'다른 화면에서 계획이 변경됐어요. 새로고침 후 다시 저장해주세요.',412);
    let aiDraft=null;if(d.ai_draft_id){aiDraft=await learning.result(d.ai_draft_id,'plan');check(aiDraft.teacher_id===plan.teacher_id&&aiDraft.plan.class_name===plan.class_name&&aiDraft.base_revision===Number(old?.revision||0),'분석 초안의 선생님·반·기존 진도를 다시 확인해주세요.',412);}
    const saved={...plan,...(aiDraft?{ai_draft_id:aiDraft.id,ai_scope:aiDraft.scope,ai_sources:{book_analysis_id:aiDraft.source_book_analysis_id,lesson_ids:aiDraft.source_lesson_ids}}:old?.ai_draft_id?{ai_draft_id:old.ai_draft_id,ai_scope:old.ai_scope,ai_sources:old.ai_sources}:{}),revision:(old?.revision||0)+1,updated_at:new Date().toISOString(),history:[...(old?.history||[]),{at:new Date().toISOString(),action:'계획 저장'}].slice(-50)};
    await store.put('settings',{key,value:saved});return send(res,200,{plan:saved,calculated});
   }
   if(path==='/api/teacher/curriculum/progress'){
    const key=curriculumKey(clean(d.class_name,60),String(d.teacher_id||'')),old=(await store.all('settings',{key}))[0]?.value;check(old,'먼저 반의 커리큘럼을 저장해주세요.',404);
    check(Number(d.revision)===old.revision,'다른 화면에서 계획이 변경됐어요. 새로고침 후 다시 기록해주세요.',412);
    check(old.topics.some(t=>t.id===d.topic_id),'단원을 선택해주세요.');
    const updated={...old,topics:old.topics.map(t=>t.id===d.topic_id?{...t,done_minutes:Number(d.done_minutes)}:t)};
    const plan=cleanCurriculum(updated,(await store.all('classes')).map(c=>c.name)),note=clean(d.note,500);
    const saved={...plan,...(old.ai_draft_id?{ai_draft_id:old.ai_draft_id,ai_scope:old.ai_scope,ai_sources:old.ai_sources}:{}),revision:old.revision+1,updated_at:new Date().toISOString(),history:[...(old.history||[]),{at:new Date().toISOString(),action:'진도 수정',topic_id:d.topic_id,done_minutes:Number(d.done_minutes),note}].slice(-50)};
    await store.put('settings',{key,value:saved});return send(res,200,{ok:true});
   }
   if(path==='/api/teacher/timeline/captions'){
    const id=clean(d.id,11);check((await store.all('videos',{id})).length,'영상을 찾을 수 없어요.',404);
    const caption=await youtube.downloadCaptions(id),cues=parseCaptions(caption.text);
    return send(res,200,{...caption,cue_count:cues.length});
   }
   if(path==='/api/teacher/timeline/batch'){
    check(timelineAI.status().configured,'Claude API 키를 먼저 설정해주세요.');
    check((await youtube.status()).captions_enabled,'유튜브 자막 권한을 먼저 연결해주세요.');
    check(Array.isArray(d.ids)&&d.ids.length>0&&d.ids.length<=20&&d.ids.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)),'한 번에 1~20개 영상을 선택해주세요.');
    const videos=await store.all('videos'),selected=[...new Set(d.ids)].map(id=>videos.find(v=>v.id===id));check(selected.every(Boolean),'목록에 없는 영상이 있어요. 새로고침 후 다시 선택해주세요.');
    return send(res,202,{jobs:await timelineQueue.enqueue(selected),already_completed:selected.filter(v=>v.timeline_draft?.length||v.timeline?.length).length});
   }
   if(path==='/api/teacher/question/resolve'){await studentTools.resolve(String(d.id||''),d.resolved);return send(res,200,{ok:true})}
   if(path==='/api/teacher/ai-limits'){await aiUsage.save(d);return send(res,200,await aiUsage.report())}
   if(path==='/api/teacher/timeline/remove-smalltalk'){
    let videos=0,removed=0;
    for(const video of await store.all('videos')){
     const timeline=withoutSmalltalk(video.timeline),draft=video.timeline_draft===null?null:withoutSmalltalk(video.timeline_draft);
     const count=video.timeline.length-timeline.length+(video.timeline_draft?.length||0)-(draft?.length||0);if(!count)continue;
     await store.patch('videos',{id:video.id},{timeline,timeline_draft:draft});videos++;removed+=count;
     const key='youtube_timeline_analysis_'+video.id,info=(await store.all('settings',{key}))[0]?.value;
     if(info?.evidence){const evidence=info.evidence.filter(e=>e.kind!=='smalltalk'&&!/^잡담\s*\d*$/.test(e.number||''));await store.put('settings',{key,value:{...info,evidence,needs_check:evidence.filter(e=>e.confidence!=='high').length}})}
    }
    return send(res,200,{videos,removed});
   }
   if(path==='/api/teacher/timeline/jobs/cancel'){await timelineQueue.cancel(d.id);return send(res,200,{ok:true})}
   if(path==='/api/teacher/timeline/analyze'){
    return send(res,200,await analyzeTimeline(d));
   }
   if(path==='/api/teacher/youtube/video-status'){
    check(Array.isArray(d.ids)&&d.ids.length>0&&d.ids.length<=50&&d.ids.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)));
    return send(res,200,await youtube.inspectVideos(d.ids));
   }
   if(path==='/api/teacher/youtube/defer-processing'){
    check(Array.isArray(d.ids)&&d.ids.length>0&&d.ids.length<=50&&d.ids.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)));
    return send(res,200,await youtube.deferProcessingVideos(d.ids));
   }
   if(path==='/api/teacher/youtube/auto-setup')return send(res,200,await youtubeAuto.prepare(d.year??2026));
   if(path==='/api/teacher/youtube/auto-toggle')return send(res,200,await youtubeAuto.toggle(d.enabled));
   if(path==='/api/teacher/youtube/sync')return send(res,200,await youtube.sync({year:d.year??2026}));
   if(path==='/api/teacher/youtube/disconnect')return send(res,200,await youtube.disconnect());
   if(path==='/api/teacher/classes/merge-aliases')return send(res,200,await mergeClassAliases(store,clean(d.name,60)));
   if(path==='/api/teacher/class'){const name=canonicalClassName(clean(d.name,60),(await store.all('classes')).map(g=>g.name)),schedule=normalizeSchedule(d);check(name&&schedule!==null,'반 이름과 선택한 수업 요일을 확인해주세요.');await store.put('classes',{name,schedule});return send(res,200,{ok:true})}
   if(path==='/api/teacher/student'){
    const id=d.id==null?null:Number(d.id);check(id===null||Number.isSafeInteger(id)&&id>0);const name=clean(d.name,60),class_name=canonicalClassName(clean(d.class_name,60),(await store.all('classes')).map(g=>g.name));check(name&&class_name);check((await store.all('classes',{name:class_name})).length,'반을 먼저 등록해주세요.');if(id!==null)check((await store.all('students',{id})).length,'학생을 찾을 수 없어요.',404);
    const student=await store.saveStudent({...(id===null?{}:{id}),name,phone:phone(d.phone),class_name,active:d.active!==false});return send(res,200,{ok:true,id:student.id});
   }
   if(path==='/api/teacher/video'){
    const id=clean(d.id,11);check(/^[A-Za-z0-9_-]{11}$/.test(id));const old=(await store.all('videos',{id}))[0];const raw=d.classes??[d.class_name];check(Array.isArray(raw)&&raw.length<=50);const registered=(await store.all('classes')).map(g=>g.name);const classes=[...new Set(raw.map(g=>canonicalClassName(clean(g,60),registered)).filter(Boolean))];
    const v={...(old||{id,added_at:Date.now()/1000,timeline:[],reviewed:false,timeline_draft:null,notes:'',supplement_needed:false}),title:clean(d.title),class_name:classes[0]||'',book:clean(d.book),subject:clean(d.subject),unit:clean(d.unit),published:d.published==null?(old?.published??true):(d.published===true||d.published===1)};check(v.title);await store.saveVideo(v,classes);return send(res,200,{ok:true});
   }
   if(path==='/api/teacher/timeline'||path==='/api/teacher/note'){
    const old=(await store.all('videos',{id:clean(d.id,11)}))[0];check(old,'영상을 찾을 수 없어요.',404);
    let changes;if(path.endsWith('/note')){changes={notes:clean(d.notes,5000),supplement_needed:d.supplement_needed===true}}else{const rows=cleanRows(d.rows);changes=d.publish===true?{timeline:rows,timeline_draft:null,reviewed:true}:{timeline_draft:rows,reviewed:false}}
    await store.patch('videos',{id:old.id},changes);let youtubeComment=null;
    if(path==='/api/teacher/timeline'&&d.publish===true){await timelineQueue.dismissReviewed(old.id);if(await timelineComments.enabled())try{const result=await timelineComments.sync({...old,...changes});youtubeComment={ok:true,comment_id:result.comment_id}}catch(error){youtubeComment={ok:false,error:error.status?error.message:'유튜브 댓글 상태를 확인해주세요.'}}}
    return send(res,200,{ok:true,youtube_comment:youtubeComment});
   }
   if(path==='/api/teacher/settings'){const channel=clean(d.channel_url,500);check(!channel||/^https:\/\/(www\.)?youtube\.com\/(@[\w.\-]+|channel\/[\w\-]+)\/?$/.test(channel),'유튜브 채널 주소를 확인해주세요.');await store.put('settings',{key:'channel_url',value:channel});return send(res,200,{ok:true})}
   return send(res,404,{error:'없는 기능이에요.'});
  }catch(e){const status=e instanceof StoreError?e.status:e.status||500;send(res,status,{error:status===409?'이미 등록된 전화번호예요.':status>=500?'서버 연결을 확인해주세요.':e.message})}
 });
 app.on('listening',()=>{timelineQueue.kick();learning.kick()});
 app.on('close',()=>{timelineQueue.close();learning.close()});
 return app;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const cfg=config();const store=cfg.driver==='supabase'?new SupabaseStore(cfg.supabaseUrl,cfg.supabaseKey):new LocalStore(cfg.dbPath);
 const app=createApp(cfg,store);app.listen(cfg.port,cfg.production?'0.0.0.0':'127.0.0.1',()=>console.log(`풀이로그: ${cfg.origin} (${cfg.driver})`));
 const stop=()=>app.close(()=>{store.close();process.exit(0)});process.on('SIGTERM',stop);process.on('SIGINT',stop);
}
