import {useCallback,useEffect,useState} from "react";
import {Box3D,Monitor,RefreshCw} from "../components/icons";
import {t as translate,useLocale} from "../i18n";
import {api,type Account,type Device} from "../api";
import {Alert,Button,Card,CardContent,EmptyState,PageHeader,Skeleton} from "../components/ui";
import {StatusPill,errorMessage,fmt} from "../components/OpsParts";
import {DashboardShell} from "./Dashboard";
import {getSandboxes,imageText,sandboxState,type SandboxList} from "./DeviceSandboxes";
import type {Nav,Theme} from "../App";

// Test ortamları in the left menu: every device of the workspace with its
// sandboxes. Linux devices (or any whose agent reports the sandbox service)
// are read and get a Yönet button that opens the device page's Test
// ortamları tab, where sandboxes are created, started and deleted.

type PanelDevice=Device&{capabilities?:string[]|null};
export type PageState="ready"|"offline"|"unsupported";
export function pageState(d:PanelDevice):PageState{
 const able=(Array.isArray(d.capabilities)&&d.capabilities.includes("sandbox"))||/linux/i.test(d.platform||"");
 return !able?"unsupported":d.online?"ready":"offline";
}
const order:Record<PageState,number>={ready:0,offline:1,unsupported:2};
type Read={list?:SandboxList;error?:string};

export function SandboxesPage({nav,account,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const [devices,setDevices]=useState<PanelDevice[]|null>(null);
 const [reads,setReads]=useState<Record<string,Read>>({});
 const [error,setError]=useState("");
 const [loading,setLoading]=useState(false);
 const load=useCallback(async()=>{
  setLoading(true);setError("");
  try{
   const r=await api<{items:PanelDevice[]}>("/api/devices");
   const list=r.items.filter(d=>!d.revoked_at).sort((a,b)=>order[pageState(a)]-order[pageState(b)]||a.name.localeCompare(b.name));
   setDevices(list);
   const entries=await Promise.all(list.filter(d=>pageState(d)==="ready").map(async d=>{
    try{return [d.id,{list:await getSandboxes(d.id)}] as const}catch(e){return [d.id,{error:errorMessage(e)}] as const}
   }));
   setReads(Object.fromEntries(entries));
  }catch(e){setError(errorMessage(e))}finally{setLoading(false)}
 },[]);
 useEffect(()=>{void load()},[load]);
 const quota=Object.values(reads).find(r=>r.list?.limits)?.list?.limits;
 const open=(id:string)=>nav("/devices?device="+encodeURIComponent(id)+"&tab=sandboxes");
 return <DashboardShell nav={nav} path="/sandboxes" account={account} theme={theme} toggle={toggle} logout={logout}>
  <PageHeader kicker={translate("CİHAZLAR")} title={translate("Test ortamları")} description={translate("Yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlar. Her cihazın test ortamları burada; birini yönetmek için cihazın Yönet düğmesine basın.")}
   actions={<Button variant="outline" size="sm" onClick={()=>void load()} disabled={loading}><RefreshCw className={"size-4"+(loading?" animate-spin":"")}/>{translate("Yenile")}</Button>}/>
  <div className="grid gap-4 mt-8">
   {error&&<Alert tone="danger" title={translate("Okunamadı.")}>{error}</Alert>}
   {quota&&<div className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--stroke)] bg-[var(--surface)] px-4 py-3">
    <span className="text-sm muted"><strong className="text-[var(--text)]">{fmt(translate("{0} / {1} test ortamı kullanılıyor"),quota.used,quota.count)}</strong> · {fmt(translate("ortam başına en çok {0} GB"),quota.diskGb)}</span>
    <div className="h-1.5 min-w-[140px] flex-1 overflow-hidden rounded-full bg-[var(--subtle-surface)]"><i className="block h-full rounded-full bg-[var(--accent)]" style={{width:Math.min(100,quota.count?quota.used/quota.count*100:100)+"%"}}/></div>
   </div>}
   {devices===null&&!error&&<div className="grid gap-3" aria-busy="true"><Skeleton className="h-20"/><Skeleton className="h-20"/></div>}
   {devices&&!devices.length&&<EmptyState icon={Box3D} title={translate("Henüz bağlı cihaz yok. Bir bilgisayara WECOMMANDER ajanını kurunca burada görünür.")}/>}
   {devices?.map(d=>{
    const state=pageState(d);
    const read=reads[d.id];
    const items=read?.list?.sandboxes??[];
    const note=state==="unsupported"?translate("Test ortamları şimdilik yalnızca Linux cihazlarda. Windows ve macOS desteği sonra gelecek.")
     :state==="offline"?translate("Cihaz çevrimdışı.")
     :read?.error?read.error
     :read?.list&&!read.list.enabled?translate("Bu cihazda test ortamları henüz açık değil; Yönet'e basınca kurulum komutu görünür.")
     :read?.list?(items.length===0?translate("Bu cihazda henüz test ortamı yok."):items.length===1?translate("1 test ortamı"):fmt(translate("{0} test ortamı"),items.length))
     :null;
    return <Card key={d.id}><CardContent className="grid gap-3 pt-5">
     <div className="flex flex-wrap items-center gap-3">
      <div className="size-10 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)]"><Monitor size={20}/></div>
      <div className="min-w-0 flex-1"><strong className="block break-words">{d.name}</strong><span className="text-xs muted">{d.platform||"—"}</span></div>
      {state==="ready"&&<Button size="sm" onClick={()=>open(d.id)}><Box3D className="size-4"/>{translate("Yönet")}</Button>}
     </div>
     {note===null&&state==="ready"?<Skeleton className="h-5 w-48"/>:note&&<p className="text-sm muted">{note}</p>}
     {items.length>0&&<ul className="grid gap-2">{items.map(s=>{const st=sandboxState(s.state);return <li key={s.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--subtle-surface)] px-3 py-2 text-sm">
      <strong className="min-w-0 flex-1 break-words">{s.name}</strong><span className="text-xs muted">{imageText(s.image)}</span><StatusPill tone={st.tone}>{st.text}</StatusPill></li>})}</ul>}
    </CardContent></Card>;
   })}
  </div>
 </DashboardShell>;
}
