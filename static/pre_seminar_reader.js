(function(){
  var detail=document.querySelector('.pre-detail');
  var btn=document.getElementById('pre-toggle-all');
  var reduce=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function toggles(){return detail?detail.querySelectorAll('details.pre-toggle'):[];}
  function sync(){
    var b=document.getElementById('pre-toggle-all');if(!b)return;
    var all=toggles(),open=all.length>0;
    for(var i=0;i<all.length;i++){if(!all[i].open){open=false;break;}}
    b.textContent=open?'모두 접기':'모두 펼치기';
    b.setAttribute('aria-pressed',open?'true':'false');
  }
  function reveal(id){
    var target=document.getElementById(id);
    if(!target)return null;
    for(var el=target;el&&el!==detail;el=el.parentElement){if(el.tagName==='DETAILS')el.open=true;}
    return target;
  }
  if(detail){
    detail.addEventListener('toggle',sync,true);
    sync();
  }
  if(detail)detail.addEventListener('click',function(e){
    var pill=e.target.closest&&e.target.closest('.pre-jump-pill');
    if(pill){
      var id=(pill.getAttribute('href')||'').slice(1),target=reveal(id);
      if(!target)return;
      e.preventDefault();
      target.scrollIntoView({behavior:reduce?'auto':'smooth',block:'start'});
      if(history.replaceState)history.replaceState(null,'','#'+id);
      return;
    }
    var all=e.target.closest&&e.target.closest('#pre-toggle-all');
    if(all){
      var open=all.getAttribute('aria-pressed')!=='true',list=toggles();
      for(var i=0;i<list.length;i++)list[i].open=open;
      sync();
    }
  });
  if(location.hash.length>1){var hit=reveal(decodeURIComponent(location.hash.slice(1)));if(hit)hit.scrollIntoView({block:'start'});}
  var filter=document.getElementById('pre-book-filter');
  if(filter){
    filter.addEventListener('input',function(){
      var q=filter.value.trim().toLowerCase(),any=false;
      document.querySelectorAll('.pre-sem-group').forEach(function(group){
        var shown=0;
        group.querySelectorAll('.pre-book-item').forEach(function(item){
          var hit=!q||(item.getAttribute('data-search')||'').indexOf(q)!==-1;
          item.hidden=!hit;if(hit)shown++;
        });
        group.hidden=shown===0;if(shown)any=true;
      });
      var empty=document.getElementById('pre-filter-empty');
      if(empty)empty.hidden=any;
    });
  }

  /* Wave 24: mobile catalog sheet — relocate .pre-catalog-body into <dialog> on <=900px (0 extra HTML, no duplicate IDs) */
  var sheet=document.getElementById('pre-catalog-sheet');
  if(sheet){
    var catalog=document.getElementById('pre-catalog');
    var catalogBody=catalog&&catalog.querySelector('.pre-catalog-body');
    var sheetBody=sheet.querySelector('.pre-sheet-body');
    var openBtn=document.getElementById('pre-catalog-open');
    var closeBtn=document.getElementById('pre-sheet-close');
    var mq=window.matchMedia('(max-width: 900px)');
    function placeCatalog(){
      if(!catalogBody||!sheetBody)return;
      if(mq.matches){if(catalogBody.parentElement!==sheetBody)sheetBody.appendChild(catalogBody);}
      else{if(catalogBody.parentElement!==catalog)catalog.appendChild(catalogBody);if(sheet.open)sheet.close();}
    }
    if(mq.addEventListener){mq.addEventListener('change',placeCatalog);}else if(mq.addListener){mq.addListener(placeCatalog);}
    placeCatalog();
    if(openBtn&&catalogBody){openBtn.addEventListener('click',function(){if(typeof sheet.showModal==='function'){sheet.showModal();}else{sheet.setAttribute('open','');}});}
    if(closeBtn){closeBtn.addEventListener('click',function(){if(typeof sheet.close==='function')sheet.close();else sheet.removeAttribute('open');});}
    sheet.addEventListener('click',function(e){if(e.target===sheet){if(typeof sheet.close==='function')sheet.close();else sheet.removeAttribute('open');}});
  }

  /* Wave 24: reading progress bar */
  if(detail){
    var progress=document.createElement('div');
    progress.className='pre-read-progress';
    progress.setAttribute('aria-hidden','true');
    document.body.appendChild(progress);
    var ticking=false;
    function paint(){
      ticking=false;
      var top=detail.getBoundingClientRect().top;
      var span=detail.scrollHeight-window.innerHeight;
      var p=span>0?Math.min(1,Math.max(0,-top/span)):0;
      progress.style.transform='scaleX('+p+')';
    }
    window.addEventListener('scroll',function(){if(!ticking){ticking=true;requestAnimationFrame(paint);}},{passive:true});
    paint();
  }

  /* Wave 24: scrollspy highlighting the in-view section */
  if(detail&&('IntersectionObserver' in window)){
    var spy=[];
    detail.querySelectorAll('.pre-jump-pill').forEach(function(pill){
      var id=(pill.getAttribute('href')||'').slice(1);
      var target=document.getElementById(id);
      if(target)spy.push({pill:pill,target:target});
    });
    if(spy.length){
      var obs=new IntersectionObserver(function(entries){
        entries.forEach(function(entry){
          if(!entry.isIntersecting)return;
          spy.forEach(function(s){var active=s.target===entry.target;s.pill.classList.toggle('is-active',active);if(active)s.pill.setAttribute('aria-current','location');else s.pill.removeAttribute('aria-current');});
        });
      },{rootMargin:'-15% 0px -70% 0px',threshold:0});
      spy.forEach(function(s){obs.observe(s.target);});
    }
  }

  /* Wave 24: heading deep-link copy (#) */
  if(detail){
    var status=document.createElement('div');
    status.className='pre-link-status';
    status.setAttribute('role','status');
    status.setAttribute('aria-live','polite');
    status.hidden=true;
    document.body.appendChild(status);
    var statusTimer=null;
    function flashStatus(){status.textContent='링크 복사됨';status.hidden=false;if(statusTimer)clearTimeout(statusTimer);statusTimer=setTimeout(function(){status.hidden=true;},2000);}
    function fallbackCopy(text){
      var ta=document.createElement('textarea');ta.value=text;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.opacity='0';
      document.body.appendChild(ta);ta.select();
      try{document.execCommand('copy');}catch(err){}
      document.body.removeChild(ta);flashStatus();
    }
    detail.querySelectorAll('.pre-group-title[id], .pre-toggle-major[id] > summary').forEach(function(heading){
      var id=heading.id||heading.closest('[id]').id;
      var btn=document.createElement('button');
      btn.type='button';btn.className='pre-anchor-copy';btn.setAttribute('aria-label','섹션 링크 복사');btn.textContent='#';
      btn.addEventListener('click',function(e){
        e.preventDefault();e.stopPropagation();
        var text=location.origin+location.pathname+location.search+'#'+encodeURIComponent(id);
        if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(flashStatus,function(){fallbackCopy(text);});}
        else{fallbackCopy(text);}
      });
      heading.appendChild(btn);
    });
  }
})();
