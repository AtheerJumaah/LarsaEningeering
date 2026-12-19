"use client";

import { useState } from "react";
import { payrollLeave, type LeaveCalendar } from "../lib/approvedLeave";

type Props = {
  calendar:LeaveCalendar;
  staff:Parameters<typeof payrollLeave>[1];
  people:Parameters<typeof payrollLeave>[2];
  today:string;
  period?:{from:string;to:string};
};

export function PayrollLeave({calendar,staff,people,today,period}:Props){
  const [from,setFrom]=useState(today.slice(0,7)+"-01");
  const [to,setTo]=useState(new Date(Date.UTC(+today.slice(0,4),+today.slice(5,7),0)).toISOString().slice(0,10));
  const span=period??{from,to};
  const valid=span.from&&span.to&&span.from<=span.to&&Date.parse(span.to)-Date.parse(span.from)<=3660*86400000;
  const rows=valid?payrollLeave(calendar,staff,people,span):[];
  return <section className="pay-block leave-pay">
    <div className="section-head"><div><span className="eyebrow">Payroll review</span><h3>Approved leave</h3></div>
      {period?<small>{period.from} – {period.to}</small>:<div className="pay-form">
        <label>From<input type="date" value={from} max={to} onChange={e=>setFrom(e.target.value)}/></label>
        <label>To<input type="date" value={to} min={from} onChange={e=>setTo(e.target.value)}/></label>
      </div>}
    </div>
    <p className="leave-note">Review each employee and date before entering a payroll adjustment. Leave never posts a deduction automatically.</p>
    {!valid?<p>Choose a valid period up to ten years.</p>:!rows.length?<div className="empty compact">No approved leave in this period.</div>:<>
      <div className="leave-totals">{(["Paid","Unpaid","Review"] as const).map(pay=>{
        const dates=rows.filter(r=>r.pay===pay);
        const full=dates.filter(r=>r.full).length;
        return <div key={pay}><b>{pay}</b><span>{full} full · {dates.length-full} partial</span></div>;
      })}</div>
      <div className="data-table-wrap"><table className="data-table">
        <thead><tr><th>Employee</th><th>Date</th><th>Leave</th><th>Scheduled time missed</th><th>Pay treatment</th></tr></thead>
        <tbody>{rows.map(r=><tr key={r.uid+"-"+r.date}>
          <td><b>{r.name}</b><small>{r.number}</small>{r.check&&<small>{r.check}</small>}</td>
          <td>{r.date}</td><td>{r.full?"Full day":r.label}</td>
          <td>{r.fallback?"No shift plan":r.away?Math.floor(r.away/60)+"h "+r.away%60+"m":"Outside shift"}</td>
          <td><span className="leave-badge">{r.pay}</span>{r.pay==="Review"&&<small>Missing or mixed classification</small>}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="leave-note">Counts include all approved dates, even rest days. Check the shift plan and any employee links flagged above before calculating pay.</p>
    </>}
  </section>;
}
