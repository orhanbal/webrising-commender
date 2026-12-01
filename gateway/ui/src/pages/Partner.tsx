import {useEffect,useState} from "react";
import {t as translate,useLocale} from "../i18n";
import {ArrowRight,CheckCircle2,Copy,CreditCard,ShieldCheck,Users} from "../components/icons";
import {Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Badge,Input} from "../components/ui";
import {api,type Account} from "../api";
import {dateText} from "../lib";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";

type Program={commissionBps:number;commissionMonths:number;holdDays:number;minPayoutCents:number;cookieDays:number;customerDiscountPercent:number;discountEnabled:boolean};
type Balance={currency:string;pendingCents:number;availableCents:number;processingCents:number;paidCents:number};
type Partner={code:string;status:"pending"|"active"|"suspended"|"rejected";link:string;commissionBps:number;commissionMonths:number;payoutMethod:string|null;payoutEmail:string|null;
 stats:{clicks30:number;signups:number;customers:number;activeCustomers:number};balances:Balance[];
 ledger:Array<{kind:string;workspace:string;currency:string;amountCents:number;occurredAt:string;availableAt:string;state:string;note:string}>;
 payouts:Array<{id:string;currency:string;amountCents:number;method:string;status:string;reference:string;createdAt:string;sentAt:string|null}>};
type View={program:Program;partner:Partner|null};

const fill=(text:string,values:Record<string,string|number>)=>text.replace(/\{(\w+)\}/g,(_,k:string)=>String(values[k]??""));
const money=(cents:number,currency:string)=>`${(cents/100).toFixed(2)} ${currency}`;
const total=(list:Balance[],key:keyof Omit<Balance,"currency">)=>list.filter(b=>b[key]!==0).map(b=>money(b[key],b.currency)).join(" · ")||"0.00 USD";
const methods=[["paypal","PayPal"],["payoneer","Payoneer"],["wise","Wise"]] as const;
const field="mt-2 w-full rounded-xl border border-[var(--stroke)] bg-[var(--surface)] p-3 text-sm";

/** What the program offers, shared by the public page and the application screen. */
function ProgramPoints({program}:{program:Program|null}){
 useLocale();
 if(!program)return null;
 const p=program;
 const points=[
  fill(translate("Getirdiğin her ücretli müşterinin ödemelerinden {months} ay boyunca %{rate} komisyon."),{months:p.commissionMonths,rate:p.commissionBps/100}),
  ...(p.discountEnabled?[fill(translate("Linkinle gelenler ilk aylarında %{discount} indirim alır."),{discount:p.customerDiscountPercent})]:[]),
  fill(translate("Linke tıklayan kişi {days} gün içinde kayıt olursa müşteri senin sayılır."),{days:p.cookieDays}),
  fill(translate("Komisyonlar iade süresi için {days} gün bekletilir; bakiye {min} olunca her ay PayPal, Payoneer veya Wise ile ödenir."),{days:p.holdDays,min:money(p.minPayoutCents,"USD")}),
 ];
 return <ul className="grid gap-3 text-sm">{points.map(point=><li key={point} className="flex gap-3"><CheckCircle2 size={18} className="text-[var(--accent)] shrink-0 mt-0.5"/><span>{point}</span></li>)}</ul>;
}

/** Public program page (/partners). */
export function PartnersInfoPage({nav,account}:{nav:Nav;account:Account|null}){
 useLocale();
 const [program,setProgram]=useState<Program|null>(null);
 useEffect(()=>{api<{program:Program}>("/api/public/partner-program").then(v=>setProgram(v.program)).catch(()=>undefined)},[]);
 return <div className="container-w py-16 max-w-3xl">
  <span className="dash-kicker">{translate("ORTAKLIK PROGRAMI")}</span>
  <h1 className="text-4xl font-bold tracking-tight mt-3">{translate("WECOMMANDER'ı anlat, her ödemeden pay al")}</h1>
  <p className="muted mt-4 text-lg">{translate("Yapay zekâ, DevOps ve sunucu yönetimi hakkında içerik üretiyorsan, kitlene WECOMMANDER'ı önererek tekrarlayan komisyon kazanabilirsin.")}</p>
  <Card className="p-7 mt-10"><ProgramPoints program={program}/>
   <div className="flex flex-wrap gap-3 mt-7"><Button onClick={()=>nav(account?"/partner":"/login?next=%2Fpartner")}>{translate("Başvur")} <ArrowRight size={16}/></Button><Button variant="outline" onClick={()=>nav("/terms")}>{translate("Kullanım şartları")}</Button></div>
  </Card>
  <p className="muted text-sm mt-6">{translate("Kendini davet etmek, marka adına reklam vermek ve spam yasaktır; bu durumda komisyonlar iptal edilir.")}</p>
 </div>;
}

/** The signed-in person's partner account (/partner). */
export function PartnerPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const [view,setView]=useState<View|null>(null);
 const [error,setError]=useState("");
 const [busy,setBusy]=useState(false);
 const [copied,setCopied]=useState(false);
 const [form,setForm]=useState({channel:"youtube",website:"",audience:"",message:"",payoutMethod:"paypal",payoutEmail:account?.email??"",code:"",acceptTerms:false});
 const [payout,setPayout]=useState({payoutMethod:"paypal",payoutEmail:""});
 const [month,setMonth]=useState(()=>new Date().toISOString().slice(0,7));
 const load=()=>api<View>("/api/partner").then(v=>{setView(v);if(v.partner)setPayout({payoutMethod:v.partner.payoutMethod??"paypal",payoutEmail:v.partner.payoutEmail??""})}).catch(e=>setError(e instanceof Error?e.message:String(e)));
 useEffect(()=>{if(account)void load()},[account]);
 // The account e-mail arrives after the first render; use it as the default payout address.
 useEffect(()=>{if(account?.email)setForm(f=>f.payoutEmail?f:{...f,payoutEmail:account.email??""})},[account?.email]);
 const post=async(path:string,body:unknown)=>{
  setBusy(true);setError("");
  try{const next=await api<View>(path,{method:"POST",body:JSON.stringify(body)});setView(next)}
  catch(e){setError(e instanceof Error?e.message:String(e))}
  finally{setBusy(false)}
 };
 const apply=()=>void post("/api/partner/apply",{channel:form.channel,website:form.website.trim(),audience:form.audience.trim(),message:form.message.trim(),
  payoutMethod:form.payoutMethod,payoutEmail:form.payoutEmail.trim(),acceptTerms:form.acceptTerms,...(form.code.trim()?{code:form.code.trim().toLowerCase()}:{})});
 const copy=async(text:string)=>{try{await navigator.clipboard.writeText(text);setCopied(true);setTimeout(()=>setCopied(false),2000)}catch{/* clipboard unavailable */}};
 const p=view?.partner;
 const stateText:Record<string,string>={pending:translate("Bekliyor"),available:translate("Ödenebilir"),processing:translate("Ödeme hazırlanıyor"),paid:translate("Ödendi")};
 const kindText:Record<string,string>={commission:translate("Komisyon"),adjustment:translate("İade düzeltmesi"),manual:translate("Düzeltme")};
 return <DashboardShell nav={nav} path="/partner" account={account} logout={logout} theme={theme} toggle={toggle}>
  <span className="dash-kicker">{translate("ORTAKLIK PROGRAMI")}</span><h1 className="dash-title mt-2">{translate("Ortaklık")}</h1>
  <p className="muted text-sm mt-2">{translate("Linkini paylaş, getirdiğin müşterilerin ödemelerinden komisyon kazan.")}</p>
  {error&&<div role="alert" className="form-error mt-5">{error}</div>}
  {!account&&!checking?null:!view?<p className="muted mt-8 text-sm" role="status">{translate("Yükleniyor…")}</p>:!p?
  <div className="grid lg:grid-cols-[.9fr_1.1fr] gap-5 mt-8">
   <Card><CardHeader><CardTitle>{translate("Program")}</CardTitle><CardDescription>{translate("Başvurun onaylandıktan sonra linkin çalışmaya başlar.")}</CardDescription></CardHeader><CardContent><ProgramPoints program={view.program}/></CardContent></Card>
   <Card><CardHeader><CardTitle>{translate("Başvuru")}</CardTitle><CardDescription>{translate("Kitleni ve WECOMMANDER'ı nasıl tanıtacağını kısaca anlat.")}</CardDescription></CardHeader><CardContent>
    <div className="grid gap-4">
     <label className="text-sm font-semibold">{translate("Kanal")}<select className={field} value={form.channel} onChange={e=>setForm({...form,channel:e.target.value})}>
      <option value="youtube">YouTube</option><option value="blog">{translate("Blog")}</option><option value="newsletter">{translate("Bülten")}</option><option value="social">{translate("Sosyal medya")}</option><option value="community">{translate("Topluluk")}</option><option value="agency">{translate("Ajans / danışmanlık")}</option><option value="other">{translate("Diğer")}</option></select></label>
     <label className="text-sm font-semibold">{translate("Web sitesi veya kanal adresi")}<Input className="mt-2" maxLength={300} value={form.website} onChange={e=>setForm({...form,website:e.target.value})} placeholder="https://"/></label>
     <label className="text-sm font-semibold">{translate("Kitle büyüklüğü")}<Input className="mt-2" maxLength={200} value={form.audience} onChange={e=>setForm({...form,audience:e.target.value})} placeholder={translate("ör. 12 bin abone")}/></label>
     <label className="text-sm font-semibold">{translate("WECOMMANDER'ı nasıl tanıtacaksın?")}<textarea rows={4} maxLength={2000} className={field} value={form.message} onChange={e=>setForm({...form,message:e.target.value})}/></label>
     <label className="text-sm font-semibold">{translate("İstediğin link kodu (isteğe bağlı)")}<Input className="mt-2" maxLength={32} spellCheck={false} value={form.code} onChange={e=>setForm({...form,code:e.target.value})} placeholder={translate("ornek-kod")}/></label>
     <div className="grid sm:grid-cols-[.8fr_1.2fr] gap-3">
      <label className="text-sm font-semibold">{translate("Ödeme yöntemi")}<select className={field} value={form.payoutMethod} onChange={e=>setForm({...form,payoutMethod:e.target.value})}>{methods.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
      <label className="text-sm font-semibold">{translate("Ödeme hesabının e-postası")}<Input className="mt-2" type="email" maxLength={320} value={form.payoutEmail} onChange={e=>setForm({...form,payoutEmail:e.target.value})}/></label>
     </div>
     <label className="flex items-start gap-3 text-sm cursor-pointer"><input type="checkbox" className="mt-1 size-4 accent-[var(--accent)]" checked={form.acceptTerms} onChange={e=>setForm({...form,acceptTerms:e.target.checked})}/><span className="muted">{translate("Program kurallarını kabul ediyorum: kendimi davet etmeyeceğim, marka adına reklam vermeyeceğim ve spam yapmayacağım. Komisyon ödemelerinin vergisel yükümlülükleri bana aittir.")}</span></label>
     <Button onClick={apply} disabled={busy||!form.acceptTerms||form.message.trim().length<10||!form.payoutEmail.includes("@")}>{busy?translate("Gönderiliyor…"):translate("Başvuruyu gönder")}</Button>
    </div>
   </CardContent></Card>
  </div>:p.status!=="active"?
  <Card className="p-7 mt-8"><div className="flex items-center gap-3"><ShieldCheck size={22} className="text-[var(--accent)]"/><h2 className="text-lg font-semibold">{p.status==="pending"?translate("Başvurun inceleniyor"):p.status==="suspended"?translate("Ortaklık hesabın askıya alındı"):translate("Başvurun onaylanmadı")}</h2></div>
   <p className="muted mt-3 text-sm">{p.status==="pending"?translate("Onaylandığında linkin çalışmaya başlar; sonucu e-postayla da bildireceğiz."):translate("Sorun olduğunu düşünüyorsan destek ekibine yaz.")}</p></Card>:
  <>
   <Card className="mt-8"><CardHeader><div className="flex flex-wrap items-center justify-between gap-3"><CardTitle>{translate("Ortaklık linkin")}</CardTitle><Badge>{fill(translate("%{rate} · {months} ay"),{rate:p.commissionBps/100,months:p.commissionMonths})}</Badge></div><CardDescription>{translate("Bu linkle gelen ve kayıt olan herkes sana atanır. Kayıt formundaki ortak kodu alanına kodunu yazanlar da sayılır.")}</CardDescription></CardHeader><CardContent>
    <div className="flex flex-wrap gap-3"><code className="flex-1 min-w-0 break-all rounded-xl border border-[var(--stroke)] bg-[var(--subtle-surface)] p-3 text-sm">{p.link}</code><Button variant="outline" onClick={()=>void copy(p.link)}><Copy size={16}/> {copied?translate("Kopyalandı"):translate("Kopyala")}</Button></div>
    <p className="muted text-xs mt-3">{translate("Kod")}: <strong>{p.code}</strong></p>
   </CardContent></Card>
   <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 mt-5">
    {[[translate("Tıklama (30 gün)"),p.stats.clicks30],[translate("Kayıt"),p.stats.signups],[translate("Ödeme yapan müşteri"),p.stats.customers],[translate("Aktif abonelik"),p.stats.activeCustomers]].map(([label,value])=>
     <Card key={String(label)} className="p-5"><p className="muted text-sm">{label}</p><p className="text-3xl font-bold mt-2 tabular-nums">{value}</p></Card>)}
   </div>
   <div className="grid lg:grid-cols-[1.1fr_.9fr] gap-5 mt-5">
    <Card><CardHeader><CardTitle>{translate("Bakiye")}</CardTitle><CardDescription>{fill(translate("Bekleyen komisyonlar {days} gün sonra ödenebilir olur. Ödenebilir bakiye {min} olunca ödeme yapılır."),{days:view.program.holdDays,min:money(view.program.minPayoutCents,"USD")})}</CardDescription></CardHeader><CardContent>
     <div className="grid gap-3 text-sm">
      <div className="flex justify-between gap-3"><span className="muted">{translate("Bekliyor")}</span><strong className="tabular-nums">{total(p.balances,"pendingCents")}</strong></div>
      <div className="flex justify-between gap-3"><span className="muted">{translate("Ödenebilir")}</span><strong className="tabular-nums">{total(p.balances,"availableCents")}</strong></div>
      <div className="flex justify-between gap-3"><span className="muted">{translate("Ödeme hazırlanıyor")}</span><strong className="tabular-nums">{total(p.balances,"processingCents")}</strong></div>
      <div className="flex justify-between gap-3"><span className="muted">{translate("Toplam ödenen")}</span><strong className="tabular-nums">{total(p.balances,"paidCents")}</strong></div>
     </div>
    </CardContent></Card>
    <Card><CardHeader><CardTitle>{translate("Ödeme bilgileri")}</CardTitle><CardDescription>{translate("Komisyonlar bu hesaba gönderilir.")}</CardDescription></CardHeader><CardContent>
     <div className="grid gap-3">
      <label className="text-sm font-semibold">{translate("Ödeme yöntemi")}<select className={field} value={payout.payoutMethod} onChange={e=>setPayout({...payout,payoutMethod:e.target.value})}>{methods.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
      <label className="text-sm font-semibold">{translate("Ödeme hesabının e-postası")}<Input className="mt-2" type="email" maxLength={320} value={payout.payoutEmail} onChange={e=>setPayout({...payout,payoutEmail:e.target.value})}/></label>
      <Button variant="outline" disabled={busy||!payout.payoutEmail.includes("@")} onClick={()=>void post("/api/partner/payout",{payoutMethod:payout.payoutMethod,payoutEmail:payout.payoutEmail.trim()})}><CreditCard size={16}/> {translate("Kaydet")}</Button>
     </div>
    </CardContent></Card>
   </div>
   <Card className="mt-5"><CardHeader><div className="flex flex-wrap items-end justify-between gap-3"><div><CardTitle>{translate("Hareketler")}</CardTitle><CardDescription>{translate("Müşteri bilgileri gizlidir; her çalışma alanı kısa bir kodla gösterilir.")}</CardDescription></div>
    <div className="flex flex-wrap items-end gap-2"><label className="text-xs font-semibold">{translate("Aylık döküm")}<Input className="mt-1 h-9" type="month" value={month} onChange={e=>setMonth(e.target.value)}/></label><Button asChild variant="outline" size="sm"><a href={"/api/partner/statement?month="+encodeURIComponent(month)}>{translate("CSV indir")}</a></Button></div></div></CardHeader><CardContent>
    {p.ledger.length===0?<p className="muted text-sm flex items-center gap-2"><Users size={16}/> {translate("Henüz komisyon yok. Linkini paylaşmaya başla!")}</p>:
    <div className="overflow-x-auto"><table className="w-full text-sm text-left"><thead><tr className="muted"><th className="py-2 pr-3">{translate("Tarih")}</th><th className="py-2 pr-3">{translate("Tür")}</th><th className="py-2 pr-3">{translate("Çalışma alanı")}</th><th className="py-2 pr-3 text-right">{translate("Tutar")}</th><th className="py-2">{translate("Durum")}</th></tr></thead>
     <tbody>{p.ledger.map((row,i)=><tr key={i} className="border-t border-[var(--stroke)]"><td className="py-2 pr-3 whitespace-nowrap">{dateText(row.occurredAt)}</td><td className="py-2 pr-3">{kindText[row.kind]??row.kind}</td><td className="py-2 pr-3"><code>{row.workspace}</code></td><td className="py-2 pr-3 text-right tabular-nums">{money(row.amountCents,row.currency)}</td><td className="py-2">{stateText[row.state]??row.state}</td></tr>)}</tbody></table></div>}
   </CardContent></Card>
   {p.payouts.length>0&&<Card className="mt-5"><CardHeader><CardTitle>{translate("Ödemeler")}</CardTitle></CardHeader><CardContent><div className="grid gap-2 text-sm">{p.payouts.map(item=><div key={item.id} className="flex flex-wrap justify-between gap-3 border-t border-[var(--stroke)] pt-2"><span>{dateText(item.sentAt??item.createdAt)} · {item.method}</span><strong className="tabular-nums">{money(item.amountCents,item.currency)}</strong><span className="muted">{item.status==="sent"?translate("Gönderildi")+(item.reference?" · "+item.reference:""):translate("Ödeme hazırlanıyor")}</span></div>)}</div></CardContent></Card>}
  </>}
 </DashboardShell>;
}
