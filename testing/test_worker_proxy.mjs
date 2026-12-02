import test from 'node:test';
import assert from 'node:assert/strict';
import proxy from '../infra/worker/proxy.mjs';
const env={UPSTREAM_ORIGIN:'https://origin.example.ts.net',ORIGIN_AUTH_SECRET:'s'.repeat(32)};
test('legacy links and OAuth start redirect before creating a cookie on the wrong host',async()=>{
  const original=globalThis.fetch;
  const migrating={...env,PUBLIC_BASE_URL:'https://knu-read.xyz',LEGACY_PUBLIC_ORIGIN:'https://www.knu-read.workers.dev'};
  globalThis.fetch=async()=>{throw new Error('Legacy requests must never reach the origin');};
  try {
    for (const path of ['/login/kakao?next=%2Fdashboard','/shared_topics?token=synthetic']) {
      const response=await proxy.fetch(new Request(migrating.LEGACY_PUBLIC_ORIGIN+path),migrating);
      assert.equal(response.status,302);
      assert.equal(response.headers.get('Location'),migrating.PUBLIC_BASE_URL+path);
      assert.equal(response.headers.get('Cache-Control'),'no-store');
      assert.equal(response.headers.get('Set-Cookie'),null);
    }
    const write=await proxy.fetch(new Request(migrating.LEGACY_PUBLIC_ORIGIN+'/api/member',{method:'POST',body:'synthetic'}),migrating);
    assert.equal(write.status,409);
    assert.equal(write.headers.get('Location'),null);
    for (const [url,status] of [['http://knu-read.xyz/login?next=%2F',308],['http://www.knu-read.workers.dev/login?next=%2F',302]]) {
      const response=await proxy.fetch(new Request(url),migrating);
      assert.equal(response.status,status);
      assert.equal(response.headers.get('Location'),'https://knu-read.xyz/login?next=%2F');
    }
  } finally {globalThis.fetch=original;}
});
test('canonical requests still proxy, and incomplete migration configuration fails closed',async()=>{
  const original=globalThis.fetch;
  const migrating={...env,PUBLIC_BASE_URL:'https://knu-read.xyz',LEGACY_PUBLIC_ORIGIN:'https://www.knu-read.workers.dev'};
  let seen;
  globalThis.fetch=async(url,init)=>{seen={url,init};return new Response('ok');};
  try {
    const response=await proxy.fetch(new Request('https://knu-read.xyz/login/kakao'),migrating);
    assert.equal(response.status,200);
    assert.equal(seen.url.href,env.UPSTREAM_ORIGIN+'/login/kakao');
    assert.equal(seen.init.headers.get('X-App-Origin-Auth'),env.ORIGIN_AUTH_SECRET);
    for (const bad of [{...migrating,PUBLIC_BASE_URL:'https://knu-read.xyz/path'},
      {...migrating,LEGACY_PUBLIC_ORIGIN:''},{...migrating,LEGACY_PUBLIC_ORIGIN:migrating.PUBLIC_BASE_URL}]) {
      assert.equal((await proxy.fetch(new Request('https://www.knu-read.workers.dev/'),bad)).status,503);
    }
  } finally {globalThis.fetch=original;}
});
test('preserves request stream and cookies, strips spoofed headers, preserves SSE and multiple cookies',async()=>{
  const original=globalThis.fetch;
  let seen;
  globalThis.fetch=async(url,init)=>{
    seen={url,init};
    const headers=new Headers({'Content-Type':'text/event-stream'});
    headers.append('Set-Cookie','session=synthetic; Secure; HttpOnly; SameSite=Lax');
    headers.append('Set-Cookie','second=synthetic; Secure');
    return new Response('data: ok\n\n',{headers});
  };
  try {
    const request=new Request('https://public.workers.dev/path?q=1',{method:'POST',body:'payload',headers:{Cookie:'session=fake','X-App-Origin-Auth':'spoof','X-App-CSRF':'session-csrf','X-Forwarded-Host':'evil','CF-Connecting-IP':'192.0.2.1'}});
    const result=await proxy.fetch(request,env);
    assert.equal(seen.url.href,'https://origin.example.ts.net/path?q=1');
    assert.equal(seen.init.body,request.body);
    assert.equal(seen.init.headers.get('Cookie'),'session=fake');
    assert.equal(seen.init.headers.get('X-Forwarded-Host'),null);
    assert.equal(seen.init.headers.get('X-App-Origin-Auth'),env.ORIGIN_AUTH_SECRET);
    assert.equal(seen.init.headers.get('X-App-CSRF'),'session-csrf');
    assert.equal(result.headers.getSetCookie().length,2);
    assert.equal(result.headers.get('Content-Type'),'text/event-stream');
    assert.equal(result.headers.get('Cache-Control'),'no-store');
    assert.equal(await result.text(),'data: ok\n\n');
  } finally {globalThis.fetch=original;}
});
test('rewrites only upstream redirects and fails closed',async()=>{
  const original=globalThis.fetch;
  try {
    for (const [location,expected] of [['https://origin.example.ts.net/x?a=1','https://public.workers.dev/x?a=1'],['https://kauth.kakao.com/oauth/authorize','https://kauth.kakao.com/oauth/authorize']]) {
      globalThis.fetch=async()=>new Response(null,{status:302,headers:{Location:location}});
      const result=await proxy.fetch(new Request('https://public.workers.dev/start'),env);
      assert.equal(result.headers.get('Location'),expected);
    }
    assert.equal((await proxy.fetch(new Request('https://public.workers.dev'),{...env,ORIGIN_AUTH_SECRET:''})).status,503);
  } finally {globalThis.fetch=original;}
});

test('asset misses, private routes and writes keep exact paths and remain uncached', async()=>{
  const original=globalThis.fetch;
  let seen;
  globalThis.fetch=async(url,init)=>{seen={url,init};return new Response('origin',{headers:{'Set-Cookie':'session=synthetic'}});};
  try {
    for (const [path,method] of [['/','GET'],['/admin/dashboard','GET'],['/shared_topics?token=synthetic','GET'],
      ['/api/notifications','GET'],['/uploads/photo.png','GET'],['/static/theme.css','GET'],
      ['/static/_v/'+'0'.repeat(64)+'/lms.css','GET'],['/static/_v/'+'a'.repeat(64)+'/lms.css','POST']]) {
      const result=await proxy.fetch(new Request('https://public.workers.dev'+path,{method}),env);
      assert.equal(seen.url.href,'https://origin.example.ts.net'+path);
      assert.equal(seen.init.cf,undefined);
      assert.equal(seen.init.cache,'no-store');
      assert.equal(result.headers.get('Cache-Control'),'no-store');
      assert.equal(result.headers.get('Set-Cookie'),'session=synthetic');
    }
  } finally {globalThis.fetch=original;}
});

test('origin errors and missing versioned files cannot become immutable cache entries', async()=>{
  const original=globalThis.fetch;
  try {
    for (const status of [404,500]) {
      globalThis.fetch=async()=>new Response('missing',{status,headers:{'Cache-Control':'public,max-age=31536000'}});
      const result=await proxy.fetch(new Request('https://public.workers.dev/static/_v/missing/lms.css'),env);
      assert.equal(result.status,status);
      assert.equal(result.headers.get('Cache-Control'),'no-store');
    }
    globalThis.fetch=async()=>{throw new Error('offline');};
    const result=await proxy.fetch(new Request('https://public.workers.dev/'),env);
    assert.equal(result.status,502);
    assert.equal(result.headers.get('Cache-Control'),'no-store');
  } finally {globalThis.fetch=original;}
});
test('200 pages keep every Set-Cookie and are marked uncacheable for the CDN',async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{
    assert.equal(init.cache,'no-store');
    const headers=new Headers({'Content-Type':'text/html'});
    headers.append('Set-Cookie','session=a; Secure; HttpOnly; SameSite=Lax');
    headers.append('Set-Cookie','csrf=b; Secure');
    return new Response('<form>',{status:200,headers});
  };
  try {
    const result=await proxy.fetch(new Request('https://knu-read.xyz/board/free/new'),env);
    assert.equal(result.status,200);
    assert.deepEqual(result.headers.getSetCookie(),['session=a; Secure; HttpOnly; SameSite=Lax','csrf=b; Secure']);
    assert.equal(result.headers.get('Cache-Control'),'no-store');
    assert.equal(result.headers.get('CDN-Cache-Control'),'no-store');
    assert.equal(result.headers.get('Content-Type'),'text/html');
    const authed=await proxy.fetch(new Request('https://knu-read.xyz/',{headers:{Cookie:'session=a'}}),env);
    assert.equal(authed.headers.get('Cloudflare-CDN-Cache-Control'),'no-store');
  } finally {globalThis.fetch=original;}
});

const digest='a'.repeat(64);
test('origin-verified immutable static files are credential-free and cacheable', async()=>{
  const original=globalThis.fetch;
  let seen;
  globalThis.fetch=async(url,init)=>{
    seen={url,init};
    return new Response('body{}',{status:200,headers:{'Content-Type':'text/css','Vary':'Cookie, Accept-Encoding',
      'X-App-Static-Immutable':'1','Cache-Control':'no-cache','CDN-Cache-Control':'no-store','Cloudflare-CDN-Cache-Control':'no-store'}});
  };
  try {
    for (const path of ['/static/_v/'+digest+'/lms.css','/static/_v/'+digest+'/fonts/NotoSansKR-kr-01.woff2','/static/_v/'+digest+'/fonts/NotoSansKR-latin.woff2','/static/_v/'+digest+'/chart.js']) {
      const result=await proxy.fetch(new Request('https://knu-read.xyz'+path,{headers:{Cookie:'session=fake',Authorization:'Bearer x','X-App-CSRF':'t'}}),env);
      assert.equal(seen.url.href,'https://origin.example.ts.net'+path);
      assert.equal(seen.init.headers.get('Cookie'),null);
      assert.equal(seen.init.headers.get('Authorization'),null);
      assert.equal(seen.init.headers.get('X-App-CSRF'),null);
      assert.equal(seen.init.headers.get('X-App-Origin-Auth'),env.ORIGIN_AUTH_SECRET);
      assert.equal(result.headers.get('Cache-Control'),'public, max-age=31536000, immutable');
      assert.equal(result.headers.get('X-App-Static-Immutable'),null);
      assert.equal(result.headers.get('Vary'),'Accept-Encoding');
      assert.equal(result.headers.get('CDN-Cache-Control'),null);
      assert.equal(result.headers.get('Cloudflare-CDN-Cache-Control'),null);
      assert.equal(result.headers.get('X-App-Origin-Auth'),null);
    }
    globalThis.fetch=async()=>new Response('x',{status:200,headers:{'Vary':'Cookie','X-App-Static-Immutable':'1'}});
    const lone=await proxy.fetch(new Request('https://knu-read.xyz/static/_v/'+digest+'/lms.css'),env);
    assert.equal(lone.headers.get('Vary'),null);
    assert.equal(lone.headers.get('Cache-Control'),'public, max-age=31536000, immutable');
  } finally {globalThis.fetch=original;}
});

test('static fallbacks without verified origin proof stay no-store', async()=>{
  const original=globalThis.fetch;
  const base='/static/_v/'+digest+'/lms.css';
  const cases=[
    ['missing marker',base,{},{status:200}],
    ['404 with marker',base,{},{status:404,headers:{'X-App-Static-Immutable':'1'}}],
    ['Set-Cookie with marker',base,{},{status:200,headers:{'X-App-Static-Immutable':'1','Set-Cookie':'s=1'}}],
    ['redirect with marker',base,{},{status:302,headers:{'X-App-Static-Immutable':'1','Location':'/x'}}],
    ['200 with Location',base,{},{status:200,headers:{'X-App-Static-Immutable':'1','Location':'/x'}}],
    ['query string',base+'?v=1',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['uploads','/uploads/photo.png',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['non-allowlisted file','/static/_v/'+digest+'/secret.txt',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['short digest','/static/_v/'+'a'.repeat(63)+'/lms.css',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['uppercase digest','/static/_v/'+'A'.repeat(64)+'/lms.css',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['post',base,{method:'POST'},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['encoded dots','/static/_v/'+digest+'/%2e%2e/lms.css',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['encoded slash','/static/_v/'+digest+'/fonts%2fNotoSansKR-latin.woff2',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
    ['double slash','/static/_v/'+digest+'//lms.css',{},{status:200,headers:{'X-App-Static-Immutable':'1'}}],
  ];
  try {
    for (const [name,path,req,res] of cases) {
      let seen;
      globalThis.fetch=async(url,init)=>{seen={url,init};return new Response('x',{status:res.status,headers:res.headers});};
      const result=await proxy.fetch(new Request('https://knu-read.xyz'+path,{headers:{Cookie:'session=fake'},...req}),env);
      assert.equal(result.headers.get('Cache-Control'),'no-store',name);
      assert.equal(result.headers.get('X-App-Static-Immutable'),null,name);
      if (path.includes('?')||path.includes('uploads')||name==='post'||name.endsWith('digest')||name==='non-allowlisted file') {
        assert.equal(seen.init.headers.get('Cookie'),'session=fake',name);
      }
    }
  } finally {globalThis.fetch=original;}
});

const edgeEnv={...env,PUBLIC_BASE_URL:'https://knu-read.xyz',LEGACY_PUBLIC_ORIGIN:'https://www.knu-read.workers.dev'};
function fakeCaches(){
  const store=new Map();const calls={match:0,put:0};
  return {store,calls,default:{
    async match(req){calls.match++;const hit=store.get(req.url);return hit?hit.clone():undefined;},
    async put(req,res){calls.put++;store.set(req.url,res);},
  }};
}
function htmlOrigin(extra={}){
  return new Response('<html>'+'x'.repeat(40)+'</html>',{status:200,headers:{'Content-Type':'text/html; charset=utf-8',
    'X-App-Public-Cacheable':'anonymous-v1','Cache-Control':'public, max-age=0, s-maxage=60, must-revalidate',...extra}});
}
async function withEdge(fn){
  const originalFetch=globalThis.fetch;const originalCaches=globalThis.caches;
  const fake=fakeCaches();globalThis.caches=fake;
  try {await fn(fake);} finally {globalThis.fetch=originalFetch;if(originalCaches===undefined)delete globalThis.caches;else globalThis.caches=originalCaches;}
}
test('anonymous public HTML: first request MISS stores, second is a HIT without touching the origin',async()=>{
  await withEdge(async(fake)=>{
    let originCalls=0;let seen;
    globalThis.fetch=async(url,init)=>{originCalls++;seen={url,init};return htmlOrigin();};
    for (const path of ['/','/pre-seminar','/archive/some-book']) {
      originCalls=0;fake.store.clear();
      const waits=[];
      const ctx={waitUntil:p=>waits.push(p)};
      const miss=await proxy.fetch(new Request('https://knu-read.xyz'+path),edgeEnv,ctx);
      await Promise.all(waits);
      assert.equal(miss.headers.get('X-Edge-HTML-Cache'),'MISS',path);
      assert.equal(miss.headers.get('Cache-Control'),'private, no-store');
      assert.equal(miss.headers.get('X-App-Public-Cacheable'),null);
      assert.equal(seen.init.headers.get('Cookie'),null);
      assert.equal(fake.store.size,1);
      assert.match(await miss.text(),/<html>/);
      const hit=await proxy.fetch(new Request('https://knu-read.xyz'+path),edgeEnv,ctx);
      assert.equal(hit.headers.get('X-Edge-HTML-Cache'),'HIT');
      assert.equal(hit.headers.get('Cache-Control'),'private, no-store');
      assert.equal(hit.headers.get('X-App-Public-Cacheable'),null);
      assert.match(await hit.text(),/<html>/);
      const head=await proxy.fetch(new Request('https://knu-read.xyz'+path,{method:'HEAD'}),edgeEnv,ctx);
      assert.equal(head.headers.get('X-Edge-HTML-Cache'),'HIT');
      assert.equal(await head.text(),'');
      assert.equal(originCalls,1,path);
    }
    // No waitUntil: the put is awaited.
    fake.store.clear();
    await proxy.fetch(new Request('https://knu-read.xyz/'),edgeEnv);
    assert.equal(fake.store.size,1);
  });
});
test('edge HTML MISS and HIT omit origin compression and cache metadata', async () => {
  await withEdge(async () => {
    // Fetch supplies the decoded body even when the origin encoding headers remain.
    globalThis.fetch = async () => htmlOrigin({
      'Content-Encoding': 'gzip',
      'Content-Length': '42',
      'Vary': 'Accept-Encoding',
    });
    for (const status of ['MISS', 'HIT']) {
      const response = await proxy.fetch(new Request('https://knu-read.xyz/archive'), edgeEnv);
      assert.equal(response.headers.get('X-Edge-HTML-Cache'), status);
      for (const name of ['Content-Encoding', 'Content-Length', 'Vary', 'X-App-Public-Cacheable']) {
        assert.equal(response.headers.get(name), null, name);
      }
      assert.equal(await response.text(), '<html>' + 'x'.repeat(40) + '</html>');
    }
  });
});

test('speculation rejects a noncanonical raw path even for a public destination', async () => {
  const request = {
    url: 'https://knu-read.xyz/archive/./example',
    method: 'GET',
    headers: new Headers({'Sec-Purpose': 'prefetch'}),
  };
  const response = await proxy.fetch(request, edgeEnv);
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('cookies, authorization, kill switch, queries and private paths bypass the edge cache entirely',async()=>{
  await withEdge(async(fake)=>{
    let originCalls=0;
    globalThis.fetch=async()=>{originCalls++;return htmlOrigin();};
    const cases=[
      ['cookie','https://knu-read.xyz/',{headers:{Cookie:'session=a'}},edgeEnv],
      ['authorization','https://knu-read.xyz/archive',{headers:{Authorization:'Bearer x'}},edgeEnv],
      ['kill switch','https://knu-read.xyz/',{},{...edgeEnv,ENABLE_PUBLIC_EDGE_CACHE:'false'}],
      ['query','https://knu-read.xyz/archive?q=abc',{},edgeEnv],
      ['login','https://knu-read.xyz/login',{},edgeEnv],
      ['non-canonical host','https://public.workers.dev/',{},edgeEnv],
      ['post','https://knu-read.xyz/',{method:'POST'},edgeEnv],
    ];
    for (const [name,url,init,e] of cases) {
      const before=originCalls;
      const r=await proxy.fetch(new Request(url,init),e);
      if (name!=='non-canonical host') assert.equal(r.headers.get('X-Edge-HTML-Cache'),'BYPASS',name);
      assert.equal(r.headers.get('X-App-Public-Cacheable'),null,name);
      assert.equal(originCalls,before+1,name);
    }
    assert.equal(fake.calls.match,0);
    assert.equal(fake.calls.put,0);
  });
});
test('origin responses that are unsafe are never stored',async()=>{
  await withEdge(async(fake)=>{
    const variants=[
      ()=>htmlOrigin({'Set-Cookie':'session=a'}),
      ()=>new Response('<html></html>',{status:200,headers:{'Content-Type':'text/html'}}),
      ()=>htmlOrigin({'Vary':'Accept-Encoding, Cookie'}),
      ()=>htmlOrigin({'Cache-Control':'private, no-store'}),
      ()=>new Response('nope',{status:404,headers:{'X-App-Public-Cacheable':'anonymous-v1'}}),
    ];
    for (const make of variants) {
      globalThis.fetch=async()=>make();
      const r=await proxy.fetch(new Request('https://knu-read.xyz/pre-seminar'),edgeEnv,{waitUntil(){}});
      assert.equal(r.headers.get('X-Edge-HTML-Cache'),'BYPASS');
      assert.equal(r.headers.get('X-App-Public-Cacheable'),null);
      assert.equal(r.headers.get('Cache-Control'),'no-store');
    }
    assert.equal(fake.calls.put,0);
  });
});
test('Sec-Purpose prefetch/prerender is refused outside the public allowlist',async()=>{
  const original=globalThis.fetch;
  let originCalls=0;
  globalThis.fetch=async()=>{originCalls++;return new Response('ok');};
  try {
    for (const path of ['/logout','/login','/admin/dashboard','/wiki','/api/search','/archive?q=a','/club-room','/static/../login']) {
      for (const header of ['Sec-Purpose','Purpose']) {
        const r=await proxy.fetch(new Request('https://knu-read.xyz'+path,{headers:{[header]:'prefetch;anonymous-client-ip'}}),edgeEnv);
        assert.equal(r.status,403,path);
        assert.equal(r.headers.get('Cache-Control'),'no-store');
      }
    }
    const post=await proxy.fetch(new Request('https://knu-read.xyz/archive',{method:'POST',headers:{'Sec-Purpose':'prerender'}}),edgeEnv);
    assert.equal(post.status,403);
    assert.equal(originCalls,0);
    for (const path of ['/archive','/','/pre-seminar/abc','/static/lms.css']) {
      const ok=await proxy.fetch(new Request('https://knu-read.xyz'+path,{headers:{'Sec-Purpose':'prefetch'}}),edgeEnv);
      assert.equal(ok.status,200,path);
    }
  } finally {globalThis.fetch=original;}
});
