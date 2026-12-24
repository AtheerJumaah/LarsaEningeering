"use client";

import { useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, Pencil, Plus, X } from "lucide-react";
import { categoriesOf, colors, feedbackCodes, numericMeasure, swatch, validateMeasure,
  type Category, type Indicator } from "../lib/performanceHours";

type Save=(action:string,input:Record<string,unknown>)=>Promise<void>;
type Props={items:Indicator[];save:Save;busy:boolean;sample:boolean};
const source=(id:string)=>id==="delivery"?"Days from deadline":id==="quality"?"Engineering check rounds":
  id==="client"?"Client feedback outcomes":"Reviewer selects a category";
const clean=(s:string)=>s.trim().replace(/\s+/g," ");
const palette=[colors.good,colors.info,colors.watch,colors.risk,"#BFA7F8","#F9B478","#56CFC8","#E2AACE"];

export function IndicatorSettings({items,save,busy,sample}:Props){
  const [editing,edit]=useState("");
  const count=items.filter(m=>m.active).length;
  const [draftName,typeName]=useState("");
  const duplicate=items.some(m=>m.name.toLowerCase()===clean(draftName).toLowerCase());
  function add(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const name=clean(String(new FormData(e.currentTarget).get("name")||""));
    if(name&&!duplicate)void save("add_indicator",{id:crypto.randomUUID(),name});
  }
  return <section className="hp-card hi-settings">
    <header><h3>Performance indicators</h3><small>{count} active · Owner settings</small></header>
    <p>Each active indicator adds one bar per job. New rules apply across all periods. Dates, check counts and approved hours stay unchanged.</p>
    {sample&&<p className="hi-test-note"><strong>Sample data</strong> lets you try changes here. Switch to Live data to save settings for the company.</p>}
    {items.map(m=>editing===m.id?
      <Editor key={m.id} item={m} items={items} save={save} busy={busy} cancel={()=>edit("")}/>:
      <div key={m.id} className="hi-scale" data-hidden={!m.active}>
        <div><strong>{m.name}</strong><small>{source(m.id)} · {categoriesOf(m).length} {categoriesOf(m).length===1?"category":"categories"}</small></div>
        <div className="hi-preview">{categoriesOf(m).map(c=><span key={c.id} style={swatch(c.color)}>{c.label}</span>)}</div>
        <div className="hp-tools">
          <button aria-label={"Edit "+m.name} disabled={busy||!!editing} onClick={()=>edit(m.id)}><Pencil size={14}/>Edit</button>
          <button disabled={busy||!!editing||(count===1&&m.active)} aria-label={(m.active?"Hide ":"Show ")+m.name}
            title={count===1&&m.active?"Keep one indicator active":undefined}
            onClick={()=>void save("set_indicator",{id:m.id,revision:m.revision??1,active:!m.active})}>{m.active?"Hide":"Show"}</button>
        </div>
      </div>)}
    <form onSubmit={add} className="hp-tools hi-add">
      <label>New indicator<input name="name" value={draftName} onChange={e=>typeName(e.target.value)} placeholder="e.g. Drawing clarity" maxLength={40} pattern=".*\S.*" required disabled={busy||!!editing}/></label>
      <button type="submit" disabled={busy||!!editing||duplicate} className="hp-solid"><Plus size={14}/>Add indicator</button>
    </form>
    {duplicate&&<p role="alert">An indicator already uses that name.</p>}
    <small>New indicators start with four editable categories. Authorized reviewers select the rating on each job.</small>
  </section>;
}

function Editor({item,items,busy,save,cancel}:Omit<Props,"sample">&{item:Indicator;cancel:()=>void}){
  const [name,rename]=useState(item.name);
  const [list,set]=useState<Category[]>(()=>categoriesOf(item));
  const numeric=numericMeasure(item.id),client=item.id==="client",rounds=item.id==="quality";
  const problem=validateMeasure({...item,name,categories:list},items);
  const change=(idx:number,patch:Partial<Category>)=>set(list.map((c,i)=>i===idx?{...c,...patch}:c));
  function append(){
    const next=[...list];
    const category:Category={id:crypto.randomUUID(),label:"",color:palette[list.length%palette.length]};
    if(numeric)next[next.length-1]={...next[next.length-1],until:(next.at(-2)?.until??(rounds?0:-1))+1};
    if(client)category.codes=[];
    set([...next,category]);
  }
  function remove(idx:number){
    const next=list.filter((_,i)=>i!==idx);
    if(numeric)next[next.length-1]={...next[next.length-1],until:undefined};
    if(client)next[0]={...next[0],codes:[...(next[0].codes||[]),...(list[idx].codes||[])]};
    set(next);
  }
  function move(i:number,j:number){
    const next=[...list];
    [next[i],next[j]]=[next[j],next[i]];
    set(next);
  }
  function apply(e:FormEvent){
    e.preventDefault();
    if(problem||busy)return;
    void save("edit_indicator",{id:item.id,revision:item.revision??1,name:clean(name),
      categories:list.map(c=>({...c,label:clean(c.label)}))});
  }
  return <form className="hi-edit" onSubmit={apply} aria-label="Edit indicator">
    <header><h3>Edit indicator</h3><small>{source(item.id)}</small></header>
    <label>Indicator name<input value={name} onChange={e=>rename(e.target.value)} required maxLength={40}/></label>
    {numeric?<p>{rounds?"Enter the highest check round in each category.":"Enter the last day in each category. Use −1 for a day early, 0 for on time and 1 for a day late."} The last category covers all remaining values.</p>
      :client?<p>Assign each client outcome to a category below. Related outcomes can share one label and color.</p>
      :<p>Changes to a label or color apply to existing ratings. Removing a category keeps past selections marked as retired.</p>}
    <header><strong>Categories · {list.length}</strong><small>Choose a color and enter its label</small></header>
    <datalist id="hi-palette">{palette.map(color=><option key={color} value={color}/>)}</datalist>
    {list.map((c,i)=><div className="hi-category" key={c.id}>
      <input type="color" list="hi-palette" title={c.color} aria-label={"Color "+(i+1)} value={c.color} onChange={e=>change(i,{color:e.target.value})}/>
      <input aria-label={"Label "+(i+1)} placeholder="Category label" value={c.label} maxLength={40} required onChange={e=>change(i,{label:e.target.value})}/>
      {numeric?<div className="hi-limit">
        {i===list.length-1?<small>{i===0?"All values":"Above "+(list[i-1].until??"…")}</small>:<>
          <span>Up to</span><input type="number" aria-label={"Upper limit "+(i+1)} min={rounds?1:-3650} max={rounds?99:3650}
            required step={1} value={c.until??""} onChange={e=>change(i,{until:e.target.value===""?undefined:e.target.valueAsNumber})}/>
          </>}
      </div>:<div className="hi-reorder">
        <button type="button" disabled={!i} aria-label={"Move category "+(i+1)+" up"} onClick={()=>move(i,i-1)}><ArrowUp size={14}/></button>
        <button type="button" disabled={i===list.length-1} aria-label={"Move category "+(i+1)+" down"} onClick={()=>move(i,i+1)}><ArrowDown size={14}/></button>
      </div>}
      <button type="button" disabled={list.length===1} aria-label={"Remove category "+(i+1)} onClick={()=>remove(i)}><X size={15}/></button>
    </div>)}
    <div><button type="button" disabled={list.length>=(client?6:50)} onClick={append}><Plus size={14}/>Add category</button></div>
    {client&&<div className="hi-map">{Object.entries(feedbackCodes).map(([code,label])=>
      <label key={code}>{label}<select value={list.find(c=>c.codes?.includes(code))?.id} onChange={e=>set(list.map(c=>({
        ...c,codes:[...(c.codes||[]).filter(x=>x!==code),...(c.id===e.target.value?[code]:[])]
      })))}>
        {list.map((c,i)=><option key={c.id} value={c.id}>{c.label||"Category "+(i+1)}</option>)}
      </select></label>)}</div>}
    <div className="hi-preview"><b>{name}</b>{list.map((c,i)=><span key={c.id} style={swatch(c.color)}>{c.label||"Category "+(i+1)}</span>)}</div>
    {problem&&<p role="alert">{problem}</p>}
    <div className="hp-tools"><button type="submit" className="hp-solid" disabled={busy||!!problem}>Save indicator</button>
      <button type="button" disabled={busy} onClick={cancel}>Cancel</button></div>
  </form>;
}
