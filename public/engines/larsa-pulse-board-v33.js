/* Larsa Pulse Board v33: read-only presentation for the existing Timesheet page. */
(function(){
  'use strict';
  var W=window, installed=false, TZ='America/Chicago';
  var teamBoard=document.body?.hasAttribute?.('data-team-timesheet');
  var teamRoster=[], teamRows=[], teamFirstDay=6;
  if(!document.querySelector('link[data-v33-summary-css]')){
    var summaryCss=document.createElement('link');
    summaryCss.rel='stylesheet';
    summaryCss.href='/engines/larsa-pulse-board-v33-summary.css?v=20261108f';
    summaryCss.setAttribute('data-v33-summary-css','');
    document.head.appendChild(summaryCss);
  }
  // These formatters are used once per visible/session row. Constructing a
  // new Intl.DateTimeFormat inside dateKey() made a large attendance history
  // spend seconds doing formatter setup before the first board could paint.
  var DATE_PARTS_FORMATTER,DAY_LABEL_FORMATTER,DAY_LABEL_SHORT_FORMATTER,TIME_FORMATTER,DATE_TIME_FORMATTER;
  function zoneName(){return TZ==='Asia/Baghdad'?'Baghdad':'U.S. Central'}
  function configureZone(value){
    var next=value==='Asia/Baghdad'?'Asia/Baghdad':'America/Chicago';
    if(TZ===next&&TIME_FORMATTER)return false;
    TZ=next;
    DATE_PARTS_FORMATTER=new Intl.DateTimeFormat('en-US',{timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit'});
    DAY_LABEL_FORMATTER=new Intl.DateTimeFormat('en-US',{timeZone:TZ,weekday:'long',month:'short',day:'numeric'});
    DAY_LABEL_SHORT_FORMATTER=new Intl.DateTimeFormat('en-US',{timeZone:TZ,weekday:'short',month:'short',day:'numeric'});
    TIME_FORMATTER=new Intl.DateTimeFormat('en-US',{timeZone:TZ,hour:'numeric',minute:'2-digit'});
    DATE_TIME_FORMATTER=new Intl.DateTimeFormat('en-US',{timeZone:TZ,weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
    periodCache=null;
    return true;
  }
  function switchZone(value){
    if(!configureZone(value))return;
    el('v33Drawer')?.remove();
    draw();
  }
  configureZone(W.frameElement?.getAttribute?.('data-attendance-zone'));
  function addStyle(){if(document.getElementById('larsa-pulse-board-v33-style'))return;var l=document.createElement('link');l.id='larsa-pulse-board-v33-style';l.rel='stylesheet';l.href='/engines/larsa-pulse-board-v33.css?v=0f5a9c2';(document.head||document.documentElement).appendChild(l);var s=document.createElement('style');s.textContent='.v33-trendDay{cursor:pointer}.v33-trendDay:focus-visible{outline:2px solid var(--accent);outline-offset:3px}#content.v33-boot-pending{visibility:hidden}#content.v33-boot-pending:before{content:"Opening Timesheet…";visibility:visible;display:block;padding:48px 20px;text-align:center;color:var(--muted);font-weight:800;letter-spacing:.01em}';(document.head||document.documentElement).appendChild(s)}
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]})}
  function el(id){return document.getElementById(id)}
  // The packed engine keeps activePage and larsaSharedAttendanceSessions as
  // global lexical bindings, not window properties. Mirror them so this
  // external presentation layer can reliably activate on the real Timesheet.
  function markTimesheetPending(){var c=el('content');if(!c)return;if(W.activePage!=='timesheet'||c.querySelector('.v33-shell')){c.classList.remove('v33-boot-pending');W.__v33PendingSince=0;return}if(!W.__v33PendingSince)W.__v33PendingSince=Date.now();if(Date.now()-W.__v33PendingSince<2500)c.classList.add('v33-boot-pending');else c.classList.remove('v33-boot-pending')}
  function finishPendingNav(){if(!W.__larsaTimesheetPendingNav)return false;W.__larsaTimesheetPendingNav=false;try{if(typeof activePage!=='undefined')activePage='timesheet'}catch(e){}W.activePage='timesheet';try{if(typeof renderShell==='function')renderShell()}catch(e){}try{if(typeof renderActions==='function')renderActions()}catch(e){}return true}
  function syncLegacyGlobals(){try{if(typeof activePage!=='undefined')W.activePage=activePage}catch(e){};finishPendingNav();try{if(typeof larsaSharedAttendanceSessions==='function')W.larsaSharedAttendanceSessions=larsaSharedAttendanceSessions}catch(e){};try{if(W.activePage==='timesheet'){markTimesheetPending();refineTimesheet()}}catch(e){}}
    function refineTimesheet(){
      if(W.activePage!=='timesheet')return;
      var over=document.querySelector('.v33-overline');
      var title=document.querySelector('.v33-hero h2');
      var intro=document.querySelector('.v33-hero p');
      var boardTitle=document.querySelector('.v33-board h3');
      var boardIntro=document.querySelector('.v33-board p');
      if(over)over.textContent='Timesheet · team work board';
      if(title)title.textContent='Team timesheet at a glance';
      if(intro)intro.textContent='Review recorded hours by employee, day, and work mode · '+zoneName()+'.';
      if(boardTitle)boardTitle.textContent=/Monthly rhythm bands/i.test(boardTitle.textContent||'')?'Monthly timesheet rhythm':'Employee timesheet by day';
      if(boardIntro)boardIntro.textContent=/Monthly timesheet rhythm/i.test(boardTitle&&boardTitle.textContent||'')?'Expand a week to compare employees and daily coverage.':'Colored ribbons show work mode; select any day for exact clock-in/out.';
    }
  function num(v){var n=Number(v);return Number.isFinite(n)?n:0}
  function fmt(v){var n=Math.round(num(v)*100)/100;return String(n).replace(/\.00$/,'').replace(/(\.\d)0$/,'$1')}
  function mode(s){var x=String((s&&s.Type)||(s&&s.type)||(s&&s.mode)||'').toLowerCase();return x.indexOf('site')>=0?'Site':(x.indexOf('remote')>=0||x.indexOf('online')>=0?'Online':'Office')}
  function name(s){return String((s&&s.Employee)||(s&&s.employee)||(s&&s.name)||'Unknown')}
  function iso(s){return s&&((s.In)||(s.in)||(s.time))}
  function dateKey(value){if(!value)return '';var d=new Date(value);if(isNaN(d))return '';var p=DATE_PARTS_FORMATTER.formatToParts(d).reduce(function(o,x){o[x.type]=x.value;return o},{});return p.year+'-'+p.month+'-'+p.day}
  function dayLabel(key,short){var d=new Date(key+'T12:00:00Z');return (short?DAY_LABEL_SHORT_FORMATTER:DAY_LABEL_FORMATTER).format(d)}
  function time(value){if(!value)return '—';var d=new Date(value);if(isNaN(d))return '—';return TIME_FORMATTER.format(d)}
  function dateTime(value){if(!value)return 'Not recorded';var d=new Date(value);if(isNaN(d))return 'Not recorded';return DATE_TIME_FORMATTER.format(d)}
  function today(){return dateKey(new Date())}
  function shiftKey(key,days){var d=new Date(key+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10)}
  function reportingWeekStartDay(){if(typeof teamBoard!=='undefined'&&teamBoard)return teamFirstDay;try{var raw=W.localStorage.getItem('larsaReportingWeekStartDay');if(raw===null)return 6;var n=Number(raw);return Number.isInteger(n)&&n>=0&&n<=6?n:6}catch(e){return 6}}
  function startOfWeek(key){var d=new Date(key+'T12:00:00Z'),day=d.getUTCDay(),first=reportingWeekStartDay();return shiftKey(key,-((day-first+7)%7))}
  function sourceSessions(){if(teamBoard)return teamRows;try{return typeof larsaSharedAttendanceSessions==='function'?(larsaSharedAttendanceSessions()||[]):[]}catch(e){return []}}
  function users(rows){if(teamBoard){var query=String(W.__v33State.query||'').toLowerCase();return teamRoster.filter(function(label){return label.toLowerCase().includes(query)})}var seen={},out=[];try{((state&&state.users)||[]).filter(function(u){return u.enabled!==false&&u.offboarded!==true&&u.recycled!==true&&u.pendingApproval!==true&&u.access!=='Client'}).forEach(function(u){var n=u.name||u.email||u.id;if(!seen[n]){seen[n]=1;out.push(n)}})}catch(e){};rows.forEach(function(s){var n=name(s);if(!seen[n]){seen[n]=1;out.push(n)}});return out.sort(function(a,b){return a.localeCompare(b)})}
  function bounds(st){var p=st.period||'week', t=today(), a=t,b=t;if(p==='today')return {a:t,b:t};if(p==='week'){a=startOfWeek(t);b=shiftKey(a,6)}else if(p==='month'){a=t.slice(0,7)+'-01';var d=new Date(a+'T12:00:00Z');d.setUTCMonth(d.getUTCMonth()+1);b=shiftKey(d.toISOString().slice(0,10),-1)}else if(teamBoard&&p==='rollingMonth'){a=shiftKey(t,-29)}else if(teamBoard&&(p==='halfYear'||p==='year')){var start=new Date(t+'T12:00:00Z');start.setUTCMonth(start.getUTCMonth()-(p==='halfYear'?6:12));a=start.toISOString().slice(0,10)}else if(p==='custom'){a=st.from||t;b=st.to||a;if(a>b){var q=a;a=b;b=q}}return {a:a,b:b}}
  function teamSessionDetails(s){
    if(!teamBoard)return '';
    return '<small>Presence '+esc(fmt(s.PresenceHours))+'h · Breaks '+esc(fmt(s.BreakHours))+'h'+(s.Adjusted?' · Adjusted':'')+'</small>'
      +(s.ReviewReason?'<small>'+esc(s.ReviewReason)+'</small>':'');
  }
  var periodCache=null;
  function sessionDay(s){return s.Date||dateKey(iso(s))}
  function periodRows(st){
    var b=bounds(st),filter=st.mode||'all',source=sourceSessions(),key=b.a+'|'+b.b+'|'+filter;
    if(periodCache&&periodCache.source===source&&periodCache.key===key){W.__v33PeriodRows=periodCache.rows;return periodCache.rows}
    var rows=source.flatMap(function(s){
      if(filter!=='all'&&mode(s)!==filter)return [];
      return Array.isArray(s.Days)&&s.Days.length ? s.Days.map(function(day){return {...s,Date:day.Date,Hours:day.Hours,Out:s.MissingOut?null:s.Out}}) : [s];
    }).filter(function(s){var day=sessionDay(s);return day>=b.a&&day<=b.b})
      .sort(function(a,b){return sessionDay(b).localeCompare(sessionDay(a))||new Date(iso(b))-new Date(iso(a))});
    periodCache={source:source,key:key,rows:rows};W.__v33PeriodRows=rows;return rows;
  }
  function byDay(rows){var o={};rows.forEach(function(s){var k=sessionDay(s);if(!o[k])o[k]={Office:0,Online:0,Site:0,rows:[]};o[k][mode(s)]+=num(s.Hours);o[k].rows.push(s)});return o}
  function rangeDays(a,b){var out=[],k=a;while(k&&k<=b&&out.length<370){out.push(k);k=shiftKey(k,1)}return out}
  function kpi(label,val,sub,color){return '<div class="v33-kpi" style="--v33-color:'+color+'"><span class="label">'+esc(label)+'</span><strong>'+esc(val)+'</strong><small>'+esc(sub)+'</small></div>'}
  function status(s){return s.Review?'review':(!s.Out||s.Open?'open':'closed')}
  function detailButton(rows,label){var i=W.__v33Rows.push(rows)-1;return '<button type="button" data-v33-detail="'+i+'" aria-label="Open details for '+esc(label)+'">'+label+'</button>'}
  function detailFor(rows,title){var body=rows.length?rows.map(function(s){var st=status(s);return '<div class="v33-session"><div class="v33-sessionHead"><b>'+esc(name(s))+'</b><span class="v33-status '+st+'">'+esc(st==='closed'?'Closed':st==='review'?'Needs review':'Open')+'</span></div><div><b>'+esc(mode(s))+'</b> · '+esc(fmt(s.Hours))+' hours</div><small>'+esc(dateTime(iso(s)))+' → '+esc(s.Out?dateTime(s.Out):teamBoard&&s.Review?'Missing clock-out':'Still open')+'</small>'+teamSessionDetails(s)+'</div>'}).join(''):'<p>No recorded sessions for this selection.</p>';return '<div class="v33-drawer show" id="v33Drawer" role="presentation"><aside class="v33-detail" role="dialog" aria-modal="true" aria-labelledby="v33DetailTitle"><div class="v33-detailHead"><div><h2 id="v33DetailTitle">'+esc(title)+'</h2><p>'+zoneName()+' · exact recorded session times</p></div><button class="closeX" type="button" data-v33-close aria-label="Close details">×</button></div>'+body+'<p class="v33-footnote">Presentation only. Existing correction and export actions remain unchanged.</p></aside></div>'}
  function openDetail(rows,title,opener){
    var trigger=opener||document.activeElement,old=el('v33Drawer');
    if(old)old.remove();
    document.body.insertAdjacentHTML('beforeend',detailFor(rows,title));
    var drawer=el('v33Drawer');
    if(!drawer)return;
    var close=drawer.querySelector('[data-v33-close]');
    if(teamBoard&&trigger){
      drawer.teamSelection=rows;
      drawer.classList.add('team-detail');
      drawer.style.setProperty('--details-offset','0px');
      var height=drawer.querySelector('.v33-detail').offsetHeight;
      var nearTrigger=trigger.getBoundingClientRect().top-40+W.scrollY;
      var bottomFit=document.body.offsetHeight-height-12;
      drawer.style.setProperty('--details-offset',Math.max(0,Math.min(nearTrigger,bottomFit))+'px');
    }
    drawer.addEventListener('click',function(e){
      if(e.target===drawer||e.target.closest('[data-v33-close]')){
        drawer.remove();
        if(teamBoard)trigger?.focus();
      }
    });
    if(close)close.focus({preventScroll:Boolean(teamBoard)});
  }
  function trend(days,dayMap){return '<div class="v33-trend">'+days.map(function(k){var x=dayMap[k]||{Office:0,Online:0,Site:0,rows:[]},total=x.Office+x.Online+x.Site,mx=Math.max(1,...days.map(function(z){var q=dayMap[z]||{};return num(q.Office)+num(q.Online)+num(q.Site)})),idx=W.__v33Rows.push(x.rows||[])-1;return '<div class="v33-trendDay" data-v33-detail="'+idx+'" tabindex="0" role="button" aria-label="Open details for '+esc(dayLabel(k,false))+'"><div class="v33-stack" title="'+esc(dayLabel(k,false))+': '+esc(fmt(total))+' hours">'+['Site','Online','Office'].map(function(m){return '<i class="'+m.toLowerCase()+'" style="height:'+Math.max(0,Math.round(num(x[m])/mx*100))+'%"></i>'}).join('')+'</div><b>'+esc(fmt(total))+'h</b><small>'+esc(dayLabel(k,true).split(' ')[0])+'</small></div>'}).join('')+'</div><div class="v33-legend"><span><i class="v33-dot office"></i>Office</span><span><i class="v33-dot online"></i>Online</span><span><i class="v33-dot site"></i>Site</span></div>'}
  function modes(rows){var sums={Office:0,Online:0,Site:0},total=0;rows.forEach(function(s){sums[mode(s)]+=num(s.Hours);total+=num(s.Hours)});return '<div class="v33-modeRows">'+['Office','Online','Site'].map(function(m){return '<div class="v33-modeRow"><label>'+m+'</label><div class="v33-modeTrack"><i class="'+m.toLowerCase()+'" style="width:'+Math.round(sums[m]/Math.max(1,total)*100)+'%"></i></div><span class="v33-modeVal">'+fmt(sums[m])+'h</span></div>'}).join('')+'</div><div class="v33-footnote">'+fmt(total)+' total hours · colors remain consistent across every view</div>'}
  function employeeSummary(rows,people){
    var grouped=new Map();
    people.forEach(function(person){grouped.set(person,{person:person,rows:[],sums:{Office:0,Online:0,Site:0},total:0})});
    rows.forEach(function(s){var person=name(s),entry=grouped.get(person);if(!entry){entry={person:person,rows:[],sums:{Office:0,Online:0,Site:0},total:0};grouped.set(person,entry)}var hours=num(s.Hours);entry.rows.push(s);entry.sums[mode(s)]+=hours;entry.total+=hours});
    var data=Array.from(grouped.values()).sort(function(a,b){return b.total-a.total||a.person.localeCompare(b.person)});
    var peak=Math.max(1,...data.map(function(row){return row.total}));
    return '<section class="v33-card v33-personSummary"><div class="v33-cardHead"><div><h3>Employee hours summary</h3><p>Office, Online, and Site hours for the selected period. Total hours stay on the right.</p></div><div class="v33-legend"><span><i class="v33-dot office"></i>Office</span><span><i class="v33-dot online"></i>Online</span><span><i class="v33-dot site"></i>Site</span></div></div><div class="v33-personSummaryRows">'+data.map(function(row){
      var idx=W.__v33Rows.push(row.rows)-1;
      return '<div class="v33-personSummaryRow"><b title="'+esc(row.person)+'">'+esc(row.person)+'</b><button type="button" class="v33-personModeTrack" data-v33-detail="'+idx+'" aria-label="'+esc(row.person+': Office '+fmt(row.sums.Office)+' hours, Online '+fmt(row.sums.Online)+' hours, Site '+fmt(row.sums.Site)+' hours, total '+fmt(row.total)+' hours')+'"><i class="office" style="width:'+(row.sums.Office/peak*100)+'%">'+(row.sums.Office?'<span>Office '+fmt(row.sums.Office)+'h</span>':'')+'</i><i class="online" style="width:'+(row.sums.Online/peak*100)+'%">'+(row.sums.Online?'<span>Online '+fmt(row.sums.Online)+'h</span>':'')+'</i><i class="site" style="width:'+(row.sums.Site/peak*100)+'%">'+(row.sums.Site?'<span>Site '+fmt(row.sums.Site)+'h</span>':'')+'</i></button><strong>'+fmt(row.total)+'h</strong></div>';
    }).join('')+'</div></section>';
  }
  function weekGrid(rows,days,people){
    var map={},head='<div class="v33-gridHead">Employee</div>';
    rows.forEach(function(s){var key=name(s)+'|'+sessionDay(s);(map[key]||(map[key]=[])).push(s)});
    days.forEach(function(k){head+='<div class="v33-gridHead">'+esc(dayLabel(k,true).split(',')[0])+'<small>'+esc(k)+'</small></div>'});
    var body='';
    people.forEach(function(p){
      var totalPerson=days.reduce(function(a,k){return a+(map[p+'|'+k]||[]).reduce(function(x,s){return x+num(s.Hours)},0)},0);
      body+='<div class="v33-person"><b>'+esc(p)+'</b><small>'+esc(fmt(totalPerson))+'h in view</small></div>';
      days.forEach(function(k){
        var rs=map[p+'|'+k]||[],total=rs.reduce(function(a,s){return a+num(s.Hours)},0);
        if(!rs.length){body+='<div class="v33-cell"><div class="v33-emptyCell">—</div></div>';return}
        var counts={Office:0,Online:0,Site:0};rs.forEach(function(s){counts[mode(s)]+=num(s.Hours)});
        var ribbon=['Office','Online','Site'].map(function(m){return counts[m]?'<i class="'+m.toLowerCase()+'" style="width:'+Math.max(7,counts[m]/Math.max(.01,total)*100)+'%"></i>':''}).join('');
        var label='<div class="v33-ribbon">'+ribbon+'</div><div class="v33-cellTotal">'+esc(fmt(total))+'h</div><div class="v33-cellNote">'+rs.length+' session'+(rs.length===1?'':'s')+'</div>';
        body+='<div class="v33-cell">'+detailButton(rs,label)+'</div>';
      });
    });
    return '<div class="v33-boardScroll"><div class="v33-grid" style="grid-template-columns:190px repeat('+days.length+',minmax(112px,1fr));min-width:'+((190+days.length*112))+'px">'+head+body+'</div></div>';
  }
  function monthBands(rows,days,people){
    var by=byDay(rows),weeks={};days.forEach(function(k){var w=startOfWeek(k);(weeks[w]||(weeks[w]=[])).push(k)});
    var keys=Object.keys(weeks).sort(),html='<div class="v33-monthBands">';
    keys.forEach(function(w,idx){
      var ds=weeks[w],total=ds.reduce(function(a,k){var x=by[k]||{};return a+num(x.Office)+num(x.Online)+num(x.Site)},0),prior=idx?keys[idx-1]:null,previous=prior?weeks[prior].reduce(function(a,k){var x=by[k]||{};return a+num(x.Office)+num(x.Online)+num(x.Site)},0):0,delta=previous>0?(total-previous)/previous*100:null;
      var office=ds.reduce(function(a,k){return a+num((by[k]||{}).Office)},0),online=ds.reduce(function(a,k){return a+num((by[k]||{}).Online)},0),site=ds.reduce(function(a,k){return a+num((by[k]||{}).Site)},0);
      html+='<details class="v33-weekBand" '+(idx===keys.length-1?'open':'')+'><summary><span class="v33-weekName">Week '+(idx+1)+'<small>'+esc(dayLabel(ds[0],false))+' - '+esc(dayLabel(ds[ds.length-1],false))+'</small></span><span class="v33-bandMetric">Total<strong>'+fmt(total)+'h</strong></span><span class="v33-bandMetric">Office<strong>'+fmt(office)+'h</strong></span><span class="v33-bandMetric">Online<strong>'+fmt(online)+'h</strong></span><span class="v33-bandMetric v33-siteMetric">Site<strong>'+fmt(site)+'h</strong></span><span class="v33-bandMetric v33-bandDelta '+(delta===null?'':delta>=0?'up':'down')+'">'+(delta!==null?(delta>=0?'↑ ':'↓ ')+Math.abs(Math.round(delta))+'%':prior?'No prior hours':'Baseline')+'</span></summary><div class="v33-weekBody">';
      people.forEach(function(p){
        var pTotal=0,daysHtml='';
        ds.forEach(function(k){var rs=(by[k]?.rows||[]).filter(function(s){return name(s)===p}),hours=rs.reduce(function(a,s){return a+num(s.Hours)},0);pTotal+=hours;var m=rs[0]&&mode(rs[0]);daysHtml+='<button type="button" class="v33-ribbonDay" data-v33-detail="'+(W.__v33Rows.push(rs)-1)+'" title="'+esc(p+' · '+dayLabel(k,false)+' · '+fmt(hours)+' hours')+'" aria-label="'+esc(p+' '+dayLabel(k,false)+' '+fmt(hours)+' hours')+'"><i class="'+(m?m.toLowerCase():'')+'" style="width:'+Math.min(100,Math.max(0,hours/8*100))+'%"></i></button>'});
        html+='<div class="v33-employeeRibbon"><b>'+esc(p)+'</b><div class="v33-ribbonDays">'+daysHtml+'</div><span class="v33-bandMetric">'+fmt(pTotal)+'h</span></div>';
      });
      html+='</div></details>';
    });
    return html+'</div>';
  }
  function table(rows){var size=120,st=W.__v33State,last=Math.max(0,Math.ceil(rows.length/size)-1),page=teamBoard?Math.min(st.page||0,last):0;return '<div class="v33-tableWrap"><table class="v33-table"><thead><tr><th>Employee</th><th>Mode</th><th>'+zoneName()+' punches</th><th>Hours on shown date</th><th>Status</th></tr></thead><tbody>'+rows.slice(page*size,(page+1)*size).map(function(s){var st=status(s);return '<tr><td><strong>'+detailButton([s],esc(name(s)))+'</strong></td><td><span class="v33-status '+mode(s).toLowerCase()+'">'+esc(mode(s))+'</span></td><td>'+esc(time(iso(s)))+' → '+esc(s.Out?time(s.Out):st==='review'?'missing clock-out':'still open')+'<small style="display:block;color:var(--muted)">'+esc(sessionDay(s))+'</small></td><td>'+esc(fmt(s.Hours))+'h</td><td><span class="v33-status '+st+'">'+esc(st==='closed'?'Closed':st==='review'?'Needs review':'Open')+'</span></td></tr>'}).join('')+(rows.length===0&&teamBoard?'<tr><td colspan="5">No recorded sessions for these filters.</td></tr>':rows.length>size&&!teamBoard?'<tr><td colspan="5">Showing the first 120 rows. Use filters or export for the complete period.</td></tr>':'')+'</tbody></table></div>'+(teamBoard&&last?'<div class="v33-pagination"><button type="button" data-v33-page="'+(page-1)+'" '+(page===0?'disabled':'')+'>Previous</button><span id="v33PageStatus" tabindex="-1">'+(page*size+1)+'–'+Math.min(rows.length,(page+1)*size)+' of '+rows.length+' session rows</span><button type="button" data-v33-page="'+(page+1)+'" '+(page===last?'disabled':'')+'>Next</button></div>':'')}
  function draw(){if(!W.activePage||W.activePage!=='timesheet')return;var c=el('content');if(!c)return;var st=W.__v33State||(W.__v33State={period:'week',mode:'all',from:'',to:'',query:'',view:'calendar'}),b=bounds(st),all=periodRows(st),q=String(st.query||'').toLowerCase(),rows=q?all.filter(function(s){return name(s).toLowerCase().indexOf(q)>=0}):all;W.__v33Rows=[];var ds=rangeDays(b.a,b.b), dayMap=byDay(rows),people=users(rows),total=rows.reduce(function(a,s){return a+num(s.Hours)},0),office=rows.filter(function(s){return mode(s)==='Office'}).reduce(function(a,s){return a+num(s.Hours)},0),online=rows.filter(function(s){return mode(s)==='Online'}).reduce(function(a,s){return a+num(s.Hours)},0),site=rows.filter(function(s){return mode(s)==='Site'}).reduce(function(a,s){return a+num(s.Hours)},0),attention=rows.filter(function(s){return status(s)!=='closed'}).length;var showWeeks=st.period==='month'||(teamBoard&&ds.length>7);var trendDays=st.period==='month'?ds:ds.slice(-7);var view=st.view==='bars'?'':(st.period==='month'?monthBands(rows,ds,people):showWeeks?monthBands(rows,ds,people):weekGrid(rows,trendDays,people));c.innerHTML='<div class="v33-shell"><div class="v33-hero"><div><div class="v33-overline">Pulse Board · Admin timesheet</div><h2>Work rhythm at a glance</h2><p>See who worked, when, and in which mode. Time zone: '+zoneName()+'.</p></div><div class="v33-toolbar"><div class="v33-periods" role="group" aria-label="Timesheet period"><button type="button" data-v33-period="today" aria-pressed="'+(st.period==='today')+'">Today</button><button type="button" data-v33-period="week" aria-pressed="'+(st.period==='week')+'">This week</button><button type="button" data-v33-period="month" aria-pressed="'+(st.period==='month')+'">This month</button><button type="button" data-v33-period="custom" aria-pressed="'+(st.period==='custom')+'">Custom</button></div></div></div>'+(st.period==='custom'?'<div class="v33-custom"><div class="field"><label>From</label><input class="input" type="date" data-v33-from value="'+esc(st.from||'')+'"></div><div class="field"><label>To</label><input class="input" type="date" data-v33-to value="'+esc(st.to||'')+'"></div></div>':'')+'<div class="v33-kpis">'+kpi('Total hours',fmt(total)+'h','selected period','var(--accent)')+kpi('Office',fmt(office)+'h','physical attendance','#22a06b')+kpi('Online',fmt(online)+'h','remote work','#3674e8')+kpi('Site',fmt(site)+'h','field work','#c5861d')+kpi('Needs attention',String(attention),'open or needs review',attention?'#c5861d':'#22a06b')+'</div><div class="v33-insights"><section class="v33-card"><div class="v33-cardHead"><div><h3>Daily rhythm</h3><p>Stacked hours by day · tap a column for exact sessions</p></div><span class="badge">'+esc(b.a)+' → '+esc(b.b)+'</span></div>'+trend(trendDays,dayMap)+'</section><section class="v33-card"><div class="v33-cardHead"><div><h3>Work mode mix</h3><p>Totals remain additive and unchanged</p></div></div>'+modes(rows)+'</section></div><section class="v33-card v33-board"><div class="v33-cardHead"><div><h3>'+(showWeeks?(teamBoard?'Weekly breakdown':'Monthly rhythm bands'):'Employee day board')+'</h3><p>'+(showWeeks?'Expand a week to compare employee ribbons and daily coverage.':'Each colored ribbon is a recorded mode; click any cell for start/end details.')+'</p></div><div class="v33-boardTools\"><div class="field\"><label>Search employee</label><input class=\"input\" data-v33-query value=\"'+esc(st.query||'')+'\" placeholder=\"Name…\"></div><div class=\"field\"><label>Mode</label><select class=\"select\" data-v33-mode><option value=\"all\" '+(st.mode==='all'?'selected':'')+'>All modes</option><option value=\"Office\" '+(st.mode==='Office'?'selected':'')+'>Office</option><option value=\"Online\" '+(st.mode==='Online'?'selected':'')+'>Online</option><option value=\"Site\" '+(st.mode==='Site'?'selected':'')+'>Site</option></select></div></div></div><div class=\"v33-boardMeta\"><span>'+esc(people.length)+' employees shown</span><span>·</span><span>Hover or focus a ribbon; touch opens details</span></div>'+view+'</section><section class=\"v33-card\"><div class=\"v33-cardHead\"><div><h3>Exceptions & exact sessions</h3><p>Open and review records stay visible instead of being hidden in totals.</p></div><div class=\"v33-exceptions\"><span class=\"v33-exception\"><strong>'+rows.filter(function(s){return status(s)==='open'}).length+'</strong> open</span><span class=\"v33-exception\"><strong>'+rows.filter(function(s){return status(s)==='review'}).length+'</strong> needs review</span></div></div>'+table(rows)+'</section></div>';bind()}
  function announceReady(){var c=el('content');if(!c||!c.querySelector('.v33-shell')){W.__larsaTimesheetReadySent=false;return false}if(W.__larsaTimesheetReadySent)return true;W.__larsaTimesheetReadySent=true;try{W.parent.postMessage({type:'larsa-timesheet-ready'},W.location.origin)}catch(e){}return true}
  function bind(){var c=el('content');if(!c)return;var f=c.querySelector('[data-v33-from]'),t=c.querySelector('[data-v33-to]');if(f)f.addEventListener('change',function(){W.__v33State.from=f.value;if(teamBoard)W.__v33State.page=0;draw()});if(t)t.addEventListener('change',function(){W.__v33State.to=t.value;if(teamBoard)W.__v33State.page=0;draw()});var q=c.querySelector('[data-v33-query]');if(q)q.addEventListener('change',function(){W.__v33State.query=q.value;if(teamBoard)W.__v33State.page=0;draw()});var m=c.querySelector('[data-v33-mode]');if(m)m.addEventListener('change',function(){W.__v33State.mode=m.value;if(teamBoard)W.__v33State.page=0;draw()})}
  function viewSwitch(st){return '<div class="v33-viewSwitch" role="group" aria-label="Timesheet view"><button type="button" data-v33-view="calendar" aria-pressed="'+(st.view!=='bars')+'">Calendar view</button><button type="button" data-v33-view="bars" aria-pressed="'+(st.view==='bars')+'">Bar chart view</button><button type="button" class="v33-printButton" data-v33-print>Print / Save PDF</button></div>'}
  function drawBarSheet(c,st){
    var b=bounds(st),all=periodRows(st),q=String(st.query||'').toLowerCase(),rows=q?all.filter(function(s){return name(s).toLowerCase().indexOf(q)>=0}):all;
    W.__v33Rows=[];
    var totals={all:0,Office:0,Online:0,Site:0,attention:0};
    rows.forEach(function(s){var hours=num(s.Hours),workMode=mode(s);totals.all+=hours;totals[workMode]+=hours;if(status(s)!=='closed')totals.attention++});
    c.innerHTML='<div class="v33-shell"><div class="v33-hero"><div><div class="v33-overline">Pulse Board · Admin timesheet</div><h2>Work rhythm at a glance</h2><p>See who worked, when, and in which mode. Time zone: '+zoneName()+'.</p></div><div class="v33-toolbar"><div class="v33-periods" role="group" aria-label="Timesheet period"><button type="button" data-v33-period="today" aria-pressed="'+(st.period==='today')+'">Today</button><button type="button" data-v33-period="week" aria-pressed="'+(st.period==='week')+'">This week</button><button type="button" data-v33-period="month" aria-pressed="'+(st.period==='month')+'">This month</button><button type="button" data-v33-period="custom" aria-pressed="'+(st.period==='custom')+'">Custom</button></div></div></div>'+(st.period==='custom'?'<div class="v33-custom"><div class="field"><label>From</label><input class="input" type="date" data-v33-from value="'+esc(st.from||'')+'"></div><div class="field"><label>To</label><input class="input" type="date" data-v33-to value="'+esc(st.to||'')+'"></div></div>':'')+'<div class="v33-kpis">'+kpi('Total hours',fmt(totals.all)+'h','selected period','var(--accent)')+kpi('Office',fmt(totals.Office)+'h','physical attendance','#22a06b')+kpi('Online',fmt(totals.Online)+'h','remote work','#3674e8')+kpi('Site',fmt(totals.Site)+'h','field work','#c5861d')+kpi('Needs attention',String(totals.attention),'open or needs review',totals.attention?'#c5861d':'#22a06b')+'</div>'+viewSwitch(st)+employeeSummary(rows,users(rows))+'<section class="v33-card"><div class="v33-cardHead"><div><h3>Exceptions & exact sessions</h3><p>Open and review records stay visible instead of being hidden in totals.</p></div><div class="v33-exceptions"><span class="v33-exception"><strong>'+rows.filter(function(s){return status(s)==='open'}).length+'</strong> open</span><span class="v33-exception"><strong>'+rows.filter(function(s){return status(s)==='review'}).length+'</strong> needs review</span></div></div>'+table(rows)+'</section></div>';
    bind();
    if(teamBoard)enhanceTeamBoard(c,st);
  }
  var rawDraw=draw;
  draw=function(){
    var c=el('content');
    if(c){c.classList.remove('v33-boot-pending');W.__v33PendingSince=0}
    var st=W.__v33State||{period:'week',mode:'all',from:'',to:'',query:'',view:'calendar'};
    if(c&&st.view==='bars'){drawBarSheet(c,st);return}
    var result=rawDraw.apply(this,arguments);
    c=el('content');
    if(c){
      var kpis=c.querySelector('.v33-kpis');
      if(kpis){
        kpis.insertAdjacentHTML('afterend',viewSwitch(st));
      }
      if(teamBoard)enhanceTeamBoard(c,st);
    }
    return result;
  };
  function enhanceTeamBoard(c,st){
    c.querySelector('.v33-overline')?.remove();
    c.querySelector('.v33-hero h2').textContent='Team Timesheets';
    c.querySelector('.v33-hero p').textContent='Review employee hours and exact sessions in '+zoneName()+' time.';
    var query=c.querySelector('[data-v33-query]');
    if(!query){
      var label=document.createElement('label');
      label.className='field';
      label.textContent='Search employee';
      query=document.createElement('input');
      query.className='input';
      query.placeholder='Name';
      query.value=st.query;
      query.addEventListener('change',function(){st.query=query.value;st.page=0;draw()});
      label.append(query);
      var toolbar=document.createElement('div');
      toolbar.className='v33-boardTools';
      var modeLabel=document.createElement('label');
      modeLabel.className='field';
      modeLabel.textContent='Work mode';
      var select=document.createElement('select');
      select.className='select';
      select.setAttribute('aria-label','Work mode');
      ['all','Office','Online','Site'].forEach(function(value){
        select.add(new Option(value==='all'?'All modes':value,value));
      });
      select.value=st.mode;
      select.addEventListener('change',function(){st.mode=select.value;st.page=0;draw()});
      modeLabel.append(select);
      toolbar.append(label,modeLabel);
      c.querySelector('.v33-personSummary .v33-cardHead').append(toolbar);
    }else query.setAttribute('aria-label','Search employee');
    c.querySelector('[data-v33-mode]')?.setAttribute('aria-label','Work mode');
    c.querySelector('[data-v33-from]')?.setAttribute('aria-label','From');
    c.querySelector('[data-v33-to]')?.setAttribute('aria-label','To');
    var periods=c.querySelector('.v33-periods');
    [['rollingMonth','30 days'],['halfYear','6 months'],['year','Year']].forEach(function(entry){
      var button=document.createElement('button');
      button.type='button';
      button.dataset.v33Period=entry[0];
      button.textContent=entry[1];
      button.setAttribute('aria-pressed',String(st.period===entry[0]));
      periods.insertBefore(button,periods.lastElementChild);
    });
  }
  // Live workspace notifications can send new array instances every second.
  // Repaint only when a displayed value changes, keeping an open inspection
  // stable as other employees clock in or out.
  function sameTeamRow(a,b){
    return a.uid===b.uid&&a.Date===b.Date&&a.In===b.In&&a.Out===b.Out&&a.Employee===b.Employee
      &&a.Type===b.Type&&a.Open===b.Open&&a.Adjusted===b.Adjusted&&a.ReviewReason===b.ReviewReason
      &&a.BreakHours===b.BreakHours&&(a.Hours===b.Hours&&a.PresenceHours===b.PresenceHours
        ||a.Open&&Math.floor(a.Hours*60)===Math.floor(b.Hours*60)&&Math.floor(a.PresenceHours*60)===Math.floor(b.PresenceHours*60));
  }
  function refreshTeamDetail(drawer,rows,zoneChanged){
    if(!drawer)return;
    if(zoneChanged||!drawer.teamSelection?.length){drawer.remove();return}
    var key=function(row){return JSON.stringify([row.uid,row.In,row.Date])};
    var current=new Map(rows.map(function(row){return [key(row),row]}));
    var selected=drawer.teamSelection.map(function(row){return current.get(key(row))});
    // A report was removed from scope or a punch disappeared. Drop the
    // previous detail immediately, even when another employee has that name.
    if(selected.some(function(row){return !row})){drawer.remove();return}
    if(selected.every(function(row,i){return sameTeamRow(row,drawer.teamSelection[i])}))return;
    var panel=drawer.querySelector('.v33-detail'),offset=panel.scrollTop;
    var template=document.createElement('template');
    template.innerHTML=detailFor(selected,'Session details');
    var next=template.content.querySelector('.v33-detail');
    var hadFocus=panel.contains(document.activeElement);
    panel.replaceWith(next);
    drawer.teamSelection=selected;
    next.scrollTop=offset;
    if(hadFocus)next.querySelector('[data-v33-close]')?.focus({preventScroll:true});
  }
  var lastTeamDay='';
  function updateTeamTimesheet(people,sessions,firstDay,zone){
    var zoneChanged=configureZone(zone),day=today();
    var labels=new Map(),used=new Set();
    people.slice().sort(function(a,b){return a.name.localeCompare(b.name)||a.id.localeCompare(b.id)}).forEach(function(person){
      var label=person.name;
      for(var n=2;used.has(label);n++)label=person.name+' ('+n+')';
      used.add(label);
      labels.set(person.id,label);
    });
    var roster=Array.from(labels.values());
    var rows=sessions.filter(function(row){return labels.has(row.uid)}).map(function(row){
      var missing=row.open||row.ongoing||row.stale||row.unclosed;
      return {
        uid:row.uid, Employee:labels.get(row.uid), Date:row.date, Type:row.mode,
        In:row.clockIn, Out:missing?null:row.clockOut, Hours:row.hours,
        PresenceHours:row.presenceHours, BreakHours:row.breakHours, Adjusted:row.adjusted,
        Open:row.open||row.ongoing, Review:row.stale||row.unclosed||row.long,
        ReviewReason:row.stale?'Stale open session':row.unclosed?'Missing clock-out':row.long?'Long session needs review':'',
      };
    });
    if(!zoneChanged&&lastTeamDay===day&&teamFirstDay===firstDay
      &&roster.length===teamRoster.length&&roster.every(function(name,i){return name===teamRoster[i]})
      &&rows.length===teamRows.length&&rows.every(function(row,i){return sameTeamRow(row,teamRows[i])}))return;
    refreshTeamDetail(el('v33Drawer'),rows,zoneChanged);
    lastTeamDay=day;
    teamRoster=roster;
    teamRows=rows;
    teamFirstDay=firstDay;
    var search=el('content')?.querySelector('[data-v33-query]');
    var editing=search&&search===document.activeElement;
    var draft=editing?[search.value,search.selectionStart,search.selectionEnd]:null;
    draw();
    if(draft){
      var field=el('content')?.querySelector('[data-v33-query]');
      if(field){field.value=draft[0];field.focus({preventScroll:true});field.setSelectionRange(draft[1],draft[2])}
    }
  }
  if(teamBoard){
    W.activePage='timesheet';
    W.__v33Rows=[];
    W.__v33State={period:'week',mode:'all',from:'',to:'',query:'',view:'calendar',page:0};
    W.updateTeamTimesheet=updateTeamTimesheet;
    addStyle();
    document.addEventListener('click',function(e){
      var button=e.target.closest('button,[data-v33-detail]');
      if(!button?.closest('#content'))return;
      var data=button.dataset,st=W.__v33State;
      if(data.v33Print!==undefined){W.print();return}
      if(data.v33Detail!==undefined){openDetail(W.__v33Rows[Number(data.v33Detail)]||[],'Session details',button);return}
      if(data.v33Page!==undefined){st.page=Number(data.v33Page);draw();el('v33PageStatus')?.focus();return}
      if(data.v33View!==undefined)st.view=data.v33View;
      else if(data.v33Period!==undefined)st.period=data.v33Period;
      else return;
      st.page=0;
      draw();
    });
    document.addEventListener('keydown',function(e){
      if(e.key==='Escape'){el('v33Drawer')?.querySelector('[data-v33-close]')?.click();return}
      if((e.key==='Enter'||e.key===' ')&&e.target.matches('[role="button"][data-v33-detail]')){
        e.preventDefault();e.target.click();
      }
    });
    return;
  }
  var readyPulse=setInterval(function(){if(announceReady())clearInterval(readyPulse)},250);
  W.addEventListener('storage',function(e){if(e.key==='larsaReportingWeekStartDay'&&W.activePage==='timesheet'){periodCache=null;draw()}});
  setTimeout(function(){var n=0,early=setInterval(function(){syncLegacyGlobals();if(W.activePage==='timesheet'&&!el('content .v33-shell'))draw();if(el('content .v33-shell')||++n>200)clearInterval(early)},50)},0);
  function install(){if(installed)return;syncLegacyGlobals();if(typeof W.renderTimesheet!=='function'||typeof W.larsaSharedAttendanceSessions!=='function')return;W.renderTimesheet=function(){draw()};try{renderTimesheet=W.renderTimesheet}catch(e){}var old=W.render;if(typeof old==='function'&&!old.__v33){var wr=function(){syncLegacyGlobals();if(W.activePage==='timesheet'){draw();return}old.apply(this,arguments);syncLegacyGlobals();if(W.activePage==='timesheet')draw()};wr.__v33=true;W.render=wr;try{render=wr}catch(e){}}installed=true;if(W.activePage==='timesheet')draw()}
  addStyle();W.__v33Rows=[];W.__v33State={period:'week',mode:'all',from:'',to:'',query:'',view:'calendar'};W.V33={render:draw,setZone:switchZone,set:function(k,v){W.__v33State[k]=v;draw()}};document.addEventListener('click',function(e){var viewButton=e.target.closest('[data-v33-view]');if(viewButton&&viewButton.closest('#content')){e.preventDefault();W.__v33State.view=viewButton.getAttribute('data-v33-view');draw();return}var periodButton=e.target.closest('[data-v33-period]');if(periodButton&&periodButton.closest('#content')){e.preventDefault();W.__v33State.period=periodButton.getAttribute('data-v33-period');draw();return}var printButton=e.target.closest('[data-v33-print]');if(printButton&&printButton.closest('#content')){e.preventDefault();W.print();return}var nav=e.target.closest('button[data-page="timesheet"]');if(nav){e.preventDefault();e.stopImmediatePropagation();W.__larsaTimesheetPendingNav=true;var c=el('content');if(c)c.classList.add('v33-boot-pending');return}var b=e.target.closest('[data-v33-detail]');if(b&&b.closest('#content')){e.preventDefault();var i=Number(b.getAttribute('data-v33-detail')),rows=W.__v33Rows[i]||[];openDetail(rows,'Session details')}});document.addEventListener('keydown',function(e){if((e.key==='Enter'||e.key===' ')&&e.target.closest('[data-v33-detail]')){e.preventDefault();var i=Number(e.target.closest('[data-v33-detail]').getAttribute('data-v33-detail'));openDetail(W.__v33Rows[i]||[],'Session details')}});var tries=0,loop=setInterval(function(){syncLegacyGlobals();install();if(installed&&W.activePage==='timesheet')draw();if(installed||++tries>200)clearInterval(loop)},100);document.addEventListener('DOMContentLoaded',function(){syncLegacyGlobals();setTimeout(install,20)})
})();
