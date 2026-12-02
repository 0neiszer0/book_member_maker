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
})();
