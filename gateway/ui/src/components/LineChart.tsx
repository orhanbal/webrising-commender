import {useEffect,useId,useMemo,useRef,useState} from "react";
import {intlLocale} from "../i18n";

/** One series over time: a thin line, gaps where two points are more than
 *  `gapMs` apart, a recessive grid, and a crosshair with a tooltip on hover
 *  (and on touch). Plain SVG: no chart library. */
export type ChartPoint={t:number;v:number|null};
export function LineChart({points,label,unit,max,from,to,gapMs,height=150,format}:{points:ChartPoint[];label:string;unit:string;max?:number;from:number;to:number;gapMs:number;height?:number;format?:(v:number)=>string}){
 const id=useId();
 const box=useRef<SVGSVGElement>(null);
 const [hover,setHover]=useState<number|null>(null);
 const wrap=useRef<HTMLDivElement>(null);
 const [width,setWidth]=useState(600);
 useEffect(()=>{const el=wrap.current;if(!el)return;const ro=new ResizeObserver(([e])=>{const w=Math.round(e!.contentRect.width);if(w>0)setWidth(w)});ro.observe(el);return()=>ro.disconnect()},[]);
 const W=width,H=height,pl=36,pr=8,pt=8,pb=22;
 const valid=points.filter(p=>p.v!==null) as {t:number;v:number}[];
 const top=useMemo(()=>{
  const m=Math.max(0,...valid.map(p=>p.v));
  if(max!==undefined&&m<=max)return max;
  if(m<=0)return 1;
  const mag=10**Math.floor(Math.log10(m));const step=[1,2,2.5,5,10].map(s=>s*mag).find(s=>s>=m/4)??mag*10;
  return Math.ceil(m/step)*step;
 },[valid,max]);
 const span=Math.max(1,to-from);
 const x=(t:number)=>pl+(t-from)/span*(W-pl-pr);
 const y=(v:number)=>pt+(1-v/top)*(H-pt-pb);
 const fmt=format??((v:number)=>new Intl.NumberFormat(intlLocale(),{maximumFractionDigits:1}).format(v)+(unit?(unit==="%"?" %":" "+unit):""));
 // Path segments, broken at gaps and nulls.
 const segments:string[]=[];let cur="";let prev:ChartPoint|null=null;
 for(const p of points){
  if(p.v===null){if(cur)segments.push(cur);cur="";prev=null;continue}
  const jump=prev&&p.t-prev.t>gapMs;
  if(jump&&cur){segments.push(cur);cur=""}
  cur+=(cur?"L":"M")+x(p.t).toFixed(1)+" "+y(p.v).toFixed(1);
  prev=p;
 }
 if(cur)segments.push(cur);
 // Single points (between gaps) get a dot so they stay visible.
 const lone=valid.filter((p,i,arr)=>{const a=arr[i-1],b=arr[i+1];return (!a||p.t-a.t>gapMs)&&(!b||b.t-p.t>gapMs)});
 const ticks=[0,.5,1].map(f=>f*top);
 const timeFmt=new Intl.DateTimeFormat(intlLocale(),span>2*86_400_000?{day:"numeric",month:"short"}:{hour:"2-digit",minute:"2-digit"});
 const xTicks=(W<420?[0,.5,1]:[0,1/3,2/3,1]).map(f=>from+f*span);
 const pick=(clientX:number)=>{
  const r=box.current?.getBoundingClientRect();if(!r||!valid.length)return;
  const t=from+((clientX-r.left)/r.width*W-pl)/(W-pl-pr)*span;
  let best=0;for(let i=1;i<valid.length;i++)if(Math.abs(valid[i]!.t-t)<Math.abs(valid[best]!.t-t))best=i;
  setHover(best);
 };
 const h=hover!==null?valid[hover]:undefined;
 const last=valid[valid.length-1];
 return <figure className="m-0 min-w-0">
  <figcaption className="flex items-baseline justify-between gap-2 text-sm"><span className="font-semibold">{label}</span><span className="muted text-xs tabular-nums">{h?new Intl.DateTimeFormat(intlLocale(),{dateStyle:"short",timeStyle:"short"}).format(h.t)+" · "+fmt(h.v):last?fmt(last.v):"—"}</span></figcaption>
  <div ref={wrap} className="mt-2 w-full min-w-0"><svg ref={box} width="100%" height={H} viewBox={`0 0 ${W} ${H}`} className="block touch-pan-y" role="img" aria-labelledby={id}
   onPointerMove={e=>pick(e.clientX)} onPointerDown={e=>pick(e.clientX)} onPointerLeave={()=>setHover(null)}>
   <title id={id}>{label}{last?": "+fmt(last.v):""}</title>
   {ticks.map(v=><g key={v}><line x1={pl} x2={W-pr} y1={y(v)} y2={y(v)} stroke="var(--stroke)" strokeWidth={1} strokeDasharray={v===0?undefined:"3 4"}/><text x={pl-6} y={y(v)+4} textAnchor="end" fontSize={11} fill="var(--faint)">{new Intl.NumberFormat(intlLocale(),{maximumFractionDigits:1}).format(v)}</text></g>)}
   {xTicks.map((t,i)=><text key={i} x={x(t)} y={H-6} fontSize={11} fill="var(--faint)" textAnchor={i===0?"start":i===xTicks.length-1?"end":"middle"}>{timeFmt.format(t)}</text>)}
   {segments.map((d,i)=><path key={i} d={d} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"/>)}
   {lone.map(p=><circle key={p.t} cx={x(p.t)} cy={y(p.v)} r={2.5} fill="var(--accent)"/>)}
   {h&&<><line x1={x(h.t)} x2={x(h.t)} y1={pt} y2={H-pb} stroke="var(--stroke-strong)" strokeWidth={1}/><circle cx={x(h.t)} cy={y(h.v)} r={4} fill="var(--accent)" stroke="var(--surface)" strokeWidth={2}/></>}
  </svg></div>
 </figure>;
}

/** A thin horizontal meter (0-100 %) with its value as text beside it. */
export function Meter({label,value,detail,tone}:{label:string;value:number|null;detail?:string;tone?:"warning"|"danger"}){
 const pct=value==null?0:Math.max(0,Math.min(100,value));
 const color=tone==="danger"?"var(--danger)":tone==="warning"?"var(--warning)":"var(--accent)";
 return <div className="grid gap-1">
  <div className="flex items-baseline justify-between gap-2 text-xs"><span className="muted">{label}</span><span className="font-semibold tabular-nums">{value==null?"—":Math.round(value)+" %"}</span></div>
  <div className="h-1.5 rounded-full bg-[var(--subtle-surface)] overflow-hidden" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value==null?undefined:Math.round(pct)}><div className="h-full rounded-full transition-[width]" style={{width:pct+"%",background:color}}/></div>
  {detail&&<span className="text-[11px] muted truncate" title={detail}>{detail}</span>}
 </div>;
}
