// Published UI/production build, synthetic identities, fully intercepted backend.
// These tests send no real mail and do not change any employee account.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {chromium}=require('C:/Users/LENOVO/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const url=process.env.SMOKE_URL||'https://larsaeng.app/';
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const errors=[];let passed=0;
// Playwright routing disables HTTP caching. Preserve published immutable
// bundles across fixture contexts so each auth case is not another complete
// cold asset download. Backend policy and code responses are never cached.
const assets=new Map();
const timeout=setTimeout(()=>{console.error('Auth browser test exceeded 150 seconds');process.exit(1)},150000);timeout.unref();
async function navigate(page,reload=false){
  for(let attempt=0;;attempt++){
    try{return await (reload?page.reload({waitUntil:'domcontentloaded'}):page.goto(url,{waitUntil:'domcontentloaded'}))}
    catch(error){if(attempt>=2||!/ERR_NETWORK_CHANGED|ECONNRESET/.test(String(error)))throw error;await page.waitForTimeout(500)}
  }
}
async function fixture({restored,unknownDevice=false,failRosterOnce=false,failStatusOnce=false,policyEnabled=true,slowRoster=false,changedAccess=false,disabled=false,required=false,force=true,sendFails=false,lookupFails=false,cold=false,pending=false}={}){
  const proof=new Date(Date.now()-3_600_000).toISOString();
  const user={id:'auth-fixture',name:'Auth Fixture',email:'auth@example.invalid',password:'FixturePass42!',pin:'246810',enabled:true,active:true,access:'Super Admin',role:'Engineer',emailVerified:true,devices:unknownDevice?[]:[{id:'fixture-device',label:'Fixture',firstSeen:proof,lastSeen:proof,lastVerified:proof}]};
  const state={required,force,policyEnabled,roles:[],policyReads:0,rosterReads:0,checkedBeforeRoster:false,rosterReady:false,sendFails,lookupFails,sends:0,checks:[],verifyHold:null,statusHold:null};let staff={users:[disabled?{...user,enabled:false}:changedAccess?{...user,access:"Engineer"}:user],logs:cold?Array.from({length:24},(_,i)=>({
    id:'past-'+i,uid:user.id,status:i%2?'Out':'In',type:'Office',time:new Date(Date.now()-(1440-i)*60000).toISOString()
  })):[]};
  state.recordCalls=[];
  state.growthWrites=0;state.countReads=0;state.growthReads=0;
  // PostgreSQL jsonb returns these keys in a different order than the UI.
  const growth={version:1,development:[],pointTargets:{[user.id]:47}};
  const context=await browser.newContext({serviceWorkers:'block'});
  await context.route('**/_next/static/**',async route=>{
    const key=route.request().url();
    if(!assets.has(key))assets.set(key,(async()=>{const response=await route.fetch();return {status:response.status(),headers:response.headers(),body:await response.body()}})());
    await route.fulfill(await assets.get(key));
  });
  await context.routeWebSocket('**/realtime/**',socket=>socket.close());
  await context.route('**/*.supabase.co/**',async route=>{
    const req=route.request(),u=new URL(req.url());let data=[];
    if(u.pathname.endsWith('/rpc/notify_counts')){state.countReads++;data={ok:true,unread:0,all:0,archived:0,byCategory:{}}}
    else if(u.pathname.endsWith('/rpc/record_attendance_action')){
      state.recordCalls.push(req.postDataJSON().p_client_event_id);data=[{outcome:'already'}];
    }else if(u.pathname.includes('/auth/')){
      const token=Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600,sub:'00000000-0000-4000-8000-000000000001',role:'authenticated'})).toString('base64url');
      data={access_token:`eyJhbGciOiJIUzI1NiJ9.${token}.test`,refresh_token:'test',token_type:'bearer',expires_in:3600,user:{id:'00000000-0000-4000-8000-000000000001',is_anonymous:true,role:'authenticated'}};
    }else if(u.pathname.endsWith('/functions/v1/auth-policy')){
      const p=req.postDataJSON(),policy={enabled:state.policyEnabled,force_relogin:state.force,engineer_hours:72,privileged_hours:48,pin_hours:168,pin_verification_required:true,initial_verification_required:true,self_signup_enabled:true};
      if(p.op==='policy')state.policyReads++;
      if(p.op==='status'){
        state.roles.push(p.access);
        if(!state.rosterReady)state.checkedBeforeRoster=true;
        state.checks.push(p.method);
        if(state.holdFirst&&state.checks.length===1)await state.holdFirst;
        if(state.statusHold)await state.statusHold;
        data=state.lookupFails||(failStatusOnce&&state.checks.length===1)?{ok:false,error:'Simulated unavailable'}:{ok:true,required:state.policyEnabled&&(changedAccess?p.access==="Super Admin":state.required),exempt:false,hours:p.method==='pin'?168:48,expiresInHours:47,lastVerifiedAt:proof,policy};
      }else data={ok:true,policy};
    }else if(u.pathname.endsWith('/functions/v1/auth-code')){
      const p=req.postDataJSON();
      if(p.op==='send'){state.sends++;data=state.sendFails?{ok:false,error:'Simulated mail unavailable'}:{ok:true}}
      else {if(state.verifyHold)await state.verifyHold;data={ok:p.code==='123456'};if(data.ok)state.required=false;}
    }else if(u.pathname.endsWith('/rpc/server_now'))data=new Date().toISOString();
    else if(u.pathname.endsWith('/rpc/app_state_put')){
      const p=req.postDataJSON();if(p.p_store_key==='larsaStaffV8')staff=p.p_data;
      if(p.p_store_key==='larsaStaffGrowthV1'){state.growthWrites++;p.p_data={version:1,development:p.p_data.development,pointTargets:p.p_data.pointTargets}}
      data=[{applied:true,current_data:p.p_data,current_updated_at:new Date().toISOString()}];
    }else if(u.pathname.endsWith('/app_state')){
      const key=u.searchParams.get('store_key');
      if(key==='eq.larsaStaffV8'&&!state.rosterReady){
        state.rosterReads++;
        if(failRosterOnce&&state.rosterReads===1)return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({message:'Temporary failure'}),headers:{'access-control-allow-origin':'*'}});
        if(slowRoster)await new Promise(r=>setTimeout(r,450));
        state.rosterReady=true;
      }
      if(key==='eq.larsaStaffGrowthV1')state.growthReads++;
      data=key?.startsWith('eq.')?{data:key==='eq.larsaStaffV8'?staff:key==='eq.larsaStaffGrowthV1'?growth:{},updated_at:new Date().toISOString()}:[{store_key:'larsaStaffV8',data:staff,updated_at:new Date().toISOString()}];
    }
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data),headers:{'access-control-allow-origin':'*'}}).catch(()=>{});
  });
  await context.addInitScript(({user,restored,cold,pending})=>{
    if(window!==window.top)return;
    // Record even transient form mounts, before hydration or while a request is pending.
    window.sawLogin=false;window.sawRecovery=false;
    const watch=new MutationObserver(()=>{
      if(document.querySelector('.session-start [role=alert]'))window.sawRecovery=true;
      if(document.querySelector('#auth-panel')){window.sawLogin=true;watch.disconnect()}
    });
    watch.observe(document,{subtree:true,childList:true});
    if(localStorage.getItem('auth-fixture-seeded'))return;
    localStorage.setItem('auth-fixture-seeded','1');
    if(pending)localStorage.setItem('larsaLedgerQueueV1',JSON.stringify([{client_event_id:'pending-punch',uid:user.id,status:'In',occurred_at:new Date().toISOString()}]));
    if(!cold)localStorage.setItem('larsaStaffV8',JSON.stringify({users:[user],logs:[]}));
    localStorage.setItem('larsaDeviceId','fixture-device');
    if(restored){const saved=JSON.stringify({user,method:restored});sessionStorage.setItem('larsa-control-session',saved);localStorage.setItem('larsa-control-session-keep',saved);}
  },{user,restored,cold,pending});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  await navigate(page);
  await page.waitForFunction(()=>document.querySelector('#auth-panel, #verify-title, .top-signout, .session-start [role=alert]'),null,{timeout:45000});
  const login=async(method='email')=>{
    await page.locator('#auth-tab-'+method).click();
    if(method==='email'){await page.locator('input[name=email]').fill(user.email);await page.locator('input[name=password]').fill('FixturePass42!')}
    else await page.getByPlaceholder('Enter your PIN').fill('246810');
    await page.locator('#auth-panel button[type=submit]').click();
  };
  const active=()=>page.locator('.top-signout').waitFor({timeout:15000});
  const logout=async()=>{await page.locator('.top-signout').click();await page.locator('#auth-panel button[type=submit]').waitFor();assert.deepEqual(await page.evaluate(()=>[sessionStorage.getItem('larsa-control-session'),localStorage.getItem('larsa-control-session-keep')]),[null,null])};
  const gate=()=>page.getByRole('heading',{name:'Verify your email'}).waitFor({timeout:15000});
  const verify=async()=>{await page.getByLabel('Verification Code').fill('123456');await page.getByRole('button',{name:'Verify & Sign In',exact:true}).click();await active()};
  return {page,state,proof,user,context,login,active,logout,gate,verify};
}
async function run(name,fn,options){if(process.env.AUTH_CASE_FILTER&&!new RegExp(process.env.AUTH_CASE_FILTER).test(name))return;const started=Date.now();const f=await fixture(options);try{await fn(f);passed++;console.log('PASS',name,`${Date.now()-started}ms`)}catch(error){console.error('AUTH DIAGNOSTIC',JSON.stringify({name,checks:f.state.checks,sends:f.state.sends,body:(await f.page.locator('body').innerText()).slice(-1800),session:await f.page.evaluate(()=>sessionStorage.getItem('larsa-control-session')),errors}));throw error}finally{await f.context.close()}}
try{
  await run('workspace reads performance data without saving it or refreshing notifications on unrelated changes',async f=>{
    await f.active();
    for(let i=0;i<90&&!f.state.growthReads;i++)await f.page.waitForTimeout(50);
    assert.ok(f.state.growthReads);
    await f.page.waitForTimeout(1100);
    const before=f.state.countReads;
    assert.ok(before>0);
    for(let i=0;i<4;i++){
      await f.page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'larsaStaffGrowthV1'})));
      await f.page.waitForTimeout(90);
    }
    await f.page.waitForTimeout(1100);
    assert.equal(f.state.growthWrites,0,'reading performance data must never enqueue a write');
    assert.equal(f.state.countReads,before,'unrelated storage refreshes must not poll the bell');
    assert.equal(await f.page.evaluate(()=>JSON.parse(localStorage.getItem('larsaStaffGrowthV1')).pointTargets['auth-fixture']),47);
  },{restored:'email',policyEnabled:false});
  await run('repeated email/PIN sign-in, immediate logout, no renewed email timestamp',async f=>{
    for(const method of ['email','email','email','pin','pin','email']){await f.login(method);await f.active();await f.logout()}
    assert.equal(f.state.sends,0);assert.ok(f.state.checks.includes('pin'));
    const stamp=await f.page.evaluate(()=>JSON.parse(localStorage.getItem('larsaStaffV8')).users[0].devices[0].lastVerified);
    assert.equal(stamp,f.proof,'password logins must not extend verified time');
    await navigate(f.page,true);await f.page.locator('#auth-panel button[type=submit]').waitFor();await f.page.waitForTimeout(500);assert.equal(await f.page.locator('.top-signout').count(),0);
  });
  await run('expired email ignores local fresh flag; send failure stays gated and can retry',async f=>{
    await f.login();await f.gate();await f.page.getByText(/Could not send a verification code:/).waitFor();
    assert.equal(await f.page.locator('.top-signout').count(),0);
    f.state.sendFails=false;await f.page.getByRole('button',{name:'Resend Code'}).click();await f.verify();await f.logout();await f.login();await f.active();assert.equal(f.state.sends,2);
  },{required:true,sendFails:true});
  for(const method of Array.from({length:Number(process.env.RESTORE_REPEATS)||1},()=>['email','pin']).flat())await run(`remembered ${method} session checks expiry and cancel prevents resurrection`,async f=>{
    await f.gate();assert.equal(await f.page.evaluate(()=>window.sawLogin),false);assert.ok(f.state.checks.includes(method));await f.page.getByRole('button',{name:'Cancel',exact:true}).click();await navigate(f.page,true);await f.page.locator('#auth-panel button[type=submit]').waitFor();await f.page.waitForTimeout(500);assert.equal(await f.page.locator('.top-signout').count(),0);
  },{restored:method,required:true});
  for(const method of ['email','pin'])await run(`valid remembered ${method} opens directly in a new tab with slow verification`,async f=>{
    if(method==='email'){
      await f.page.locator('#auth-tab-email').click();
      await f.page.locator('#auth-panel input[type=checkbox]').check();
      await f.login(method);
    }
    await f.active();
    assert.ok(await f.page.evaluate(()=>localStorage.getItem('larsa-control-session-keep')));
    await f.page.close();
    const page=await f.context.newPage();
    let release;
    f.state.statusHold=new Promise(resolve=>{release=resolve});
    f.state.checks.length=0;
    try{
      await navigate(page);
      await page.locator('.session-start').waitFor();
      for(let i=0;i<100&&!f.state.checks.length;i++)await page.waitForTimeout(50);
      assert.ok(f.state.checks.includes(method));
      await page.waitForTimeout(200);
      assert.equal(await page.locator('#auth-panel, .top-signout, #verify-title').count(),0);
    }finally{release()}
    await page.locator('.top-signout').waitFor({timeout:15000});
    assert.equal(await page.evaluate(()=>window.sawLogin),false);
    assert.equal(f.state.sends,0);
  },method==='pin'?{restored:'pin'}:{});
  await run('saved session retries a failed policy check without showing credentials or workspace',async f=>{
    await f.page.locator('.session-start [role=alert]').waitFor();
    assert.equal(await f.page.locator('.top-signout').count(),0);
    f.state.lookupFails=false;
    await f.page.getByRole('button',{name:'Try again',exact:true}).click();
    await f.active();
    assert.equal(await f.page.evaluate(()=>window.sawLogin),false);
    await f.logout();await navigate(f.page,true);
    await f.page.locator('#auth-panel').waitFor();
  },{restored:'email',lookupFails:true});
  await run('saved session cannot restore a disabled employee from an old roster',async f=>{
    await f.page.locator('#auth-panel').waitFor();
    assert.equal(await f.page.locator('.top-signout').count(),0);
    assert.equal(await f.page.evaluate(()=>localStorage.getItem('larsa-control-session-keep')),null);
  },{restored:'email',disabled:true});
  await run('tab-only login restores on refresh but ends when the tab closes',async f=>{
    await f.page.locator('#auth-tab-email').click();
    await f.page.locator('#auth-panel input[type=checkbox]').uncheck();
    await f.login();await f.active();
    await navigate(f.page,true);await f.active();
    assert.equal(await f.page.evaluate(()=>window.sawLogin),false);
    assert.equal(await f.page.evaluate(()=>localStorage.getItem('larsa-control-session-keep')),null);
    await f.page.close();
    const next=await f.context.newPage();await navigate(next);
    await next.locator('#auth-panel').waitFor();
  });
  for(const method of ['email','pin'])await run(`saved ${method} overlaps startup checks and never prompts when verification is off`,async f=>{
    await f.active();await f.page.waitForTimeout(250);
    assert.equal(f.state.checkedBeforeRoster,true);
    assert.deepEqual(f.state.checks,[method]);
    assert.equal(f.state.policyReads,0);
    assert.equal(f.state.sends,0);
    assert.equal(await f.page.evaluate(()=>window.sawLogin),false);
    f.state.policyEnabled=true;
    await f.page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await f.gate();
    assert.equal(f.state.sends,1);
  },{restored:method,policyEnabled:false,required:true,slowRoster:true});
  await run('saved session discards the cached role verdict before a code can be sent',async f=>{
    await f.active();
    assert.deepEqual(f.state.roles,['Super Admin','Engineer']);
    assert.equal(f.state.sends,0);
  },{restored:'email',changedAccess:true,slowRoster:true});
  await run('manual sign-in with verification off does not recheck immediately or send a code',async f=>{
    await f.login();await f.active();await f.page.waitForTimeout(250);
    assert.deepEqual(f.state.checks,['email']);
    assert.equal(f.state.sends,0);
  },{policyEnabled:false,required:true});
  await run('saved session recovers from a failed directory request without a click',async f=>{
    await f.active();
    assert.ok(f.state.rosterReads>=2);
    assert.equal(await f.page.evaluate(()=>window.sawRecovery||window.sawLogin),false);
    assert.equal(f.state.sends,0);
  },{restored:'email',failRosterOnce:true,policyEnabled:false});
  await run('saved session automatically retries a temporary verification outage',async f=>{
    await f.active();
    assert.deepEqual(f.state.checks,['email','email']);
    assert.equal(await f.page.evaluate(()=>window.sawRecovery||window.sawLogin),false);
    assert.equal(f.state.sends,0);
  },{restored:'email',failStatusOnce:true,policyEnabled:false});
  for(const policyEnabled of [false,true]){
    await run('Accounting reuses authorized session with no device history, policy '+(policyEnabled?'current':'off'),async f=>{
      const {page,state}=f;
      for(let visit=0;visit<2;visit++){
        if(visit)await navigate(page,true);
        await f.active();
        await page.locator('.module-bubble').filter({has:page.getByText('Accounting',{exact:true})}).click();
        await page.getByRole('heading',{name:'Accounting Dashboard',exact:true}).waitFor({timeout:8000});
        assert.equal(await page.getByRole('button',{name:'Email Me a Code'}).count(),0);
        assert.equal(state.sends,0);
      }
      assert.ok(state.checks.includes('email'));
    },{restored:'email',unknownDevice:true,policyEnabled,required:!policyEnabled});
  }
  await run('active session respects force-relogin switch and notices policy edits on focus',async f=>{
    await f.login();await f.active();f.state.required=true;f.state.force=false;
    await f.page.evaluate(()=>window.dispatchEvent(new Event('focus')));await f.page.waitForTimeout(300);assert.equal(await f.page.locator('.top-signout').count(),1);
    f.state.force=true;await f.page.evaluate(()=>window.dispatchEvent(new Event('focus')));await f.gate();await f.verify();
  });
  await run('fresh device login does not resubmit downloaded punch history',async f=>{
    await f.login();await f.active();
    await f.page.waitForTimeout(1600);
    assert.deepEqual(f.state.recordCalls,[]);
    await f.page.evaluate(()=>{
      const staff=JSON.parse(localStorage.getItem('larsaStaffV8'));
      staff.logs.push({id:'fresh-local-punch',uid:staff.users[0].id,time:new Date().toISOString(),type:'Office',status:'In'});
      localStorage.setItem('larsaStaffV8',JSON.stringify(staff));
    });
    await f.page.waitForTimeout(600);
    assert.deepEqual(f.state.recordCalls,['fresh-local-punch']);
  },{cold:true});
  await run('sign-in retains and delivers an explicit pending punch',async f=>{
    await f.login();await f.active();
    await f.page.waitForTimeout(700);
    assert.deepEqual(f.state.recordCalls,['pending-punch']);
  },{cold:true,pending:true});
  await run('verification outage offers retry without silently bypassing policy',async f=>{
    await f.login();await f.page.getByText('The verification service is unavailable. Please try again shortly.').waitFor();
    assert.equal(await f.page.locator('.top-signout').count(),0);f.state.lookupFails=false;
    await f.page.getByRole('button',{name:'Try again',exact:true}).click();await f.active();
  },{lookupFails:true});
  for(const required of [false,true])await run('recover a stalled first lookup with verification '+(required?'required':'off'),async f=>{
    let release;
    f.state.holdFirst=new Promise(resolve=>{release=resolve});
    try{
      await f.page.locator('#auth-tab-email').click();
      await f.page.locator('#auth-panel input[type=checkbox]').check();
      await f.login();
      if(required){
        await f.gate();
        await f.page.getByRole('button',{name:'Verify & Sign In',exact:true}).waitFor();
        assert.equal(f.state.sends,1);
        assert.equal(await f.page.locator('.top-signout').count(),0);
      }else{
        await f.active();
        assert.equal(f.state.sends,0);
      }
      assert.deepEqual(f.state.checks,['email','email']);
    }finally{release()}
    if(!required){await navigate(f.page,true);await f.active();assert.equal(f.state.sends,0)}
  },{required,policyEnabled:required});
  await run('retry now recovers both stalled requests without retyping credentials',async f=>{
    let release;
    f.state.statusHold=new Promise(resolve=>{release=resolve});
    try{
      await f.login();
      const retry=f.page.getByRole('button',{name:'Retry now'});
      await retry.waitFor({timeout:10000});
      f.state.statusHold=null;
      await retry.click();
      await f.active();
      assert.equal(f.state.checks.length,3);
      assert.equal(f.state.sends,0);
    }finally{release()}
  });
  await run('cancel a delayed check and retry without re-entering credentials',async f=>{
    let release;
    f.state.statusHold=new Promise(resolve=>{release=resolve});
    await f.login();
    await f.page.getByText(/Still waiting for the server/).waitFor({timeout:10000});
    assert.equal(f.state.checks.length,2);
    await f.page.getByRole('button',{name:'Cancel',exact:true}).click();
    f.state.statusHold=null;
    release();
    await f.page.waitForTimeout(350);
    assert.equal(await f.page.locator('.top-signout').count(),0);
    await f.page.locator('#auth-panel button[type=submit]').click();
    await f.active();
  });
  await run('logout in another tab cancels an in-flight login response',async f=>{
    let release;f.state.statusHold=new Promise(resolve=>{release=resolve});await f.login();
    await f.page.waitForFunction(()=>document.querySelector('#auth-panel button[type=submit]')?.disabled);
    await f.page.evaluate(()=>{const channel=new BroadcastChannel('larsa-control-auth-v1');channel.postMessage({type:'signed-out'});setTimeout(()=>channel.close(),100)});
    await f.page.waitForTimeout(150);release();f.state.statusHold=null;
    await f.page.waitForTimeout(600);assert.equal(await f.page.locator('.top-signout').count(),0);await f.login();await f.active();
  });
  await run('cancelled code confirmation cannot sign the user back in',async f=>{
    await f.login();await f.gate();await f.page.getByRole('button',{name:'Verify & Sign In',exact:true}).waitFor();
    let release;f.state.verifyHold=new Promise(resolve=>{release=resolve});
    await f.page.getByLabel('Verification Code').fill('123456');await f.page.getByRole('button',{name:'Verify & Sign In',exact:true}).click();
    await f.page.getByRole('button',{name:'Cancel',exact:true}).click();release();await f.page.waitForTimeout(600);assert.equal(await f.page.locator('.top-signout').count(),0);
  },{required:true});
  await run('staff navigation never paints the demo login or the previous performance page',async f=>{
    const {page}=f;
    await f.active();
    // Hold the packed script so the login markup exists across multiple paints.
    let release;
    const delay=new Promise(resolve=>{release=resolve});
    await page.route('**/engines/larsa-pulse-board-v33.js*',async route=>{
      await delay;
      await route.fallback();
    });
    await page.addInitScript(()=>{
      if(window!==window.top)return;
      window.unexpectedPaints=[];
      const targets={'Performance Dashboard':'dashboard','Performance Workboard':'performance','Performance Reports':'reports'};
      function inspect(){
        const frame=document.querySelector('iframe.engine.active');
        const expected=targets[document.querySelector('h1')?.textContent];
        if(expected && frame && getComputedStyle(frame).visibility==='visible' && frame.offsetHeight){
          const doc=frame.contentDocument;
          const actual=doc?.querySelector('.nav button.active[data-page]')?.dataset.page;
          if(doc?.getElementById('login')?.offsetHeight || actual!==expected || !doc?.querySelector('#content')?.firstElementChild){
            window.unexpectedPaints.push({expected,actual});
          }
        }
        requestAnimationFrame(inspect);
      }
      requestAnimationFrame(inspect);
    });
    const dest=new URL(url);dest.searchParams.set('view','staff-dashboard');
    await page.goto(dest.href,{waitUntil:'domcontentloaded'});
    const ready=section=>page.waitForFunction(section=>{
      const frame=document.querySelector('iframe.engine.active');
      return frame && getComputedStyle(frame).visibility==='visible' &&
        frame.contentDocument?.querySelector('.nav button.active[data-page]')?.dataset.page===section &&
        frame.contentDocument.querySelector('#content')?.firstElementChild!=null;
    },section,{timeout:12000});
    try{
      await page.waitForFunction(()=>document.querySelector('iframe.engine.active')?.contentDocument?.getElementById('login')!=null);
      await page.locator('.nav-item').filter({hasText:'Performance Workboard'}).click();
      await page.locator('.nav-item').filter({hasText:'Performance Reports'}).click();
      assert.equal(await page.locator('iframe.engine.active').isVisible(),false);
    }finally{release()}
    await ready('reports');
    await page.locator('.nav-item').filter({hasText:'Performance Workboard'}).click();
    await ready('performance');
    await page.locator('.nav-item').filter({hasText:'Performance Dashboard'}).click();
    await ready('dashboard');
    assert.deepEqual(await page.evaluate(()=>window.unexpectedPaints),[]);
  },{restored:'email'});
  assert.deepEqual(errors,[]);console.log('AUTH BROWSER COMPLETE',JSON.stringify({passed,runtimeErrors:errors.length}));
}finally{clearTimeout(timeout);await browser.close()}
