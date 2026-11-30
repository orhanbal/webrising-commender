import {useEffect,useState} from "react";
import {api} from "../api";
import {useLocale} from "../i18n";
import {consoleText} from "../console-text";
import {AdminTable,Panel,Pill,When,fieldClass,smallButton,type Column,type Tone} from "./ConsoleParts";

/**
 * Console > Growth > Partners: applications, rates, balances and payouts.
 * Commissions come from verified Paddle webhooks; payouts are sent outside
 * Paddle (PayPal / Payoneer / Wise) and recorded here.
 */
type Balance={currency:string;pendingCents:number;availableCents:number;processingCents:number;paidCents:number};
type Partner={id:string;code:string;status:string;email:string;commissionBps:number;commissionMonths:number;payoutMethod:string|null;payoutEmail:string|null;
 application:{website?:string;channel?:string;audience?:string;message?:string};adminNote:string;createdAt:string;approvedAt:string|null;
 stats:{clicks30:number;signups:number;customers:number;activeCustomers:number};balances:Balance[]};
type Payout={id:string;code:string;email:string;currency:string;amountCents:number;method:string;destination:string;status:string;reference:string;createdAt:string;sentAt:string|null};
type Program={commissionBps:number;commissionMonths:number;holdDays:number;minPayoutCents:number;cookieDays:number;customerDiscountPercent:number;discountEnabled:boolean};
type Data={program:Program;partners:Partner[];payouts:Payout[]};

const statusTone:Record<string,Tone>={pending:"warning",active:"success",suspended:"danger",rejected:"neutral",draft:"warning",sent:"success"};
const amount=(cents:number,currency:string)=>`${(cents/100).toFixed(2)} ${currency}`;
const sum=(list:Balance[],key:keyof Omit<Balance,"currency">)=>list.filter(b=>b[key]!==0).map(b=>amount(b[key],b.currency)).join(" · ")||"—";

export function ConsolePartners(){
 const locale:"en"|"tr"=useLocale()==="tr"?"tr":"en";
 const ui=(source:string)=>consoleText(source,locale);
 const [data,setData]=useState<Data|null>(null);
 const [error,setError]=useState("");
 const [busy,setBusy]=useState(false);
 const [open,setOpen]=useState<string|null>(null);
 const [rate,setRate]=useState("");
 const [months,setMonths]=useState("");
 const [note,setNote]=useState("");
 const [reference,setReference]=useState<Record<string,string>>({});
 const [month,setMonth]=useState(()=>new Date().toISOString().slice(0,7));
 const load=()=>api<Data>("/api/console/partners").then(d=>{setData(d);setError("")}).catch(e=>setError(e instanceof Error?e.message:String(e)));
 useEffect(()=>{void load()},[]);
 const run=async(path:string,body?:unknown)=>{
  setBusy(true);setError("");
  try{await api(path,{method:"POST",body:JSON.stringify(body??{})});await load()}
  catch(e){setError(e instanceof Error?e.message:String(e))}
  finally{setBusy(false)}
 };
 const edit=(p:Partner)=>{setOpen(open===p.id?null:p.id);setRate(String(p.commissionBps/100));setMonths(String(p.commissionMonths));setNote(p.adminNote)};
 const saveTerms=(p:Partner)=>void run("/api/console/partners/"+p.id,{commissionBps:Math.round(Number(rate)*100),commissionMonths:Number(months),adminNote:note});
 if(!data)return <p className="text-sm muted" role="status">{error||ui("Loading…")}</p>;
 const program=data.program;
 const columns:Column<Partner>[]=[
  {key:"partner",label:ui("Partner"),render:p=><div><div className="font-semibold">{p.email}</div><code className="text-xs text-[var(--faint)]">?via={p.code}</code></div>},
  {key:"status",label:ui("Status"),render:p=><Pill tone={statusTone[p.status]??"neutral"} dot>{ui(p.status)}</Pill>},
  {key:"terms",label:ui("Terms"),render:p=><span className="tabular-nums whitespace-nowrap">{p.commissionBps/100}% · {p.commissionMonths} {ui("months")}</span>},
  {key:"funnel",label:ui("Clicks (30 d) / sign-ups / paying"),render:p=><span className="tabular-nums">{p.stats.clicks30} / {p.stats.signups} / {p.stats.customers} ({p.stats.activeCustomers} {ui("active")})</span>},
  {key:"balance",label:ui("Available / pending"),render:p=><div className="tabular-nums"><div>{sum(p.balances,"availableCents")} / {sum(p.balances,"pendingCents")}</div><div className="text-xs text-[var(--faint)]">{ui("Paid out")}: {sum(p.balances,"paidCents")}</div></div>},
  {key:"actions",label:"",render:p=><div className="flex flex-wrap gap-2">
   {p.status!=="active"&&<button className={smallButton} disabled={busy} onClick={()=>void run("/api/console/partners/"+p.id,{status:"active"})}>{ui("Approve")}</button>}
   {p.status==="pending"&&<button className={smallButton} disabled={busy} onClick={()=>void run("/api/console/partners/"+p.id,{status:"rejected"})}>{ui("Reject")}</button>}
   {p.status==="active"&&<button className={smallButton} disabled={busy} onClick={()=>void run("/api/console/partners/"+p.id,{status:"suspended"})}>{ui("Suspend")}</button>}
   <button className={smallButton} onClick={()=>edit(p)} aria-expanded={open===p.id}>{ui("Details")}</button>
  </div>},
 ];
 const payoutColumns:Column<Payout>[]=[
  {key:"partner",label:ui("Partner"),render:p=><div><div className="font-semibold">{p.email}</div><code className="text-xs text-[var(--faint)]">{p.code}</code></div>},
  {key:"amount",label:ui("Amount"),render:p=><strong className="tabular-nums">{amount(p.amountCents,p.currency)}</strong>},
  {key:"to",label:ui("Send to"),render:p=><span>{p.method} · {p.destination}</span>},
  {key:"status",label:ui("Status"),render:p=><Pill tone={statusTone[p.status]??"neutral"} dot>{ui(p.status)}</Pill>},
  {key:"created",label:ui("Created"),render:p=><When value={p.createdAt} locale={locale} empty="—"/>},
  {key:"ref",label:ui("Reference"),render:p=>p.status==="sent"?<span>{p.reference}</span>:<div className="flex flex-wrap gap-2">
   <input className={fieldClass+" h-8 w-40"} aria-label={ui("PayPal / Payoneer / Wise transaction ID")} placeholder={ui("Transaction ID")} value={reference[p.id]??""} onChange={e=>setReference(r=>({...r,[p.id]:e.target.value}))}/>
   <button className={smallButton} disabled={busy||!(reference[p.id]??"").trim()} onClick={()=>void run(`/api/console/partners/payouts/${p.id}/sent`,{reference:(reference[p.id]??"").trim()})}>{ui("Mark sent")}</button>
   <button className={smallButton} disabled={busy} onClick={()=>void run(`/api/console/partners/payouts/${p.id}/cancel`)}>{ui("Cancel draft")}</button>
  </div>},
 ];
 const selected=data.partners.find(p=>p.id===open);
 const drafts=data.payouts.filter(p=>p.status==="draft");
 return <div className="grid gap-5">
  {error&&<div role="alert" className="form-error">{error}</div>}
  <Panel title={ui("Program")} description={ui("Defaults for new partners. Change them with the AFFILIATE_* environment variables; a partner's own rate is edited below.")}>
   <div className="flex flex-wrap gap-2 text-sm">
    <Pill tone="accent">{program.commissionBps/100}% · {program.commissionMonths} {ui("months")}</Pill>
    <Pill>{ui("Hold")}: {program.holdDays} {ui("days")}</Pill>
    <Pill>{ui("Minimum payout")}: {amount(program.minPayoutCents,"USD")}</Pill>
    <Pill>{ui("Link cookie")}: {program.cookieDays} {ui("days")}</Pill>
    <Pill tone={program.discountEnabled?"success":"warning"}>{ui("Customer discount")}: {program.discountEnabled?program.customerDiscountPercent+"%":ui("not configured (PADDLE_AFFILIATE_DISCOUNT_ID)")}</Pill>
   </div>
  </Panel>
  <Panel title={ui("Partners")} description={ui("Approve applications before links count. All changes are written to the platform audit log.")} flush>
   {data.partners.length?<AdminTable columns={columns} rows={data.partners} rowKey={p=>p.id}/>:<p className="px-5 pb-5 text-sm muted">{ui("No applications yet.")}</p>}
  </Panel>
  {selected&&<Panel title={selected.email} description={`${ui("Payout")}: ${selected.payoutMethod??"—"} · ${selected.payoutEmail??"—"}`}>
   <dl className="grid gap-2 text-sm mb-5">
    <div><dt className="muted inline">{ui("Applied")}: </dt><dd className="inline"><When value={selected.createdAt} locale={locale} empty="—"/></dd></div>
    <div><dt className="muted inline">{ui("Channel")}: </dt><dd className="inline">{selected.application.channel??"—"}</dd></div>
    <div><dt className="muted inline">{ui("Website")}: </dt><dd className="inline break-all">{selected.application.website||"—"}</dd></div>
    <div><dt className="muted inline">{ui("Audience")}: </dt><dd className="inline">{selected.application.audience||"—"}</dd></div>
    <div><dt className="muted">{ui("Message")}</dt><dd className="whitespace-pre-wrap mt-1">{selected.application.message??""}</dd></div>
   </dl>
   <div className="flex flex-wrap items-end gap-3">
    <label className="grid gap-1 text-sm">{ui("Commission %")}<input className={fieldClass+" w-28"} type="number" min={0} max={100} step={0.5} value={rate} onChange={e=>setRate(e.target.value)}/></label>
    <label className="grid gap-1 text-sm">{ui("Months")}<input className={fieldClass+" w-24"} type="number" min={1} max={120} value={months} onChange={e=>setMonths(e.target.value)}/></label>
    <label className="grid gap-1 text-sm grow">{ui("Admin note")}<input className={fieldClass} value={note} maxLength={2000} onChange={e=>setNote(e.target.value)}/></label>
    <button className={smallButton+" h-10"} disabled={busy} onClick={()=>saveTerms(selected)}>{ui("Save")}</button>
   </div>
   <div className="flex flex-wrap items-end gap-3 mt-5">
    <label className="grid gap-1 text-sm">{ui("Statement month")}<input className={fieldClass} type="month" value={month} onChange={e=>setMonth(e.target.value)}/></label>
    <a className={smallButton+" h-10"} href={`/api/console/partners/${selected.id}/statement.csv?month=${encodeURIComponent(month)}`}>{ui("Download statement (CSV)")}</a>
   </div>
  </Panel>}
  <Panel title={ui("Payouts")} description={ui("Prepare drafts for every active partner whose available balance reaches the minimum, send the money with PayPal, Payoneer or Wise, then record the transaction ID.")}
   actions={<>
    <button className={smallButton} disabled={busy} onClick={()=>void run("/api/console/partners/payouts")}>{ui("Prepare payouts")}</button>
    {drafts.length>0&&<a className={smallButton} href="/api/console/partners/payouts.csv">{ui("Download drafts (CSV)")}</a>}
   </>} flush>
   {data.payouts.length?<AdminTable columns={payoutColumns} rows={data.payouts} rowKey={p=>p.id}/>:<p className="px-5 pb-5 text-sm muted">{ui("No payouts yet.")}</p>}
  </Panel>
 </div>;
}
