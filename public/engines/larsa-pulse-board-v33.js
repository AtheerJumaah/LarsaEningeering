/* Larsa Pulse Board v33: read-only presentation for the existing Timesheet page. */
(function(){
  'use strict';
  var W=window, installed=false, TZ='America/Chicago';
  var teamBoard=document.body?.hasAttribute?.('data-team-timesheet');
  var teamRoster=[], teamRows=[], teamFirstDay=6;
  if(!document.querySelector('link[data-v33-summary-css]')){
    var summaryCss=document.createElement('link');
    summaryCss.rel='stylesheet';
    summaryCss.href='/engines/larsa-pulse-board-v33-summary.css?v=periods-20261217';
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
    if(W.__v33State){W.__v33State.focus=null;W.__v33State.expanded={};W.__v33State.bands={}}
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
  function syncLegacyGlobals(){try{if(typeof activePage!=='undefined')W.activePage=activePage}catch(e){};finishPendingNav();try{if(typeof larsaSharedAttendanceSessions==='function')W.larsaSharedAttendanceSessions=larsaSharedAttendanceSessions}catch(e){};try{if(W.activePage==='timesheet'){markTimesheetPending()}}catch(e){}}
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
  // Timesheet weeks always use the company's Saturday–Friday cycle.
  // All arithmetic is on calendar keys after selecting the viewer's zone.
  function startOfWeek(key){
    var weekday=new Date(key+'T12:00:00Z').getUTCDay();
    return shiftKey(key,-((weekday+1)%7));
  }
  function bounds(st){
    var p=st.period||'week', t=today(), a=t, b=t;
    var offset=Math.max(0,Math.floor(Number(st.offset)||0));
    if(p==='week'||p==='fourWeeks'){
      a=shiftKey(startOfWeek(t),-7*(p==='fourWeeks'?4:offset));
      b=shiftKey(a,p==='fourWeeks'?27:6);
    }else if(p==='month'){
      var month=new Date(t.slice(0,7)+'-01T12:00:00Z');
      month.setUTCMonth(month.getUTCMonth()-offset);
      a=month.toISOString().slice(0,10);
      month.setUTCMonth(month.getUTCMonth()+1);
      b=shiftKey(month.toISOString().slice(0,10),-1);
    }else if(p==='rollingMonth'){
      a=shiftKey(t,-29);
    }else if(p==='halfYear'||p==='year'){
      var start=new Date(t+'T12:00:00Z'), original=start.getUTCDate();
      start.setUTCDate(1);
      start.setUTCMonth(start.getUTCMonth()-(p==='halfYear'?6:12));
      var next=new Date(start);
      next.setUTCMonth(next.getUTCMonth()+1,0);
      start.setUTCDate(Math.min(original,next.getUTCDate()));
      a=start.toISOString().slice(0,10);
    }else if(p==='custom'){
      a=st.from||t;b=st.to||a;
      if(a>b){var swap=a;a=b;b=swap}
    }
    return {a:a,b:b};
  }
  function periodName(p,n){
    if(p==='week')return !n?'This week':n===1?'Previous week':n+' weeks ago';
    if(p==='month')return !n?'This month':n===1?'Previous month':n+' months ago';
    return {today:'Today',custom:'Custom',fourWeeks:'Last 4 full weeks',rollingMonth:'Last 30 days',halfYear:'Last 6 months',year:'Last year'}[p];
  }
  var calendarLabel=new Intl.DateTimeFormat('en-US',{timeZone:'UTC',month:'short',day:'numeric'});
  var calendarMonth=new Intl.DateTimeFormat('en-US',{timeZone:'UTC',month:'long',year:'numeric'});
  function shortDate(k){return calendarLabel.format(new Date(k+'T12:00:00Z'))}
  function dateRange(b){
    var first=shortDate(b.a),last=shortDate(b.b)+', '+b.b.slice(0,4);
    if(b.a===b.b)return last;
    return first+(b.a.slice(0,4)!==b.b.slice(0,4)?', '+b.a.slice(0,4):'')+' – '+last;
  }
  function periodControls(st,b){
    var n=st.offset||0, p=st.period, step=p==='month'||p==='week';
    function option(id,i){
      var span=bounds({period:id,offset:i});
      var note=id==='month'?calendarMonth.format(new Date(span.a+'T12:00:00Z')):dateRange(span);
      return '<option value="'+id+'-'+i+'" '+(p===id&&n===i?'selected':'')+'>'+periodName(id,i)+' · '+note+'</option>';
    }
    var weeks='',months='';
    for(var i=0;i<=Math.max(4,p==='week'?n:0);i++)weeks+=option('week',i);
    for(var m=0;m<=Math.max(3,p==='month'?n:0);m++)months+=option('month',m);
    var jump='<div class="v33-jump"><button type="button" data-v33-shift="1" aria-label="Earlier '+(p==='month'?'month':'week')+'" '+(!step?'disabled':'')+'>‹</button>'+
      '<label><span>'+esc(!n&&(step||p==='today'||p==='custom')?'More periods':periodName(p,n))+' <span aria-hidden="true">▾</span></span><select aria-label="Choose reporting period" data-v33-pick>'+
      '<optgroup label="Weeks · Saturday to Friday">'+weeks+option('fourWeeks',0)+'</optgroup>'+
      '<optgroup label="Calendar months">'+months+'</optgroup>'+
      '<optgroup label="Other periods">'+option('today',0)+option('rollingMonth',0)+option('halfYear',0)+option('year',0)+
      '<option value="custom-0" '+(p==='custom'?'selected':'')+'>Custom dates</option></optgroup></select></label>'+
      '<button type="button" data-v33-shift="-1" aria-label="Later '+(p==='month'?'month':'week')+'" '+(!step||!n?'disabled':'')+'>›</button></div>';
    var presets=['today','week','month','custom'].map(function(id){
      return '<button type="button" data-v33-period="'+id+'" aria-pressed="'+(p===id&&!n)+'">'+periodName(id,0)+'</button>';
    }).join('');
    var custom=p==='custom'?'<div class="v33-rangeFields"><label>From<input aria-label="From" type="date" data-v33-from min="0001-01-01" max="9999-12-31" value="'+esc(st.from||b.a)+'"></label>'+
      '<label>To<input aria-label="To" type="date" data-v33-to min="0001-01-01" max="9999-12-31" value="'+esc(st.to||b.b)+'"></label></div>':'';
    return '<div class="v33-filters"><div class="v33-shortcuts" role="group" aria-label="Timesheet period">'+presets+'</div>'+jump+custom+
      '<div class="v33-filtersEnd"><input aria-label="Search employee" type="search" data-v33-query placeholder="Search employee" value="'+esc(st.query||'')+'">'+
      '<select aria-label="Work mode" data-v33-mode>'+['all','Office','Online','Site'].map(function(key){
        return '<option value="'+key+'" '+(key===st.mode?'selected':'')+'>'+(key==='all'?'All modes':key)+'</option>';
      }).join('')+'</select></div></div>';
  }
  function selectPeriod(st,period,offset){
    if(period==='custom'&&(!st.from||!st.to)){
      var prior=bounds(st);st.from=prior.a;st.to=prior.b;
    }
    st.period=period;st.offset=Math.max(0,offset||0);
    st.page=0;st.bands={};
    if(st.focus){delete st.focus.a;delete st.focus.b}
    st.expanded={};
    el('v33Drawer')?.remove();
    draw();
  }
  function sourceSessions(){if(teamBoard)return teamRows;try{return typeof larsaSharedAttendanceSessions==='function'?(larsaSharedAttendanceSessions()||[]):[]}catch(e){return []}}
  function users(rows){if(teamBoard)return teamRoster;var seen={},out=[];try{((state&&state.users)||[]).filter(function(u){return u.enabled!==false&&u.offboarded!==true&&u.recycled!==true&&u.pendingApproval!==true&&u.access!=='Client'}).forEach(function(u){var n=u.name||u.email||u.id;if(!seen[n]){seen[n]=1;out.push(n)}})}catch(e){};rows.forEach(function(s){var n=name(s);if(!seen[n]){seen[n]=1;out.push(n)}});return out.sort(function(a,b){return a.localeCompare(b)})}
  function teamSessionDetails(s){
    if(s.PresenceHours==null)return '';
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
      return Array.isArray(s.Days)&&s.Days.length ? s.Days.map(function(day){return {...s,...day,Out:s.MissingOut?null:s.Out}}) : [s];
    }).filter(function(s){var day=sessionDay(s);return day>=b.a&&day<=b.b})
      .sort(function(a,b){return sessionDay(b).localeCompare(sessionDay(a))||new Date(iso(b))-new Date(iso(a))});
    periodCache={source:source,key:key,rows:rows};W.__v33PeriodRows=rows;return rows;
  }
  function byDay(rows){var o={};rows.forEach(function(s){var k=sessionDay(s);if(!o[k])o[k]={Office:0,Online:0,Site:0,rows:[]};o[k][mode(s)]+=num(s.Hours);o[k].rows.push(s)});return o}
  function duration(h){
    var minutes=Math.round(num(h)*60), hours=Math.floor(minutes/60);
    return hours+'h '+String(minutes%60).padStart(2,'0')+'m';
  }
  function summarize(rows){
    var totals={all:0,Office:0,Online:0,Site:0,presence:0,breaks:0,attention:0,open:0,review:0};
    rows.forEach(function(s){
      var hours=num(s.Hours),state=status(s);
      totals.all+=hours;totals[mode(s)]+=hours;
      totals.presence+=num(s.PresenceHours);totals.breaks+=num(s.BreakHours);
      if(state!=='closed'){totals.attention++;totals[state]++}
    });
    return totals;
  }
  function drillProps(spec,label){
    var id=W.__v33Drills.push(spec)-1;
    var active=JSON.stringify(W.__v33State.focus)===JSON.stringify(spec);
    return ' data-v33-inspect="'+id+'" aria-expanded="'+active+'" aria-label="'+esc(label)+'"';
  }
  function kpi(key,label,val,sub,color){
    return '<button type="button" class="v33-kpi" style="--v33-color:'+color+'"'+
      drillProps({metric:key},label+' · '+val+' · View daily breakdown')+'>'+
      '<span class="label">'+esc(label)+'</span><strong>'+esc(val)+'</strong><small>'+esc(sub)+'</small><span class="v33-arrow" aria-hidden="true">↗</span></button>';
  }
  function daySessions(rows){
    if(!rows.length)return '<p class="v33-emptyDay">No recorded sessions for this day.</p>';
    return rows.slice().sort(function(a,b){return name(a).localeCompare(name(b))||Date.parse(iso(a))-Date.parse(iso(b))}).map(function(s){
      var state=status(s);
      var end=s.Out?dateTime(s.Out):state==='review'?'Missing clock-out':'Still open';
      var info=state==='review'?(s.ReviewReason||'Needs review'):state==='open'?'Open':'Closed';
      return '<div class="v33-dayEntry"><div><b>'+esc(name(s))+'</b><small>'+esc(mode(s))+' · '+esc(info)+(s.Adjusted?' · Adjusted':'')+'</small></div>'+
        '<div>'+esc(dateTime(iso(s)))+' → '+esc(end)+'<small>Presence '+duration(s.PresenceHours)+' · Breaks '+duration(s.BreakHours)+'</small></div>'+
        '<strong>'+duration(s.Hours)+'</strong></div>';
    }).join('');
  }
  function breakdown(st,b,rows,people){
    var spec=st.focus;
    W.__v33Days={};
    if(!spec)return '';
    if(spec.person&&!people.includes(spec.person)){st.focus=null;return ''}
    var span=spec.a?{a:spec.a,b:spec.b}:b;
    var selected=rows.filter(function(s){
      if(spec.person&&name(s)!==spec.person)return false;
      if(spec.a&&(sessionDay(s)<spec.a||sessionDay(s)>spec.b))return false;
      if(spec.metric==='attention')return status(s)!=='closed';
      return !spec.metric||spec.metric==='all'||mode(s)===spec.metric;
    });
    var totals=summarize(selected),days=byDay(selected);
    var showYear=span.a.slice(0,4)!==span.b.slice(0,4);
    var title=spec.person||(spec.metric==='attention'?'Needs attention':spec.metric&&spec.metric!=='all'?spec.metric+' hours':'Total hours');
    var dates=rangeDays(span.a,span.b,days);
    var active=Object.keys(days).length;
    var lines=dates.map(function(k){
      var list=days[k]?.rows||[],s=summarize(list);
      W.__v33Days[k]=list;
      var expanded=Boolean(st.expanded?.[k]);
      return '<details class="v33-day" data-v33-day="'+k+'" '+(expanded?'open':'')+'>'+
        '<summary><span>'+esc(dayLabel(k,false)+(showYear?', '+k.slice(0,4):''))+(s.attention?' <small>'+s.attention+' flagged</small>':'')+'</span>'+
        '<span>'+list.length+'</span><span>'+duration(s.Office)+'</span><span>'+duration(s.Online)+'</span><span>'+duration(s.Site)+'</span>'+
        '<span>'+duration(s.breaks)+'</span><strong>'+duration(s.all)+'</strong></summary>'+
        '<div class="v33-datedRows">'+(expanded?daySessions(list):'')+'</div></details>';
    }).join('');
    return '<section class="v33-card v33-breakdown" id="v33Breakdown" tabindex="-1" aria-label="Daily breakdown">'+
      '<div class="v33-cardHead"><div><h3>'+esc(title)+' · '+duration(totals.all)+'</h3><p>'+esc(dateRange(span))+' · '+zoneName()+
      ' · '+active+' '+(active===1?'day':'days')+' with records · '+duration(totals.breaks)+' on break</p></div>'+
      '<button type="button" data-v33-dismiss>Close breakdown ×</button></div>'+
      '<p class="v33-inspectHint">Select a day for exact punches. Overnight shifts show the original punches and only the hours worked on that date.</p>'+
      '<div class="v33-dayHeading"><span>Day</span><span>Sessions</span><span>Office</span><span>Online</span><span>Site</span><span>Breaks</span><span>Net hours</span></div>'+
      (lines||'<p class="v33-emptyDay">No matching sessions.</p>')+'</section>';
  }
  function rangeDays(a,b,dayMap){
    if((Date.parse(b)-Date.parse(a))/86400000>370)return Object.keys(dayMap||{}).sort();
    var out=[];
    for(var k=a;k&&k<=b;k=shiftKey(k,1)){out.push(k);if(k===b)break}
    return out;
  }
  function inspect(st,spec){
    var closing=!spec||JSON.stringify(st.focus)===JSON.stringify(spec);
    var previous=st.focus;
    st.focus=closing?null:spec;
    st.expanded={};
    el('v33Drawer')?.remove();
    draw();
    var target=el('v33Breakdown');
    if(closing){
      var index=W.__v33Drills.findIndex(function(d){return JSON.stringify(previous)===JSON.stringify(d)});
      target=el('content')?.querySelector('[data-v33-inspect="'+index+'"]');
    }
    if(target){
      target.focus({preventScroll:true});
      target.scrollIntoView({block:closing?'nearest':'start'});
    }
  }
  function status(s){return s.Review?'review':(!s.Out||s.Open?'open':'closed')}
  function detailButton(rows,label,plainLabel){var i=W.__v33Rows.push(rows)-1;return '<button type="button" data-v33-detail="'+i+'" aria-label="Open details for '+esc(plainLabel||label)+'">'+label+'</button>'}
  function detailFor(rows,title){var body=rows.length?rows.map(function(s){var st=status(s);return '<div class="v33-session"><div class="v33-sessionHead"><b>'+esc(name(s))+'</b><span class="v33-status '+st+'">'+esc(st==='closed'?'Closed':st==='review'?'Needs review':'Open')+'</span></div><div><b>'+esc(mode(s))+'</b> · '+esc(fmt(s.Hours))+' hours</div><small>'+esc(dateTime(iso(s)))+' → '+esc(s.Out?dateTime(s.Out):s.Review?'Missing clock-out':'Still open')+'</small>'+teamSessionDetails(s)+'</div>'}).join(''):'<p>No recorded sessions for this selection.</p>';return '<div class="v33-drawer show" id="v33Drawer" role="presentation"><aside class="v33-detail" role="dialog" aria-modal="true" aria-labelledby="v33DetailTitle"><div class="v33-detailHead"><div><h2 id="v33DetailTitle">'+esc(title)+'</h2><p>'+zoneName()+' · exact recorded session times</p></div><button class="closeX" type="button" data-v33-close aria-label="Close details">×</button></div>'+body+'<p class="v33-footnote">Net hours exclude recorded breaks.</p></aside></div>'}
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
  function employeeSummary(rows,people){
    var grouped=new Map();
    people.forEach(function(person){grouped.set(person,{person:person,rows:[],sums:{Office:0,Online:0,Site:0},total:0})});
    rows.forEach(function(s){var person=name(s),entry=grouped.get(person);if(!entry){entry={person:person,rows:[],sums:{Office:0,Online:0,Site:0},total:0};grouped.set(person,entry)}var hours=num(s.Hours);entry.rows.push(s);entry.sums[mode(s)]+=hours;entry.total+=hours});
    var data=Array.from(grouped.values()).sort(function(a,b){return b.total-a.total||a.person.localeCompare(b.person)});
    var peak=Math.max(1,...data.map(function(row){return row.total}));
    return '<section class="v33-card v33-personSummary"><div class="v33-cardHead"><div><h3>Employee hours summary</h3><p>Office, Online, and Site hours for the selected period. Select a bar or total to see each day.</p></div><div class="v33-legend"><span><i class="v33-dot office"></i>Office</span><span><i class="v33-dot online"></i>Online</span><span><i class="v33-dot site"></i>Site</span></div></div><div class="v33-personSummaryRows">'+data.map(function(row){
      var spec={person:row.person};
      return '<div class="v33-personSummaryRow"><b title="'+esc(row.person)+'">'+esc(row.person)+'</b><button type="button" class="v33-personModeTrack" '+drillProps(spec,row.person+' · Daily breakdown · '+duration(row.total))+'><i class="office" style="width:'+(row.sums.Office/peak*100)+'%">'+(row.sums.Office?'<span>Office '+fmt(row.sums.Office)+'h</span>':'')+'</i><i class="online" style="width:'+(row.sums.Online/peak*100)+'%">'+(row.sums.Online?'<span>Online '+fmt(row.sums.Online)+'h</span>':'')+'</i><i class="site" style="width:'+(row.sums.Site/peak*100)+'%">'+(row.sums.Site?'<span>Site '+fmt(row.sums.Site)+'h</span>':'')+'</i></button><button type="button" class="v33-link v33-employeeTotal"'+drillProps(spec,row.person+' · Total · '+duration(row.total))+'>'+duration(row.total)+' ↗</button></div>';
    }).join('')+'</div></section>';
  }
  function weekGrid(rows,days,people){
    var map={},head='<div class="v33-gridHead">Employee</div>';
    rows.forEach(function(s){var key=name(s)+'|'+sessionDay(s);(map[key]||(map[key]=[])).push(s)});
    days.forEach(function(k){head+='<div class="v33-gridHead">'+esc(dayLabel(k,true).split(',')[0])+'<small>'+esc(k)+'</small></div>'});
    var body='';
    people.forEach(function(p){
      var totalPerson=days.reduce(function(a,k){return a+(map[p+'|'+k]||[]).reduce(function(x,s){return x+num(s.Hours)},0)},0);
      body+='<button type="button" class="v33-person"'+drillProps({person:p},p+' · Total · '+duration(totalPerson))+'><b>'+esc(p)+'</b><small>'+duration(totalPerson)+' ↗</small></button>';
      days.forEach(function(k){
        var rs=map[p+'|'+k]||[],total=rs.reduce(function(a,s){return a+num(s.Hours)},0);
        if(!rs.length){body+='<div class="v33-cell"><div class="v33-emptyCell">—</div></div>';return}
        var counts={Office:0,Online:0,Site:0};rs.forEach(function(s){counts[mode(s)]+=num(s.Hours)});
        var ribbon=['Office','Online','Site'].map(function(m){return counts[m]?'<i class="'+m.toLowerCase()+'" style="width:'+Math.max(7,counts[m]/Math.max(.01,total)*100)+'%"></i>':''}).join('');
        var label='<div class="v33-ribbon">'+ribbon+'</div><div class="v33-cellTotal">'+esc(fmt(total))+'h</div><div class="v33-cellNote">'+rs.length+' session'+(rs.length===1?'':'s')+'</div>';
        body+='<div class="v33-cell">'+detailButton(rs,label,p+' · '+dayLabel(k,false))+'</div>';
      });
    });
    return '<div class="v33-boardScroll"><div class="v33-grid" style="grid-template-columns:190px repeat('+days.length+',minmax(112px,1fr));min-width:'+((190+days.length*112))+'px">'+head+body+'</div></div>';
  }
  function monthBands(rows,days,people){
    var by=byDay(rows),weeks={},st=W.__v33State;
    days.forEach(function(k){
      var w=startOfWeek(k);(weeks[w]||(weeks[w]=[])).push(k);
    });
    var keys=Object.keys(weeks).sort(), current=startOfWeek(today());
    var initial=weeks[current]?current:keys[keys.length-1];
    return '<div class="v33-monthBands">'+keys.map(function(w){
      var ds=weeks[w],a=ds[0],b=ds[ds.length-1],end=shiftKey(w,6);
      var weekRows=ds.flatMap(function(k){return by[k]?.rows||[]}),stats=summarize(weekRows);
      var expanded=st.bands?.[w]??(w===initial);
      var range=esc(dateRange({a:w,b:end}));
      var note=a===w&&b===end?'Saturday – Friday':'Counting '+esc(shortDate(a))+' – '+esc(shortDate(b));
      var heading='<div class="v33-weekTop"><button type="button" class="v33-bandToggle" data-v33-band="'+w+'" aria-expanded="'+expanded+'">'+
        '<span aria-hidden="true">'+(expanded?'−':'+')+'</span><span>'+range+'<small>'+note+'</small></span></button>'+
        ['Office','Online','Site','all'].map(function(m){
          var label=m==='all'?'Total':m;
          return '<button type="button" class="v33-bandMetric"'+drillProps({metric:m,a:a,b:b},label+' by day · '+dateRange({a:a,b:b}))+'>'+label+'<strong>'+duration(stats[m])+'</strong></button>';
        }).join('')+'</div>';
      if(!expanded)return '<div class="v33-weekBand">'+heading+'</div>';
      var weekDays=Array.from({length:7},function(_,i){return shiftKey(w,i)});
      var roster=new Map();
      weekRows.forEach(function(r){
        if(!roster.has(name(r)))roster.set(name(r),{});
        var grouped=roster.get(name(r)),k=sessionDay(r);(grouped[k]||(grouped[k]=[])).push(r);
      });
      var head='<div class="v33-bandGrid"><b>Employee</b>'+weekDays.map(function(k){
        return '<small>'+esc(dayLabel(k,true).split(',')[0])+' '+k.slice(-2)+'</small>';
      }).join('')+'<small>Net hours</small></div>';
      return '<div class="v33-weekBand">'+heading+'<div class="v33-weekBody"><div class="v33-bandScroll">'+head+
        people.map(function(p){
          var person=roster.get(p)||{},total=0;
          var cells=weekDays.map(function(k){
            if(k<a||k>b)return '<span class="v33-outside" aria-label="Outside selected dates"></span>';
            var rs=person[k]||[];
            if(!rs.length)return '<span>—</span>';
            var totals=summarize(rs);total+=totals.all;
            return '<button type="button" data-v33-detail="'+(W.__v33Rows.push(rs)-1)+'" aria-label="'+esc(p+' · '+dayLabel(k,false)+' · '+duration(totals.all))+'">'+
              '<span>'+duration(totals.all)+'</span><span class="v33-ribbon">'+['Office','Online','Site'].map(function(m){
                return totals[m]?'<i class="'+m.toLowerCase()+'" style="width:'+totals[m]/totals.all*100+'%"></i>':'';
              }).join('')+'</span></button>';
          }).join('');
          return '<div class="v33-bandGrid"><b title="'+esc(p)+'">'+esc(p)+'</b>'+cells+
            '<button type="button" class="v33-link"'+drillProps({person:p,a:a,b:b},p+' · Weekly total · '+duration(total))+'>'+duration(total)+'</button></div>';
        }).join('')+'</div></div></div>';
    }).join('')+'</div>';
  }
  function trend(days,dayMap){
    var peak=days.reduce(function(mx,k){var d=dayMap[k];return d?Math.max(mx,d.Office+d.Online+d.Site):mx},1);
    return '<div class="v33-trendScroll"><div class="v33-trend" style="grid-template-columns:repeat('+days.length+', minmax('+(days.length>7?'54px':'34px')+',1fr))">'+days.map(function(k){
      var d=dayMap[k]||{Office:0,Online:0,Site:0,rows:[]},total=d.Office+d.Online+d.Site;
      return '<button type="button" class="v33-trendDay" data-v33-detail="'+(W.__v33Rows.push(d.rows)-1)+'" aria-label="Open details for '+esc(dayLabel(k,false))+'">'+
        '<span class="v33-stack" title="'+esc(dayLabel(k,false))+': '+duration(total)+'">'+['Site','Online','Office'].map(function(m){
          return d[m]?'<i class="'+m.toLowerCase()+'" style="height:'+(d[m]/peak*100)+'%"></i>':'';
        }).join('')+'</span><b>'+esc(fmt(total))+'h</b><small>'+esc(shortDate(k))+'</small></button>';
    }).join('')+'</div></div>';
  }
  function modes(rows){
    var sums=summarize(rows);
    return '<div class="v33-modeRows">'+['Office','Online','Site'].map(function(m){
      return '<button type="button" class="v33-modeRow"'+drillProps({metric:m},m+' by day · '+duration(sums[m]))+'><b>'+m+'</b>'+
        '<span class="v33-modeTrack"><i class="'+m.toLowerCase()+'" style="width:'+(sums[m]/Math.max(.01,sums.all)*100)+'%"></i></span><span class="v33-modeVal">'+duration(sums[m])+'</span></button>';
    }).join('')+'</div><button type="button" class="v33-link v33-modeTotal"'+drillProps({metric:'all'},'Total by day')+'>Total · '+duration(sums.all)+' ↗</button>';
  }
  function table(rows){var size=120,st=W.__v33State,last=Math.max(0,Math.ceil(rows.length/size)-1),page=Math.min(st.page||0,last);return '<div class="v33-tableWrap"><table class="v33-table"><thead><tr><th>Employee</th><th>Mode</th><th>'+zoneName()+' punches</th><th>Hours on shown date</th><th>Status</th></tr></thead><tbody>'+rows.slice(page*size,(page+1)*size).map(function(s){var st=status(s);return '<tr><td><strong>'+detailButton([s],esc(name(s)))+'</strong></td><td><span class="v33-status '+mode(s).toLowerCase()+'">'+esc(mode(s))+'</span></td><td>'+esc(time(iso(s)))+' → '+esc(s.Out?time(s.Out):st==='review'?'missing clock-out':'still open')+'<small style="display:block;color:var(--muted)">'+esc(sessionDay(s))+'</small></td><td>'+esc(fmt(s.Hours))+'h</td><td><span class="v33-status '+st+'">'+esc(st==='closed'?'Closed':st==='review'?'Needs review':'Open')+'</span></td></tr>'}).join('')+(rows.length===0?'<tr><td colspan="5">No recorded sessions for these filters.</td></tr>':'')+'</tbody></table></div>'+(last?'<div class="v33-pagination"><button type="button" data-v33-page="'+(page-1)+'" '+(page===0?'disabled':'')+'>Previous</button><span id="v33PageStatus" tabindex="-1">'+(page*size+1)+'–'+Math.min(rows.length,(page+1)*size)+' of '+rows.length+' session rows</span><button type="button" data-v33-page="'+(page+1)+'" '+(page===last?'disabled':'')+'>Next</button></div>':'')}
  function announceReady(){var c=el('content');if(!c||!c.querySelector('.v33-shell')){W.__larsaTimesheetReadySent=false;return false}if(W.__larsaTimesheetReadySent)return true;W.__larsaTimesheetReadySent=true;try{W.parent.postMessage({type:'larsa-timesheet-ready'},W.location.origin)}catch(e){}return true}
  function viewSwitch(st){return '<div class="v33-viewSwitch" role="group" aria-label="Timesheet view"><button type="button" data-v33-view="calendar" aria-pressed="'+(st.view!=='bars')+'">Calendar view</button><button type="button" data-v33-view="bars" aria-pressed="'+(st.view==='bars')+'">Bar chart view</button><button type="button" class="v33-printButton" data-v33-print>Print / Save PDF</button></div>'}
  function calendarSheet(st,rows,people,b){
    var grouped=byDay(rows),days=rangeDays(b.a,b.b,grouped);
    var bands=days.length>7||shiftKey(b.a,6)<b.b;
    var board=bands?monthBands(rows,days,people):weekGrid(rows,days,people);
    var sparse=(Date.parse(b.b)-Date.parse(b.a))/86400000>370;
    return '<div class="v33-insights"><section class="v33-card"><div class="v33-cardHead"><div><h3>Daily rhythm</h3>'+
      '<p>'+(sparse?'Days with records only. ':'')+'Select a day to see clock-in and clock-out times.</p></div></div>'+
      (days.length?trend(days,grouped):'<p>No recorded hours.</p>')+'</section>'+
      '<section class="v33-card"><div class="v33-cardHead"><h3>Work mode mix</h3></div>'+modes(rows)+'</section></div>'+
      '<section class="v33-card v33-board"><div class="v33-cardHead"><div><h3>'+(bands?'Weekly breakdown':'Employee day board')+'</h3>'+
      '<p>'+(bands?'Expand a Saturday–Friday week or select a total for its daily breakdown.':'Select an employee total for the daily breakdown or a day for exact sessions.')+'</p></div>'+
      '<span class="v33-footnote">'+people.length+' employees</span></div>'+board+'</section>';
  }
  function renderSheet(c,st,isBar){
    var b=bounds(st),all=periodRows(st),q=String(st.query||'').trim().toLowerCase();
    var matches=function(label){return !q||label.toLowerCase().includes(q)};
    var rows=q?all.filter(function(s){return matches(name(s))}):all;
    var people=users(rows).filter(matches),totals=summarize(rows);
    W.__v33Rows=[];W.__v33Drills=[];
    var title=teamBoard?'Team Timesheets':'Work rhythm at a glance';
    var top='<div class="v33-hero"><div><h2>'+title+'</h2><p>'+esc(dateRange(b))+' · '+zoneName()+' time · Weeks run Saturday to Friday</p></div>'+viewSwitch(st)+'</div>';
    var cards=kpi('all','Total hours',duration(totals.all),'View by day','var(--accent)')+
      kpi('Office','Office',duration(totals.Office),'In the office','#22a06b')+
      kpi('Online','Online',duration(totals.Online),'Remote work','#3674e8')+
      kpi('Site','Site',duration(totals.Site),'Field work','#c5861d')+
      kpi('attention','Needs attention',String(totals.attention),totals.open+' open · '+totals.review+' for review',totals.attention?'#c5861d':'#22a06b');
    var detail=breakdown(st,b,rows,people);
    var body=isBar?employeeSummary(rows,people):calendarSheet(st,rows,people,b);
    var prior=c.querySelector('.v33-tableWrap'),scrollLeft=prior?.scrollLeft||0;
    var trendLeft=c.querySelector('.v33-trendScroll')?.scrollLeft||0;
    var boardLeft=c.querySelector('.v33-boardScroll')?.scrollLeft||0;
    var focused=document.activeElement,search=focused?.matches?.('[data-v33-query]')&&c.contains(focused);
    var draft=search?[focused.value,focused.selectionStart,focused.selectionEnd]:null;
    c.innerHTML='<div class="v33-shell" data-timesheet-report>'+top+periodControls(st,b)+
      '<div class="v33-kpis">'+cards+'</div>'+detail+body+
      '<section class="v33-card"><div class="v33-cardHead"><div><h3>Exceptions &amp; exact sessions</h3>'+
      '<p>Select a name to inspect the original punches and breaks.</p></div><div class="v33-exceptions"><span class="v33-exception"><strong>'+
      totals.open+'</strong> open</span><span class="v33-exception"><strong>'+totals.review+'</strong> for review</span></div></div>'+
      table(rows)+'</section></div>';
    c.querySelector('.v33-tableWrap').scrollLeft=scrollLeft;
    if(!isBar){
      var trendBox=c.querySelector('.v33-trendScroll'),boardBox=c.querySelector('.v33-boardScroll');
      if(trendBox)trendBox.scrollLeft=trendLeft;
      if(boardBox)boardBox.scrollLeft=boardLeft;
    }
    if(draft){
      var field=c.querySelector('[data-v33-query]');
      field.value=draft[0];field.focus({preventScroll:true});field.setSelectionRange(draft[1],draft[2]);
    }
  }
  function drawBarSheet(c,st){renderSheet(c,st,true)}
  function draw(){
    if(W.activePage!=='timesheet')return;
    var c=el('content'),st=W.__v33State;
    if(!c||!st)return;
    c.classList.remove('v33-boot-pending');W.__v33PendingSince=0;
    if(c&&st.view==='bars'){drawBarSheet(c,st);return}
    renderSheet(c,st,false);
  }
  function bindReport(){
    document.addEventListener('change',function(e){
      var target=e.target,st=W.__v33State;
      if(!target.closest?.('[data-timesheet-report]'))return;
      if(target.matches('[data-v33-pick]')){
        var pair=target.value.split('-');selectPeriod(st,pair[0],Number(pair[1]));return;
      }
      if(target.matches('[data-v33-mode]')){st.mode=target.value;st.focus=null}
      else if(target.matches('[data-v33-query]')){
        if(st.query===target.value)return;
        st.query=target.value;st.focus=null;
      }else if(target.matches('[data-v33-from],[data-v33-to]')){
        if(!target.value||!target.validity.valid||target.value.length!==10)return;
        if(target.matches('[data-v33-from]')){
          st.from=target.value;if(st.to<st.from)st.to=st.from;
        }else{
          st.to=target.value;if(st.from>st.to)st.from=st.to;
        }
        selectPeriod(st,'custom',0);return;
      }else return;
      el('v33Drawer')?.remove();st.page=0;st.expanded={};draw();
    });
    document.addEventListener('click',function(e){
      var viewButton=e.target.closest('[data-v33-view]');
      var periodButton=e.target.closest('[data-v33-period]');
      var button=e.target.closest('button,summary,[data-v33-detail]');
      if(!button?.closest('[data-timesheet-report]'))return;
      var data=button.dataset,st=W.__v33State;
      if(viewButton){st.view=data.v33View;draw();return}
      if(periodButton){selectPeriod(st,data.v33Period,0);return}
      if(data.v33Shift!==undefined){selectPeriod(st,st.period,(st.offset||0)+Number(data.v33Shift));return}
      if(data.v33Print!==undefined){W.print();return}
      if(data.v33Page!==undefined){st.page=Number(data.v33Page);draw();el('v33PageStatus')?.focus();return}
      if(data.v33Inspect!==undefined){inspect(st,W.__v33Drills[Number(data.v33Inspect)]);return}
      if(data.v33Dismiss!==undefined){inspect(st,null);return}
      if(data.v33Band!==undefined){
        var key=data.v33Band;
        st.bands=st.bands||{};st.bands[key]=button.getAttribute('aria-expanded')!=='true';
        draw();el('content').querySelector('[data-v33-band="'+key+'"]')?.focus({preventScroll:true});return;
      }
      var day=button.closest('[data-v33-day]');
      if(day&&button.tagName==='SUMMARY'){
        e.preventDefault();
        var k=day.dataset.v33Day;
        day.open=!day.open;
        st.expanded=st.expanded||{};st.expanded[k]=day.open;
        day.querySelector('.v33-datedRows').innerHTML=day.open?daySessions(W.__v33Days[k]||[]):'';
        return;
      }
      if(data.v33Detail!==undefined){
        e.preventDefault();openDetail(W.__v33Rows[Number(data.v33Detail)]||[],'Session details',button);
      }
    });
    document.addEventListener('keydown',function(e){
      if(W.activePage!=='timesheet')return;
      if(e.key==='Escape'){
        var close=el('v33Drawer')?.querySelector('[data-v33-close]');
        if(close)close.click();
        else if(W.__v33State.focus)inspect(W.__v33State,null);
      }
      if(e.key==='Enter'&&e.target.matches?.('[data-v33-query]'))e.target.blur();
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
    if(zoneChanged){W.__v33State.focus=null;W.__v33State.expanded={};W.__v33State.bands={}}
    refreshTeamDetail(el('v33Drawer'),rows,zoneChanged);
    lastTeamDay=day;
    teamRoster=roster;
    teamRows=rows;
    teamFirstDay=firstDay;
    draw();
  }
  bindReport();
  if(teamBoard){
    W.activePage='timesheet';
    W.__v33Rows=[];
    W.__v33State={period:'week',mode:'all',from:'',to:'',query:'',view:'calendar',page:0};
    W.updateTeamTimesheet=updateTeamTimesheet;
    addStyle();
    return;
  }
  var readyPulse=setInterval(function(){if(announceReady())clearInterval(readyPulse)},250);
  setTimeout(function(){var n=0,early=setInterval(function(){syncLegacyGlobals();if(W.activePage==='timesheet'&&!document.querySelector('#content .v33-shell'))draw();if(document.querySelector('#content .v33-shell')||++n>200)clearInterval(early)},50)},0);
  function install(){if(installed)return;syncLegacyGlobals();if(typeof W.renderTimesheet!=='function'||typeof W.larsaSharedAttendanceSessions!=='function')return;W.renderTimesheet=function(){draw()};try{renderTimesheet=W.renderTimesheet}catch(e){}var old=W.render;if(typeof old==='function'&&!old.__v33){var wr=function(){syncLegacyGlobals();if(W.activePage==='timesheet'){draw();return}old.apply(this,arguments);syncLegacyGlobals();if(W.activePage==='timesheet')draw()};wr.__v33=true;W.render=wr;try{render=wr}catch(e){}}installed=true;if(W.activePage==='timesheet')draw()}
  addStyle();W.__v33Rows=[];W.__v33State={period:'week',mode:'all',from:'',to:'',query:'',view:'calendar'};W.V33={render:draw,setZone:switchZone,set:function(k,v){W.__v33State[k]=v;draw()}};document.addEventListener('click',function(e){var nav=e.target.closest('button[data-page="timesheet"]');if(nav){e.preventDefault();e.stopImmediatePropagation();W.__larsaTimesheetPendingNav=true;var c=el('content');if(c)c.classList.add('v33-boot-pending');return}});var tries=0,loop=setInterval(function(){syncLegacyGlobals();install();if(installed&&W.activePage==='timesheet')draw();if(installed||++tries>200)clearInterval(loop)},100);document.addEventListener('DOMContentLoaded',function(){syncLegacyGlobals();setTimeout(install,20)})
})();
