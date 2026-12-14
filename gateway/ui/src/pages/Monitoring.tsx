import {useCallback,useEffect,useMemo,useState} from "react";
import {Activity,ArrowLeft,BarChart3,Bot,Clock3,HardDrive,Monitor,RefreshCw,Server} from "../components/icons";
import {t as translate,useLocale,intlLocale} from "../i18n";
import {type Account} from "../api";
import {Alert,Badge,Button,Card,CardContent,CardDescription,CardHeader,CardTitle,EmptyState,PageHeader,Skeleton,Spinner} from "../components/ui";
import {LineChart,Meter} from "../components/LineChart";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";
import {METRIC_RANGES,bytesText,dateTime,fill,getFleet,getMetrics,rangeText,seriesMeta,sinceText,stateOf,uptimeText,type FleetGpu,type FleetItem,type MetricHistory,type MetricRange} from "../api-monitoring";

// İzleme: live health of every device and shared SSH server
// (GET /api/fleet/health, polled while open) and each one's metric history
// (GET /api/devices/:id/metrics, /api/ssh-targets/:id/metrics). Read-only for every role.

const readSelected=()=>{try{return new URLSearchParams(location.search).get("device")}catch{return null}};
const tone=(v:number|null|undefined,warn=80,danger=90)=>v==null?undefined:v>=danger?"danger" as const:v>=warn?"warning" as const:undefined;

export function StateBadge({item}:{item:FleetItem}){
 const state=stateOf(item);
 if(state==="booted")return <Badge className="text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_45%,transparent)] bg-[var(--warning-soft)]">● {translate("Açık, oturum açılmadı")}</Badge>;
 if(state==="online"&&item.status==="unresponsive")return <Badge className="text-[var(--warning)]">● {translate("Yanıt vermedi")}</Badge>;
 if(state==="online")return <Badge className="text-[var(--success)]">● {translate("Çevrimiçi")}</Badge>;
 return <Badge className="muted">● {translate("Çevrimdışı")}</Badge>;
}

function GpuRow({gpu}:{gpu:FleetGpu}){
 const vram=gpu.memoryUsedMb!=null&&gpu.memoryTotalMb?gpu.memoryUsedMb/gpu.memoryTotalMb*100:null;
 return <div className="grid gap-2 rounded-xl border border-[var(--stroke)] p-3">
  <div className="flex items-center justify-between gap-2 text-xs"><span className="font-semibold truncate" title={gpu.name}>{gpu.name||"GPU "+gpu.index}</span>{gpu.temperatureC!=null&&<span className={"tabular-nums font-semibold "+(gpu.temperatureC>=85?"text-[var(--danger)]":"")}>{Math.round(gpu.temperatureC)} °C</span>}</div>
  <div className="grid grid-cols-2 gap-3">
   <Meter label={translate("GPU kullanımı")} value={gpu.utilization} tone={tone(gpu.utilization,90,98)}/>
   <Meter label="VRAM" value={vram} tone={tone(vram)} detail={gpu.memoryUsedMb!=null&&gpu.memoryTotalMb?bytesText(gpu.memoryUsedMb*1048576)+" / "+bytesText(gpu.memoryTotalMb*1048576):undefined}/>
  </div>
  {gpu.powerW!=null&&<span className="text-[11px] muted">{fill(translate("Güç: {w} W"),{w:Math.round(gpu.powerW)})}</span>}
 </div>;
}

/** The live numbers of one device: agent health, the helper's presence report, or nothing. */
function LiveHealth({item}:{item:FleetItem}){
 const state=stateOf(item);
 const h=item.health;
 if(state==="booted"){
  const m=item.presence?.metrics;
  const mem=m?.memUsedBytes!=null&&m.memTotalBytes?m.memUsedBytes/m.memTotalBytes*100:null;
  return <div className="grid gap-3">
   <p className="text-xs muted">{translate("Bilgisayar açık ama kimse oturum açmadı; ajan oturum açılınca başlar. Komut, dosya ve servis işlemleri o zamana kadar yapılamaz.")}</p>
   <Meter label={translate("İşlemci")} value={m?.cpuPercent??null} tone={tone(m?.cpuPercent)}/>
   <Meter label={translate("Bellek")} value={mem} tone={tone(mem)} detail={m?.memTotalBytes?bytesText(m.memUsedBytes)+" / "+bytesText(m.memTotalBytes):undefined}/>
   {(m?.disks??[]).slice(0,4).map(d=>{const p=d.totalBytes?d.usedBytes/d.totalBytes*100:null;return <Meter key={d.mount} label={fill(translate("Disk {mount}"),{mount:d.mount})} value={p} tone={tone(p,85,90)} detail={fill(translate("{free} boş"),{free:bytesText(d.totalBytes-d.usedBytes)})+" · "+bytesText(d.totalBytes)}/>})}
   {item.presence?.bootedAt&&<span className="text-xs muted">{fill(translate("Açılış: {time}"),{time:dateTime(item.presence.bootedAt)})}</span>}
  </div>;
 }
 if(state==="offline")return <p className="text-sm muted">{item.lastSeenAt?fill(translate("Son görülme: {time}"),{time:sinceText(item.lastSeenAt)}):translate("Henüz görülmedi")}</p>;
 if(!h)return <p className="text-sm muted">{item.status==="unresponsive"?translate("Cihaz bağlı ama sağlık bilgisi alınamadı."):translate("Sağlık bilgisi yok.")}</p>;
 const diskDetail=[h.diskMount,h.diskAvailableBytes!=null?fill(translate("{free} boş"),{free:bytesText(h.diskAvailableBytes)}):null].filter(Boolean).join(" · ");
 return <div className="grid gap-3">
  <Meter label={translate("İşlemci")} value={h.cpuPercent} tone={tone(h.cpuPercent)} detail={h.cpuCount?fill(translate("{n} çekirdek"),{n:h.cpuCount})+(h.load1!=null?" · "+fill(translate("yük {v}"),{v:new Intl.NumberFormat(intlLocale(),{maximumFractionDigits:2}).format(h.load1)}):""):undefined}/>
  <Meter label={translate("Bellek")} value={h.memoryPercent} tone={tone(h.memoryPercent)} detail={h.memoryTotalBytes?bytesText(h.memoryTotalBytes):undefined}/>
  <Meter label={translate("Disk")} value={h.diskPercent} tone={tone(h.diskPercent,85,90)} detail={diskDetail||undefined}/>
  {h.temperatures?.cpuC!=null&&<div className="flex justify-between text-xs"><span className="muted">{translate("İşlemci sıcaklığı")}</span><span className={"font-semibold tabular-nums "+(h.temperatures.cpuC>=90?"text-[var(--danger)]":"")}>{Math.round(h.temperatures.cpuC)} °C</span></div>}
  {h.gpus?.length>0&&<div className="grid gap-2">{h.gpus.map(g=><GpuRow key={g.index} gpu={g}/>)}</div>}
  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs muted">
   {h.uptimeSeconds!=null&&<span className="inline-flex items-center gap-1"><Clock3 size={13} aria-hidden="true"/>{fill(translate("Açık kalma: {time}"),{time:uptimeText(h.uptimeSeconds)})}</span>}
   {h.processCount!=null&&<span>{fill(translate("{n} süreç"),{n:h.processCount})}</span>}
   {item.rttMs!=null&&<span>{item.rttMs} ms</span>}
  </div>
 </div>;
}

function DeviceCard({item,onHistory}:{item:FleetItem;onHistory:()=>void}){
 const Icon=item.kind==="ssh"?Server:Monitor;
 return <Card className="flex flex-col min-w-0">
  <CardHeader className="pb-3"><div className="flex items-start gap-3 min-w-0">
   <span className="size-10 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)]"><Icon size={19} aria-hidden="true"/></span>
   <div className="min-w-0 flex-1"><CardTitle className="text-base truncate" title={item.name}>{item.name}</CardTitle><CardDescription className="text-xs truncate">{[item.kind==="ssh"?"SSH"+(item.via?" · "+item.via:""):null,item.health?.osVersion||item.platform].filter(Boolean).join(" · ")||translate("Bilinmeyen işletim sistemi")}</CardDescription></div>
  </div><div className="mt-3"><StateBadge item={item}/></div></CardHeader>
  <CardContent className="flex-1 flex flex-col gap-4"><div className="flex-1"><LiveHealth item={item}/></div>
   <Button size="sm" variant="outline" className="self-start" onClick={onHistory}><BarChart3 className="size-4" aria-hidden="true"/>{translate("Geçmiş")}</Button>
  </CardContent>
 </Card>;
}

function History({item,onBack}:{item:FleetItem;onBack:()=>void}){
 useLocale();
 const [range,setRange]=useState<MetricRange>(()=>{try{const r=localStorage.getItem("wc-metric-range");return (METRIC_RANGES as readonly string[]).includes(r||"")?r as MetricRange:"24h"}catch{return "24h"}});
 const [data,setData]=useState<MetricHistory|null>(null);
 const [error,setError]=useState("");
 const [loading,setLoading]=useState(true);
 useEffect(()=>{let active=true;setLoading(true);setError("");
  getMetrics(item.kind,item.id,range).then(d=>{if(active){setData(d);setLoading(false)}}).catch(e=>{if(active){setError((e as Error).message);setLoading(false)}});
  return()=>{active=false}},[item.kind,item.id,range]);
 const choose=(r:MetricRange)=>{setRange(r);try{localStorage.setItem("wc-metric-range",r)}catch{/* storage unavailable */}};
 const from=data?Date.parse(data.from):0,to=data?Date.parse(data.to):0;
 const gap=(data?.stepSeconds??60)*1500;
 return <div className="grid grid-cols-1 gap-5">
  <div><Button size="sm" variant="ghost" onClick={onBack}><ArrowLeft className="size-4" aria-hidden="true"/>{translate("Tüm cihazlar")}</Button></div>
  <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)] items-start">
   <DeviceCardInner item={item}/>
   <Card className="min-w-0"><CardHeader><div className="flex flex-wrap items-center justify-between gap-3"><div><CardTitle>{translate("Ölçüm geçmişi")}</CardTitle><CardDescription>{data?fill(translate("Her nokta {step} ortalaması; disk ve takas için en yüksek değer."),{step:stepText(data.stepSeconds)}):translate("Saatlik ve günlük özetlerden.")}</CardDescription></div>
    <div role="group" aria-label={translate("Zaman aralığı")} className="flex flex-wrap gap-1 rounded-xl border border-[var(--stroke)] p-1">{METRIC_RANGES.map(r=><button key={r} type="button" aria-pressed={range===r} onClick={()=>choose(r)} className={"h-8 rounded-lg px-2.5 text-xs font-semibold "+(range===r?"bg-[var(--accent)] text-[var(--accent-ink)]":"hover:bg-[var(--hover)]")}>{translate(rangeText[r])}</button>)}</div>
   </div></CardHeader><CardContent>
    {error?<Alert tone="danger" title={translate("Geçmiş yüklenemedi")}>{error}</Alert>
    :loading&&!data?<div className="grid gap-4" aria-busy="true"><Spinner/><Skeleton className="h-36"/><Skeleton className="h-36"/></div>
    :!data||!data.points.length?<EmptyState icon={BarChart3} title={translate("Bu aralıkta ölçüm yok")} description={translate("Sunucu her dakika bir ölçüm alır; cihaz çevrimiçi olduğunda grafikler dolar.")}/>
    :<div className={"grid grid-cols-1 gap-6 md:grid-cols-2 "+(loading?"opacity-60":"")} aria-busy={loading}>
     {data.series.map(s=><LineChart key={s} label={translate(seriesMeta[s].label)} unit={seriesMeta[s].unit} max={seriesMeta[s].max} from={from} to={to} gapMs={gap} points={data.points.map(p=>({t:Date.parse(p.t),v:p[s]}))}/>)}
    </div>}
    {data&&data.points.length>0&&<details className="mt-6 text-sm"><summary className="cursor-pointer font-semibold">{translate("Tablo olarak göster")}</summary>
     <div className="mt-3 max-h-80 overflow-auto rounded-xl border border-[var(--stroke)]"><table className="w-full text-xs tabular-nums"><thead className="sticky top-0 bg-[var(--surface)]"><tr><th className="text-left p-2">{translate("Zaman")}</th>{data.series.map(s=><th key={s} className="text-right p-2 whitespace-nowrap">{translate(seriesMeta[s].label)}</th>)}</tr></thead>
      <tbody>{[...data.points].reverse().map(p=><tr key={p.t} className="border-t border-[var(--stroke)]"><td className="p-2 whitespace-nowrap">{dateTime(p.t)}</td>{data.series.map(s=><td key={s} className="p-2 text-right">{p[s]==null?"—":p[s]}</td>)}</tr>)}</tbody></table></div>
    </details>}
   </CardContent></Card>
  </div>
 </div>;
}
function stepText(seconds:number){return seconds>=86400?translate("günlük"):seconds>=3600?fill(translate("{n} saatlik"),{n:seconds/3600}):fill(translate("{n} dakikalık"),{n:seconds/60})}
function DeviceCardInner({item}:{item:FleetItem}){
 const Icon=item.kind==="ssh"?Server:Monitor;
 return <Card className="min-w-0"><CardHeader className="pb-3"><div className="flex items-start gap-3 min-w-0"><span className="size-10 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)]"><Icon size={19} aria-hidden="true"/></span><div className="min-w-0"><CardTitle className="text-base truncate">{item.name}</CardTitle><CardDescription className="text-xs truncate">{item.health?.osVersion||item.platform||""}</CardDescription></div></div><div className="mt-3"><StateBadge item={item}/></div></CardHeader><CardContent><LiveHealth item={item}/></CardContent></Card>;
}

export function MonitoringPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const [items,setItems]=useState<FleetItem[]|null>(null);
 const [observed,setObserved]=useState<string|null>(null);
 const [error,setError]=useState("");
 const [selected,setSelected]=useState<string|null>(readSelected);
 const load=useCallback(async()=>{try{const r=await getFleet();setItems(r.items);setObserved(r.observedAt);setError("")}catch(e){setError((e as Error).message);setItems(old=>old??[])}},[]);
 useEffect(()=>{if(!account)return;void load();const timer=setInterval(()=>{if(document.visibilityState==="visible")void load()},10000);return()=>clearInterval(timer)},[account,load]);
 useEffect(()=>{const fn=()=>setSelected(readSelected());window.addEventListener("popstate",fn);return()=>window.removeEventListener("popstate",fn)},[]);
 const open=(id:string|null)=>{history.pushState(null,"","/monitoring"+(id?"?device="+encodeURIComponent(id):""));setSelected(id);window.scrollTo({top:0,behavior:"instant"})};
 const counts=useMemo(()=>{const c={online:0,booted:0,offline:0};for(const i of items??[])c[stateOf(i)]++;return c},[items]);
 if(!checking&&!account){nav("/login");return null}
 const current=selected?items?.find(i=>i.id===selected):undefined;
 return <DashboardShell nav={nav} path="/monitoring" account={account} theme={theme} toggle={toggle} logout={logout}>
  <PageHeader kicker={translate("İZLEME")} title={translate("İzleme")} description={translate("Cihazlarının ve paylaşılan SSH sunucularının canlı işlemci, bellek, disk, GPU ve sıcaklık bilgileri; açık kaldıkça birkaç saniyede bir yenilenir.")}
   actions={<Button variant="outline" size="sm" onClick={()=>void load()}><RefreshCw className="size-4" aria-hidden="true"/>{translate("Yenile")}</Button>}/>
  <div className="grid grid-cols-1 gap-5 mt-8">
   {error&&<Alert tone="danger" title={translate("İzleme verisi alınamadı")}>{error}</Alert>}
   {selected&&current?<History key={current.id} item={current} onBack={()=>open(null)}/>
   :selected&&items&&!current?<Alert tone="warning" title={translate("Cihaz bulunamadı")} action={<Button size="sm" variant="outline" onClick={()=>open(null)}>{translate("Tüm cihazlar")}</Button>}>{translate("Kaldırılmış olabilir.")}</Alert>
   :<>
    <div className="grid grid-cols-3 gap-3">{([["online","Çevrimiçi","text-[var(--success)]",Activity],["booted","Açık, oturum açılmadı","text-[var(--warning)]",Bot],["offline","Çevrimdışı","muted",HardDrive]] as const).map(([k,label,cls,Icon])=><Card key={k} className="p-4 min-w-0"><div className={"flex items-center gap-2 text-xs "+cls}><Icon size={15} aria-hidden="true"/><span className="truncate">{translate(label)}</span></div><strong className="block text-2xl mt-1 tabular-nums">{items?counts[k]:"…"}</strong></Card>)}</div>
    {items===null?<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-busy="true"><Skeleton className="h-64"/><Skeleton className="h-64"/><Skeleton className="h-64"/></div>
    :items.length===0?<EmptyState icon={Monitor} title={translate("İzlenecek cihaz yok")} description={translate("Bir cihaz bağladığında canlı bilgileri burada görünür.")} action={<Button size="sm" onClick={()=>nav("/download")}>{translate("Uygulamayı indir")}</Button>}/>
    :<div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">{items.map(i=><DeviceCard key={i.kind+i.id} item={i} onHistory={()=>open(i.id)}/>)}</div>}
    {observed&&<p className="text-xs muted">{fill(translate("Son güncelleme: {time}"),{time:new Intl.DateTimeFormat(intlLocale(),{timeStyle:"medium"}).format(new Date(observed))})}</p>}
   </>}
  </div>
 </DashboardShell>;
}
