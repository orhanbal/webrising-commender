import {useCallback,useEffect,useMemo,useState} from "react";
import type {ReactNode} from "react";
import {AlertTriangle,ArrowLeft,ArrowRight,Download,ListChecks,Monitor,RefreshCw,Search,ShieldCheck,Sparkles,TerminalSquare,Zap} from "../components/icons";
import {t as translate,useLocale} from "../i18n";
import type {Account,Device} from "../api";
import {Alert,Badge,Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Dialog,DialogContent,DialogDescription,DialogTitle,EmptyState,Input,Spinner} from "../components/ui";
import type {Nav} from "../App";
import {POWER_MAX_DELAY,bytesText,getContainers,getNetwork,getPower,getProcesses,getSecurity,getServices,hasCapability,percentText,requestPower,requestUpdate,resetJournal,revokeDevice,roleAtLeast,updateRunning,type ContainerList,type DeviceFacts,type DeviceUpdate,type NetworkInfo,type PowerOperation,type Presence,type ProcessItem,type SecurityCheck,type ServiceList} from "../api-operations";
import {StatusPill,actorText,ago,errorMessage,fmt,rememberSelf,when,type Tone} from "../components/OpsParts";
import {cn} from "../lib";
import {DeviceSandboxes,sandboxPlatform} from "./DeviceSandboxes";

// Device detail in the web panel: what the apps' device card and its screens
// show (center-windows/Core: DevicePresence, DeviceIdentity, LiveProgress,
// MachinePower, DeviceContainers, DeviceServices, DeviceNetwork,
// DeviceProcesses). The lists are read-only here. The actions are the ones the
// API takes from a browser session, each after a clear confirmation: restart
// or shut down (admin, typing the exact name), a remote agent update (admin),
// resetting a corrupt operation journal (operator) and removing an old record
// (admin). The admin's click is the approval of that one action, as in the apps.
export type DetailDevice=Device&DeviceFacts&{created_at?:string};

/** online / booted ("Açık, oturum açılmadı") / offline / revoked: text and colour. */
export function deviceStatus(d:DetailDevice):{tone:Tone;text:string}{
 if(d.revoked_at)return {tone:"danger",text:translate("İptal edildi")};
 if(d.online)return {tone:"success",text:translate("Çevrimiçi")};
 if(d.state==="booted")return {tone:"warning",text:translate("Açık, oturum açılmadı")};
 return {tone:"muted",text:translate("Çevrimdışı")};
}
/** "Açılış: 43 dk önce · CPU %7 · Bellek %19 · Disk %24 (C:\)", each part when known. */
export function presenceSummary(p:Presence|null|undefined){
 if(!p)return "";
 const parts:string[]=[];
 if(p.bootedAt)parts.push(fmt(translate("Açılış: {0}"),ago(p.bootedAt)));
 const m=p.metrics;
 if(m?.cpuPercent!=null)parts.push("CPU "+percentText(m.cpuPercent));
 if(m?.memUsedBytes!=null&&m.memTotalBytes)parts.push(fmt(translate("Bellek {0}"),percentText(m.memUsedBytes/m.memTotalBytes*100)));
 let best:{mount:string;pct:number}|null=null;
 for(const disk of m?.disks??[]){if(!disk.totalBytes)continue;const pct=disk.usedBytes/disk.totalBytes*100;if(!best||pct>best.pct)best={mount:disk.mount,pct}}
 if(best)parts.push(fmt(translate("Disk {0}"),percentText(best.pct))+(best.mount?" ("+best.mount+")":""));
 return parts.join(" · ");
}
/** The one update button of the apps: from the server's update_available, never a local comparison. */
export type UpdateButton="update"|"locked"|"retry"|"upToDate"|"storeUpToDate"|"hidden";
export function updateButton(d:DetailDevice,canUpdate:boolean):UpdateButton{
 if(d.revoked_at||d.supersededBy||updateRunning(d.update))return "hidden";
 if(!d.update&&d.update_requested_at)return "hidden";
 if(d.update_available===true)return canUpdate?"update":"locked";
 if(d.update_available===false)return d.app_store?"storeUpToDate":"upToDate";
 if(canUpdate&&d.update?.stage==="failed")return "retry";
 return "hidden";
}
export function updateLine(u:DeviceUpdate){
 const p=u.percent!=null?" "+percentText(u.percent):"";
 switch(u.stage){
  case "waiting_app":return translate("Bu bilgisayardaki WECOMMANDER uygulamasının güncellemeyi alması bekleniyor…");
  case "starting":return translate("Güncelleme başlatılıyor…");
  case "downloading":return translate("Yeni sürüm indiriliyor…")+p;
  case "installing":return translate("Kuruluyor…")+p;
  case "restarting":return translate("Yeniden başlatılıyor…");
  case "done":return u.fromVersion&&u.toVersion?fmt(translate("Güncellendi: {0} → {1}"),u.fromVersion,u.toVersion):u.toVersion?fmt(translate("Güncellendi: {0}"),u.toVersion):translate("Güncellendi");
  case "failed":return translate("Güncelleme tamamlanamadı")+(u.message?": "+(u.message==="app_not_responding"?translate("bu bilgisayardaki uygulama yanıt vermedi"):u.message==="timeout"?translate("zaman aşımı"):u.message):"");
  default:return u.stage;
 }
}

type Tab="overview"|"containers"|"services"|"network"|"processes"|"sandboxes";
export function DeviceDetail({device,account,nav,onBack,onChanged,onPermissions}:{device:DetailDevice;account:Account|null;nav:Nav;onBack:()=>void;onChanged:()=>void;onPermissions?:()=>void}){
 rememberSelf(account);
 useLocale();
 const [tab,setTab]=useState<Tab>(()=>{const t=new URLSearchParams(location.search).get("tab");return t==="containers"||t==="services"||t==="network"||t==="processes"||t==="sandboxes"?t:"overview"});
 useEffect(()=>{const q=new URLSearchParams(location.search);if(tab==="overview")q.delete("tab");else q.set("tab",tab);history.replaceState(history.state,"","/devices?"+q)},[tab]);
 const status=deviceStatus(device);
 const tabs:{key:Tab;label:string}[]=[{key:"overview",label:translate("Genel")},{key:"containers",label:translate("Konteynerler")},{key:"services",label:translate("Servisler")},{key:"network",label:translate("Ağ ve güvenlik")},{key:"processes",label:translate("Süreçler")},...(hasCapability(device,"sandbox")||sandboxPlatform(device.platform)!==null?[{key:"sandboxes" as Tab,label:translate("Test ortamları")}]:[])];
 return <div>
  <button type="button" onClick={onBack} className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--accent)]"><ArrowLeft className="size-4"/>{translate("Cihazlarım")}</button>
  <div className="flex flex-wrap items-start gap-4 mt-4">
   <div className="size-12 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)]"><Monitor size={23}/></div>
   <div className="min-w-[12rem] flex-1"><h1 className="dash-title break-words">{device.name}</h1><p className="muted text-sm mt-1 break-words">{[device.platform,device.hostname,device.agent_version?translate("Ajan")+" "+device.agent_version:null].filter(Boolean).join(" · ")}</p></div>
   <StatusPill tone={status.tone} className="text-sm">{status.text}</StatusPill>
  </div>
  <div role="tablist" aria-label={translate("Cihaz ayrıntıları")} className="flex gap-1 mt-6 overflow-x-auto border-b border-[var(--stroke)] -mx-1 px-1">
   {tabs.map(t=><button key={t.key} role="tab" type="button" aria-selected={tab===t.key} onClick={()=>setTab(t.key)} className={cn("h-10 px-3 text-sm font-semibold whitespace-nowrap border-b-2 -mb-px",tab===t.key?"border-[var(--accent)] text-[var(--text)]":"border-transparent text-[var(--muted)] hover:text-[var(--text)]")}>{t.label}</button>)}
  </div>
  <div className="mt-5" role="tabpanel">
   {tab==="overview"&&<Overview device={device} account={account} nav={nav} onChanged={onChanged} onPermissions={onPermissions}/>}
   {tab!=="overview"&&(device.revoked_at?<Alert tone="info">{translate("Bu cihazın kaydı iptal edilmiş.")}</Alert>
    :!device.online?<Offline device={device}/>
    :tab==="sandboxes"?<DeviceSandboxes deviceId={device.id} deviceName={device.name} platform={device.platform} account={account}/>:tab==="containers"?<Containers id={device.id}/>:tab==="services"?<Services device={device}/>:tab==="network"?<Network id={device.id}/>:<Processes id={device.id}/>)}
  </div>
 </div>;
}

function Offline({device}:{device:DetailDevice}){
 return device.state==="booted"
  ?<Alert tone="warning" title={translate("Açık, oturum açılmadı")}>{translate("Bu bilgisayar açık ama oturum açılmadı. Dosya, komut ve hizmet işlemleri oturum açılınca kullanılabilir.")}</Alert>
  :<Alert tone="info" title={translate("Cihaz çevrimdışı.")}>{translate("Bu bilgiler cihaz bağlıyken okunur.")}{device.last_seen_at?" "+fmt(translate("Son görülme: {0}"),ago(device.last_seen_at)):""}</Alert>;
}

function Row({label,children}:{label:string;children:ReactNode}){return <div className="grid grid-cols-[minmax(0,150px)_minmax(0,1fr)] gap-3 py-2 border-b border-[var(--stroke)] last:border-0 text-sm"><dt className="muted">{label}</dt><dd className="min-w-0 break-words">{children}</dd></div>}

function powerText(op:PowerOperation){
 const off=op.action==="shutdown";
 switch(op.state){
  case "scheduled":return off?translate("Kapatılıyor…"):translate("Yeniden başlatılıyor…");
  case "went_down":return off?translate("Kapatıldı"):translate("Yeniden başlatılıyor…");
  case "back":return op.bootTime||op.backAt?fmt(translate("Geri geldi (açılış {0})"),when(op.bootTime||op.backAt)):translate("Geri geldi");
  case "timed_out":return translate("15 dk içinde dönmedi");
  case "failed":return off?translate("Kapanmadı"):translate("Dönmedi");
  default:return op.state;
 }
}

function Overview({device,account,nav,onChanged,onPermissions}:{device:DetailDevice;account:Account|null;nav:Nav;onChanged:()=>void;onPermissions?:()=>void}){
 const isAdmin=roleAtLeast(account?.role,"admin")||account?.global===true;
 const isOperator=roleAtLeast(account?.role,"operator")||account?.global===true;
 const [power,setPower]=useState<PowerOperation|null>(null);
 const [notice,setNotice]=useState("");
 const [error,setError]=useState("");
 const [dialog,setDialog]=useState<null|"restart"|"shutdown"|"update"|"journal"|"remove">(null);
 const [busy,setBusy]=useState(false);
 const [typed,setTyped]=useState("");
 const [delay,setDelay]=useState("5");
 useEffect(()=>{if(device.revoked_at)return;let live=true;const read=()=>getPower(device.id).then(r=>{if(live)setPower(r.operation)}).catch(()=>undefined);void read();const timer=setInterval(()=>void read(),10000);return()=>{live=false;clearInterval(timer)}},[device.id,device.revoked_at]);
 const button=updateButton(device,isAdmin);
 const powerCapable=hasCapability(device,"machine-power");
 const powerRunning=!!power&&(power.state==="scheduled"||(power.state==="went_down"&&power.action==="restart"));
 const close=()=>{if(!busy){setDialog(null);setTyped("");setDelay("5")}};
 const run=async()=>{
  if(!dialog)return;setBusy(true);setError("");setNotice("");
  try{
   if(dialog==="restart"||dialog==="shutdown"){
    const seconds=Math.max(0,Math.min(POWER_MAX_DELAY,Math.round(Number(delay)||0)));
    const r=await requestPower(device.id,{action:dialog,confirmName:typed,delaySeconds:seconds});
    setPower(r.operation);
    const dry=(r.data as {dryRun?:boolean}|null)?.dryRun===true;
    setNotice((dialog==="shutdown"?translate("Kapatma isteği cihaza ulaştı."):translate("Yeniden başlatma isteği cihaza ulaştı."))+(dry?" "+translate("(Deneme modu: cihaz gerçekten yeniden başlamaz.)"):""));
   }else if(dialog==="update"){
    const r=await requestUpdate(device.id);
    setNotice(r.status==="requested"?translate("Güncelleme istendi; o bilgisayardaki WECOMMANDER uygulaması alınca başlar."):translate("Güncelleme başlatıldı."));
   }else if(dialog==="journal"){await resetJournal(device.id);setNotice(translate("İşlem günlüğü sıfırlandı."))}
   else if(dialog==="remove"){await revokeDevice(device.id);setNotice(translate("Eski kayıt kaldırıldı."))}
   setDialog(null);setTyped("");onChanged();
  }catch(e){setError(errorMessage(e));setDialog(null);onChanged()}
  finally{setBusy(false)}
 };
 const presence=device.state==="booted"?presenceSummary(device.presence):"";
 const name=device.name.trim();
 return <div className="grid gap-5">
  {notice&&<Alert tone="success">{notice}</Alert>}
  {error&&<Alert tone="danger" title={translate("İşlem tamamlanamadı")}>{error}</Alert>}
  {device.state==="booted"&&!device.online&&<Alert tone="warning" title={translate("Açık, oturum açılmadı")}>{translate("Bu bilgisayar açık ama oturum açılmadı. Dosya, komut ve hizmet işlemleri oturum açılınca kullanılabilir.")}{presence&&<span className="block mt-1 font-semibold text-[var(--text)]">{presence}</span>}</Alert>}
  {device.supersededBy&&!device.revoked_at&&<Alert tone="warning" title={translate("Bu cihaz yeniden kaydedilmiş — eski kayıt")} action={isAdmin?<Button size="sm" variant="outline" onClick={()=>setDialog("remove")}>{translate("Eski kaydı kaldır")}</Button>:undefined}>{translate("Bilgisayar yeni kaydıyla bağlı; bu eski kayıt bir günden uzun süredir çevrimdışı.")}</Alert>}
  {device.operationJournal==="corrupt"&&!device.revoked_at&&<Alert tone="danger" title={translate("İşlem günlüğü bozuk")} action={isOperator?<Button size="sm" variant="outline" disabled={!device.online} onClick={()=>setDialog("journal")}>{translate("Günlüğü sıfırla")}</Button>:undefined}>{translate("Bu cihaz yüksek riskli yeni işlemleri, günlüğü sıfırlanana kadar reddeder.")}</Alert>}
  <div className="grid gap-5 lg:grid-cols-2">
   <Card><CardHeader><CardTitle>{translate("Cihaz bilgileri")}</CardTitle></CardHeader><CardContent><dl>
    <Row label={translate("Durum")}><StatusPill tone={deviceStatus(device).tone}>{deviceStatus(device).text}</StatusPill></Row>
    <Row label={translate("Ajan sürümü")}>{device.agent_version||translate("Agent sürümü bilinmiyor")}</Row>
    <Row label={translate("Güncelleme")}>
     {device.updateOffline?<span className="text-[var(--warning)]">{translate("Çevrimdışı — güncelleme bağlanınca yapılacak")}</span>
     :device.update?<span className={device.update.stage==="failed"?"text-[var(--danger)]":device.update.stage==="done"?"text-[var(--success)]":""}>{updateLine(device.update)}</span>
     :!device.update&&device.update_requested_at?translate("Güncelleme bekleniyor…")
     :button==="upToDate"?translate("Güncel"):button==="storeUpToDate"?<span>{translate("Store'da güncel")} <span className="muted text-xs">· {translate("Microsoft Store kopyası; güncellemeler Store'dan gelir.")}</span></span>
     :button==="update"||button==="locked"?<span className="text-[var(--accent)] font-semibold">{translate("Güncelleme var")}</span>:"—"}
     {updateRunning(device.update)&&device.update?.percent!=null&&<div className="h-1.5 rounded-full bg-[var(--subtle-surface)] mt-2 overflow-hidden" role="progressbar" aria-valuenow={device.update.percent} aria-valuemin={0} aria-valuemax={100}><div className="h-full bg-[var(--accent)]" style={{width:Math.max(3,device.update.percent)+"%"}}/></div>}
     {(button==="update"||button==="retry")&&<div className="mt-2"><Button size="sm" onClick={()=>setDialog("update")} disabled={busy}><Download className="size-4"/>{button==="retry"?translate("Tekrar dene"):translate("Güncelle")}</Button></div>}
     {button==="locked"&&<p className="text-xs muted mt-1">{translate("Bunun için yönetici veya sahip rolü gerekir")}</p>}
    </Row>
    <Row label={translate("Platform")}>{device.platform||"—"}</Row>
    <Row label={translate("Bilgisayar adı")}>{device.hostname||"—"}</Row>
    <Row label={translate("Son görülme")}>{device.online?translate("Şimdi bağlı"):device.last_seen_at?ago(device.last_seen_at)+" · "+when(device.last_seen_at):translate("Hiç bağlanmadı")}</Row>
    {device.created_at&&<Row label={translate("Kayıt tarihi")}>{when(device.created_at)}</Row>}
    <Row label={translate("Cihaz kimliği")}><code className="text-xs break-all">{device.id}</code></Row>
   </dl></CardContent></Card>
   <div className="grid gap-5 content-start">
    <Card><CardHeader><CardTitle>{translate("Kısayollar")}</CardTitle></CardHeader><CardContent className="grid gap-2">
     {onPermissions&&<Button variant="outline" className="justify-between" onClick={onPermissions}><span className="flex items-center gap-2"><ShieldCheck className="size-4"/>{translate("Yapay zekâ yetkileri")}</span><ArrowRight className="size-4"/></Button>}
     <Button variant="outline" className="justify-between" onClick={()=>nav("/operations?device="+encodeURIComponent(device.id))}><span className="flex items-center gap-2"><ListChecks className="size-4"/>{translate("İşlemler")}</span><ArrowRight className="size-4"/></Button>
     <Button variant="outline" className="justify-between" onClick={()=>nav("/proposals?device="+encodeURIComponent(device.id))}><span className="flex items-center gap-2"><Sparkles className="size-4"/>{translate("Öneriler")}</span><ArrowRight className="size-4"/></Button>
     {!device.revoked_at&&<Button variant="outline" className="justify-between" onClick={()=>nav("/terminal?device="+encodeURIComponent(device.id))}><span className="flex items-center gap-2"><TerminalSquare className="size-4"/>{translate("Terminal ve dosyalar")}</span><ArrowRight className="size-4"/></Button>}
    </CardContent></Card>
    {!device.revoked_at&&<Card><CardHeader><CardTitle className="flex items-center gap-2"><Zap className="size-5 text-[var(--warning)]" aria-hidden="true"/>{translate("Güç")}</CardTitle><CardDescription>{translate("Makineyi güvenle yeniden başlat ya da kapat. Her istek, makinenin adını aynen yazmanı ister ve tek seferliktir.")}</CardDescription></CardHeader><CardContent className="grid gap-3">
     {power&&<p className="text-sm"><span className="muted">{translate("Son işlem")}: </span><strong>{power.action==="shutdown"?translate("Kapat"):translate("Yeniden başlat")}</strong> · {powerText(power)} <span className="muted">· {actorText(power.requestedBy)} · {ago(power.requestedAt)}</span>{power.error&&<span className="block text-xs text-[var(--danger)]">{power.error}</span>}</p>}
     {isAdmin?<div className="flex flex-wrap gap-2"><Button variant="outline" disabled={!device.online||!powerCapable||powerRunning||busy} onClick={()=>setDialog("restart")}>{translate("Yeniden başlat…")}</Button><Button variant="danger" disabled={!device.online||!powerCapable||powerRunning||busy} onClick={()=>setDialog("shutdown")}>{translate("Kapat…")}</Button></div>
     :<p className="text-xs muted">{translate("Yeniden başlatma ve kapatma yalnızca yöneticiler içindir.")}</p>}
     {isAdmin&&!device.online&&<p className="text-xs muted">{translate("Makineye şu an ulaşılamıyor.")}</p>}
     {isAdmin&&device.online&&!powerCapable&&<p className="text-xs muted">{translate("Ajanı güncelle; bu sürüm makineyi yeniden başlatamıyor.")}</p>}
     {powerRunning&&<p className="text-xs muted">{translate("Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor.")}</p>}
    </CardContent></Card>}
   </div>
  </div>
  <Dialog open={dialog==="restart"||dialog==="shutdown"} onOpenChange={o=>{if(!o)close()}}><DialogContent className="w-[min(94vw,560px)]">
   <DialogTitle className="text-xl font-bold">{dialog==="shutdown"?fmt(translate("{0} kapatılsın mı?"),device.name):fmt(translate("{0} yeniden başlatılsın mı?"),device.name)}</DialogTitle>
   <DialogDescription className="text-sm muted mt-2">{translate("Bağlantı kesilecek; açık oturumlar ve kaydedilmemiş işler kaybolabilir.")}{dialog==="shutdown"?" "+translate("Kapatılan makineyi buradan yeniden açamazsın."):""}</DialogDescription>
   <label className="grid gap-1 mt-5"><span className="text-sm font-semibold">{fmt(translate("Onaylamak için adını aynen yaz: {0}"),name)}</span><Input value={typed} onChange={e=>setTyped(e.target.value)} autoComplete="off" spellCheck={false}/></label>
   <label className="grid gap-1 mt-3 max-w-[200px]"><span className="text-sm font-semibold">{translate("Gecikme (saniye)")}</span><Input type="number" min={0} max={POWER_MAX_DELAY} value={delay} onChange={e=>setDelay(e.target.value)}/></label>
   <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={close} disabled={busy}>{translate("Vazgeç")}</Button><Button variant="danger" onClick={()=>void run()} disabled={busy||typed.trim()!==name||!name}>{busy?<Spinner label={translate("Gönderiliyor…")}/>:dialog==="shutdown"?translate("Makineyi kapat"):translate("Yeniden başlat")}</Button></div>
  </DialogContent></Dialog>
  <Dialog open={dialog==="update"||dialog==="journal"||dialog==="remove"} onOpenChange={o=>{if(!o)close()}}><DialogContent>
   <DialogTitle className="text-xl font-bold">{dialog==="update"?fmt(translate("{0} güncellensin mi?"),device.name):dialog==="journal"?fmt(translate("{0} işlem günlüğü sıfırlansın mı?"),device.name):fmt(translate("{0} eski kaydı kaldırılsın mı?"),device.name)}</DialogTitle>
   <DialogDescription className="text-sm muted mt-2">{dialog==="update"?translate("Cihazdaki WECOMMANDER kısa bir süre yeniden başlayacak."):dialog==="journal"?translate("Bozuk günlük dosyası silinmez, yanına taşınır (en son üçü saklanır) ve yeni, boş bir günlük başlar. Eski işlemlerin kaydı bu cihazda artık okunmaz; yeniden oynatma korumasına dokunulmaz. Sıfırlamadan önce bozulmanın nedenine (dolu disk, ani kapanma) bakmanız iyi olur."):translate("Bilgisayar yeni kaydıyla bağlı; bu eski kayıt bir günden uzun süredir çevrimdışı. Kaldırınca eski kaydın erişimi iptal edilir (geçmişi denetim kaydında kalır).")}</DialogDescription>
   <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={close} disabled={busy}>{translate("Vazgeç")}</Button><Button variant={dialog==="update"?"default":"danger"} onClick={()=>void run()} disabled={busy}>{busy?<Spinner label={translate("Gönderiliyor…")}/>:dialog==="update"?translate("Güncelle"):dialog==="journal"?translate("Günlüğü sıfırla"):translate("Eski kaydı kaldır")}</Button></div>
  </DialogContent></Dialog>
 </div>;
}

/** Load-on-open with a refresh button and the error the apps show. */
function useRead<T>(read:()=>Promise<T>,key:string){
 const [data,setData]=useState<T|null>(null);
 const [error,setError]=useState("");
 const [loading,setLoading]=useState(false);
 const load=useCallback(async()=>{setLoading(true);setError("");try{setData(await read())}catch(e){setError(errorMessage(e))}finally{setLoading(false)}},[key]);
 useEffect(()=>{setData(null);void load()},[load]);
 return {data,error,loading,load};
}
function ReadHeader({title,description,loading,onRefresh,observedAt}:{title:string;description?:string;loading:boolean;onRefresh:()=>void;observedAt?:string}){
 return <div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className="text-lg font-bold">{title}</h2>{description&&<p className="text-sm muted mt-1">{description}</p>}{observedAt&&<p className="text-xs muted mt-1">{fmt(translate("Son okuma: {0}"),when(observedAt))}</p>}</div><Button size="sm" variant="outline" onClick={onRefresh} disabled={loading}><RefreshCw className={"size-4"+(loading?" animate-spin":"")}/>{translate("Yenile")}</Button></div>;
}
const readOnly=()=><p className="text-xs muted flex items-center gap-1.5"><ShieldCheck className="size-3.5" aria-hidden="true"/>{translate("Yalnızca görüntüleme; buradan bir şey değiştirilmez.")}</p>;

function containerStateText(s:string){switch(s){case "running":return translate("Çalışıyor");case "exited":case "dead":return translate("Durdu");case "restarting":return translate("Yeniden başlıyor");case "paused":return translate("Duraklatıldı");case "created":return translate("Oluşturuldu");case "removing":return translate("Kaldırılıyor");default:return s}}
function Containers({id}:{id:string}){
 const {data,error,loading,load}=useRead<ContainerList>(()=>getContainers(id),id);
 const s=data?.summary;
 return <div className="grid gap-4">
  <ReadHeader title={translate("Konteynerler")} loading={loading} onRefresh={()=>void load()} observedAt={data?.observedAt}/>
  {readOnly()}
  {error&&<Alert tone="danger" title={translate("Okunamadı.")}>{error}</Alert>}
  {!data&&!error&&<Spinner/>}
  {data&&data.dockerInstalled===false&&<EmptyState title={translate("Bu cihazda Docker kurulu değil.")}/>}
  {data&&data.dockerInstalled!==false&&<>
   {s&&<p className="text-sm"><strong>{fmt(translate("{0} çalışıyor"),s.running)}</strong> · {fmt(translate("{0} durdu"),s.stopped)}{s.unhealthy>0&&<span className="text-[var(--danger)]"> · {fmt(translate("{0} sağlıksız"),s.unhealthy)}</span>}{s.restarting>0&&<span className="text-[var(--warning)]"> · {fmt(translate("{0} yeniden başlıyor"),s.restarting)}</span>}</p>}
   {(data.daemons??[]).every(d=>!d.containers?.length&&!d.error)&&<EmptyState title={translate("Bu cihazda konteyner yok.")}/>}
   {(data.daemons??[]).map(d=>(d.containers?.length||d.error)?<Card key={d.daemon}><CardHeader><CardTitle className="text-base">{d.label||d.daemon}</CardTitle>{d.error&&<CardDescription className="text-[var(--danger)]">{d.error}</CardDescription>}{d.truncated&&<CardDescription>{translate("İlk 500 konteyner gösteriliyor.")}</CardDescription>}</CardHeader><CardContent>
    <ul className="divide-y divide-[var(--stroke)]">{(d.containers??[]).map(c=><li key={c.id} className="py-3 flex flex-wrap items-start gap-x-3 gap-y-1">
     <div className="min-w-0 flex-1 basis-[220px]"><strong className="text-sm break-all">{(c.name||c.id).replace(/^\//,"")}</strong><small className="block muted text-xs break-all">{c.image}{c.composeProject?" · "+c.composeProject+(c.composeService?"/"+c.composeService:""):""}</small></div>
     <div className="flex flex-wrap items-center gap-2"><StatusPill tone={c.state==="running"?"success":c.state==="restarting"?"warning":"muted"}>{containerStateText(c.state)}</StatusPill>{c.health&&<StatusPill tone={c.health==="healthy"?"success":c.health==="unhealthy"?"danger":"info"}>{c.health==="healthy"?translate("Sağlıklı"):c.health==="unhealthy"?translate("Sağlıksız"):translate("Başlıyor")}</StatusPill>}</div>
     <small className="basis-full muted text-xs break-all">{[c.status,c.ports,c.restartCount?fmt(translate("Yeniden başlatma: {0}"),c.restartCount):""].filter(Boolean).join(" · ")}</small>
    </li>)}</ul></CardContent></Card>:null)}
  </>}
 </div>;
}

function serviceStateTone(s:{activeState?:string;subState?:string}):Tone{return s.activeState==="active"&&s.subState==="running"?"success":s.activeState==="failed"?"danger":s.activeState==="active"?"info":s.activeState==="activating"||s.activeState==="deactivating"||s.activeState==="reloading"?"warning":"muted"}
function serviceStateText(s:{activeState?:string;subState?:string}){
 const a=s.activeState||"",sub=s.subState||"";
 if(a==="active"&&sub==="running")return translate("Çalışıyor");
 if(a==="active")return translate("Etkin");
 if(a==="failed")return translate("Hatalı");
 if(a==="inactive"&&sub==="paused")return translate("Duraklatıldı");
 if(a==="activating"||a==="deactivating"||a==="reloading")return translate("Geçişte");
 if(a==="inactive")return translate("Durmuş");
 return a||"—";
}
function startupText(state:string|undefined,windows:boolean){
 const s=(state||"").toLowerCase();
 if(windows){if(s==="enabled")return translate("Otomatik başlar");if(s==="manual")return translate("Elle başlatılır");if(s==="disabled")return translate("Devre dışı");return s}
 if(s==="enabled")return translate("Açılışta başlar");if(s==="disabled")return translate("Açılışta başlamaz");if(s==="manual")return translate("Elle başlatılır");if(s==="masked")return translate("Maskeli");return s;
}
function Services({device}:{device:DetailDevice}){
 const {data,error,loading,load}=useRead<ServiceList>(()=>getServices(device.id),device.id);
 const [filter,setFilter]=useState<"all"|"running"|"failed"|"stopped">("all");
 const [query,setQuery]=useState("");
 const windows=/win/i.test(device.platform||"");
 // A Windows agent that is not elevated but has the admin helper changes services through it (DeviceServices.cs).
 const privilege=data?(["root","sudo","admin"].includes((data.privilege||"").toLowerCase())?data.privilege!:data.windowsHelper?"admin":""):"";
 const items=useMemo(()=>(data?.items??[]).filter(s=>{
  const running=s.activeState==="active"&&s.subState==="running";
  if(filter==="running"&&!running)return false;
  if(filter==="failed"&&s.activeState!=="failed")return false;
  if(filter==="stopped"&&(running||s.activeState==="failed"))return false;
  const q=query.trim().toLocaleLowerCase();
  return !q||(s.unit+" "+(s.description||"")).toLocaleLowerCase().includes(q);
 }),[data,filter,query]);
 const sum=data?.summary??(data?{total:data.items.length,running:data.items.filter(s=>s.activeState==="active"&&s.subState==="running").length,failed:data.items.filter(s=>s.activeState==="failed").length}:null);
 return <div className="grid gap-4">
  <ReadHeader title={translate("Servisler")} loading={loading} onRefresh={()=>void load()} observedAt={data?.observedAt}/>
  {readOnly()}
  {error&&<Alert tone="danger" title={translate("Okunamadı.")}>{error}</Alert>}
  {!data&&!error&&<Spinner/>}
  {data&&!privilege&&<Alert tone="warning">{windows?translate("Değişiklik için yönetici yetkisi gerekiyor: o bilgisayardaki WECOMMANDER'da Ayarlar → Yönetici yardımcısı'nı kur."):translate("Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.")}</Alert>}
  {data&&<>
   {sum&&<p className="text-sm"><strong>{fmt(translate("{0} çalışıyor"),sum.running)}</strong> · {fmt(translate("{0} servis"),sum.total)}{sum.failed>0&&<span className="text-[var(--danger)]"> · {fmt(translate("{0} hatalı"),sum.failed)}</span>}</p>}
   <div className="flex flex-wrap gap-3 items-center justify-between">
    <div role="group" aria-label={translate("Durum süzgeci")} className="flex flex-wrap gap-2">{([["all",translate("Tümü")],["running",translate("Çalışan")],["failed",translate("Hatalı")],["stopped",translate("Durmuş")]] as const).map(([k,l])=><Button key={k} size="sm" variant={filter===k?"default":"outline"} aria-pressed={filter===k} onClick={()=>setFilter(k)}>{l}</Button>)}</div>
    <div className="relative w-full sm:w-64"><Search size={15} className="absolute left-3 top-3 text-[var(--muted)]"/><Input className="pl-9 h-10" aria-label={translate("Servis ara")} placeholder={translate("Servis ara…")} value={query} onChange={e=>setQuery(e.target.value)}/></div>
   </div>
   {data.truncated&&<p className="text-xs muted">{translate("İlk 1000 servis gösteriliyor.")}</p>}
   {!data.items.length?<EmptyState title={translate("Bu cihazda servis yok.")}/>:!items.length?<p className="text-sm muted">{translate("Bu süzgece uyan servis yok.")}</p>:
   <Card><CardContent className="pt-2"><ul className="divide-y divide-[var(--stroke)]">{items.slice(0,500).map(s=><li key={s.unit} className="py-3 flex flex-wrap items-start gap-x-3 gap-y-1">
    <div className="min-w-0 flex-1 basis-[220px]"><strong className="text-sm break-all">{s.unit}</strong>{s.description&&<small className="block muted text-xs break-words">{s.description}</small>}</div>
    <div className="flex flex-wrap items-center gap-2"><StatusPill tone={serviceStateTone(s)}>{serviceStateText(s)}</StatusPill>{s.unitFileState&&<Badge className="text-xs">{startupText(s.unitFileState,windows)}</Badge>}{s.protected&&<Badge className="text-xs">{translate("Korunan")}</Badge>}</div>
    {(s.mainPid||s.memoryBytes||s.restarts)?<small className="basis-full muted text-xs">{[s.mainPid?"PID "+s.mainPid:"",s.memoryBytes?bytesText(s.memoryBytes):"",s.restarts?fmt(translate("Yeniden başlatma: {0}"),s.restarts):""].filter(Boolean).join(" · ")}</small>:null}
   </li>)}</ul>{items.length>500&&<p className="text-xs muted mt-2">{fmt(translate("İlk {0} sonuç gösteriliyor; aramayı daraltın."),500)}</p>}</CardContent></Card>}
  </>}
 </div>;
}

function checkTitle(c:SecurityCheck){switch(c.id){case "reboot_required":return translate("Bekleyen yeniden başlatma");case "updates_pending":return translate("Bekleyen güncellemeler");case "failed_logins_24h":return translate("Başarısız girişler (24 saat)");case "ssh_root_login":return translate("SSH ile root girişi");case "ssh_password_auth":return translate("SSH parola ile giriş");case "local_admins":return translate("Yerel yöneticiler");case "firewall":return translate("Güvenlik duvarı");case "exposed_ports":return translate("Dışa açık portlar");case "tls_certificates":return translate("TLS sertifikaları");default:return c.title||c.id}}
const checkTone=(s:string):Tone=>s==="ok"?"success":s==="warn"?"warning":s==="critical"?"danger":"muted";
const checkStatus=(s:string)=>s==="ok"?translate("Sorun yok"):s==="warn"?translate("Uyarı"):s==="critical"?translate("Kritik"):translate("Bilinmiyor");
const partError=(p:{error?:string}|undefined)=>p?.error?(p.error==="needs root"||p.error==="needs_root"?translate("Bunun için root yetkisi gerekir."):p.error):"";
function Network({id}:{id:string}){
 const net=useRead<NetworkInfo>(()=>getNetwork(id),id+":net");
 const sec=useRead<{checks:SecurityCheck[];generatedAt?:string}>(()=>getSecurity(id),id+":sec");
 const [exposedOnly,setExposedOnly]=useState(false);
 const ports=(net.data?.ports?.ports??[]).map(p=>({...p,exposed:p.exposed??!/^(127\.|::1$|\[::1\]|localhost)/.test(p.address||"")}));
 const shownPorts=ports.filter(p=>!exposedOnly||p.exposed).sort((a,b)=>Number(b.exposed)-Number(a.exposed)||a.port-b.port);
 const fw=net.data?.firewall;
 const checks=sec.data?.checks??[];
 const crit=checks.filter(c=>c.status==="critical").length,warn=checks.filter(c=>c.status==="warn").length;
 return <div className="grid gap-5">
  <ReadHeader title={translate("Ağ ve güvenlik")} loading={net.loading||sec.loading} onRefresh={()=>{void net.load();void sec.load()}}/>
  {readOnly()}
  <Card><CardHeader><CardTitle className="text-base flex items-center gap-2">{translate("Güvenlik özeti")}{sec.data&&<StatusPill tone={crit?"danger":warn?"warning":"success"}>{crit||warn?[crit?fmt(translate("{0} kritik"),crit):"",warn?fmt(translate("{0} uyarı"),warn):""].filter(Boolean).join(" · "):translate("Sorun yok")}</StatusPill>}</CardTitle>{sec.data?.generatedAt&&<CardDescription>{fmt(translate("Son okuma: {0}"),when(sec.data.generatedAt))}</CardDescription>}</CardHeader><CardContent>
   {sec.error&&<Alert tone="danger">{sec.error}</Alert>}{!sec.data&&!sec.error&&<Spinner/>}
   {sec.data&&(!checks.length?<p className="text-sm muted">{translate("Güvenlik kontrolü yok.")}</p>:<ul className="divide-y divide-[var(--stroke)]">{checks.map(c=><li key={c.id} className="py-3 flex flex-wrap items-start gap-x-3 gap-y-1"><div className="min-w-0 flex-1 basis-[220px]"><strong className="text-sm">{checkTitle(c)}</strong>{c.detail&&<small className="block muted text-xs break-words">{c.detail}</small>}</div><StatusPill tone={checkTone(c.status)}>{checkStatus(c.status)}</StatusPill></li>)}</ul>)}
  </CardContent></Card>
  <Card><CardHeader><CardTitle className="text-base">{translate("Güvenlik duvarı")}</CardTitle></CardHeader><CardContent>
   {net.error&&<Alert tone="danger">{net.error}</Alert>}{!net.data&&!net.error&&<Spinner/>}
   {fw&&(partError(fw)&&fw.active===undefined?<p className="text-sm text-[var(--danger)]">{partError(fw)}</p>:<div className="grid gap-2 text-sm">
    <div className="flex flex-wrap items-center gap-2"><strong>{fw.product==="windows"?translate("Windows Güvenlik Duvarı"):fw.product==="macos-alf"?translate("macOS uygulama güvenlik duvarı"):fw.product||translate("Güvenlik duvarı")}</strong><StatusPill tone={fw.active===true?"success":fw.active===false?"danger":"muted"}>{fw.active===true?translate("Etkin"):fw.active===false?translate("Devre dışı"):translate("Bilinmiyor")}</StatusPill>{fw.rules!=null&&<Badge className="text-xs">{fmt(translate("{0} kural"),fw.rules)}</Badge>}</div>
    {fw.summary&&<p className="muted break-words">{fw.summary}</p>}
    {(fw.profiles??[]).map(p=><p key={p.name} className="text-xs">{p.name}: {p.enabled?translate("etkin"):translate("kapalı")}{p.defaultInbound==="block"?" · "+translate("gelen bağlantılar engellenir"):p.defaultInbound==="allow"?" · "+translate("gelen bağlantılara izin verilir"):""}</p>)}
    {fw.error&&<p className="text-xs text-[var(--danger)]">{partError(fw)}</p>}
   </div>)}
  </CardContent></Card>
  <Card><CardHeader className="flex flex-wrap flex-row items-center justify-between gap-3"><div><CardTitle className="text-base">{translate("Dinleyen portlar")}</CardTitle>{net.data?.ports?.ports&&<CardDescription>{fmt(translate("{0} port"),ports.length)} · {fmt(translate("{0} dışa açık"),ports.filter(p=>p.exposed).length)}</CardDescription>}</div><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={exposedOnly} onChange={e=>setExposedOnly(e.target.checked)}/>{translate("Yalnız dışa açık")}</label></CardHeader><CardContent>
   {net.data&&partError(net.data.ports)&&!net.data.ports.ports&&<p className="text-sm text-[var(--danger)]">{partError(net.data.ports)}</p>}
   {net.data?.ports?.partial&&<p className="text-xs muted mb-2">{translate("Bazı süreçler görülemedi; tam liste için ajan root olarak çalışmalı.")}</p>}
   {net.data?.ports?.ports&&(!shownPorts.length?<p className="text-sm muted">{exposedOnly?translate("Dışa açık port yok."):translate("Dinleyen port yok.")}</p>:<ul className="divide-y divide-[var(--stroke)]">{shownPorts.map((p,i)=><li key={i} className="py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"><code className="font-semibold">{(p.proto||"tcp").toUpperCase()} {p.port}</code><span className="muted text-xs break-all">{p.address}</span>{p.exposed&&<StatusPill tone="warning">{translate("dışa açık")}</StatusPill>}<span className="basis-full sm:basis-auto sm:ml-auto text-xs muted break-all">{[p.process,p.pid?"PID "+p.pid:"",p.user].filter(Boolean).join(" · ")}</span></li>)}</ul>)}
  </CardContent></Card>
 </div>;
}

function Processes({id}:{id:string}){
 const {data,error,loading,load}=useRead<{items:ProcessItem[];observedAt?:string}>(()=>getProcesses(id),id);
 const [order,setOrder]=useState<"cpu"|"memory"|"name">("cpu");
 const [query,setQuery]=useState("");
 const items=useMemo(()=>{
  const q=query.trim().toLocaleLowerCase();
  const list=(data?.items??[]).filter(p=>!q||((p.name||"")+" "+(p.exe||"")+" "+p.pid+" "+(p.user||"")).toLocaleLowerCase().includes(q));
  return list.sort((a,b)=>order==="name"?(a.name||"").localeCompare(b.name||""):order==="memory"?(b.memory??0)-(a.memory??0):(b.cpu??0)-(a.cpu??0));
 },[data,order,query]);
 return <div className="grid gap-4">
  <ReadHeader title={translate("Süreçler")} loading={loading} onRefresh={()=>void load()} observedAt={data?.observedAt}/>
  {readOnly()}
  {error&&<Alert tone="danger" title={translate("Süreçler okunamadı.")}>{error}</Alert>}
  {!data&&!error&&<Spinner/>}
  {data&&<>
   <div className="flex flex-wrap gap-3 items-center justify-between">
    <div role="group" aria-label={translate("Sıralama")} className="flex flex-wrap gap-2">{([["cpu",translate("İşlemciye göre")],["memory",translate("Belleğe göre")],["name",translate("Ada göre")]] as const).map(([k,l])=><Button key={k} size="sm" variant={order===k?"default":"outline"} aria-pressed={order===k} onClick={()=>setOrder(k)}>{l}</Button>)}</div>
    <div className="relative w-full sm:w-64"><Search size={15} className="absolute left-3 top-3 text-[var(--muted)]"/><Input className="pl-9 h-10" aria-label={translate("Süreç ara")} placeholder={translate("Süreç ara…")} value={query} onChange={e=>setQuery(e.target.value)}/></div>
   </div>
   <p className="text-xs muted">{items.length===data.items.length?fmt(translate("{0} süreç"),data.items.length):fmt(translate("{0} / {1} süreç"),items.length,data.items.length)}</p>
   <Card><CardContent className="pt-2"><ul className="divide-y divide-[var(--stroke)]">{items.slice(0,300).map(p=><li key={p.pid+":"+(p.startTime??"")} className="py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
    <div className="min-w-0 flex-1 basis-[200px]"><strong className="break-all">{p.name||p.exe||"?"}</strong><small className="block muted text-xs break-all">PID {p.pid}{p.user?" · "+p.user:""}</small></div>
    <span className="text-xs tabular-nums w-16 text-right">{p.cpu!=null?percentText(p.cpu):"—"}</span><span className="text-xs tabular-nums w-20 text-right">{bytesText(p.memory)||"—"}</span>
   </li>)}</ul>{items.length>300&&<p className="text-xs muted mt-2">{fmt(translate("İlk {0} sonuç gösteriliyor; aramayı daraltın."),300)}</p>}</CardContent></Card>
  </>}
 </div>;
}

/** The small warning icon used on device cards. */
export const WarnIcon=()=><AlertTriangle className="size-3.5 shrink-0" aria-hidden="true"/>;
