import {useCallback,useEffect,useState} from "react";
import {Copy,Plus,RefreshCw,ShieldCheck} from "../components/icons";
import {t as translate,useLocale} from "../i18n";
import type {Account} from "../api";
import {Alert,Button,Card,CardContent,Dialog,DialogContent,DialogDescription,DialogTitle,EmptyState,Input,Spinner} from "../components/ui";
import {StatusPill,actorText,ago,errorMessage,fmt,type Tone} from "../components/OpsParts";
import {bytesText,call,roleAtLeast} from "../api-operations";
import {cn} from "../lib";
import {askConfirm} from "../components/confirm";

// Test ortamları (sandboxes, docs/WECOMMANDER_SANDBOX_P0.md) on the device
// page: the workspace's sandboxes on this device, made with a person's click
// (the click is the approval of that one action) or by AI after an approval.
// Commands are not run from here; AI runs them through sandbox_exec.

export type SandboxImage="generic-debian"|"node-lts"|"python"|"rust";
export type SandboxItem={id:string;name:string;image:SandboxImage|string;state:string;stateDetail?:string|null;
 limits:{cpus:number;memoryMb:number;diskGb:number;pids:number};network:"none"|"packages";diskUsedBytes?:number;
 createdAt?:number;autonomy:"ask"|"inside_sandbox";createdBy?:string|null};
export type SandboxList={enabled:boolean;sandboxes?:SandboxItem[];limits:{count:number;diskGb:number;used:number};observedAt?:string};
export type StorageCandidate={mountPoint:string;fsType:string;totalBytes:number;freeBytes:number;prepared:boolean;refused?:string|null};

const base=(id:string)=>"/api/devices/"+encodeURIComponent(id)+"/sandboxes";
const post=<T,>(path:string,body:unknown={})=>call<T>(path,{method:"POST",body:JSON.stringify(body)});
export const getSandboxes=(id:string)=>call<SandboxList>(base(id));
export const getSandboxStorage=(id:string)=>call<{candidates:StorageCandidate[]}>(base(id)+"/storage");
export const sandboxAction=(id:string,sandboxId:string,op:"start"|"stop"|"reset"|"delete")=>post(base(id)+"/"+encodeURIComponent(sandboxId)+"/"+op);
export const createSandbox=(id:string,body:{name:string;image:SandboxImage;storageRoot:string;size:"small"|"medium";network:"none"|"packages"})=>post(base(id),body);
// "Bu cihazda kur": the gateway starts the fixed installer on a Windows or macOS
// device as a background task; the page polls it (and resumes after a reload).
export type InstallState={state:"running"|"succeeded"|"failed";exitCode?:number;output:string;error?:string;enabled?:boolean};
export const startSandboxInstall=(id:string)=>post<{taskId:string;startedAt:string}>(base(id)+"/install");
export const sandboxInstallState=(id:string,taskId:string)=>call<InstallState>(base(id)+"/install/"+encodeURIComponent(taskId));
export const installablePlatform=(platform:string|null|undefined)=>{const p=sandboxPlatform(platform);return p==="windows"||p==="macos"?p:null};
const installKey=(id:string)=>"wc.sandboxInstall."+id;
type InstallRun={taskId:string;startedAt:string;status?:InstallState;failure?:string};
function savedInstall(id:string):InstallRun|null{try{const v=JSON.parse(localStorage.getItem(installKey(id))||"null");return v&&typeof v.taskId==="string"?v:null}catch{return null}}
/** The last output lines worth showing when the installer failed. */
export const outputTail=(text:string,lines=15)=>text.split("\n").filter(l=>l.trim()).slice(-lines).join("\n");

export const setAutonomy=(sandboxId:string,autonomy:"ask"|"inside_sandbox")=>call("/api/sandboxes/"+encodeURIComponent(sandboxId)+"/autonomy",{method:"PUT",body:JSON.stringify({autonomy})});

// Sandboxes run on Linux (rootless Podman), Windows (a dedicated WSL2 distro)
// and macOS (a Lima VM). The owner turns them on with one command on that
// machine; the agent never installs anything by itself.
export type SandboxPlatform="linux"|"windows"|"macos";
/** The agent's platform string as a sandbox platform ("darwin"/"mac…" read as macOS); null for any other. */
export function sandboxPlatform(platform:string|null|undefined):SandboxPlatform|null{
 const p=(platform||"").toLowerCase();
 return /mac|darwin/.test(p)?"macos":p.includes("windows")?"windows":p.includes("linux")?"linux":null;
}
/** Test ortamları is offered for Linux, Windows and macOS devices and any device that reports the sandbox service. */
export const sandboxesOffered=(platform:string|null|undefined,capabilities:readonly string[]|null|undefined)=>
 (Array.isArray(capabilities)&&capabilities.includes("sandbox"))||sandboxPlatform(platform)!==null;
export const ENABLE_COMMANDS:Record<SandboxPlatform,string>={
 linux:"curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash",
 macos:"curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash",
 windows:"irm https://wecommander.app/install/sandbox.ps1 | iex",
};
/** What the machine's owner runs once on that machine (Linux's when the platform is not known). */
export const enableCommand=(platform:string|null|undefined)=>ENABLE_COMMANDS[sandboxPlatform(platform)??"linux"];
/** The short requirement note under the command. */
export function enableNote(platform:string|null|undefined){
 switch(sandboxPlatform(platform)){
  case "windows":return translate("Komutu PowerShell'de, yönetici olarak değil kendi kullanıcınızla çalıştırın.")+" "+translate("Windows 10 (2004 veya sonrası) ya da Windows 11, WSL2 ve BIOS'ta sanallaştırma gerekir. Komut test ortamlarının duracağı diski sorar; WSL kurulu değilse nasıl kurulacağını söyler.");
  case "macos":return translate("macOS 13 veya sonrası gerekir (Apple Silicon önerilir). Komut Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur; Mac'inizdeki klasörler bu makineye bağlanmaz.");
  default:return translate("Ubuntu 24.04, Debian 12 veya daha yenisi gerekir; test ortamları rootless Podman ile çalışır.");
 }
}

export function imageText(image:string){switch(image){case "generic-debian":return translate("Genel (Debian)");case "node-lts":return "Node.js LTS";case "python":return "Python";case "rust":return "Rust";default:return image}}
export function sandboxState(state:string):{tone:Tone;text:string}{
 switch(state){
  case "running":return {tone:"success",text:translate("Çalışıyor")};
  case "ready":return {tone:"info",text:translate("Hazır")};
  case "stopped":return {tone:"muted",text:translate("Durdu")};
  case "creating":return {tone:"warning",text:translate("Oluşturuluyor…")};
  case "resetting":return {tone:"warning",text:translate("Sıfırlanıyor…")};
  case "deleting":return {tone:"warning",text:translate("Siliniyor…")};
  case "error":return {tone:"danger",text:translate("Hata")};
  default:return {tone:"muted",text:state};
 }
}
/** "oauth:claude" → "AI (Claude)"; people as actorText shows them. */
const creatorText=(s:string)=>{const m=/^oauth:(.+)$/.exec(s);return m?translate("Yapay zekâ")+" ("+m[1]!.charAt(0).toUpperCase()+m[1]!.slice(1)+")":actorText(s)};
const gb=(mb:number)=>(mb/1024).toLocaleString(undefined,{maximumFractionDigits:1})+" GB";

type Pending={op:"start"|"stop"|"reset"|"delete";item:SandboxItem}|{op:"autonomy";item:SandboxItem}|{op:"create"};

export function DeviceSandboxes({deviceId,deviceName,platform,account}:{deviceId:string;deviceName:string;platform?:string|null;account:Account|null}){
 useLocale();
 const isAdmin=roleAtLeast(account?.role,"admin")||account?.global===true;
 const isOperator=roleAtLeast(account?.role,"operator")||account?.global===true;
 const [data,setData]=useState<SandboxList|null>(null);
 const [error,setError]=useState("");
 const [loading,setLoading]=useState(false);
 const [notice,setNotice]=useState("");
 const [pending,setPending]=useState<Pending|null>(null);
 const [busy,setBusy]=useState(false);
 const [copied,setCopied]=useState(false);
 const copyCommand=async()=>{try{await navigator.clipboard.writeText(enableCommand(platform));setCopied(true);setTimeout(()=>setCopied(false),2000)}catch{/* clipboard unavailable */}};
 const load=useCallback(async()=>{setLoading(true);setError("");try{setData(await getSandboxes(deviceId))}catch(e){setError(errorMessage(e))}finally{setLoading(false)}},[deviceId]);
 useEffect(()=>{setData(null);void load()},[load]);
 const [install,setInstall]=useState<InstallRun|null>(()=>savedInstall(deviceId));
 const [now,setNow]=useState(Date.now());
 useEffect(()=>{setInstall(savedInstall(deviceId))},[deviceId]);
 const keepInstall=(run:InstallRun|null)=>{setInstall(run);try{run?localStorage.setItem(installKey(deviceId),JSON.stringify(run)):localStorage.removeItem(installKey(deviceId))}catch{/* storage unavailable */}};
 const installPlatform=installablePlatform(platform);
 const installing=!!install&&!install.failure&&(!install.status||install.status.state==="running");
 // Poll the installer every 10 s; after it succeeds, the list every 20 s until the agent reports the service.
 useEffect(()=>{
  if(!install||install.failure||install.status?.state==="failed")return;
  if(install.status?.state==="succeeded"){
   if(data?.enabled){keepInstall(null);return}
   const t=setInterval(()=>void load(),20000);return()=>clearInterval(t);
  }
  let active=true;
  const tick=async()=>{try{const st=await sandboxInstallState(deviceId,install.taskId);if(active)keepInstall({...install,status:st})}catch(e){if(active){const m=errorMessage(e);keepInstall({...install,failure:/task not found/i.test(m)?translate("Kurulum görevi bulunamadı (ajan yeniden başlamış olabilir). Tekrar deneyin."):m})}}};
  const t=setInterval(()=>void tick(),10000);const clock=setInterval(()=>setNow(Date.now()),15000);void tick();
  return()=>{active=false;clearInterval(t);clearInterval(clock)};
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[install?.taskId,install?.status?.state,install?.failure,data?.enabled,deviceId]);
 const beginInstall=async()=>{
  const text=installPlatform==="windows"
   ?translate("Test ortamları bu cihaza kurulsun mu?")+"\n"+translate("WECOMMANDER kendi WSL2 dağıtımını en çok boş alanı olan diske kurar ve içine Ubuntu ile Podman indirir (yaklaşık 1–2 GB). Windows sürücüleri bu dağıtıma bağlanmaz. Gerekirse WSL ayarlarında cgroup v2 açılır ve WSL yeniden başlatılır. 10–20 dakika sürebilir.")
   :translate("Test ortamları bu cihaza kurulsun mu?")+"\n"+translate("WECOMMANDER gerekirse Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur (Ubuntu ve Podman indirilir, birkaç GB). Mac'inizdeki klasörler bu makineye bağlanmaz. 10–20 dakika sürebilir.");
  if(!await askConfirm(text))return;
  setError("");
  try{const r=await startSandboxInstall(deviceId);keepInstall({taskId:r.taskId,startedAt:r.startedAt});setNow(Date.now())}
  catch(e){const m=errorMessage(e);setError(m==="device_offline"?translate("Cihaz çevrimdışı."):m==="already_enabled"?translate("Test ortamları bu cihazda zaten açık."):m)}
 };
 const installFailed=install?.failure??(install?.status?.state==="failed"?(install.status.error||translate("Kurulum tamamlanamadı.")):null);
 const installOutput=install?.status?.output??"";
 const items=data?.sandboxes??[];
 const limits=data?.limits;
 const full=!!limits&&limits.used>=limits.count;

 const run=async()=>{
  if(!pending||pending.op==="create")return;
  setBusy(true);setError("");setNotice("");
  try{
   if(pending.op==="autonomy"){
    await setAutonomy(pending.item.id,pending.item.autonomy==="inside_sandbox"?"ask":"inside_sandbox");
    setNotice(pending.item.autonomy==="inside_sandbox"?translate("Artık her komut için onay sorulacak."):translate("Yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırabilir."));
   }else{
    await sandboxAction(deviceId,pending.item.id,pending.op);
    setNotice(pending.op==="start"?translate("Test ortamı başlatıldı."):pending.op==="stop"?translate("Test ortamı durduruldu."):pending.op==="reset"?translate("Test ortamı ilk haline döndürüldü."):translate("Test ortamı silindi."));
   }
   setPending(null);await load();
  }catch(e){setError(errorMessage(e))}finally{setBusy(false)}
 };

 return <div className="grid gap-4">
  <div className="flex flex-wrap items-end justify-between gap-3">
   <div><h2 className="text-lg font-bold">{translate("Test ortamları")}</h2><p className="text-sm muted mt-1">{translate("Yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlar.")}</p></div>
   <div className="flex gap-2">
    <Button size="sm" variant="outline" onClick={()=>void load()} disabled={loading}><RefreshCw className={"size-4"+(loading?" animate-spin":"")}/>{translate("Yenile")}</Button>
    {data?.enabled&&isAdmin&&<Button size="sm" onClick={()=>setPending({op:"create"})} disabled={full}><Plus className="size-4"/>{translate("Yeni test ortamı")}</Button>}
   </div>
  </div>
  {notice&&<Alert tone="success">{notice}</Alert>}
  {error&&<Alert tone="danger" title={translate("İşlem yapılamadı.")}>{error}</Alert>}
  {!data&&!error&&<Spinner/>}
  {data&&!data.enabled&&<Card><CardContent className="py-8 text-center">
   <h3 className="text-base font-bold">{translate("Bu bilgisayarda test ortamları henüz açık değil")}</h3>
   {installPlatform&&isAdmin?<>
    <p className="text-sm muted mt-2 max-w-xl mx-auto">{translate("Test ortamları, yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlardır.")}</p>
    {!install&&<Button className="mt-5" onClick={()=>void beginInstall()}><ShieldCheck className="size-4"/>{translate("Bu cihazda kur")}</Button>}
    {installing&&<div className="mt-5 mx-auto max-w-xl grid gap-2 justify-items-center" aria-live="polite"><Spinner/><b>{fmt(translate("Kuruluyor… {0} dk"),Math.max(0,Math.floor((now-Date.parse(install!.startedAt))/60000)))}</b><span className="text-xs muted">{translate("Bu sayfayı kapatabilirsiniz; kurulum cihazda sürer.")}</span></div>}
    {install?.status?.state==="succeeded"&&<Alert tone="success" className="mt-5 text-left">{translate("Kurulum tamamlandı. Uygulama birkaç dakika içinde test ortamlarını gösterecek.")}</Alert>}
    {installFailed&&<div className="mt-5 mx-auto max-w-xl grid gap-3 text-left">
     <Alert tone="danger" title={translate("Kurulum tamamlanamadı.")}>{/wsl_missing/.test(installOutput+installFailed)?translate("WSL bu bilgisayarda kurulu değil. Yönetici olarak açılmış PowerShell'de 'wsl --install --no-distribution' çalıştırıp bilgisayarı yeniden başlatın, sonra tekrar deneyin."):installFailed}</Alert>
     {installOutput&&<pre className="max-h-64 overflow-auto rounded-lg bg-[var(--subtle-surface)] p-3 text-xs font-mono whitespace-pre-wrap select-text">{outputTail(installOutput)}</pre>}
     <Button variant="outline" className="justify-self-center" onClick={()=>{keepInstall(null);void beginInstall()}}><RefreshCw className="size-4"/>{translate("Tekrar dene")}</Button>
    </div>}
    <p className="text-xs muted mt-6 max-w-xl mx-auto">{translate("Ya da bu komutu cihazda kendiniz çalıştırın:")}</p>
   </>:<p className="text-sm muted mt-2 max-w-xl mx-auto">{translate("Test ortamları, yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlardır. Açmak için bilgisayarın sahibi bir kez şu komutu çalıştırır:")}</p>}
   <div className="mt-4 mx-auto flex max-w-xl items-center gap-2">
    <code className="block min-w-0 flex-1 text-left text-xs overflow-x-auto whitespace-nowrap rounded-lg bg-[var(--subtle-surface)] px-3 py-2 font-mono">{enableCommand(platform)}</code>
    <Button size="sm" variant="outline" onClick={()=>void copyCommand()}><Copy className="size-4"/>{copied?translate("Kopyalandı"):translate("Kopyala")}</Button>
   </div>
   <p className="text-xs muted mt-3 max-w-xl mx-auto">{enableNote(platform)}</p>
  </CardContent></Card>}
  {data?.enabled&&<>
   {limits&&<div className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--stroke)] bg-[var(--surface)] px-4 py-3">
    <span className="text-sm muted"><strong className="text-[var(--text)]">{fmt(translate("{0} / {1} test ortamı kullanılıyor"),limits.used,limits.count)}</strong> · {fmt(translate("ortam başına en çok {0} GB"),limits.diskGb)}</span>
    <div className="h-1.5 min-w-[140px] flex-1 overflow-hidden rounded-full bg-[var(--subtle-surface)]"><i className="block h-full rounded-full bg-[var(--accent)]" style={{width:Math.min(100,limits.count?limits.used/limits.count*100:100)+"%"}}/></div>
    {full&&<span className="text-xs text-[var(--warning)]">{translate("Planınızın sınırına ulaştınız; yenisi için birini silin ya da planınızı yükseltin.")}</span>}
   </div>}
   {!items.length?<EmptyState title={translate("Bu cihazda henüz test ortamı yok.")} description={isAdmin?translate("Yeni bir test ortamı oluşturabilir ya da yapay zekâdan isteyebilirsiniz; yapay zekânın isteği onayınıza gelir."):undefined}/>:
   <div className="grid gap-3 md:grid-cols-2">{items.map(s=>{
    const st=sandboxState(s.state);
    const running=s.state==="running";
    const settled=["ready","stopped","running","error"].includes(s.state);
    return <Card key={s.id}><CardContent className="grid gap-3 pt-5">
     <div className="flex items-start justify-between gap-3"><strong className="text-base break-words min-w-0">{s.name}</strong><StatusPill tone={st.tone}>{st.text}</StatusPill></div>
     <div className="flex flex-wrap gap-1.5 text-xs">
      <span className="rounded-md bg-[var(--subtle-surface)] px-2 py-0.5 muted">{imageText(s.image)}</span>
      <span className="rounded-md bg-[var(--subtle-surface)] px-2 py-0.5 muted">{s.network==="packages"?translate("İnternet: yalnızca paket kurulumu"):translate("İnternet: kapalı")}</span>
      {(s.createdBy||s.createdAt)&&<span className="rounded-md bg-[var(--subtle-surface)] px-2 py-0.5 muted">{[s.createdBy?fmt(translate("Oluşturan: {0}"),creatorText(s.createdBy)):"",s.createdAt?ago(new Date(s.createdAt*1000).toISOString()):""].filter(Boolean).join(" · ")}</span>}
     </div>
     <div className="grid grid-cols-3 gap-2 text-sm">
      <div><b className="block">{fmt(translate("{0} CPU"),s.limits.cpus)}</b><span className="text-xs muted">{translate("işlemci sınırı")}</span></div>
      <div><b className="block">{gb(s.limits.memoryMb)}</b><span className="text-xs muted">{translate("bellek sınırı")}</span></div>
      <div><b className="block">{(s.diskUsedBytes!=null?bytesText(s.diskUsedBytes):"—")+" / "+s.limits.diskGb+" GB"}</b><span className="text-xs muted">{translate("disk")}</span></div>
     </div>
     {s.state==="error"&&s.stateDetail&&<p className="rounded-lg bg-[var(--danger-soft)] px-3 py-2 text-sm text-[var(--danger)] break-words">{s.stateDetail}</p>}
     <button type="button" role="switch" aria-checked={s.autonomy==="inside_sandbox"} disabled={!isAdmin} onClick={()=>setPending({op:"autonomy",item:s})}
      className="flex items-start gap-3 rounded-lg bg-[var(--subtle-surface)] px-3 py-2.5 text-left disabled:cursor-default">
      <span aria-hidden="true" className={cn("relative mt-0.5 h-5 w-9 flex-none rounded-full transition-colors",s.autonomy==="inside_sandbox"?"bg-[var(--accent)]":"bg-[var(--stroke)]")}><span className={cn("absolute top-[3px] size-3.5 rounded-full transition-all",s.autonomy==="inside_sandbox"?"left-[19px] bg-[var(--accent-ink)]":"left-[3px] bg-[var(--text)]")}/></span>
      <span className="min-w-0"><b className="block text-sm">{s.autonomy==="inside_sandbox"?translate("Yapay zekâ bu ortamda onaysız komut çalıştırabilir"):translate("Her komut için onay sorulur")}</b>
       <small className="block text-xs muted">{s.autonomy==="inside_sandbox"?translate("Yalnızca bu ortamın içinde. Bilgisayarın dosyalarına erişemez. Oluşturma, sıfırlama ve silme her zaman onayınızı ister."):translate("Açarsanız yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırır.")}{!isAdmin?" "+translate("Bunu yalnızca yöneticiler değiştirebilir."):""}</small></span>
     </button>
     <div className="flex flex-wrap gap-2">
      {isOperator&&!running&&<Button size="sm" disabled={!settled||s.state==="error"} onClick={()=>setPending({op:"start",item:s})}>{translate("Başlat")}</Button>}
      {isOperator&&running&&<Button size="sm" variant="outline" onClick={()=>setPending({op:"stop",item:s})}>{translate("Durdur")}</Button>}
      {isAdmin&&<Button size="sm" variant="outline" disabled={!settled} onClick={()=>setPending({op:"reset",item:s})}>{translate("Sıfırla")}</Button>}
      {isAdmin&&<Button size="sm" variant="ghost" className="text-[var(--danger)]" onClick={()=>setPending({op:"delete",item:s})}>{translate("Sil")}</Button>}
     </div>
    </CardContent></Card>})}</div>}
   <p className="text-xs muted flex items-center gap-1.5"><ShieldCheck className="size-3.5" aria-hidden="true"/>{translate("Ortamlar bilgisayarınızın dosyalarını görmez; içinde ne çalışırsa yalnızca o ortamı etkiler.")}</p>
  </>}

  <Dialog open={!!pending&&pending.op!=="create"} onOpenChange={o=>{if(!o&&!busy)setPending(null)}}><DialogContent>
   {pending&&pending.op!=="create"&&<>
    <DialogTitle className="text-lg font-bold pr-8">{pending.op==="autonomy"?(pending.item.autonomy==="inside_sandbox"?translate("Her komut için onay sorulsun mu?"):translate("Yapay zekâ bu ortamda onaysız komut çalıştırabilsin mi?"))
     :pending.op==="start"?translate("Test ortamı başlatılsın mı?"):pending.op==="stop"?translate("Test ortamı durdurulsun mu?"):pending.op==="reset"?translate("Test ortamı sıfırlansın mı?"):translate("Test ortamı silinsin mi?")}</DialogTitle>
    <DialogDescription className="text-sm muted mt-2"><strong className="text-[var(--text)]">{pending.item.name}</strong> · {deviceName}<br/>
     {pending.op==="autonomy"?(pending.item.autonomy==="inside_sandbox"?translate("Yapay zekânın bu ortamdaki her komutu yine onayınıza gelir."):translate("Komutlar yalnızca bu ortamın içinde çalışır; bilgisayarınızın dosyalarına, diğer ortamlara ve ağa (izin vermediyseniz) erişemez. Oluşturma, sıfırlama ve silme her zaman onayınızı ister. İstediğiniz an kapatabilirsiniz."))
      :pending.op==="reset"?translate("Ortamdaki bütün dosyalar silinir ve ortam oluşturulduğu haline döner. Bu geri alınamaz.")
      :pending.op==="delete"?translate("Ortam ve içindeki bütün dosyalar silinir. Bu geri alınamaz.")
      :pending.op==="stop"?translate("Ortamda çalışan her şey durur; dosyalar kalır."):translate("Ortam çalışmaya başlar; yapay zekâ içinde komut çalıştırabilir.")}</DialogDescription>
    <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={()=>setPending(null)} disabled={busy}>{translate("Vazgeç")}</Button>
     <Button variant={pending.op==="delete"||pending.op==="reset"?"danger":"default"} onClick={()=>void run()} disabled={busy}>{busy?<Spinner label={translate("Gönderiliyor…")}/>:pending.op==="autonomy"?(pending.item.autonomy==="inside_sandbox"?translate("Onay sorulsun"):translate("İzin ver")):pending.op==="start"?translate("Başlat"):pending.op==="stop"?translate("Durdur"):pending.op==="reset"?translate("Sıfırla"):translate("Sil")}</Button></div>
   </>}
  </DialogContent></Dialog>

  {pending?.op==="create"&&<CreateDialog deviceId={deviceId} deviceName={deviceName} maxDiskGb={limits?.diskGb??20} onClose={()=>setPending(null)} onCreated={()=>{setPending(null);setNotice(translate("Test ortamı oluşturuldu. Başlatınca kullanılabilir."));void load()}}/>}
 </div>;
}

const SIZES=[{key:"small" as const,label:"Küçük",cpus:1,memoryMb:2048,diskGb:10},{key:"medium" as const,label:"Orta",cpus:2,memoryMb:4096,diskGb:20}];
const IMAGES:{key:SandboxImage;hint:string}[]=[{key:"generic-debian",hint:"Temel Linux araçları"},{key:"node-lts",hint:"Web ve JavaScript"},{key:"python",hint:"Betikler ve veri"},{key:"rust",hint:"Derlenen projeler"}];

function CreateDialog({deviceId,deviceName,maxDiskGb,onClose,onCreated}:{deviceId:string;deviceName:string;maxDiskGb:number;onClose:()=>void;onCreated:()=>void}){
 const [name,setName]=useState(translate("Test ortamım"));
 const [image,setImage]=useState<SandboxImage>("node-lts");
 const [size,setSize]=useState<"small"|"medium">(maxDiskGb>=20?"medium":"small");
 const [network,setNetwork]=useState<"none"|"packages">("none");
 const [storage,setStorage]=useState<StorageCandidate[]|null>(null);
 const [root,setRoot]=useState("");
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 useEffect(()=>{getSandboxStorage(deviceId).then(r=>{const usable=r.candidates.filter(c=>c.prepared&&!c.refused);setStorage(usable);setRoot(usable[0]?.mountPoint??"")}).catch(e=>{setStorage([]);setError(errorMessage(e))})},[deviceId]);
 const submit=async()=>{setBusy(true);setError("");try{await createSandbox(deviceId,{name:name.trim(),image,storageRoot:root,size,network});onCreated()}catch(e){setError(errorMessage(e))}finally{setBusy(false)}};
 const tile=(on:boolean)=>cn("rounded-xl border px-3 py-2.5 text-left text-sm",on?"border-[var(--accent)] ring-1 ring-[var(--accent)] bg-[var(--surface-2)]":"border-[var(--stroke)] bg-[var(--surface)] hover:bg-[var(--hover)]");
 return <Dialog open onOpenChange={o=>{if(!o&&!busy)onClose()}}><DialogContent className="w-[min(94vw,560px)] max-h-[92vh] overflow-y-auto">
  <DialogTitle className="text-lg font-bold pr-8">{translate("Yeni test ortamı")}</DialogTitle>
  <DialogDescription className="text-sm muted mt-1">{fmt(translate("{0} üzerinde, yalıtılmış bir Linux ortamı"),deviceName)}</DialogDescription>
  <div className="grid gap-4 mt-5">
   <label className="grid gap-1.5 text-sm font-semibold">{translate("Ad")}<Input value={name} maxLength={80} onChange={e=>setName(e.target.value)}/></label>
   <div className="grid gap-1.5"><span className="text-sm font-semibold">{translate("Şablon")}</span>
    <div role="radiogroup" aria-label={translate("Şablon")} className="grid grid-cols-2 gap-2">{IMAGES.map(i=><button key={i.key} type="button" role="radio" aria-checked={image===i.key} onClick={()=>setImage(i.key)} className={tile(image===i.key)}><b className="block">{imageText(i.key)}</b><span className="text-xs muted">{translate(i.hint)}</span></button>)}</div></div>
   <div className="grid gap-1.5"><span className="text-sm font-semibold">{translate("Boyut")}</span>
    <div role="radiogroup" aria-label={translate("Boyut")} className="grid grid-cols-2 gap-2">{SIZES.map(z=><button key={z.key} type="button" role="radio" aria-checked={size===z.key} disabled={z.diskGb>maxDiskGb} onClick={()=>setSize(z.key)} className={cn(tile(size===z.key),"disabled:opacity-50")}><b className="block">{translate(z.label)}</b><span className="text-xs muted">{fmt(translate("{0} CPU · {1} · {2} GB disk"),z.cpus,gb(z.memoryMb),z.diskGb)}</span></button>)}</div></div>
   <div className="grid gap-1.5"><span className="text-sm font-semibold">{translate("İnternet")}</span>
    <div role="radiogroup" aria-label={translate("İnternet")} className="grid gap-2">{([["none",translate("Kapalı"),translate("En güvenlisi")],["packages",translate("Paket kurulumu için açık"),translate("npm, pip, apt gibi")]] as const).map(([k,l,h])=><button key={k} type="button" role="radio" aria-checked={network===k} onClick={()=>setNetwork(k)} className={tile(network===k)}><b>{l}</b> <span className="text-xs muted">— {h}</span></button>)}</div></div>
   <div className="grid gap-1.5"><span className="text-sm font-semibold">{translate("Depolama")}</span>
    {storage===null?<Spinner/>:!storage.length?<p className="text-sm text-[var(--warning)]">{translate("Hazırlanmış bir disk yok. Bilgisayarın sahibi kurulum komutunu --storage ile bir disk göstererek çalıştırmalı.")}</p>:
    <select className="h-10 rounded-lg border border-[var(--stroke)] bg-[var(--input)] px-3 text-sm" value={root} onChange={e=>setRoot(e.target.value)} aria-label={translate("Depolama")}>{storage.map(c=><option key={c.mountPoint} value={c.mountPoint}>{c.mountPoint+" · "+fmt(translate("{0} boş"),bytesText(c.freeBytes))}</option>)}</select>}</div>
   <p className="text-xs muted flex gap-1.5"><ShieldCheck className="size-3.5 mt-0.5 flex-none" aria-hidden="true"/>{translate("Ortam bilgisayarınızın dosyalarını görmez. İçinde ne çalışırsa yalnızca bu ortamı etkiler; istediğiniz an sıfırlayabilir ya da silebilirsiniz.")}</p>
   {error&&<Alert tone="danger">{error}</Alert>}
  </div>
  <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={onClose} disabled={busy}>{translate("Vazgeç")}</Button><Button onClick={()=>void submit()} disabled={busy||!name.trim()||!root}>{busy?<Spinner label={translate("Oluşturuluyor…")}/>:translate("Oluştur")}</Button></div>
 </DialogContent></Dialog>;
}
