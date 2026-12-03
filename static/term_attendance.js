(() => {
 const rootSelector='.attendance-shell[data-csrf]';
 if(!document.querySelector(rootSelector))return;
 const getRoot=()=>document.querySelector(rootSelector);
 const setStatus=text=>{const el=document.getElementById('term-status');if(el)el.textContent=text;};
 let filter='all',token=null,busy=false;
 async function api(url,body){const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':getRoot().dataset.csrf},body:JSON.stringify(body)});let j={};try{j=await r.json();}catch(_){}if(!r.ok||j.status==='error')throw new Error(j.message||'처리하지 못했습니다.');return j;}
 function update(){const root=getRoot();if(!root)return;const query=(document.getElementById('member-search')?.value||'').trim().toLowerCase();let count=0;root.querySelectorAll('[data-member-row]').forEach(row=>{const active=row.dataset.active==='yes',shortage=Number(row.dataset.shortage);row.hidden=!row.dataset.search.toLowerCase().includes(query)||!(filter==='archived'?!active:active&&(filter==='all'||(filter==='below'?shortage>0:shortage===0)));if(!row.hidden)count++;});const out=document.getElementById('visible-count');if(out)out.textContent=count+'명 표시';root.querySelectorAll('[data-show]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.show===filter)));}
 async function refresh(){const query=document.getElementById('member-search')?.value||'';const r=await lmsRefreshSection(rootSelector);if(r.ok){const search=document.getElementById('member-search');if(search)search.value=query;update();initBulk();}return r.ok;}
 function initBulk(){
  const bulk=document.getElementById('attendance-bulk');token=null;if(!bulk)return;
  const preview=document.getElementById('attendance-bulk-preview'),save=document.getElementById('confirm-attendance-bulk'),message=document.getElementById('bulk-status');let revision=0;
  bulk.querySelectorAll('.pending-session').forEach(input=>input.onchange=()=>{revision++;token=null;save.hidden=true;preview.hidden=true;});
  document.getElementById('preview-attendance').onclick=async()=>{if(busy)return;busy=true;token=null;save.hidden=true;const stamp=revision;try{const result=await api('/api/admin/term_attendance/'+bulk.dataset.termId+'/preview',{session_ids:[...bulk.querySelectorAll('.pending-session:checked')].map(x=>x.value)});if(stamp!==revision)throw Error('선택이 바뀌었습니다. 다시 확인해주세요.');preview.replaceChildren();for(const item of result.items){const p=document.createElement('p');p.textContent=item.date+' · '+(item.basis||'')+' '+item.count+'명: '+(item.names.join(', ')||'참석자 없음');preview.append(p);}preview.hidden=false;token=result.token;save.hidden=false;message.textContent='실제 참석자와 다른 회차는 개별 화면에서 수정해주세요.';}catch(e){message.textContent=e.message;lmsToast(e.message,{type:'error'});}finally{busy=false;}};
  save.onclick=async()=>{if(busy||!token)return;busy=true;save.disabled=true;save.setAttribute('aria-busy','true');try{await api('/api/admin/term_attendance/'+bulk.dataset.termId+'/confirm',{token});busy=false;await refresh();lmsToast('출석을 확정했습니다.',{type:'success'});}catch(e){message.textContent=e.message;lmsToast(e.message,{type:'error'});}finally{busy=false;save.disabled=false;save.removeAttribute('aria-busy');}};
 }
 document.addEventListener('input',e=>{if(e.target.id==='member-search')update();});
 update();initBulk();
 document.addEventListener('click',async e=>{const root=getRoot();if(!root||!root.contains(e.target))return;try{
  const filterButton=e.target.closest('[data-show]');if(filterButton){filter=filterButton.dataset.show;update();return;}
  const personal=e.target.closest('[data-personal-notice]');if(personal){if(await lmsCopyText(personal.dataset.personalNotice))setStatus('개인 안내 문구를 복사했습니다. 자동 발송되지 않습니다.');return;}
  if(e.target.closest('#copy-notice')){if(await lmsCopyText(document.getElementById('notice-text').textContent))setStatus('공지 문구를 복사했습니다.');return;}
  const save=e.target.closest('#save-minimum');if(save){if(save.disabled)return;save.disabled=true;try{await api('/api/admin/term_attendance/'+encodeURIComponent(save.dataset.termId)+'/minimum',{minimum:Number(document.getElementById('minimum').value)});await refresh();lmsToast('최소 참석 횟수를 저장했습니다.',{type:'success'});}finally{save.disabled=false;}return;}
  const event=e.target.closest('[data-event-id]');if(event){if(event.disabled||event.getAttribute('aria-busy')==='true')return;const enabled=event.dataset.enable==='true';if(!await lmsConfirm(enabled?'행사 상세에서 실제 참석 명단을 확인했나요? 이 행사를 OT 참석으로 합산합니다.':'이 행사를 학기 참석 합산에서 제외할까요?'))return;event.setAttribute('aria-busy','true');try{await api('/api/admin/term_attendance/events/'+encodeURIComponent(event.dataset.eventId)+'/confirm',{enabled});await refresh();}finally{event.removeAttribute('aria-busy');}}
 }catch(err){setStatus(err.message);lmsToast(err.message,{type:'error'});}});
})();
