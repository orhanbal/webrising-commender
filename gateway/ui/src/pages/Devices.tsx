import {useEffect,useMemo,useState} from "react";
import {askConfirm} from "../components/confirm";
import { t as translate,useLocale } from "../i18n";
import {ArrowRight,Check,Clock3,Copy,Info,Monitor,MoreHorizontal,Plus,RefreshCw,Search,Server,ShieldCheck,Wifi,WifiOff,Trash2} from "../components/icons";
import {api,type Account} from "../api";
import {Badge,Button,Card,CardContent,CardHeader,CardTitle,Dialog,DialogContent,DialogDescription,DialogTitle,Input} from "../components/ui";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";
import {AiPermissionsDialog,PermissionBadges,sshSubject,type PermissionDevice,type SshPermissionTarget} from "./AiPermissions";
import {DeviceDetail,deviceStatus,presenceSummary,updateButton,updateLine,type DetailDevice} from "./DeviceDetail";
import {RemovalsCard} from "./Proposals";
import {updateRunning} from "../api-operations";

type ManagedDevice=PermissionDevice&DetailDevice&{revoked_at?:string|null;agent_version?:string|null;capabilities?:string[]|null};
export function DevicesPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const [devices,setDevices]=useState<ManagedDevice[]>([]);
 const [loading,setLoading]=useState(false);
 const [filter,setFilter]=useState(new URLSearchParams(location.search).get("search")||"");
 const [showRevoked,setShowRevoked]=useState(false);
 const [error,setError]=useState("");
 const [info,setInfo]=useState("");
 const [pairOpen,setPairOpen]=useState(false);
 const [pairCode,setPairCode]=useState("");
 const [expiresAt,setExpiresAt]=useState<number|null>(null);
 const [pairBusy,setPairBusy]=useState(false);
 const [selected,setSelected]=useState<ManagedDevice|null>(null);
 // Device detail: /devices?device=<id> (back and forward follow it).
 const [detailId,setDetailId]=useState<string|null>(new URLSearchParams(location.search).get("device"));
 useEffect(()=>{const sync=()=>{if(location.pathname==="/devices")setDetailId(new URLSearchParams(location.search).get("device"))};window.addEventListener("popstate",sync);return()=>window.removeEventListener("popstate",sync)},[]);
 const openDetail=(id:string|null)=>{history.pushState(null,"",id?"/devices?device="+encodeURIComponent(id):"/devices");setDetailId(id);window.scrollTo({top:0,behavior:"instant"})};
 const detail=devices.find(d=>d.id===detailId)??null;
 const [permissionsId,setPermissionsId]=useState<string|null>(new URLSearchParams(location.search).get("permissions"));
 const permissionsDevice=devices.find(d=>d.id===permissionsId&&!d.revoked_at)??null;
 // Saved SSH servers shared with remote AI through this user's computers
 // (Hybrid Access): the same AI permissions, grouped by computer.
 const [sshTargets,setSshTargets]=useState<SshPermissionTarget[]>([]);
 const permissionsSsh=sshTargets.find(t=>t.target_id===permissionsId)??null;
 const sshGroups=useMemo(()=>{const groups=new Map<string,SshPermissionTarget[]>();for(const t of sshTargets)groups.set(t.center_id,[...(groups.get(t.center_id)??[]),t]);return [...groups.values()]},[sshTargets]);
 const [name,setName]=useState("");
 const [busy,setBusy]=useState(false);
 const canOperator=["operator","admin","owner"].includes(account?.role||"")||account?.global===true;
 const canAdmin=["admin","owner"].includes(account?.role||"")||account?.actor?.startsWith("global:")===true;
 async function load(){
  if(!account)return;
  setLoading(true);setError("");
  try{const data=await api<{items:ManagedDevice[]}>("/api/devices");setDevices(data.items)}
  catch(e){setError(e instanceof Error?e.message:translate("Cihazlar yüklenemedi."))}
  finally{setLoading(false)}
 }
 async function loadSsh(){
  if(!account)return;
  try{setSshTargets((await api<{items:SshPermissionTarget[]}>("/api/ssh-targets")).items)}catch{setSshTargets([])}
 }
 const reload=()=>{void load();void loadSsh()};
 useEffect(()=>{reload();const timer=setInterval(reload,30000);return()=>clearInterval(timer)},[account?.organizationId]);
 const filtered=useMemo(()=>devices.filter(d=>(showRevoked||!d.revoked_at)&&[d.name,d.hostname,d.platform,d.id].some(x=>String(x||"").toLocaleLowerCase("tr").includes(filter.toLocaleLowerCase("tr")))),[devices,filter,showRevoked]);
 const active=devices.filter(d=>!d.revoked_at);
 async function pair(){
  setError("");setPairBusy(true);
  try{
   const data=await api<{pairingCode:string;expiresInSeconds:number}>("/api/pairing",{method:"POST",body:"{}"});
   setPairCode(data.pairingCode);setExpiresAt(Date.now()+data.expiresInSeconds*1000);setPairOpen(true);
  }catch(e){setError(e instanceof Error?e.message:translate("Eşleştirme kodu oluşturulamadı."))}
  finally{setPairBusy(false)}
 }
 async function copyCode(){
  try{await navigator.clipboard.writeText(pairCode);setInfo(translate("Eşleştirme kodu kopyalandı."))}
  catch{setInfo(translate("Kod kopyalanamadı; lütfen manuel kopyalayın."))}
 }
 async function rename(){
  if(!selected||!name.trim()||!canAdmin)return;
  setBusy(true);setError("");
  try{
   await api("/api/devices/"+encodeURIComponent(selected.id),{method:"PATCH",body:JSON.stringify({name:name.trim()})});
   setInfo(translate("Cihaz adı güncellendi."));setSelected(null);await load();
  }catch(e){setError(e instanceof Error?e.message:translate("İşlem başarısız."))}
  finally{setBusy(false)}
 }
 async function disconnect(device:ManagedDevice){
  if(!canOperator||!await askConfirm(device.name+translate(" cihazının bağlantısı kesilsin mi?")))return;
  setBusy(true);setError("");
  try{await api("/api/devices/"+encodeURIComponent(device.id)+"/disconnect",{method:"POST",body:"{}"});setInfo("Cihazın bağlantısı kesildi.");await load()}
  catch(e){setError(e instanceof Error?e.message:translate("Bağlantı kesilemedi."))}
  finally{setBusy(false)}
 }
 async function remove(device:ManagedDevice){
  if(!canAdmin||!device.revoked_at||!await askConfirm(device.name+translate(" kalıcı olarak silinsin mi? Denetim kaydı korunur.")))return;
  setBusy(true);setError("");
  try{await api("/api/devices/"+encodeURIComponent(device.id),{method:"DELETE"});setInfo(translate("Cihaz silindi."));await load()}
  catch(e){setError(e instanceof Error?e.message:translate("Silme işlemi başarısız."))}
  finally{setBusy(false)}
 }
 async function revoke(device:ManagedDevice){
  if(!canAdmin||!await askConfirm(device.name+translate(" kaydı kalıcı olarak iptal edilsin mi? Agent bağlantısı durdurulur.")))return;
  setBusy(true);setError("");
  try{await api("/api/devices/"+encodeURIComponent(device.id)+"/revoke",{method:"POST",body:"{}"});setInfo("Cihaz yetkisi iptal edildi.");await load()}
  catch(e){setError(e instanceof Error?e.message:translate("İptal işlemi başarısız."))}
  finally{setBusy(false)}
 }
 if(detailId&&detail)return <DashboardShell nav={nav} path="/devices" account={account} theme={theme} toggle={toggle} logout={logout}>
  <DeviceDetail device={detail} account={account} nav={nav} onBack={()=>openDetail(null)} onChanged={reload} onPermissions={canAdmin&&!detail.revoked_at?()=>setPermissionsId(detail.id):undefined}/>
  {canAdmin&&<AiPermissionsDialog device={permissionsDevice} onClose={()=>setPermissionsId(null)} onChanged={()=>void load()}/>}
 </DashboardShell>;
 return <DashboardShell nav={nav} path="/devices" account={account} theme={theme} toggle={toggle} logout={logout}>
  <div className="flex items-end justify-between gap-4 flex-wrap"><div><span className="dash-kicker">{translate("ÇALIŞMA ALANI")}</span><h1 className="dash-title mt-2">{translate("Cihazlarım")}<span className="text-[var(--accent)]">.</span></h1><p className="muted text-sm mt-2">{translate("Tüm cihazlarını tek yerden yönet, bağlantı durumlarını izle.")}</p></div><div className="flex gap-2"><Button variant="outline" onClick={reload} disabled={loading||!account}><RefreshCw size={17} className={loading?"animate-spin":""}/> {translate("Yenile")}</Button><Button disabled={!account||!canOperator||pairBusy} onClick={()=>void pair()}><Plus size={18}/> {translate("Cihaz Ekle")}</Button></div></div>
  {error&&<div className="form-error mt-6" role="alert">{error}</div>}
  {info&&<div role="status" className="form-success mt-6 flex items-center justify-between">{info}<button onClick={()=>setInfo("")} aria-label={translate("Bildirimi kapat")}>×</button></div>}
  {!account&&!checking&&<Card className="p-6 mt-6"><h2 className="font-semibold">{translate("Cihazlarınızı görmek için giriş yapın")}</h2><p className="muted text-sm mt-1">{translate("Cihazlar ve erişim kodları yalnızca yetkili hesaplarla gösterilir.")}</p><Button className="mt-4" onClick={()=>nav("/login")}>{translate("Giriş yap")} <ArrowRight size={16}/></Button></Card>}
  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-7">{[{t:translate("Toplam cihaz"),v:active.length,icon:Monitor},{t:translate("Çevrimiçi"),v:active.filter(x=>x.online).length,icon:Wifi},{t:translate("Çevrimdışı"),v:active.filter(x=>!x.online).length,icon:WifiOff},{t:translate("Bağlantısı kapalı"),v:devices.filter(x=>x.revoked_at).length,icon:ShieldCheck}].map(s=><Card className="p-5" key={s.t}><s.icon className="text-[var(--accent)] size-5"/><p className="muted text-xs mt-3">{s.t}</p><strong className="text-2xl">{account?s.v:"—"}</strong></Card>)}</div>
  <Card className="mt-5"><CardHeader className="flex flex-col sm:flex-row justify-between gap-4 sm:items-center"><div><CardTitle>{translate("Bağlı Makineler")}</CardTitle><p className="muted text-sm mt-1">{translate("Yetkili cihazların ve durumları")}</p></div><div className="flex gap-2 items-center"><div className="relative"><Search size={16} className="absolute left-3 top-3 text-[var(--muted)]"/><Input aria-label={translate("Cihaz ara")} className="pl-10 h-10" placeholder={translate("Cihaz ara…")} value={filter} onChange={e=>setFilter(e.target.value)}/></div></div></CardHeader>
  <CardContent><label className="flex items-center gap-2 text-xs muted mb-3"><input type="checkbox" checked={showRevoked} onChange={e=>setShowRevoked(e.target.checked)}/> {translate("İptal edilmiş kayıtları göster")}</label>
  {!filtered.length?<div className="py-15 text-center"><Monitor className="mx-auto size-11 text-[var(--faint)]"/><h3 className="font-semibold mt-3">{account?translate("Eşleşen cihaz bulunamadı"):translate("Giriş yaparak cihazlarını görüntüle")}</h3><p className="muted text-sm mt-1">{account?translate("Eşleştirme koduyla yeni cihaz ekleyebilirsiniz."):translate("Cihazlarınıza güvenli erişmek için hesabınızı açın.")}</p></div>:
   <div className="divide-y divide-[var(--stroke)]">{filtered.map(d=><div key={d.id} className="py-4 flex flex-wrap sm:flex-nowrap items-center gap-3">
    <div className="size-11 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)]"><Monitor size={21}/></div>
    <div className="flex-1 min-w-[145px]"><button type="button" className="text-left font-semibold text-sm hover:text-[var(--accent)]" onClick={()=>openDetail(d.id)}>{d.name}</button><small className="muted block text-xs mt-1 truncate">{d.platform||"Sistem"} · {d.hostname||d.id.slice(0,8)} · {d.agent_version||translate("Agent sürümü bilinmiyor")}</small><DeviceHints device={d} canUpdate={canAdmin}/></div>
    <Badge className={d.revoked_at?"text-[var(--danger)]":d.online?"text-[var(--success)]":d.state==="booted"?"text-[var(--warning)]":""}>● {deviceStatus(d).text}</Badge>
    {!d.revoked_at&&d.trust_level&&<PermissionBadges device={d} onOpen={canAdmin?()=>setPermissionsId(d.id):undefined}/>}
    <div className="flex flex-wrap gap-2 sm:ml-auto">{canAdmin&&!d.revoked_at&&<Button size="sm" variant="outline" onClick={()=>setPermissionsId(d.id)}><ShieldCheck size={15}/> {translate("Yapay zekâ yetkileri")}</Button>}<Button size="sm" variant="outline" onClick={()=>openDetail(d.id)}>{translate("Ayrıntılar")}</Button><Button size="sm" variant="outline" onClick={()=>nav("/terminal?device="+encodeURIComponent(d.id))} disabled={!!d.revoked_at}>{translate("Yönet")} <ArrowRight size={15}/></Button>
     {canAdmin&&!d.revoked_at&&<Button size="sm" variant="ghost" onClick={()=>{setSelected(d);setName(d.name)}} aria-label={d.name+" düzenle"}><MoreHorizontal size={17}/></Button>}
     {canAdmin&&d.revoked_at&&<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void remove(d)} aria-label={translate("Sil")+": "+d.name}><Trash2 size={16}/>{translate("Sil")}</Button>}
    </div>
   </div>)}</div>}
  </CardContent></Card>
  {account&&<div className="mt-5"><RemovalsCard account={account} onNotice={m=>{setInfo(m);void load()}}/></div>}
  <div className="mt-5 flex items-start gap-3 p-4 rounded-xl border border-[var(--stroke)] bg-[var(--surface)]"><Info size={18} className="shrink-0 text-[var(--accent)]"/><p className="text-sm muted">{translate("Eşleştirme kodları 10 dakika geçerlidir. Terminal ve dosya erişimi cihazdaki ajan ve kullanıcı yetkilerine bağlıdır. Kritik işlemler ayrıca onay gerektirir.")}</p></div>
  {sshGroups.length>0&&<Card className="mt-5"><CardHeader><CardTitle>{translate("SSH sunucuları")}</CardTitle><p className="muted text-sm mt-1">{translate("Bilgisayarındaki WECOMMANDER üzerinden uzak yapay zekâyla paylaştığın kayıtlı sunucular. Yalnızca sen görürsün.")}</p></CardHeader>
   <CardContent className="grid gap-5">{sshGroups.map(group=><div key={group.length?group[0]!.center_id:"none"}>
    <h3 className="text-xs font-semibold muted flex items-center gap-2"><Monitor size={14}/> {group[0]!.center_name} <Badge className={group[0]!.online?"text-[var(--success)]":""}>{group[0]!.online?translate("● Çevrimiçi"):translate("● Çevrimdışı")}</Badge></h3>
    <div className="divide-y divide-[var(--stroke)] mt-1">{group.map(t=><div key={t.target_id} className="py-3 flex flex-wrap sm:flex-nowrap items-center gap-3">
     <div className="size-10 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)]"><Server size={19}/></div>
     <div className="flex-1 min-w-[145px]"><strong className="text-sm">{t.name}</strong><small className="muted block text-xs mt-1">SSH · {t.preset==="readonly"?translate("Salt okunur"):translate("Değişikliğe açık")}{t.sudo==="sudoers"?" · sudo":""}</small></div>
     <PermissionBadges device={sshSubject(t)} onOpen={canAdmin?()=>setPermissionsId(t.target_id):undefined}/>
     {canAdmin&&<div className="flex gap-2 sm:ml-auto"><Button size="sm" variant="outline" onClick={()=>setPermissionsId(t.target_id)}><ShieldCheck size={15}/> {translate("Yapay zekâ yetkileri")}</Button></div>}
    </div>)}</div>
   </div>)}</CardContent></Card>}
  {canAdmin&&<AiPermissionsDialog device={permissionsDevice} onClose={()=>setPermissionsId(null)} onChanged={()=>void load()}/>}
  {canAdmin&&<AiPermissionsDialog kind="ssh" device={permissionsSsh?sshSubject(permissionsSsh):null} onClose={()=>setPermissionsId(null)} onChanged={()=>void loadSsh()}/>}
  <Dialog open={pairOpen} onOpenChange={setPairOpen}><DialogContent><DialogTitle className="text-xl font-bold">{translate("Yeni cihaz eşleştir")}</DialogTitle><DialogDescription className="text-sm muted mt-2">{translate("Cihazınıza WECOMMANDER Agent kurduktan sonra bu tek kullanımlık eşleştirme kodunu cihazdaki agent'a girin.")}</DialogDescription><div className="border border-[var(--stroke)] bg-[var(--subtle-surface)] rounded-xl p-4 mt-6"><small className="muted">{translate("Eşleştirme kodu")}</small><div className="flex gap-2 items-center mt-2"><code className="font-mono text-sm break-all select-all flex-1">{pairCode}</code><Button variant="outline" size="icon" aria-label={translate("Eşleştirme kodunu kopyala")} onClick={()=>void copyCode()}><Copy size={17}/></Button></div></div><p className="text-xs muted mt-4 flex gap-2 items-center"><Clock3 size={14}/> {expiresAt&&Date.now()<expiresAt?translate("10 dakika geçerli"):translate("Kodun süresi dolmuş olabilir; yeni kod oluşturun.")}</p><Button className="w-full mt-5" onClick={()=>setPairOpen(false)}>{translate("Tamam")}</Button></DialogContent></Dialog>
  <Dialog open={!!selected} onOpenChange={open=>{if(!open)setSelected(null)}}><DialogContent><DialogTitle className="text-xl font-bold">{translate("Cihazı yönet")}</DialogTitle><DialogDescription className="text-sm muted mt-1">{translate("Cihaz adını değiştirin veya erişimini yönetin.")}</DialogDescription><form onSubmit={e=>{e.preventDefault();void rename()}} className="mt-6 grid gap-3"><label className="text-sm font-semibold">{translate("Cihaz adı")}<Input className="mt-2" value={name} onChange={e=>setName(e.target.value)} maxLength={120} required/></label><Button type="submit" disabled={busy||!name.trim()}>{translate("Kaydet")} <Check size={16}/></Button></form><div className="border-t border-[var(--stroke)] mt-5 pt-4 grid gap-2"><Button variant="outline" disabled={busy||!selected?.online} onClick={()=>selected&&void disconnect(selected)}>{translate("Bağlantıyı kes")}</Button><Button variant="danger" disabled={busy} onClick={()=>{if(selected){const device=selected;setSelected(null);void revoke(device)}}}>{translate("Cihaz yetkisini iptal et")}</Button></div></DialogContent></Dialog>
 </DashboardShell>
}

/** The card's second line, as the apps' device card: "Açık, oturum açılmadı" with its health,
 *  an old record of a re-enrolled machine, an update that waits for the device, a running
 *  update, "Güncelleme var" or "Store'da güncel". */
function DeviceHints({device:d,canUpdate}:{device:ManagedDevice;canUpdate:boolean}){
 if(d.revoked_at)return null;
 const hints:{text:string;tone:string}[]=[];
 if(d.state==="booted"&&!d.online){const p=presenceSummary(d.presence);if(p)hints.push({text:p,tone:"text-[var(--warning)]"})}
 if(d.supersededBy)hints.push({text:translate("Bu cihaz yeniden kaydedilmiş — eski kayıt"),tone:"text-[var(--warning)]"});
 else if(d.updateOffline)hints.push({text:translate("Çevrimdışı — güncelleme bağlanınca yapılacak"),tone:"muted"});
 else if(d.update&&(updateRunning(d.update)||d.update.stage==="failed"))hints.push({text:updateLine(d.update),tone:d.update.stage==="failed"?"text-[var(--danger)]":"text-[var(--accent)]"});
 else{const b=updateButton(d,canUpdate);if(b==="update"||b==="locked")hints.push({text:translate("Güncelleme var"),tone:"text-[var(--accent)] font-semibold"});else if(b==="storeUpToDate")hints.push({text:translate("Store'da güncel"),tone:"muted"})}
 if(d.operationJournal==="corrupt")hints.push({text:translate("İşlem günlüğü bozuk"),tone:"text-[var(--danger)]"});
 if(!hints.length)return null;
 return <small className="block text-xs mt-1">{hints.map((h,i)=><span key={i} className={h.tone}>{i>0?" · ":""}{h.text}</span>)}</small>;
}
