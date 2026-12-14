import {useCallback,useEffect,useMemo,useState} from "react";
import {AlertTriangle,ArrowLeft,ListChecks,RefreshCw,ShieldCheck} from "../components/icons";
import {t as translate,useLocale} from "../i18n";
import {api,type Account,type Device} from "../api";
import {Alert,Badge,Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Dialog,DialogContent,DialogDescription,DialogTitle,EmptyState,PageHeader,Skeleton,Spinner} from "../components/ui";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";
import {OP_ATTENTION,OP_FINAL,OP_IN_PROGRESS,attentionCount,getOperation,listOperations,roleAtLeast,type Operation} from "../api-operations";
import {FilterRow,StatusPill,actorText,rememberSelf,ago,errorMessage,fmt,opStateText,opTone,opWarning,when} from "../components/OpsParts";

// İşlemler (V2 B03, docs/OPERATION_STATE_MACHINE.md): every approval-gated
// high-risk action and its delivery state, newest first, as the apps' İşlemler
// window shows it. Read-only: nothing here re-sends an operation; a retry of
// UNKNOWN or INTERRUPTED needs a new approval. Viewers read the list; the
// stored result is shown to operators and up (the server leaves it out otherwise).
type Filter="all"|"attention"|"running"|"finished";
const matches=(state:string,f:Filter)=>f==="attention"?OP_ATTENTION.has(state):f==="running"?OP_IN_PROGRESS.has(state):f==="finished"?OP_FINAL.has(state):true;

export function OperationsPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 rememberSelf(account);
 useLocale();
 const params=new URLSearchParams(location.search);
 const [deviceId,setDeviceId]=useState(params.get("device")||"");
 const [filter,setFilter]=useState<Filter>(params.get("filter")==="attention"?"attention":"all");
 const [items,setItems]=useState<Operation[]|null>(null);
 const [devices,setDevices]=useState<Device[]>([]);
 const [error,setError]=useState("");
 const [loading,setLoading]=useState(false);
 const [openId,setOpenId]=useState<string|null>(null);
 const load=useCallback(async()=>{
  setLoading(true);
  try{const r=await listOperations(deviceId||null);setItems(r.items);setError("")}
  catch(e){setError(errorMessage(e));setItems(old=>old??[])}
  finally{setLoading(false)}
 },[deviceId]);
 useEffect(()=>{if(!account)return;void load();const timer=setInterval(()=>void load(),10000);return()=>clearInterval(timer)},[account,load]);
 useEffect(()=>{if(!account)return;api<{items:Device[]}>("/api/devices").then(r=>setDevices(r.items.filter(d=>!d.revoked_at))).catch(()=>setDevices([]))},[account]);
 useEffect(()=>{const q=new URLSearchParams();if(deviceId)q.set("device",deviceId);if(filter!=="all")q.set("filter",filter);history.replaceState(null,"","/operations"+(q.size?"?"+q:""))},[deviceId,filter]);
 const deviceOptions=useMemoDevices(devices,items);
 if(!checking&&!account){nav("/login");return null}
 const shown=(items??[]).filter(i=>matches(i.state,filter));
 const attention=items?attentionCount(items):0;
 const counts={attention:(items??[]).filter(i=>OP_ATTENTION.has(i.state)).length,running:(items??[]).filter(i=>OP_IN_PROGRESS.has(i.state)).length};
 return <DashboardShell nav={nav} path="/operations" account={account} theme={theme} toggle={toggle} logout={logout}>
  <PageHeader kicker={translate("YAPAY ZEKÂ GÜVENLİĞİ")} title={translate("İşlemler")} description={translate("Onaylanan yüksek riskli işlemler ve çalışıp çalışmadıkları. Belirsiz ya da yarıda kalan bir işlemi yeniden denemek yeni onay ister; buradan hiçbir şey yeniden gönderilmez.")} actions={<><Button variant="outline" size="sm" onClick={()=>nav("/approvals")}><ArrowLeft className="size-4"/>{translate("Onaylar")}</Button><Button variant="outline" size="sm" onClick={()=>void load()} disabled={loading}><RefreshCw className={"size-4"+(loading?" animate-spin":"")}/>{translate("Yenile")}</Button></>}/>
  <div className="grid gap-5 mt-8">
   {error&&<Alert tone="danger" title={translate("İşlemler okunamadı")}>{error}</Alert>}
   {attention>0&&<Alert tone="warning" title={fmt(translate("{0} işlem dikkat gerektiriyor"),attention)}>{translate("Belirsiz ya da yarıda kalan işlemler çalışmış olabilir. Cihazı kontrol edin; yeniden denemek yeni onay ister.")}</Alert>}
   <Card><CardHeader className="grid gap-4"><div><CardTitle className="flex items-center gap-2"><ListChecks className="size-5 text-[var(--accent)]" aria-hidden="true"/>{translate("Onaylı işlemler")}</CardTitle><CardDescription>{translate("En yeni 200 işlem; liste 10 saniyede bir yenilenir.")}</CardDescription></div>
    <div className="flex flex-wrap items-center gap-3 justify-between">
     <FilterRow label={translate("Durum süzgeci")} value={filter} onChange={setFilter} options={[{key:"all",label:translate("Tümü")},{key:"attention",label:translate("Dikkat gerektiren"),count:counts.attention},{key:"running",label:translate("Süren"),count:counts.running},{key:"finished",label:translate("Biten")}]}/>
     <label className="flex items-center gap-2 text-sm min-w-0"><span className="muted shrink-0">{translate("Cihaz")}</span><select className="h-9 min-w-0 max-w-[220px] rounded-xl border border-[var(--stroke)] bg-[var(--input)] px-2 text-sm" value={deviceId} onChange={e=>{setItems(null);setDeviceId(e.target.value)}}><option value="">{translate("Tüm cihazlar")}</option>{deviceOptions.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
    </div></CardHeader>
   <CardContent>
    {items===null?<div className="grid gap-3" aria-busy="true"><Spinner/><Skeleton className="h-16"/><Skeleton className="h-16"/></div>
    :shown.length===0?<EmptyState icon={ShieldCheck} title={filter==="all"&&!deviceId?translate("Henüz onaylı işlem yok."):translate("Bu filtreye uyan işlem yok.")} description={translate("Yapay zekâ veya bir uygulama onaylı yüksek riskli bir işlem çalıştırdığında burada görünür.")}/>
    :<ul className="grid gap-3">{shown.map(item=><li key={item.id} className="approval-item">
     <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2 text-sm"><StatusPill tone={opTone(item.state)}>{opStateText(item.state)}</StatusPill><Badge>{item.actionKind}</Badge><span className="font-semibold">{item.deviceName||translate("Bilinmeyen cihaz")}</span>{item.targetKind==="ssh"&&<span className="muted text-xs">SSH</span>}</div>
      {item.summary&&<code className="approval-op">{item.summary}</code>}
      {opWarning(item.state)&&<p className={"text-xs mt-2 flex gap-1.5 items-start "+(OP_ATTENTION.has(item.state)?"text-[var(--warning)]":"muted")}>{OP_ATTENTION.has(item.state)&&<AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true"/>}{opWarning(item.state)}</p>}
      {item.error&&<p className="text-xs mt-2 text-[var(--danger)] break-words">{translate("Hata")}: {item.error}</p>}
      <p className="text-xs muted mt-2">{fmt(translate("İsteyen: {0}"),actorText(item.requestedBy))} · {ago(item.createdAt)}{item.finishedAt?" · "+translate("Bitti")+" "+ago(item.finishedAt):""}</p>
     </div>
     <div className="flex gap-2 shrink-0"><Button size="sm" variant="outline" onClick={()=>setOpenId(item.id)}>{translate("Ayrıntı")}</Button></div>
    </li>)}</ul>}
   </CardContent></Card>
  </div>
  <OperationDialog id={openId} onClose={()=>setOpenId(null)} canSeeResult={roleAtLeast(account?.role,"operator")}/>
 </DashboardShell>;
}

/** The device filter: the workspace's devices and any other target seen in the list (SSH servers). */
function useMemoDevices(devices:Device[],items:Operation[]|null){
 return useMemo(()=>{
  const map=new Map<string,string>(devices.map(d=>[d.id,d.name]));
  for(const i of items??[])if(i.deviceId&&!map.has(i.deviceId))map.set(i.deviceId,(i.deviceName||i.deviceId)+(i.targetKind==="ssh"?" · SSH":""));
  return [...map].map(([id,name])=>({id,name})).sort((a,b)=>a.name.localeCompare(b.name));
 },[devices,items]);
}

/** One operation with its result (operators and up) and the server's explanation of the state. */
export function OperationDialog({id,onClose,canSeeResult}:{id:string|null;onClose:()=>void;canSeeResult:boolean}){
 const [item,setItem]=useState<Operation|null>(null);
 const [error,setError]=useState("");
 useEffect(()=>{
  setItem(null);setError("");if(!id)return;
  let live=true;
  const read=()=>getOperation(id).then(r=>{if(live)setItem(r.item)}).catch(e=>{if(live)setError(errorMessage(e))});
  void read();const timer=setInterval(()=>void read(),5000);
  return()=>{live=false;clearInterval(timer)};
 },[id]);
 const result=item&&"result" in item&&item.result!=null?(typeof item.result==="string"?item.result:JSON.stringify(item.result,null,2)):null;
 const rows:[string,string][]=item?[
  [translate("Durum"),opStateText(item.state)],
  [translate("Cihaz veya sunucu"),[item.deviceName,item.deviceId].filter(Boolean).join(" · ")||"—"],
  [translate("İşlem"),item.actionKind],
  ...(item.summary?[[translate("Özet"),item.summary] as [string,string]]:[]),
  ...(item.requestedBy?[[translate("İsteyen"),actorText(item.requestedBy)] as [string,string]]:[]),
  [translate("Oluşturuldu"),when(item.createdAt)],
  [translate("Güncellendi"),when(item.updatedAt)],
  ...(item.finishedAt?[[translate("Bitti"),when(item.finishedAt)] as [string,string]]:[]),
  ...(item.error?[[translate("Hata"),item.error] as [string,string]]:[]),
  ...(item.message?[[translate("Açıklama"),item.message] as [string,string]]:[]),
  [translate("İşlem kimliği"),item.id],
 ]:[];
 return <Dialog open={!!id} onOpenChange={open=>{if(!open)onClose()}}><DialogContent className="w-[min(94vw,680px)] max-h-[90vh] overflow-y-auto">
  <DialogTitle className="text-xl font-bold">{translate("İşlem ayrıntısı")}</DialogTitle>
  <DialogDescription className="text-sm muted mt-1">{translate("Bu ekran yalnızca gösterir; hiçbir işlemi yeniden göndermez.")}</DialogDescription>
  {error&&<Alert tone="danger" className="mt-4">{error}</Alert>}
  {!item&&!error&&<div className="mt-6"><Spinner/></div>}
  {item&&<>
   <div className="mt-4"><StatusPill tone={opTone(item.state)}>{opStateText(item.state)}</StatusPill></div>
   {opWarning(item.state)&&<Alert tone={OP_ATTENTION.has(item.state)?"warning":"info"} className="mt-3">{opWarning(item.state)}</Alert>}
   <dl className="mt-4 grid gap-2 text-sm">{rows.map(([k,v])=><div key={k} className="grid grid-cols-[minmax(0,140px)_minmax(0,1fr)] gap-3"><dt className="muted">{k}</dt><dd className="break-words min-w-0">{v}</dd></div>)}</dl>
   <h3 className="text-sm font-semibold mt-5">{translate("Sonuç")}</h3>
   {result?<pre className="approval-json max-h-[320px]">{result.length>65536?result.slice(0,65536)+"\n…":result}</pre>:<p className="text-sm muted mt-1">{canSeeResult?translate("Kayıtlı sonuç yok."):translate("Kayıtlı sonuç yok ya da rolün sonucu göremiyor.")}</p>}
  </>}
  <div className="flex justify-end mt-6"><Button variant="outline" onClick={onClose}>{translate("Kapat")}</Button></div>
 </DialogContent></Dialog>;
}
