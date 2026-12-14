import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import {ArrowLeft,Check,Monitor,RefreshCw,Sparkles,Trash2,X} from "../components/icons";
import {t as translate,useLocale} from "../i18n";
import {api,type Account,type Device} from "../api";
import {Alert,Badge,Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Dialog,DialogContent,DialogDescription,DialogTitle,EmptyState,PageHeader,Skeleton,Spinner} from "../components/ui";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";
import {REM_FINAL,REM_IN_PROGRESS,approveRemediation,approveRemoval,cancelRemediation,getRemediation,listRemediations,listRemovals,rejectRemediation,rejectRemoval,roleAtLeast,type DeviceRemoval,type Remediation,type RemediationDetail} from "../api-operations";
import {FilterRow,StatusPill,actorText,rememberSelf,ago,argsText,checkText,errorMessage,fmt,opStateText,opTone,remOutcome,remStateText,remTone,riskText,riskTone,toolText,when} from "../components/OpsParts";
import {OperationDialog} from "./Operations";

// Öneriler (P6b, docs/REMEDIATION.md): the AI's multi-step fixes. Nothing runs
// until a person approves the exact steps (always, also under full trust or in
// autonomous mode). Onayla is shown only when the server says canApprove (an
// admin in a signed-in app or browser session) and sends back the stepsHash
// of the steps on screen. Reddet and İptal are operator and up. Also here: the
// AI's device-removal proposals (docs/DEVICE_IDENTITY.md), as in the apps.
type Filter="all"|"pending"|"running"|"finished";
const matches=(state:string,f:Filter)=>f==="pending"?state==="PROPOSED":f==="running"?REM_IN_PROGRESS.has(state):f==="finished"?REM_FINAL.has(state):true;
const pending=(item:{state:string;expiresAt:string})=>item.state==="PROPOSED"&&Date.parse(item.expiresAt)>Date.now();

export function ProposalsPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 rememberSelf(account);
 useLocale();
 const params=new URLSearchParams(location.search);
 const [deviceId,setDeviceId]=useState(params.get("device")||"");
 const [filter,setFilter]=useState<Filter>(params.get("filter")==="pending"?"pending":"all");
 const [items,setItems]=useState<Remediation[]|null>(null);
 const [pendingCount,setPendingCount]=useState(0);
 const [canApprove,setCanApprove]=useState(false);
 const [devices,setDevices]=useState<Device[]>([]);
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const [loading,setLoading]=useState(false);
 const [openId,setOpenId]=useState<string|null>(params.get("id"));
 const load=useCallback(async()=>{
  setLoading(true);
  try{const r=await listRemediations(deviceId||null);setItems(r.items);setPendingCount(r.pendingCount);setCanApprove(r.canApprove);setError("")}
  catch(e){setError(errorMessage(e));setItems(old=>old??[])}
  finally{setLoading(false)}
 },[deviceId]);
 useEffect(()=>{if(!account)return;void load();const timer=setInterval(()=>void load(),10000);return()=>clearInterval(timer)},[account,load]);
 useEffect(()=>{if(!account)return;api<{items:Device[]}>("/api/devices").then(r=>setDevices(r.items.filter(d=>!d.revoked_at))).catch(()=>setDevices([]))},[account]);
 useEffect(()=>{const q=new URLSearchParams();if(deviceId)q.set("device",deviceId);if(filter!=="all")q.set("filter",filter);history.replaceState(null,"","/proposals"+(q.size?"?"+q:""))},[deviceId,filter]);
 const deviceOptions=useMemo(()=>{
  const map=new Map<string,string>(devices.map(d=>[d.id,d.name]));
  for(const i of items??[])if(i.deviceId&&!map.has(i.deviceId))map.set(i.deviceId,(i.deviceName||i.deviceId)+(i.targetKind==="ssh"?" · SSH":""));
  return [...map].map(([id,name])=>({id,name})).sort((a,b)=>a.name.localeCompare(b.name));
 },[devices,items]);
 if(!checking&&!account){nav("/login");return null}
 const shown=(items??[]).filter(i=>matches(i.state,filter));
 const running=(items??[]).filter(i=>REM_IN_PROGRESS.has(i.state)).length;
 const canDecide=roleAtLeast(account?.role,"operator");
 return <DashboardShell nav={nav} path="/proposals" account={account} theme={theme} toggle={toggle} logout={logout}>
  <PageHeader kicker={translate("YAPAY ZEKÂ GÜVENLİĞİ")} title={translate("Öneriler")} description={translate("Yapay zekânın önerdiği düzeltmeler: siz onaylamadan hiçbiri çalışmaz. Onay her zaman bir kişiden gelir; cihaz tam güvende ya da otonom modda olsa da gerekir.")} actions={<><Button variant="outline" size="sm" onClick={()=>nav("/approvals")}><ArrowLeft className="size-4"/>{translate("Onaylar")}</Button><Button variant="outline" size="sm" onClick={()=>void load()} disabled={loading}><RefreshCw className={"size-4"+(loading?" animate-spin":"")}/>{translate("Yenile")}</Button></>}/>
  <div className="grid gap-5 mt-8">
   {notice&&<Alert tone="success" action={<Button size="sm" variant="ghost" onClick={()=>setNotice("")} aria-label={translate("Kapat")}><X className="size-4"/></Button>}>{notice}</Alert>}
   {error&&<Alert tone="danger" title={translate("Öneriler şu an okunamadı.")}>{error}</Alert>}
   <Card><CardHeader className="grid gap-4"><div><CardTitle className="flex items-center gap-2"><Sparkles className="size-5 text-[var(--accent)]" aria-hidden="true"/>{translate("Yapay zekâ önerileri")}{pendingCount>0&&<Badge className="ml-1">{fmt(translate("{0} onay bekliyor"),pendingCount)}</Badge>}</CardTitle><CardDescription>{canApprove?translate("Onaylarsanız adımlar sırayla, tam olarak gösterildiği gibi çalışır. Hiçbir adım kendiliğinden yeniden denenmez."):translate("Öneriyi yalnız yönetici onaylayabilir.")+(canDecide?" "+translate("Siz reddedebilir ya da çalışan bir öneriyi iptal edebilirsiniz."):"")}</CardDescription></div>
    <div className="flex flex-wrap items-center gap-3 justify-between">
     <FilterRow label={translate("Durum süzgeci")} value={filter} onChange={setFilter} options={[{key:"all",label:translate("Tümü")},{key:"pending",label:translate("Onay bekleyen"),count:pendingCount},{key:"running",label:translate("Süren"),count:running},{key:"finished",label:translate("Biten")}]}/>
     <label className="flex items-center gap-2 text-sm min-w-0"><span className="muted shrink-0">{translate("Cihaz")}</span><select className="h-9 min-w-0 max-w-[220px] rounded-xl border border-[var(--stroke)] bg-[var(--input)] px-2 text-sm" value={deviceId} onChange={e=>{setItems(null);setDeviceId(e.target.value)}}><option value="">{translate("Tüm cihazlar")}</option>{deviceOptions.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
    </div></CardHeader>
   <CardContent>
    {items===null?<div className="grid gap-3" aria-busy="true"><Spinner/><Skeleton className="h-16"/><Skeleton className="h-16"/></div>
    :shown.length===0?<EmptyState icon={Sparkles} title={filter==="all"&&!deviceId?translate("Henüz yapay zekâ önerisi yok."):translate("Bu filtreye uyan öneri yok.")} description={translate("Yapay zekâ bir sorunu inceleyip düzeltme önerdiğinde burada görünür; onaylamadan hiçbir adım çalışmaz.")}/>
    :<ul className="grid gap-3">{shown.map(item=><li key={item.id} className="approval-item">
     <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2 text-sm"><StatusPill tone={remTone(item.state)}>{remStateText(item.state)}</StatusPill><StatusPill tone={riskTone(item.risk)}>{riskText(item.risk)}</StatusPill><span className="font-semibold">{item.deviceName||translate("Bilinmeyen cihaz")}</span></div>
      <button type="button" className="font-semibold mt-2 break-words text-left hover:underline" onClick={()=>setOpenId(item.id)}>{item.title}</button>
      <p className="text-xs muted mt-1">{fmt(translate("Öneren: {0}"),actorText(item.createdBy))} · {ago(item.createdAt)}{pending(item)?" · "+fmt(translate("Son onay: {0}"),ago(item.expiresAt)):""}{item.decidedBy?" · "+fmt(translate("Karar veren: {0}"),actorText(item.decidedBy)):""}</p>
     </div>
     <div className="flex gap-2 shrink-0"><Button size="sm" variant={pending(item)&&canApprove?"default":"outline"} onClick={()=>setOpenId(item.id)}>{pending(item)?translate("İncele ve karar ver"):translate("Ayrıntı")}</Button></div>
    </li>)}</ul>}
   </CardContent></Card>
   <RemovalsCard account={account} onNotice={setNotice}/>
  </div>
  <ProposalDialog id={openId} onClose={()=>setOpenId(null)} canDecide={canDecide} onDone={msg=>{setNotice(msg);void load()}}/>
 </DashboardShell>;
}

/** One proposal: diagnosis, the exact steps with their risk and result, the checks, and the decision. */
function ProposalDialog({id,onClose,canDecide,onDone}:{id:string|null;onClose:()=>void;canDecide:boolean;onDone:(message:string)=>void}){
 const [item,setItem]=useState<RemediationDetail|null>(null);
 const [canApprove,setCanApprove]=useState(false);
 const [error,setError]=useState("");
 const [confirm,setConfirm]=useState<null|"approve"|"reject"|"cancel">(null);
 const [reason,setReason]=useState("");
 const [busy,setBusy]=useState(false);
 const [operationId,setOperationId]=useState<string|null>(null);
 // While a decision is being confirmed, the steps on screen must not change under the person.
 const [frozen,setFrozen]=useState(false);
 const frozenRef=useRef(false);
 frozenRef.current=frozen;
 useEffect(()=>{
  setItem(null);setError("");setConfirm(null);setReason("");setFrozen(false);if(!id)return;
  let live=true;
  const read=()=>getRemediation(id).then(r=>{if(live){setItem(old=>frozenRef.current&&old?old:r.item);setCanApprove(r.canApprove)}}).catch(e=>{if(live)setError(errorMessage(e))});
  void read();const timer=setInterval(()=>void read(),5000);
  return()=>{live=false;clearInterval(timer)};
 },[id]);
 if(!id)return null;
 const open=item?pending(item):false;
 const mayApprove=!!item&&open&&canApprove&&/^[0-9a-f]{64}$/.test(item.stepsHash);
 const mayReject=!!item&&open&&canDecide;
 const mayCancel=!!item&&canDecide&&(item.state==="APPROVED"||item.state==="RUNNING");
 const start=(kind:"approve"|"reject"|"cancel")=>{setFrozen(true);setError("");setConfirm(kind)};
 const stop=()=>{setFrozen(false);setConfirm(null);setReason("")};
 const decide=async()=>{
  if(!item||!confirm)return;setBusy(true);setError("");
  try{
   if(confirm==="approve"){await approveRemediation(item.id,item.stepsHash);onDone(translate("Öneri onaylandı; adımlar sırayla çalışıyor."))}
   else if(confirm==="reject"){await rejectRemediation(item.id,reason);onDone(translate("Öneri reddedildi; hiçbir şey çalışmadı."))}
   else{await cancelRemediation(item.id);onDone(translate("Öneri iptal edildi; sonraki adımlar çalışmaz."))}
   stop();const r=await getRemediation(item.id);setItem(r.item);setCanApprove(r.canApprove);
  }catch(e){setError(errorMessage(e));stop();getRemediation(item.id).then(r=>setItem(r.item)).catch(()=>undefined)}
  finally{setBusy(false)}
 };
 return <><Dialog open={!!id} onOpenChange={o=>{if(!o&&!busy)onClose()}}><DialogContent className="w-[min(94vw,760px)] max-h-[90vh] overflow-y-auto">
  <DialogTitle className="text-xl font-bold pr-8 break-words">{item?.title||translate("Öneri")}</DialogTitle>
  <DialogDescription className="text-sm muted mt-1">{item?<>{item.deviceName||translate("Bilinmeyen cihaz")} · {fmt(translate("Öneren: {0}"),actorText(item.createdBy))} · {when(item.createdAt)}</>:translate("Yükleniyor…")}</DialogDescription>
  {error&&<Alert tone="danger" className="mt-4">{error}</Alert>}
  {!item&&!error&&<div className="mt-6"><Spinner/></div>}
  {item&&<div className="grid gap-5 mt-4">
   <div className="flex flex-wrap gap-2"><StatusPill tone={remTone(item.state)}>{remStateText(item.state)}</StatusPill><StatusPill tone={riskTone(item.risk)}>{riskText(item.risk)}</StatusPill>{open&&<Badge>{fmt(translate("Son onay: {0}"),ago(item.expiresAt))}</Badge>}</div>
   {remOutcome(item.state)&&<Alert tone={item.state==="SUCCEEDED"?"success":["PARTIAL","VERIFY_FAILED","FAILED"].includes(item.state)?"warning":"info"}>{remOutcome(item.state)}{item.error?<span className="block mt-1 break-words">{translate("Hata")}: {item.error}</span>:null}</Alert>}
   {item.steps.some(s=>s.result&&(s.result.state==="UNKNOWN"||s.result.state==="INTERRUPTED"))&&<Alert tone="warning">{translate("Bir adımın sonucu belirsiz: çalışmış olabilir. Cihazı kontrol edin.")}</Alert>}
   <section><h3 className="text-sm font-semibold">{translate("Teşhis")}</h3><p className="text-sm mt-1 whitespace-pre-wrap break-words">{item.diagnosis}</p></section>
   <section><h3 className="text-sm font-semibold">{fmt(translate("Adımlar ({0})"),item.steps.length)}</h3>
    <ol className="grid gap-2 mt-2">{item.steps.map((s,i)=><li key={i} className="rounded-xl border border-[var(--stroke)] p-3 text-sm">
     <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{i+1}. {toolText(s.tool)}</span><code className="text-xs muted">{s.tool}</code><StatusPill tone={riskTone(s.risk)}>{riskText(s.risk)}</StatusPill>{s.result&&<StatusPill tone={s.result.state==="SKIPPED"?"muted":opTone(s.result.state)}>{opStateText(s.result.state)}</StatusPill>}</div>
     {Object.keys(s.args||{}).length>0&&<code className="approval-op">{argsText(s.args)}</code>}
     {s.why&&<p className="text-xs muted mt-2">{translate("Neden")}: {s.why}</p>}
     {s.result?.error&&<p className="text-xs mt-1 text-[var(--danger)] break-words">{translate("Hata")}: {s.result.error}</p>}
     {s.result?.operationId&&<button type="button" className="text-xs text-[var(--accent)] font-semibold mt-1" onClick={()=>setOperationId(s.result!.operationId)}>{translate("İşlemi göster")}</button>}
    </li>)}</ol></section>
   {item.verify.length>0&&<section><h3 className="text-sm font-semibold">{fmt(translate("Doğrulama ({0})"),item.verify.length)}</h3><p className="text-xs muted mt-1">{fmt(translate("Son adımdan {0} sn sonra yapılır."),item.waitSeconds)}</p>
    <ul className="grid gap-2 mt-2">{item.verify.map((c,i)=><li key={i} className="rounded-xl border border-[var(--stroke)] p-3 text-sm">
     <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{checkText(c.kind)}</span>{c.result&&<StatusPill tone={c.result.ok?"success":"danger"}>{c.result.ok?translate("Geçti"):translate("Geçmedi")}</StatusPill>}</div>
     <p className="text-xs muted mt-1 break-words">{[argsText(c.args),c.expect?fmt(translate("beklenen: {0}"),c.expect):""].filter(Boolean).join(" · ")}</p>
     {c.result&&c.result.observed!=null&&<p className="text-xs mt-1 break-words">{translate("Görülen")}: {typeof c.result.observed==="string"?c.result.observed:JSON.stringify(c.result.observed)}</p>}
    </li>)}</ul></section>}
   {(item.decidedBy||item.decisionReason)&&<p className="text-xs muted">{item.decidedBy?fmt(translate("Karar veren: {0}"),actorText(item.decidedBy))+(item.decidedAt?" · "+when(item.decidedAt):""):""}{item.decisionReason?" · "+translate("Neden")+": "+item.decisionReason:""}</p>}
   {open&&<Alert tone="info">{mayApprove?translate("Onaylarsanız aşağıdaki adımlar sırayla, tam olarak gösterildiği gibi çalışır. Cihaz tam güvende olsa da bu onay gerekir."):canDecide?translate("Öneriyi yalnız yönetici onaylayabilir; siz reddedebilirsiniz."):translate("Öneriyi yalnız yönetici onaylayabilir.")}</Alert>}
  </div>}
  <div className="flex flex-wrap justify-end gap-2 mt-6">
   {mayCancel&&<Button variant="outline" onClick={()=>start("cancel")} disabled={busy}>{translate("İptal et")}</Button>}
   {mayReject&&<Button variant="outline" onClick={()=>start("reject")} disabled={busy}><X className="size-4"/>{translate("Reddet")}</Button>}
   {mayApprove&&<Button onClick={()=>start("approve")} disabled={busy}><Check className="size-4"/>{translate("Onayla")}</Button>}
   <Button variant="ghost" onClick={onClose} disabled={busy}>{translate("Kapat")}</Button>
  </div>
 </DialogContent></Dialog>
 <Dialog open={!!confirm} onOpenChange={o=>{if(!o&&!busy)stop()}}><DialogContent className="w-[min(94vw,620px)] max-h-[90vh] overflow-y-auto">{item&&confirm&&<>
  <DialogTitle className="text-xl font-bold">{confirm==="approve"?translate("Bu öneriyi onayla?"):confirm==="reject"?translate("Bu öneriyi reddet?"):translate("Bu öneriyi iptal et?")}</DialogTitle>
  <DialogDescription className="text-sm muted mt-2">{confirm==="approve"?translate("Onay yalnızca aşağıdaki adımlar için ve bir kez geçerlidir. Adımlar siz bakarken değişirse sunucu onayı reddeder ve hiçbir şey çalışmaz."):confirm==="reject"?translate("Yapay zekâ bu adımları çalıştıramaz."):translate("Sürmekte olan adım biter; sonraki adımlar çalışmaz.")}</DialogDescription>
  {confirm==="approve"&&<div className="mt-4 text-sm"><p className="font-semibold">{fmt(translate("Şu {0} adım sırayla çalışacak:"),item.steps.length)}</p>
   <ol className="mt-2 grid gap-1">{item.steps.map((s,i)=><li key={i} className="break-words">{i+1}. {toolText(s.tool)}{Object.keys(s.args||{}).length?" — "+argsText(s.args):""} <span className="muted">({riskText(s.risk)})</span></li>)}</ol>
   {item.verify.length>0&&<p className="mt-2">{fmt(translate("Ardından {0} doğrulama yapılacak."),item.verify.length)}</p>}
   <p className="mt-2 muted">{translate("Hiçbir adım kendiliğinden yeniden denenmez.")}</p></div>}
  {confirm==="reject"&&<label className="grid gap-1 mt-4"><span className="text-sm font-semibold">{translate("Neden (isteğe bağlı)")}</span><textarea className="min-h-20 rounded-xl border border-[var(--stroke)] bg-[var(--input)] p-3 text-sm" maxLength={500} value={reason} onChange={e=>setReason(e.target.value)}/></label>}
  <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={stop} disabled={busy}>{translate("Vazgeç")}</Button><Button variant={confirm==="approve"?"default":"danger"} onClick={()=>void decide()} disabled={busy}>{busy?<Spinner label={translate("Gönderiliyor…")}/>:confirm==="approve"?translate("Onayla"):confirm==="reject"?translate("Reddet"):translate("İptal et")}</Button></div>
 </>}</DialogContent></Dialog>
 <OperationDialog id={operationId} onClose={()=>setOperationId(null)} canSeeResult={canDecide}/>
 </>;
}

function removalStateText(state:string){
 if(state==="PROPOSED")return translate("Onay bekliyor");
 if(state==="REMOVED")return translate("Kaldırıldı");
 if(state==="REJECTED")return translate("Reddedildi");
 if(state==="EXPIRED")return translate("Süresi doldu");
 return state;
}

/** Cihaz kaldırma önerileri: approve (admin in an app or browser session: canApprove) or reject (operator). */
export function RemovalsCard({account,onNotice,deviceId}:{account:Account|null;onNotice:(m:string)=>void;deviceId?:string}){
 rememberSelf(account);
 const [items,setItems]=useState<DeviceRemoval[]>([]);
 const [canApprove,setCanApprove]=useState(false);
 const [error,setError]=useState("");
 const [confirm,setConfirm]=useState<{item:DeviceRemoval;kind:"approve"|"reject"}|null>(null);
 const [reason,setReason]=useState("");
 const [busy,setBusy]=useState(false);
 const load=useCallback(async()=>{try{const r=await listRemovals();setItems(r.items);setCanApprove(r.canApprove);setError("")}catch(e){setError(errorMessage(e))}},[]);
 useEffect(()=>{if(!account)return;void load();const timer=setInterval(()=>void load(),15000);return()=>clearInterval(timer)},[account,load]);
 const canReject=roleAtLeast(account?.role,"operator");
 const shown=items.filter(i=>!deviceId||i.deviceId===deviceId);
 if(!shown.length&&!error)return null;
 const decide=async()=>{
  if(!confirm)return;setBusy(true);setError("");
  try{
   if(confirm.kind==="approve"){await approveRemoval(confirm.item.id);onNotice(translate("Cihaz kaldırıldı."))}
   else{await rejectRemoval(confirm.item.id,reason);onNotice(translate("Öneri reddedildi; cihaz kaldırılmadı."))}
   setConfirm(null);setReason("");
  }catch(e){setError(errorMessage(e));setConfirm(null)}
  finally{setBusy(false);void load()}
 };
 const name=(i:DeviceRemoval)=>i.deviceName||i.hostname||i.deviceId.slice(0,8);
 return <Card><CardHeader><CardTitle className="flex items-center gap-2"><Trash2 className="size-5 text-[var(--accent)]" aria-hidden="true"/>{translate("Cihaz kaldırma önerileri")}</CardTitle><CardDescription>{translate("Yapay zekâ uzun süredir çevrimdışı ya da yeniden kaydedilmiş eski cihaz kayıtlarının kaldırılmasını önerebilir. Kaldırma, cihazın erişimini iptal eder; geçmişi denetim kaydında kalır.")}</CardDescription></CardHeader><CardContent className="grid gap-3">
  {error&&<Alert tone="danger">{error}</Alert>}
  {!canApprove&&shown.some(i=>pending(i))&&<p className="text-xs muted">{translate("Kaldırmayı yalnız yönetici onaylayabilir.")}</p>}
  <ul className="grid gap-3">{shown.map(item=><li key={item.id} className="approval-item">
   <div className="min-w-0 flex-1">
    <div className="flex flex-wrap items-center gap-2 text-sm"><StatusPill tone={item.state==="PROPOSED"?"warning":item.state==="REMOVED"?"success":"muted"}>{removalStateText(item.state)}</StatusPill><Monitor className="size-4 text-[var(--muted)]" aria-hidden="true"/><span className="font-semibold">{name(item)}</span><span className="muted text-xs">{[item.hostname,item.platform].filter(Boolean).join(" · ")}</span>{item.online&&<StatusPill tone="success">{translate("Çevrimiçi")}</StatusPill>}</div>
    <p className="text-sm mt-2 break-words">{item.reason}</p>
    <p className="text-xs muted mt-1">{item.lastSeenAt?fmt(translate("Son görülme: {0}"),ago(item.lastSeenAt)):translate("Hiç bağlanmadı")} · {fmt(translate("Öneren: {0}"),actorText(item.createdBy))} · {ago(item.createdAt)}{item.decidedBy?" · "+fmt(translate("Karar veren: {0}"),actorText(item.decidedBy)):""}</p>
    {pending(item)&&item.online&&<p className="text-xs mt-1 text-[var(--warning)]">{translate("Bu cihaz şu an bağlı; bağlıyken kaldırılamaz.")}</p>}
   </div>
   {pending(item)&&(canApprove||canReject)&&<div className="flex gap-2 shrink-0">{canApprove&&<Button size="sm" variant="danger" disabled={busy} onClick={()=>setConfirm({item,kind:"approve"})}><Trash2 className="size-4"/>{translate("Onayla ve kaldır")}</Button>}{canReject&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>setConfirm({item,kind:"reject"})}><X className="size-4"/>{translate("Reddet")}</Button>}</div>}
  </li>)}</ul>
  <Dialog open={!!confirm} onOpenChange={o=>{if(!o&&!busy){setConfirm(null);setReason("")}}}><DialogContent>{confirm&&<>
   <DialogTitle className="text-xl font-bold">{confirm.kind==="approve"?fmt(translate("{0} kaldırılsın mı?"),name(confirm.item)):translate("Bu öneriyi reddet?")}</DialogTitle>
   <DialogDescription className="text-sm muted mt-2">{confirm.kind==="approve"?translate("Bu cihaz kaydı kaldırılır: erişimi iptal edilir, geçmişi denetim kaydında kalır. Cihaz bu arada yeniden bağlandıysa kaldırılmaz."):translate("Cihaz kaldırılmaz ve öneri kapanır.")}</DialogDescription>
   {confirm.kind==="reject"&&<label className="grid gap-1 mt-4"><span className="text-sm font-semibold">{translate("Neden (isteğe bağlı)")}</span><textarea className="min-h-20 rounded-xl border border-[var(--stroke)] bg-[var(--input)] p-3 text-sm" maxLength={500} value={reason} onChange={e=>setReason(e.target.value)}/></label>}
   <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={()=>{setConfirm(null);setReason("")}} disabled={busy}>{translate("Vazgeç")}</Button><Button variant="danger" onClick={()=>void decide()} disabled={busy}>{busy?<Spinner label={translate("Gönderiliyor…")}/>:confirm.kind==="approve"?translate("Onayla ve kaldır"):translate("Reddet")}</Button></div>
  </>}</DialogContent></Dialog>
 </CardContent></Card>;
}
