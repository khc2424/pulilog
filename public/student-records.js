let recordsData=null,recordsLoading=false,recordsError='',recordsSort='watch-desc';
const recordsOpenClasses=new Set(),recordsOpenStudents=new Set();
const recordTime=value=>value?new Date(value).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';
const recordDuration=value=>{const sec=Math.max(0,Math.floor(value||0));return Math.floor(sec/60)+'분 '+String(sec%60).padStart(2,'0')+'초'};
function recordsDailyPoints(students){
 const points=[];for(let ms=Date.parse((recordsData.chart_from||recordsData.from)+'T00:00:00Z');ms<=Date.parse(recordsData.to+'T00:00:00Z')&&points.length<31;ms+=86400000){const date=new Date(ms).toISOString().slice(0,10);points.push({date,watched_seconds:students.reduce((n,s)=>n+(s.daily?.find(d=>d.date===date)?.watched_seconds||0),0)})}return points;
}
function recordWatchChart(students,context){
 const points=recordsDailyPoints(students),max=Math.max(0,...points.map(p=>p.watched_seconds)),total=points.reduce((n,p)=>n+p.watched_seconds,0),id='watch-readout-'+encodeURIComponent(context).replace(/%/g,'_');
 return `<figure class="watch-chart"><figcaption><div><h3>날짜별 시청 시간</h3><span>최근 최대 31일 · 일별 최대 ${recordDuration(max)}</span></div><b>${recordDuration(total)}</b></figcaption><div class="watch-chart-scroll" role="group" aria-label="날짜별 시청 시간 그래프"><div class="watch-chart-bars" style="--watch-days:${points.length};min-width:${Math.max(252,points.length*34)}px">${points.map(p=>{const ratio=max?p.watched_seconds/max*100:0,label=p.date+' · '+recordDuration(p.watched_seconds);return `<button type="button" class="watch-day ${p.watched_seconds?'has-watch':''}" data-watch-label="${esc(label)}" aria-label="${esc(label)}" aria-controls="${id}" title="${esc(label)}"><span class="watch-bar-track"><span class="watch-bar" style="height:${ratio}%;min-height:${p.watched_seconds?2:0}px"></span></span><span class="watch-day-label">${p.date.slice(5).replace('-','/')}</span></button>`}).join('')}</div></div><p class="watch-chart-readout" id="${id}" aria-live="polite">${max?'날짜를 누르면 정확한 시청 시간을 볼 수 있어요.':'표시된 날짜에 사이트 내 시청 기록이 없어요.'}</p></figure>`;
}
function recordTopVideos(student){
 const videos=student.top_videos||[],max=Math.max(1,...videos.map(v=>v.watched_seconds));
 return `<section class="record-top-videos"><h3>많이 본 영상 <small>시청 시간순 · 최대 5개</small></h3>${videos.length?`<ol>${videos.map(v=>`<li><div><b>${esc(v.title)}</b><span>${recordDuration(v.watched_seconds)}</span></div><div class="record-rank-track"><span style="width:${v.watched_seconds/max*100}%"></span></div></li>`).join('')}</ol>`:'<p class="source-note">사이트 내 시청 시간이 확인된 영상이 없어요.</p>'}</section>`;
}
function recordStudentDetail(s,visits){
 return `<details class="record-student" data-record-student="${s.student_id}" ${recordsOpenStudents.has(String(s.student_id))?'open':''}><summary><b>${esc(s.name)}</b><span>${esc(s.class_name)} · 접속 ${s.visits}회 · 누적 시청 ${recordDuration(s.watched_seconds)} · 유튜브 열기 ${s.youtube_count}회</span></summary>${recordWatchChart([s],'student-'+s.student_id)}${recordTopVideos(s)}<h3 class="record-history-heading">접속·영상 상세</h3>${visits.filter(v=>v.student_id===s.student_id).map(v=>`<section class="record-visit"><div class="section-row"><b>${recordTime(v.started_at)} 접속</b><span class="badge">${v.closed_at?recordTime(v.closed_at)+' '+({logout:'로그아웃',closed:'화면 종료',timeout:'연결 종료 추정'})[v.end_reason]:'접속 확인 중'}</span></div>${v.watch.length?`<div class="student-table-wrap"><table class="student-table"><thead><tr><th>본 영상</th><th>시청 시간</th><th>마지막 확인 위치</th><th>유튜브 이동</th></tr></thead><tbody>${v.watch.map(w=>`<tr><td><b>${esc(w.title)}</b><p class="card-sub">${recordTime(w.opened_at)} 열기 · 마지막 확인 ${recordTime(w.last_seen)}</p></td><td>${w.watched_seconds?recordDuration(w.watched_seconds):w.tracking_unavailable?'재생 확인 불가':'시청 시간 미확인'}</td><td>${w.last_position==null?'확인 안 됨':playbackClock(w.last_position)}</td><td>${w.youtube_count?`유튜브로 이동 ${w.youtube_count}회<p class="card-sub">최근 ${recordTime(w.youtube_last_at)}<br>외부 시청 시간 확인 불가</p>`:'이동 기록 없음'}</td></tr>`).join('')}</tbody></table></div>`:'<p class="source-note">이 접속에서는 영상을 열지 않았어요.</p>'}</section>`).join('')||'<p class="source-note">저장된 접속 기록이 없어요.</p>'}</details>`;
}
function recordsStudentRows(){
 const byId=new Map((recordsData?.students||[]).map(s=>[String(s.student_id),s]));
 for(const s of managedData.students){
  const saved=byId.get(String(s.id))||{student_id:s.id,visits:0,watched_seconds:0,youtube_count:0};
  byId.set(String(s.id),{...saved,name:s.name,class_name:s.class_name});
 }
 const compare=(a,b)=>recordsSort==='name'?a.name.localeCompare(b.name,'ko'):((a.watched_seconds-b.watched_seconds)*(recordsSort==='watch-asc'?1:-1)||a.name.localeCompare(b.name,'ko'));
 return [...byId.values()].sort(compare);
}
function recordsBody(){
 if(recordsLoading)return '<div class="empty-state">학생 기록을 불러오고 있어요.</div>';
 if(recordsError)return `<p class="form-error" role="alert">${esc(recordsError)}</p>`;
 if(!recordsData)return '';
 const students=recordsStudentRows(),visits=recordsData.visits;
 const groups=[...new Set(students.map(s=>s.class_name))].map(name=>({name,students:students.filter(s=>s.class_name===name)}));
 for(const group of groups)group.total=group.students.reduce((n,s)=>n+s.watched_seconds,0);
 groups.sort((a,b)=>recordsSort==='name'?a.name.localeCompare(b.name,'ko'):((a.total-b.total)*(recordsSort==='watch-asc'?1:-1)||a.name.localeCompare(b.name,'ko')));
 return `<p class="source-note">${esc(recordsData.from)} ~ ${esc(recordsData.to)} 누적</p><div class="class-accordions">${groups.map(g=>`<details class="card class-accordion record-class" data-record-class="${esc(g.name)}" ${recordsOpenClasses.has(g.name)?'open':''}><summary><span class="class-disclosure">›</span><span class="class-summary-title"><b>${esc(g.name)}</b><small>누적 시청 ${recordDuration(g.total)}</small></span><span class="badge purple">${g.students.length}명</span></summary><div class="class-body">${recordWatchChart(g.students,'class-'+g.name)}${g.students.map(s=>recordStudentDetail(s,visits)).join('')}</div></details>`).join('')}</div>${!students.length?'<section class="card empty-state">학생이 없어요.</section>':''}${recordsData.truncated?'<p class="source-note">누적 시간은 전체 기록 기준이에요. 접속 상세는 최근 1,000회까지 표시해요.</p>':''}`;
}
function refreshRecordsBody(){const panel=$('#student-record-body');if(!panel)return;panel.innerHTML=recordsBody();panel.querySelectorAll('[data-record-class]').forEach(d=>d.ontoggle=()=>{if(d.open)recordsOpenClasses.add(d.dataset.recordClass);else recordsOpenClasses.delete(d.dataset.recordClass)});panel.querySelectorAll('[data-record-student]').forEach(d=>d.ontoggle=()=>{if(d.open)recordsOpenStudents.add(d.dataset.recordStudent);else recordsOpenStudents.delete(d.dataset.recordStudent)});panel.querySelectorAll('[data-watch-label]').forEach(button=>{const show=()=>{const chart=button.closest('.watch-chart');chart.querySelector('.watch-chart-readout').textContent=button.dataset.watchLabel;chart.querySelectorAll('.watch-day').forEach(b=>b.classList.toggle('active',b===button))};button.onclick=show;button.onfocus=show;button.onpointerenter=show})}
function studentRecordsView(){
 if(!recordsLoading)queueMicrotask(loadStudentRecords);
 return heading('','학생 기록','')+`<div class="field records-view-options"><label for="records-sort">반별 · 학생별 정렬</label><select id="records-sort">${[['watch-desc','누적 시청 시간 많은 순'],['watch-asc','누적 시청 시간 적은 순'],['name','이름순']].map(([v,t])=>`<option value="${v}" ${recordsSort===v?'selected':''}>${t}</option>`).join('')}</select></div><p class="source-note">사이트 안에서 확인된 재생 시간과 ‘유튜브에서 열기’ 횟수를 표시해요. 유튜브에서 본 시간은 확인할 수 없어요.</p><div id="student-record-body" style="margin-top:20px">${recordsBody()}</div>`;
}
async function loadStudentRecords(){
 if(recordsLoading||page!=='records'||studentMode)return;
 recordsLoading=true;recordsError='';
 if(!recordsData)refreshRecordsBody();
 try{recordsData=await requestAPI('/api/teacher/student-records?scope=all')}catch(error){recordsError=error.message}
 finally{recordsLoading=false;if(page==='records'&&!studentMode)refreshRecordsBody()}
}
function bindStudentRecords(){
 const sort=$('#records-sort');
 if(!sort)return;
 sort.onchange=e=>{recordsSort=e.target.value;refreshRecordsBody()};
 refreshRecordsBody();
}
