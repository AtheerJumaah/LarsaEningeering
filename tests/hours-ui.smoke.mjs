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
const cors={'access-control-allow-origin':'*'};
const timeout=setTimeout(()=>{console.error('Auth browser test exceeded 150 seconds');process.exit(1)},150000);timeout.unref();
async function navigate(page,reload=false){
  for(let attempt=0;;attempt++){
    try{return await (reload?page.reload({waitUntil:'domcontentloaded'}):page.goto(url,{waitUntil:'domcontentloaded'}))}
    catch(error){if(attempt>=2||!/ERR_NETWORK_CHANGED|ECONNRESET/.test(String(error)))throw error;await page.waitForTimeout(500)}
  }
}
async function fixture({restored,required=false,force=true,sendFails=false,lookupFails=false,cold=false,pending=false,employee=false}={}){
  const proof=new Date(Date.now()-3_600_000).toISOString();
  const user={id:'auth-fixture',name:'Auth Fixture',email:'auth@example.invalid',password:'FixturePass42!',pin:'246810',enabled:true,active:true,access:'Super Admin',role:'Engineer',emailVerified:true,devices:[{id:'fixture-device',label:'Fixture',firstSeen:proof,lastSeen:proof,lastVerified:proof}]};
  const colleague={id:'b',name:'QA Designer',email:'designer@example.invalid',access:'Engineer',role:'Engineer',enabled:true,active:true};
  if(employee)Object.assign(user,colleague);
  const directory=employee?[user]:[user,colleague];
  const state={required,force,sendFails,lookupFails,sends:0,checks:[],verifyHold:null,statusHold:null};let staff={users:directory,logs:cold?Array.from({length:24},(_,i)=>({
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
  await context.addInitScript(({user,restored,cold,pending,directory})=>{
    if(localStorage.getItem('auth-fixture-seeded'))return;
    localStorage.setItem('auth-fixture-seeded','1');
    if(pending)localStorage.setItem('larsaLedgerQueueV1',JSON.stringify([{client_event_id:'pending-punch',uid:user.id,status:'In',occurred_at:new Date().toISOString()}]));
    if(!cold)localStorage.setItem('larsaStaffV8',JSON.stringify({users:directory,logs:[]}));
    localStorage.setItem('larsaDeviceId','fixture-device');
    if(restored){const saved=JSON.stringify({user,method:restored});sessionStorage.setItem('larsa-control-session',saved);localStorage.setItem('larsa-control-session-keep',saved);}
  },{user,restored,cold,pending,directory});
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
let actions=[],readFailures=0,blank=false,claimFailure=false,grants=[];
let releaseRead,liveMeasures=null;
const readGate=new Promise(resolve=>{releaseRead=resolve});
const users=[{id:f.user.id,name:'QA Engineer',department:'Structural',paid:40},{id:'b',name:'QA Designer',department:'Structural',paid:40},{id:'c',name:'QA Part-time',department:'Structural',paid:20}];
await p.route('**/rpc/performance_hours',async r=>{
 const {p_action:act,p_input:inp,p_person:person,p_proof:proof}=r.request().postDataJSON();
 actions.push(act);
 if(person!==f.user.id||proof!==loginProof||act==='verify'){
   errors.push('Hours request missing the staff login proof or attempting a second verification');
   return r.fulfill({status:403,json:{message:'HOURS_VERIFY'}});
 }
 if(act==='visibility')return r.fulfill({headers:cors,json:{enabled:true,admin:true}});
 if(act==='permissions')return r.fulfill({headers:cors,json:{grants}});
 if(act==='grant')grants=[inp];
 if(act==='revoke')grants=grants.filter(g=>g.person!==inp.person);
 if(act==='read')await readGate;
 if((act==='read'&&readFailures>0)||(act==='claim'&&claimFailure)){
   if(act==='read')readFailures--;
   return r.fulfill({status:503,contentType:'application/json',body:JSON.stringify({message:'Simulated upstream outage'}),headers:{'access-control-allow-origin':'*'}});
 }
 const base={job:'26-105',milestone:'Foundation design',budget:20,planned:inp.from,due:inp.to,rounds:0,person:f.user.id,version:1,submitted:null,finished:null,status:'assigned',credit:null};
 const jobs=[{...base,id:'1'},{...base,id:'2',status:'claimed',person:'b',submitted:inp.from},{...base,id:'3',milestone:'Steel frame',rounds:1,status:'approved',finished:inp.from,credit:20}];
 const data=act==='read'?{admin:true,claim:true,firstDay:6,people:users,teams:[{id:'st',name:'Structure',ids:users.map(u=>u.id)}],intake:[{...base,id:'j',job:'26-106',team:'st',remaining:8,budget:8}],groups:[{code:'company',label:'Company',people:3,paid:100,earned:20,first_pass:1,done:1,timely:1,errors:0,ids:users.map(u=>u.id)}],grants:[],history:[],capacity:[{person:'c',starts:'2025-01-04',single_week:false,hours:20}],jobs,plan:true,review:true}:{ok:true};
 if(act==='read'&&blank){data.intake=[];data.jobs=[]}
 if(act==='edit_indicator'){
   assert.equal(inp.id,'quality');
   assert.equal(inp.revision,1);
   assert.equal(inp.categories.length,2);
   liveMeasures=[{id:'delivery',name:'Delivery time',active:true},{...inp,revision:2,active:true},{id:'client',name:'Client feedback',active:true}];
 }
 if(act==='read'&&liveMeasures)data.coreIndicators=liveMeasures;
 await r.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data),headers:{'access-control-allow-origin':'*'}});
});
const hp=p.locator('.hp'),btn=name=>hp.getByRole('button',{name,exact:true}).first(),nav=name=>p.locator('.nav-item:visible').filter({hasText:name}).first();
async function shot(name){await p.screenshot({path:'work/'+name+'.png',animations:'disabled'});const gap=await hp.evaluate(el=>el.scrollWidth-el.clientWidth);console.log(name,'overflow',gap);assert.ok(gap<=2)}
try{
 await f.login();await f.active();
 const home=p.locator('.home-board');
 await home.getByText('Weekly points',{exact:true}).waitFor();
 assert.equal(await home.locator('.home-stat p, .reminder-row label').count(),0);
 assert.ok(await home.locator('.reminder-row > span').evaluateAll(rows=>rows.length>0 && rows.every(row=>row.children.length<=2 && row.querySelector('b'))));
 assert.equal(await p.locator('.module-copy small').count(),0);
 await p.locator('.module-bubble').filter({has:p.getByText('Performance',{exact:true})}).click();
 if(!await hp.isVisible())await nav('Hours Performance').click();
 try{
   // The first database response is held indefinitely, so this cannot pass by loading the full report.
   await hp.getByText('Effective',{exact:true}).first().waitFor({timeout:2000});
   assert.equal(await btn('Send code').count(),0);
   assert.equal(f.state.sends,0);
 }finally{releaseRead()}
 await hp.getByText('Approved vs target').waitFor();await shot('overview');
 assert.equal(f.state.staffLogins,1);
 assert.ok(actions.includes('read'));
 const initialReads=actions.filter(a=>a==='read').length;
 await p.evaluate(()=>history.replaceState(null,'','?view=hours-performance'));
 await navigate(p,true);await f.active();
 await hp.getByText('Approved vs target').waitFor();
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
 await btn('Settings').click();assert.equal(await btn('Permissions').count(),0);
 await btn('Overview').click();for(const period of ['Month','Quarter','Year','Week']){await btn(period).click();await hp.getByText('Approved vs target').waitFor()}
 await p.setViewportSize({width:390,height:844});await shot('phone');await btn('Capacity').click();await shot('phone-plan');
 const labels=await p.locator('.mobile-channel-scroll button').evaluateAll(nodes=>nodes.slice(0,2).map(b=>b.getBoundingClientRect().right));
 assert.equal(labels.length,2);assert.ok(labels[1]<=390);
 await p.setViewportSize({width:1366,height:920});await nav('Points & Weekly Targets').click();await p.getByText('Approved against target',{exact:true}).waitFor();
 await nav('Hours Performance').click();await hp.getByText('Approved vs target').waitFor();
 // A temporary failure may retry once, without an automatic replay of a write.
 await btn('Capacity').click();blank=true;readFailures=1;
 const before=actions.length;
 await btn('Next 8 weeks').click();await hp.getByText('No work has been entered for this period.').waitFor();
 assert.deepEqual(actions.slice(before).filter(a=>a!=='visibility'),['read','read']);
 assert.equal(await hp.getByText('Room for sales').count(),0);
 blank=false;readFailures=2;await btn('Today').click();
 await btn('Retry report').waitFor();assert.equal(readFailures,0);
 await btn('Retry report').click();await hp.getByText('Staffing outlook').waitFor();
 await btn('Projects').click();await hp.locator("label").filter({hasText:/^Employee/}).locator("select").selectOption(f.user.id);
 await btn('Claim hours').click();claimFailure=true;
 const beforeClaim=actions.length;await hp.locator('dialog button[type=submit]').click();
 await hp.getByText(/did not confirm the change/).waitFor();
 assert.deepEqual(actions.slice(beforeClaim).filter(a=>a!=='visibility'),['claim']);
 for(const action of ['visibility','read','assign','approve','claim'])assert.ok(actions.includes(action),action);
 assert.equal(actions.includes('verify'),false);
 await hp.locator('dialog').getByRole('button',{name:'Close',exact:true}).click();
 // A private sample uses a fictional roster and never submits work to the ledger.
 await btn('Overview').click();await hp.getByText('Approved vs target').waitFor();
 const beforeSample=actions.length;
 await btn('Sample data').click();
 await btn('This week').click();
 await btn('Overview').click();
 const employee=hp.locator('label').filter({hasText:/^Employee/}).locator('select');
 await employee.selectOption('all');
 assert.equal(await employee.locator('option').count(),9);
 const totals=hp.locator('.hp-stats article b');
 assert.equal(await totals.first().innerText(),'300 h');
 assert.equal(await totals.nth(1).innerText(),'256 h');
 assert.equal(await totals.last().innerText(),'212 h');
 assert.equal(await hp.getByText('QA Designer',{exact:true}).count(),0);
 const matrix=hp.getByRole('region',{name:'Employee performance board'});
 await matrix.getByRole('heading',{name:'Company performance'}).waitFor();
 assert.equal(await matrix.locator('.hi-who').count(),8);
 assert.equal(await matrix.locator('.hi-project').count(),24);
 assert.equal(await matrix.locator('.hi-bar').count(),72);
 const lake=matrix.locator('.hi-project').filter({hasText:'Lakeview Terminal'});
 assert.deepEqual(await lake.locator('.hi-bar').evaluateAll(bars=>bars.map(b=>b.style.backgroundColor)),Array(3).fill('rgb(255, 146, 146)'));
 assert.equal(await hp.getByText(/clean hours/i).count(),0);
 await shot('sample-overview');await btn('Full board').click();await shot('full-board');await btn('Exit full board').click();
 await matrix.locator('.hi-person').nth(2).scrollIntoViewIfNeeded();
 await shot('paired');
 await btn('Indicators · 3').click();
 await matrix.getByRole('checkbox',{name:'Client feedback',exact:true}).uncheck();
 assert.equal(await matrix.locator('.hi-bar').count(),48);
 await matrix.getByRole('checkbox',{name:'Client feedback',exact:true}).check();
 assert.equal(await matrix.locator('.hi-bar').count(),72);
 await matrix.locator('.hi-project').filter({hasText:'Lakeview Terminal'}).click();
 await hp.locator('dialog').getByText('Critical',{exact:true}).waitFor();
 await hp.locator('dialog').getByRole('button',{name:'Close',exact:true}).click();
 await matrix.locator('.hi-who').first().click();await matrix.getByText('Compare employee').waitFor();
 await shot('pairs-open');
 await matrix.locator('.hi-who').first().click();
 await matrix.getByRole('checkbox',{name:'Client feedback',exact:true}).uncheck();await btn('Indicators · 2').click();
 for(const preset of ['Previous week','2 weeks ago','This month','Previous month','This week']){
   await btn(preset).click();
   assert.equal(await hp.getByLabel('Jump to period').inputValue(),preset);
   assert.equal(await matrix.locator('.hi-who').count(),8);
   if(preset==='Previous month'){
     await btn('Show labels').waitFor();
     assert.ok(await matrix.locator('.hi-bar').evaluateAll(els=>els.every(el=>el.getBoundingClientRect().height>=10)));
     await btn('Full board').click();await shot('month');await btn('Exit full board').click();
   }
 }
 await hp.getByLabel('Jump to period').selectOption({label:'3 weeks ago'});
 assert.equal(await hp.getByLabel('Jump to period').inputValue(),'3 weeks ago');
 await btn('This week').click();
 await btn('Settings').click();await hp.getByLabel('New indicator').fill('Coordination');await btn('Add indicator').click();
 await hp.getByText(/Indicator added/).waitFor();
 await btn('Overview').click();assert.equal(await matrix.locator('.hi-bar').count(),96);
 await matrix.locator('.hi-person').nth(3).scrollIntoViewIfNeeded();await shot('four-bars');
 await p.setViewportSize({width:390,height:844});await matrix.locator('.hi-person').nth(2).scrollIntoViewIfNeeded();await shot('sample-phone');
 await p.setViewportSize({width:1366,height:920});
 await btn('Projects').click();assert.equal(await hp.locator('.hp-job').count(),24);
 const writable=hp.locator('button:enabled').filter({hasText:/^(Assign work|Claim hours|Review claim|Revise|Cancel work|Add incoming job|Allocate|Schedule)$/});
 assert.ok(await writable.count()>0);
 await shot("board");await hp.getByLabel('Filter work').selectOption('Redlines');assert.equal(await hp.locator('.hp-job').count(),2);
 await hp.locator('.hp-nav').getByRole('button',{name:/^Review/}).click();
 await hp.getByText('Claims awaiting review').waitFor();
 assert.ok(await writable.count()>0);
 await btn('Capacity').click();await hp.getByText('8 scheduled employees').waitFor();
 await hp.getByRole('heading',{name:'Capacity by team'}).waitFor();
 await hp.getByRole('row').filter({hasText:'Steel & canopies'}).getByText('20 h over',{exact:true}).waitFor();
 assert.ok(await writable.count()>0);
 await btn('Next 8 weeks').click();await hp.getByText('Weekly availability',{exact:true}).waitFor();
 assert.equal(await hp.locator('.hp-matrix tbody button').count(),64);
 await shot('sample-capacity');
 await btn('Settings').click();
 assert.ok(await writable.count()>0);
 assert.equal(await btn('Permissions').count(),0);
 await hp.locator('.hp-nav').getByRole('button',{name:'Projects',exact:true}).click();
 await btn('Week').click();await btn('Table').click();assert.equal(await hp.locator('.hw-row').count(),24);
 await btn('Details').click();assert.equal(await hp.locator('.hp-job').count(),24);await btn('Board').click();
 await btn('Reports').click();await hp.getByRole('heading',{name:'Hours reports'}).waitFor();
 await hp.getByRole('heading',{name:'Yearly performance'}).waitFor();
 await hp.getByText(/3 of 3 prior calendar years/).waitFor();
 await btn('Department').click();await hp.locator('td').filter({hasText:'Design Studio'}).first().waitFor();
 await btn('History').click();await hp.getByRole('heading',{name:'Activity history'}).waitFor();
 await hp.getByLabel('Practice role').selectOption('Engineer');
 await hp.getByRole('heading',{name:'Add my hours'}).waitFor();
 assert.equal(await hp.locator('.hp-nav button').filter({hasText:'Review'}).count(),0);
 const form=hp.locator('.hw-fields');
 await form.getByLabel('Job number').fill('TRY-77');
 await form.getByLabel('Deliverable / milestone').fill('Wind review');
 await form.getByLabel('Hours spent').fill('3.5');
 await form.getByLabel('Hours to claim').fill('4');
 await btn('Save draft').click();await hp.getByText(/Draft saved/).waitFor();
 await hp.getByRole('button',{name:/TRY-77/}).click();
 assert.equal(await form.getByLabel('Hours to claim').inputValue(),'4');
 await shot('entry');
 await btn('Submit for approval').click();await hp.getByText(/Submitted for independent review/).waitFor();
 await hp.getByLabel('Practice role').selectOption('Manager');
 await hp.getByLabel('Practice as').selectOption('demo-person-1');
 await hp.locator('.hp-nav').getByRole('button',{name:/^Review/}).click();
 const example=hp.locator('.hp-job').filter({hasText:'TRY-77'});
 await example.getByRole('button',{name:'Review claim'}).click();await btn('Round 3').click();
 await hp.locator('dialog textarea').fill('Three checks, support reactions revised.');
 await hp.locator('dialog').getByRole('group',{name:'Coordination'}).getByRole('button',{name:'Standard'}).click();
 await shot('engineering-review');
 await hp.locator('dialog button[type=submit]').click();await hp.getByText(/Hours approved/).waitFor();
 await btn('Projects').click();
 await example.getByText('Standard',{exact:true}).waitFor();
 await example.getByRole('button',{name:'Rate indicators'}).click();
 await hp.locator('dialog').getByRole('button',{name:'Needs attention'}).click();
 await hp.locator('dialog textarea').fill('Recheck handover.');
 await hp.locator('dialog button[type=submit]').click();
 await example.getByText('Needs attention',{exact:true}).waitFor();
 await example.getByRole('button',{name:'Client feedback'}).click();
 await btn('Major error').click();await hp.locator('dialog textarea').fill('Check anchor spacing.');
 await hp.locator('dialog button[type=submit]').click();await example.getByText('Major',{exact:true}).first().waitFor();
 // Editing retains category identity and changes the board and category drill-down together.
 await btn('Settings').click();
 await hp.locator('.hi-settings').scrollIntoViewIfNeeded();await shot('indicator-settings');
 await btn('Edit Coordination').click();
 const editor=hp.locator('form.hi-edit');
 await editor.getByLabel('Indicator name').fill('Drawing clarity');
 await editor.getByLabel('Label 3').fill('Needs revision');
 await editor.getByLabel('Color 3').fill('#7134ce');
 await btn('Remove category 4').click();
 await btn('Add category').click();
 await editor.getByLabel('Label 4').fill('Rework');
 await btn('Move category 3 up').click();
 await btn('Save indicator').click();
 await btn('Edit Drawing clarity').waitFor();
 await btn('Projects').click();
 await example.getByText('Needs revision',{exact:true}).waitFor();
 await btn('Settings').click();await btn('Edit Delivery time').click();
 await editor.getByLabel('Indicator name').fill('Due date');
 await btn('Remove category 5').click();await btn('Remove category 4').click();await btn('Remove category 3').click();
 await editor.getByLabel('Upper limit 1').fill('0');
 await editor.getByLabel('Label 1').fill('Within target');
 await editor.getByLabel('Label 2').fill('Delayed');
 await editor.getByLabel('Color 2').fill('#bd3310');
 await editor.scrollIntoViewIfNeeded();await shot('indicator-editor');
 await p.setViewportSize({width:390,height:844});await editor.scrollIntoViewIfNeeded();await shot('indicator-editor-phone');
 await p.setViewportSize({width:1366,height:920});
 await btn('Save indicator').click();
 await btn('Hide Work quality').click();await btn('Hide Client feedback').click();await btn('Hide Drawing clarity').click();
 assert.equal(await btn('Hide Due date').isDisabled(),true);
 await btn('Overview').click();
 await btn('Indicators · 1').waitFor();
 assert.equal(await lake.locator('.hi-bar').count(),1);
 assert.equal(await lake.locator('.hi-bar').textContent(),'Delayed');
 assert.equal(await lake.locator('.hi-bar').evaluate(b=>b.style.backgroundColor),'rgb(189, 51, 16)');
 await hp.locator('.hw-legend button').filter({hasText:'Delayed'}).click();
 assert.ok(await hp.locator('.hp-job').count()>0);
 assert.ok((await hp.locator('.hp-job .hi-stack').allTextContents()).every(s=>s.includes('Delayed')));
 await btn('Settings').click();await btn('Show Drawing clarity').click();
 await btn('Edit Drawing clarity').click();await btn('Remove category 2').click();await btn('Save indicator').click();
 await btn('Projects').click();await example.getByText('Needs revision (retired)',{exact:true}).waitFor();
 await btn('Reports').click();await hp.locator('.hw-legend').getByText(/Needs revision \(retired\)/).first().waitFor();
 await btn('Capacity').click();await btn('Split hours').click();
 const allocations=hp.locator('.hw-split');await allocations.nth(0).getByLabel('Hours').fill('2');
 await allocations.nth(1).getByLabel('Hours').fill('2');await btn('Save allocations').click();
 await hp.getByText(/Allocations saved/).waitFor();
 await btn('Reset sample').click();await hp.getByText('Approved vs target').waitFor();
 assert.equal(await totals.last().innerText(),'212 h');
 assert.deepEqual(actions.slice(beforeSample).filter(a=>a!=='visibility'),[],'Sample browsing must stay local');
 await btn('Live data').click();
 await btn('Capacity').click();await hp.getByText('QA Designer',{exact:true}).first().waitFor();
 // The fixture returns the edited scale on every subsequent read.
 await btn('Settings').click();await btn('Edit Work quality').click();
 await editor.getByLabel('Indicator name').fill('Engineering standard');
 await btn('Remove category 5').click();await btn('Remove category 4').click();await btn('Remove category 3').click();
 await editor.getByLabel('Label 1').fill('Accepted immediately');
 await editor.getByLabel('Label 2').fill('Recheck');
 await btn('Save indicator').click();
 await btn('Edit Engineering standard').waitFor();
 await p.evaluate(()=>history.replaceState(null,'','?view=hours-performance'));
 await navigate(p,true);await f.active();
 await hp.locator('.hi-bar').filter({hasText:'Accepted immediately'}).first().waitFor();
 assert.equal(actions.filter(a=>a==='edit_indicator').length,1);
 // An owner can open the sample directly, even without loading the live report.
 const readsBeforePreview=actions.filter(a=>a==='read').length;
 await p.evaluate(()=>history.replaceState(null,'','?view=hours-performance&demo=1'));
 await navigate(p,true);await f.active();
 await hp.getByText('Private preview',{exact:true}).waitFor();
 assert.equal(await totals.first().innerText(),'300 h');
 assert.equal(actions.filter(a=>a==='read').length,readsBeforePreview);
 // Owner-only User Setup. The route above intercepts every grant and revocation.
 await p.evaluate(()=>history.replaceState(null,'','?view=access'));
 await navigate(p,true);await f.active();
 const hoursSetup=p.getByRole('group',{name:'Users & Access view'}).getByRole('button',{name:'Hours Performance',exact:true});
 await hoursSetup.click();
 const panel=p.getByRole('region',{name:'Hours Performance access'});
 await panel.getByText('Only you have access').waitFor();
 assert.equal(await panel.getByRole('checkbox').count(),0,'The owner is locked');
 await p.screenshot({path:'work/owner-panel.png'});
 await p.setViewportSize({width:390,height:844});
 assert.ok(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)<=2);
 assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().right<=innerWidth),'The access editor fits within the viewport');
 await p.screenshot({path:'work/owner-panel-phone.png',animations:'disabled'});
 await p.setViewportSize({width:1366,height:920});
 await panel.getByRole('button',{name:/QA Designer/}).click();
 const enable=panel.getByRole('checkbox',{name:'Allow access to Hours Performance'});
 assert.equal(await enable.isChecked(),false);
 await enable.check();
 assert.equal(await panel.getByLabel('Records this person can view').inputValue(),'self');
 assert.equal(await panel.getByLabel('Plan and assign work').isDisabled(),true);
 assert.equal(await panel.getByLabel('Claim own completed hours').isChecked(),false);
 assert.deepEqual(grants,[]);
 await panel.getByRole('button',{name:'Save access'}).click();
 await panel.getByText('Hours access saved.').waitFor();
 assert.deepEqual(grants,[{person:'b',reach:'self',claimer:false,planner:false,reviewer:false}]);
 await enable.uncheck();await panel.getByRole('button',{name:'Revoke access'}).click();
 await panel.getByText('Hours access revoked.').waitFor();
 await panel.getByText('Only you have access').waitFor();assert.deepEqual(grants,[]);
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
 // Both a staff member and another platform administrator are hidden by default.
 for(const isEmployee of [true,false]){
   const hidden=await fixture({employee:isEmployee}),page=hidden.page;
   const deniedActions=[];
   await page.route('**/rpc/performance_hours',async r=>{
     const body=r.request().postDataJSON();
     deniedActions.push(body.p_action);
     if(body.p_proof!==loginProof||body.p_person!==hidden.user.id)errors.push('Invalid visibility proof');
     await r.fulfill({headers:cors,json:{enabled:false,admin:false}});
   });
   await page.evaluate(()=>history.replaceState(null,'','?view=hours-performance&demo=1'));
   const checked=page.waitForResponse(res=>res.url().endsWith('/rpc/performance_hours'));
   await hidden.login();await hidden.active();await checked;
   const points=page.locator('.module-bubble').filter({has:page.getByText('Performance',{exact:true})}).first();
   await points.waitFor();
   assert.equal(await page.locator('.hp').count(),0);
   assert.doesNotMatch(await page.locator('body').innerText(),/hours performance/i);
   await points.click();
   await page.locator('.nav-item:visible').filter({hasText:/Points|Performance/}).first().waitFor();
   assert.doesNotMatch(await page.locator('body').innerText(),/hours performance/i);
   assert.equal(await page.locator('.hp').count(),0);
   if(!isEmployee){
     await page.evaluate(()=>history.replaceState(null,'','?view=access'));
     await navigate(page,true);await hidden.active();
     const views=page.getByRole('group',{name:'Users & Access view'});
     await views.waitFor();
     assert.equal(await views.getByRole('button',{name:'Hours Performance'}).count(),0);
     assert.equal(await page.locator('.ha-panel').count(),0);
   }
   assert.ok(deniedActions.length&&deniedActions.every(a=>a==='visibility'));
   assert.equal(hidden.state.sends,0);
   await hidden.context.close();
 }
 assert.deepEqual(errors,[]);console.log('PASS',actions);
}catch(e){console.log('FAILED',actions,errors,(await p.locator('body').innerText()).slice(-1150));await p.screenshot({path:'work/error.png'});throw e}
finally{releaseRead();await browser.close()}
