// Static build on disk, synthetic identities, fully intercepted backend.
// These tests send no real mail and do not change any employee account.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
import fs from 'node:fs'; import path from 'node:path'; const root=process.argv[2] || 'out';fs.mkdirSync('work',{recursive:true});const url='http://localhost:4817/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined,headless:true});
const errors=[];
const loginProof='a'.repeat(64);
const proofStorageKey='larsa-hours-login-v1';
const timeout=setTimeout(()=>{console.error('Auth browser test exceeded 150 seconds');process.exit(1)},150000);timeout.unref();
async function navigate(page,reload=false){
  for(let attempt=0;;attempt++){
    try{return await (reload?page.reload({waitUntil:'domcontentloaded'}):page.goto(url,{waitUntil:'domcontentloaded'}))}
    catch(error){if(attempt>=2||!/ERR_NETWORK_CHANGED|ECONNRESET/.test(String(error)))throw error;await page.waitForTimeout(500)}
  }
}
async function fixture({restored,required=false,force=true,sendFails=false,lookupFails=false,cold=false,pending=false}={}){
  const proof=new Date(Date.now()-3_600_000).toISOString();
  const user={id:'auth-fixture',name:'Auth Fixture',email:'auth@example.invalid',password:'FixturePass42!',pin:'246810',enabled:true,active:true,access:'Super Admin',role:'Engineer',emailVerified:true,devices:[{id:'fixture-device',label:'Fixture',firstSeen:proof,lastSeen:proof,lastVerified:proof}]};
  const state={required,force,sendFails,lookupFails,sends:0,checks:[],verifyHold:null,statusHold:null};let staff={users:[user],logs:cold?Array.from({length:24},(_,i)=>({
    id:'past-'+i,uid:user.id,status:i%2?'Out':'In',type:'Office',time:new Date(Date.now()-(1440-i)*60000).toISOString()
  })):[]};
  state.recordCalls=[];
  state.staffLogins=0;
  const context=await browser.newContext({serviceWorkers:'block'});
  await context.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.origin!=='http://localhost:4817')return route.abort();
    const f=path.join(root,u.pathname==='/'?'index.html':u.pathname);
    return fs.existsSync(f)&&fs.statSync(f).isFile()?route.fulfill({path:f}):route.fulfill({status:404,body:''});
  });
  await context.routeWebSocket('**/realtime/**',socket=>socket.close());
  await context.route('**/*.supabase.co/**',async route=>{
    const req=route.request(),u=new URL(req.url());let data=[];
    if(u.pathname.endsWith('/rpc/record_attendance_action')){
      state.recordCalls.push(req.postDataJSON().p_client_event_id);data=[{outcome:'already'}];
    }else if(u.pathname.includes('/auth/')){
      const token=Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600,sub:'00000000-0000-4000-8000-000000000001',role:'authenticated'})).toString('base64url');
      data={access_token:`eyJhbGciOiJIUzI1NiJ9.${token}.test`,refresh_token:'test',token_type:'bearer',expires_in:3600,user:{id:'00000000-0000-4000-8000-000000000001',is_anonymous:true,role:'authenticated'}};
    }else if(u.pathname.endsWith('/functions/v1/staff-session')){
      // Validate the synthetic login without retaining request bodies or logging secrets.
      const body=req.postDataJSON();
      if(body.person!==user.id || body.password!=='FixturePass42!' || Object.keys(body).length!==2){
        errors.push('Invalid staff-session exchange');
        data={ok:false};
      }else{
        state.staffLogins++;
        data={ok:true,proof:loginProof};
      }
    }else if(u.pathname.endsWith('/functions/v1/auth-policy')){
      const p=req.postDataJSON(),policy={enabled:true,force_relogin:state.force,engineer_hours:72,privileged_hours:48,pin_hours:168,pin_verification_required:true,initial_verification_required:true,self_signup_enabled:true};
      if(p.op==='status'){
        state.checks.push(p.method);if(state.statusHold)await state.statusHold;
        data=state.lookupFails?{ok:false,error:'Simulated unavailable'}:{ok:true,required:state.required,exempt:false,hours:p.method==='pin'?168:48,expiresInHours:47,lastVerifiedAt:proof,policy};
      }else data={ok:true,policy};
    }else if(u.pathname.endsWith('/functions/v1/auth-code')){
      const p=req.postDataJSON();
      if(p.op==='send'){state.sends++;data=state.sendFails?{ok:false,error:'Simulated mail unavailable'}:{ok:true}}
      else {if(state.verifyHold)await state.verifyHold;data={ok:p.code==='123456'};if(data.ok)state.required=false;}
    }else if(u.pathname.endsWith('/rpc/server_now'))data=new Date().toISOString();
    else if(u.pathname.endsWith('/rpc/app_state_put')){
      const p=req.postDataJSON();if(p.p_store_key==='larsaStaffV8')staff=p.p_data;
      data=[{applied:true,current_data:p.p_data,current_updated_at:new Date().toISOString()}];
    }else if(u.pathname.endsWith('/app_state')){
      const key=u.searchParams.get('store_key');
      data=key?.startsWith('eq.')?{data:key==='eq.larsaStaffV8'?staff:{},updated_at:new Date().toISOString()}:[{store_key:'larsaStaffV8',data:staff,updated_at:new Date().toISOString()}];
    }
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data),headers:{'access-control-allow-origin':'*'}}).catch(()=>{});
  });
  await context.addInitScript(({user,restored,cold,pending})=>{
    if(localStorage.getItem('auth-fixture-seeded'))return;
    localStorage.setItem('auth-fixture-seeded','1');
    if(pending)localStorage.setItem('larsaLedgerQueueV1',JSON.stringify([{client_event_id:'pending-punch',uid:user.id,status:'In',occurred_at:new Date().toISOString()}]));
    if(!cold)localStorage.setItem('larsaStaffV8',JSON.stringify({users:[user],logs:[]}));
    localStorage.setItem('larsaDeviceId','fixture-device');
    if(restored){const saved=JSON.stringify({user,method:restored});sessionStorage.setItem('larsa-control-session',saved);localStorage.setItem('larsa-control-session-keep',saved);}
  },{user,restored,cold,pending});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  await navigate(page);
  await page.waitForFunction(()=>document.querySelector('#auth-panel, #verify-title, .top-signout'),null,{timeout:45000});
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

const f=await fixture(),p=f.page;
p.setDefaultTimeout(6500);
let actions=[],readFailures=0,blank=false,claimFailure=false;
let releaseRead;
const readGate=new Promise(resolve=>{releaseRead=resolve});
const users=[{id:f.user.id,name:'QA Engineer',department:'Structural',paid:40},{id:'b',name:'QA Designer',department:'Structural',paid:40},{id:'c',name:'QA Part-time',department:'Structural',paid:20}];
await p.route('**/rpc/performance_hours',async r=>{
 const {p_action:act,p_input:inp,p_person:person,p_proof:proof}=r.request().postDataJSON();
 actions.push(act);
 if(person!==f.user.id||proof!==loginProof||act==='verify'){
   errors.push('Hours request missing the staff login proof or attempting a second verification');
   return r.fulfill({status:403,json:{message:'HOURS_VERIFY'}});
 }
 if(act==='read')await readGate;
 if((act==='read'&&readFailures>0)||(act==='claim'&&claimFailure)){
   if(act==='read')readFailures--;
   return r.fulfill({status:503,contentType:'application/json',body:JSON.stringify({message:'Simulated upstream outage'}),headers:{'access-control-allow-origin':'*'}});
 }
 const base={job:'26-105',milestone:'Foundation design',budget:20,planned:inp.from,due:inp.to,rounds:0,person:f.user.id,version:1,submitted:null,finished:null,status:'assigned',credit:null};
 const jobs=[{...base,id:'1'},{...base,id:'2',status:'claimed',person:'b',submitted:inp.from},{...base,id:'3',milestone:'Steel frame',rounds:1,status:'approved',finished:inp.from,credit:20}];
 const data=act==='read'?{admin:true,firstDay:6,people:users,teams:[{id:'st',name:'Structure',ids:users.map(u=>u.id)}],intake:[{...base,id:'j',job:'26-106',team:'st',remaining:8,budget:8}],groups:[{code:'company',label:'Company',people:3,paid:100,earned:20,first_pass:1,done:1,timely:1,errors:0,ids:users.map(u=>u.id)}],grants:[],history:[],capacity:[{person:'c',starts:'2025-01-04',single_week:false,hours:20}],jobs,plan:true,review:true}:{ok:true};
 if(act==='read'&&blank){data.intake=[];data.jobs=[]}
 await r.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data),headers:{'access-control-allow-origin':'*'}});
});
const hp=p.locator('.hp'),btn=name=>hp.getByRole('button',{name,exact:true}).first(),nav=name=>p.locator('.nav-item:visible').filter({hasText:name}).first();
async function shot(name){await p.screenshot({path:'work/'+name+'.png'});const gap=await hp.evaluate(el=>el.scrollWidth-el.clientWidth);console.log(name,'overflow',gap);assert.ok(gap<=2)}
try{
 await f.login();await f.active();
 await p.getByRole('button',{name:/Performance Points and hours performance/i}).first().click();
 if(!await hp.isVisible())await nav('Hours Performance').click();
 try{
   // The first database response is held indefinitely, so this cannot pass by loading the full report.
   await hp.getByText('Effective',{exact:true}).first().waitFor({timeout:2000});
   assert.equal(await btn('Send code').count(),0);
   assert.equal(f.state.sends,0);
 }finally{releaseRead()}
 await hp.getByText('Approved vs scheduled').waitFor();await shot('overview');
 assert.equal(f.state.staffLogins,1);
 assert.ok(actions.includes('read'));
 const initialReads=actions.filter(a=>a==='read').length;
 await p.evaluate(()=>history.replaceState(null,'','?view=hours-performance'));
 await navigate(p,true);await f.active();
 await hp.getByText('Approved vs scheduled').waitFor();
 assert.ok(actions.filter(a=>a==='read').length>initialReads,'Reload must read with the original login proof');
 assert.equal(f.state.staffLogins,1);
 assert.equal(f.state.sends,0);
 assert.equal(await btn('Send code').count(),0);
 await btn('Capacity').click();await shot('capacity');assert.equal(await hp.locator('tbody').first().locator('tr').first().locator('td').nth(1).innerText(),'100 h');await btn('Allocate').click();await hp.locator('dialog').waitFor();
 await hp.locator('dialog select').first().selectOption('b');await hp.locator('dialog button[type=submit]').click();
 await btn('Next 8 weeks').click();await hp.getByText('Staffing outlook').waitFor();
 await hp.getByText('Weekly availability',{exact:true}).waitFor();
 assert.equal(await hp.locator('.hp-matrix tbody button').count(),24);
 await p.getByRole('button',{name:'Toggle theme',exact:true}).click();
 await hp.locator('.hp-matrix').scrollIntoViewIfNeeded();await shot('matrix');
 await hp.locator('.hp-matrix tbody button').first().click();await hp.getByRole('heading',{name:'Deliverables'}).waitFor();
 await btn('Today').click();
 await p.getByRole('button',{name:'Toggle theme',exact:true}).click();
 await btn('Review · 1').click(); await btn('Review claim').click();await hp.locator('dialog button[type=submit]').click();
 await btn('Projects').click();assert.equal(await btn('Claim hours').count(),0);await hp.locator("label").filter({hasText:/^Employee/}).locator("select").selectOption(f.user.id);await btn('Claim hours').click();await hp.locator('dialog button[type=submit]').click();
 await btn('Settings').click();await btn('Permissions').click();await hp.locator('dialog button[type=submit]').click();
 await btn('Overview').click();for(const period of ['Month','Quarter','Year','Week']){await btn(period).click();await hp.getByText('Approved vs scheduled').waitFor()}
 await p.setViewportSize({width:390,height:844});await shot('phone');await btn('Capacity').click();await shot('phone-plan');
 const labels=await p.locator('.mobile-channel-scroll button').evaluateAll(nodes=>nodes.slice(0,2).map(b=>b.getBoundingClientRect().right));
 assert.equal(labels.length,2);assert.ok(labels[1]<=390);
 await p.setViewportSize({width:1366,height:920});await nav('Points & Weekly Targets').click();await p.getByText('Approved against target',{exact:true}).waitFor();
 await nav('Hours Performance').click();await hp.getByText('Approved vs scheduled').waitFor();
 // A temporary failure may retry once, without an automatic replay of a write.
 await btn('Capacity').click();blank=true;readFailures=1;
 const before=actions.length;
 await btn('Next 8 weeks').click();await hp.getByText('No work has been entered for this period.').waitFor();
 assert.deepEqual(actions.slice(before),['read','read']);
 assert.equal(await hp.getByText('Room for sales').count(),0);
 blank=false;readFailures=2;await btn('Today').click();
 await btn('Retry report').waitFor();assert.equal(readFailures,0);
 await btn('Retry report').click();await hp.getByText('Staffing outlook').waitFor();
 await btn('Projects').click();await hp.locator("label").filter({hasText:/^Employee/}).locator("select").selectOption(f.user.id);
 await btn('Claim hours').click();claimFailure=true;
 const beforeClaim=actions.length;await hp.locator('dialog button[type=submit]').click();
 await hp.getByText(/did not confirm the change/).waitFor();
 assert.deepEqual(actions.slice(beforeClaim),['claim']);
 for(const action of ['read','assign','approve','claim','grant'])assert.ok(actions.includes(action),action);
 assert.equal(actions.includes('verify'),false);
 await hp.locator('dialog').getByRole('button',{name:'Close',exact:true}).click();
 await f.logout();
 assert.equal(await p.evaluate(key=>sessionStorage.getItem(key)===null&&localStorage.getItem(key)===null,proofStorageKey),true,'Sign out must clear the hours proof');
 const afterLogout=actions.length;
 // A PIN login may not re-use the previous email session, even via a direct link.
 await p.evaluate(()=>history.replaceState(null,'','?view=hours-performance'));
 await f.login('pin');await f.active();
 await p.locator('.topbar h1').filter({hasText:'Clock In / Out'}).waitFor();
 assert.equal(await hp.count(),0);
 assert.equal(await nav('Hours Performance').count(),0);
 assert.equal(actions.length,afterLogout);
 assert.equal(f.state.staffLogins,1);
 assert.equal(f.state.sends,0);
 await f.logout();
 assert.deepEqual(errors,[]);console.log('PASS',actions);
}catch(e){console.log('FAILED',actions,errors,(await p.locator('body').innerText()).slice(-1150));await p.screenshot({path:'work/error.png'});throw e}
finally{releaseRead();await browser.close()}
