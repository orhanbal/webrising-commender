import {useCallback,useEffect,useState,type ReactNode} from "react";
import {ArrowLeft,Globe,LockKeyhole,Pencil,Play,Plus,RefreshCw,Square,Trash2,X} from "../components/icons";
import {t as translate,useLocale,intlLocale} from "../i18n";
import {api,type Account,type Device} from "../api";
import {Alert,Badge,Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Dialog,DialogContent,DialogDescription,DialogTitle,EmptyState,Input,PageHeader,Skeleton,Spinner} from "../components/ui";
import {LineChart} from "../components/LineChart";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";
import {CHECK_INTERVALS,MUTE_CHOICES,canAdminister,checkErrorText,checkResults,checkStateText,createCheck,createMute,dateTime,deleteCheck,fill,intervalText,listChecks,muteChoiceText,probeErrorText,removeMute,runCheck,sinceText,testCheck,tlsDaysLeft,tlsText,updateCheck,type CheckInput,type CheckKind,type CheckResult,type CheckState,type EndpointCheck} from "../api-monitoring";

// Uç nokta kontrolleri: HTTP, TCP and TLS checks of the workspace
// (endpoint-checks.ts). Every member reads; admins create, change, pause,
// run, delete and mute (alert_mutes with endpointCheckId).

const selectClass="h-11 rounded-xl border border-[var(--stroke)] bg-[var(--input)] px-3 text-sm min-w-0 w-full";
const readSelected=()=>{try{return new URLSearchParams(location.search).get("id")}catch{return null}};
const stateClass:Record<CheckState,string>={up:"text-[var(--success)]",down:"text-[var(--danger)]",paused:"muted",unknown:"muted"};
function CheckBadge({state}:{state:CheckState}){return <Badge className={stateClass[state]}>● {checkStateText(state)}</Badge>}
const kindLabel:Record<CheckKind,string>={http:"HTTP",tcp:"TCP",tls:"TLS"};
function resultText(r:CheckResult){return [r.ok?translate("Başarılı"):translate("Başarısız"),r.latencyMs!=null?r.latencyMs+" ms":null,r.status!=null?"HTTP "+r.status:null,r.error?probeErrorText(r.error):null].filter(Boolean).join(" · ")}
const uptimeText=(v:number|null)=>v==null?"—":new Intl.NumberFormat(intlLocale(),{style:"percent",maximumFractionDigits:1}).format(v);
/** The results API returns at most this many rows (endpoint-checks.ts RESULTS_MAX_ROWS). */
const RESULTS_MAX_ROWS=500;

type Draft={name:string;kind:CheckKind;target:string;via:string;intervalSeconds:number;timeoutSec:string;enabled:boolean;method:"GET"|"HEAD";expectStatus:string;contains:string;followRedirects:boolean;tlsWarnDays:string};
const emptyDraft=():Draft=>({name:"",kind:"http",target:"https://",via:"gateway",intervalSeconds:300,timeoutSec:"10",enabled:true,method:"GET",expectStatus:"2xx",contains:"",followRedirects:true,tlsWarnDays:"14"});
const draftOf=(c:EndpointCheck):Draft=>({name:c.name,kind:c.kind,target:c.target,via:c.via.kind==="device"?c.via.id:"gateway",intervalSeconds:c.intervalSeconds,timeoutSec:String(c.timeoutMs/1000),enabled:c.enabled,method:c.http?.method??"GET",expectStatus:String(c.http?.expectStatus??"2xx"),contains:c.http?.contains??"",followRedirects:c.http?.followRedirects??true,tlsWarnDays:String(c.tlsWarnDays)});
function bodyOf(d:Draft):CheckInput{
 const expect=/^\d{3}$/.test(d.expectStatus.trim())?Number(d.expectStatus.trim()):d.expectStatus.trim() as "2xx"|"2xx-3xx";
 return {name:d.name.trim(),kind:d.kind,target:d.target.trim(),via:d.via==="gateway"?{kind:"gateway"}:{kind:"device",id:d.via},intervalSeconds:d.intervalSeconds,timeoutMs:Math.round(Number(d.timeoutSec.replace(",","."))*1000),enabled:d.enabled,tlsWarnDays:Number(d.tlsWarnDays),
  ...(d.kind==="http"?{http:{method:d.method,expectStatus:expect,...(d.contains&&d.method==="GET"?{contains:d.contains}:{}),followRedirects:d.followRedirects}}:{})};
}
function draftError(d:Draft):string|null{
 if(!d.name.trim())return translate("Bir ad yaz.");
 const target=d.target.trim();
 if(!target)return translate("Hedefi yaz.");
 if(d.kind==="http"&&!/^https?:\/\/[^\s/]+/i.test(target))return translate("Hedef http:// ya da https:// ile başlayan bir adres olmalı.");
 if(d.kind==="tcp"&&!/^[^\s]+:\d{1,5}$/.test(target))return translate("Hedef sunucu:port biçiminde olmalı (ör. db.example.com:5432).");
 if(d.kind==="tls"&&/\s|\//.test(target))return translate("Hedef sunucu ya da sunucu:port biçiminde olmalı (port verilmezse 443).");
 const t=Number(d.timeoutSec.replace(",","."));if(!(t>=1&&t<=30))return translate("Zaman aşımı 1 ile 30 saniye arasında olmalı.");
 const w=Number(d.tlsWarnDays);if(!Number.isInteger(w)||w<1||w>90)return translate("TLS uyarısı 1 ile 90 gün arasında olmalı.");
 if(d.kind==="http"&&!/^(2xx|2xx-3xx|[1-5]\d\d)$/.test(d.expectStatus.trim()))return translate("Beklenen durum 2xx, 2xx-3xx ya da 100–599 arası bir kod olmalı.");
 return null;
}

export function EndpointsPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const [checks,setChecks]=useState<EndpointCheck[]|null>(null);
 const [devices,setDevices]=useState<Device[]>([]);
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const [busy,setBusy]=useState(false);
 const [editing,setEditing]=useState<{check:EndpointCheck|null}|null>(null);
 const [removing,setRemoving]=useState<EndpointCheck|null>(null);
 const [selected,setSelected]=useState<string|null>(readSelected);
 const admin=canAdminister(account);
 const load=useCallback(async()=>{
  try{const [list,dev]=await Promise.all([listChecks(),api<{items:Device[]}>("/api/devices").catch(()=>({items:[] as Device[]}))]);setChecks(list.checks);setDevices(dev.items.filter(d=>!d.revoked_at));setError("")}
  catch(e){setError((e as Error).message);setChecks(old=>old??[])}
 },[]);
 useEffect(()=>{if(!account)return;void load();const timer=setInterval(()=>{if(document.visibilityState==="visible")void load()},30000);return()=>clearInterval(timer)},[account,load]);
 useEffect(()=>{const fn=()=>setSelected(readSelected());window.addEventListener("popstate",fn);return()=>window.removeEventListener("popstate",fn)},[]);
 const open=(id:string|null)=>{history.pushState(null,"","/endpoints"+(id?"?id="+id:""));setSelected(id);window.scrollTo({top:0,behavior:"instant"})};
 async function act(work:()=>Promise<unknown>,done:string){setBusy(true);setError("");try{await work();setNotice(done);await load()}catch(e){setError(checkErrorText(e))}finally{setBusy(false)}}
 if(!checking&&!account){nav("/login");return null}
 const deviceName=(id:string)=>devices.find(d=>d.id===id)?.name??id.slice(0,8);
 const viaText=(c:EndpointCheck)=>c.via.kind==="device"?fill(translate("{device} cihazından"),{device:deviceName(c.via.id)}):translate("WECOMMANDER sunucusundan");
 const current=selected?checks?.find(c=>c.id===selected):undefined;
 const shared={nav,admin,busy,act,viaText,onEdit:(c:EndpointCheck)=>setEditing({check:c}),onRemove:setRemoving};
 return <DashboardShell nav={nav} path="/endpoints" account={account} theme={theme} toggle={toggle} logout={logout}>
  <PageHeader kicker={translate("İZLEME")} title={translate("Uç nokta kontrolleri")} description={translate("Web sitelerini, portları ve TLS sertifikalarını düzenli olarak dener; erişilemezse, yavaşlarsa ya da sertifika bitmek üzereyse alarm açar.")}
   actions={<><Button variant="outline" size="sm" onClick={()=>void load()}><RefreshCw className="size-4" aria-hidden="true"/>{translate("Yenile")}</Button>{admin&&<Button size="sm" onClick={()=>setEditing({check:null})}><Plus className="size-4" aria-hidden="true"/>{translate("Uç nokta ekle")}</Button>}</>}/>
  <div className="grid grid-cols-1 gap-5 mt-8">
   {notice&&<Alert tone="success" action={<Button size="sm" variant="ghost" onClick={()=>setNotice("")} aria-label={translate("Kapat")}><X className="size-4"/></Button>}>{notice}</Alert>}
   {error&&<Alert tone="danger" title={translate("İşlem tamamlanamadı")}>{error}</Alert>}
   {!admin&&account&&<Alert tone="info">{translate("Kontrolleri görüntüleyebilirsiniz; eklemek, değiştirmek ve sessize almak için yönetici veya sahip rolü gerekir.")}</Alert>}
   {selected&&current?<CheckDetail key={current.id} check={current} onBack={()=>open(null)} {...shared}/>
   :selected&&checks&&!current?<Alert tone="warning" title={translate("Uç nokta bulunamadı")} action={<Button size="sm" variant="outline" onClick={()=>open(null)}>{translate("Tüm uç noktalar")}</Button>}>{translate("Silinmiş olabilir.")}</Alert>
   :<Card><CardHeader><CardTitle className="flex items-center gap-2"><Globe className="size-5 text-[var(--accent)]" aria-hidden="true"/>{translate("Uç noktalar")}{checks&&checks.length>0&&<Badge className="ml-1">{checks.length}</Badge>}</CardTitle><CardDescription>{translate("WECOMMANDER sunucusu yalnız internetteki adreslere bağlanır; iç ağdaki bir hedefi bir cihazdan kontrol edin.")}</CardDescription></CardHeader><CardContent>
    {checks===null?<div className="grid gap-3" aria-busy="true"><Spinner/><Skeleton className="h-16"/><Skeleton className="h-16"/></div>
    :checks.length===0?<EmptyState icon={Globe} title={translate("Henüz uç nokta yok")} description={translate("Bir web sitesini, bir portu ya da bir TLS sertifikasını izlemek için ekleyin.")} action={admin?<Button size="sm" onClick={()=>setEditing({check:null})}><Plus className="size-4" aria-hidden="true"/>{translate("Uç nokta ekle")}</Button>:undefined}/>
    :<ul className="divide-y divide-[var(--stroke)]">{checks.map(c=><li key={c.id} className="py-4 flex flex-wrap lg:flex-nowrap items-center gap-3">
     <div className={"size-11 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] "+(c.state==="down"?"text-[var(--danger)]":"text-[var(--accent)]")}>{c.kind==="tls"?<LockKeyhole size={20} aria-hidden="true"/>:<Globe size={20} aria-hidden="true"/>}</div>
     <div className="flex-1 min-w-[200px] min-w-0">
      <div className="flex flex-wrap items-center gap-2"><a href={"/endpoints?id="+c.id} onClick={e=>{if(e.button===0&&!e.metaKey&&!e.ctrlKey){e.preventDefault();open(c.id)}}} className="text-sm font-semibold hover:underline">{c.name}</a><Badge>{kindLabel[c.kind]}</Badge>{c.mutedUntil&&<Badge className="muted">{translate("Sessizde")}</Badge>}</div>
      <code className="block text-xs mt-1 truncate font-mono muted" title={c.target}>{c.target}</code>
      <small className="muted block text-xs mt-0.5">{intervalText(c.intervalSeconds)} · {viaText(c)}</small>
     </div>
     <div className="text-xs min-w-[170px]"><span className="muted block">{translate("Son sonuç")}</span><span>{c.last?resultText(c.last):"—"}</span>{c.last&&<span className="muted block">{sinceText(c.last.at)}</span>}{c.last?.tlsExpiresAt&&<span className={"block "+((tlsDaysLeft(c.last.tlsExpiresAt)??99)<=c.tlsWarnDays?"text-[var(--warning)]":"muted")}>{tlsText(c.last.tlsExpiresAt)}</span>}</div>
     <div className="text-xs min-w-[80px]"><span className="muted block">{translate("24 saat")}</span><span className="tabular-nums">{uptimeText(c.uptime24h)}</span></div>
     <div className="min-w-[120px]"><CheckBadge state={c.state}/></div>
     <div className="flex flex-wrap gap-1 lg:ml-auto">
      <Button size="sm" variant="ghost" onClick={()=>open(c.id)}>{translate("Ayrıntılar")}</Button>
      {admin&&<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void act(()=>updateCheck(c.id,{enabled:!c.enabled}),c.enabled?translate("Kontrol duraklatıldı."):translate("Kontrol yeniden başladı."))} aria-label={(c.enabled?translate("Duraklat"):translate("Sürdür"))+": "+c.name}>{c.enabled?<Square className="size-4" aria-hidden="true"/>:<Play className="size-4" aria-hidden="true"/>}</Button>}
      {admin&&<Button size="sm" variant="ghost" onClick={()=>setEditing({check:c})} aria-label={translate("Düzenle")+": "+c.name}><Pencil className="size-4" aria-hidden="true"/></Button>}
      {admin&&<Button size="sm" variant="ghost" onClick={()=>setRemoving(c)} aria-label={translate("Sil")+": "+c.name}><Trash2 className="size-4" aria-hidden="true"/></Button>}
     </div>
    </li>)}</ul>}
   </CardContent></Card>}
  </div>
  {editing&&<CheckDialog key={editing.check?.id??"new"} check={editing.check} devices={devices} onClose={()=>setEditing(null)} onSaved={async message=>{setEditing(null);setNotice(message);await load()}}/>}
  <Dialog open={!!removing} onOpenChange={o=>{if(!o&&!busy)setRemoving(null)}}><DialogContent>{removing&&<>
   <DialogTitle className="text-xl font-bold pr-8">{translate("Uç nokta silinsin mi?")}</DialogTitle>
   <DialogDescription className="text-sm muted mt-2">{translate("Kontrol ve sonuçları silinir; açık alarmları düzelmiş sayılır. Denetim kaydı korunur.")}</DialogDescription>
   <div className="mt-4 grid gap-1 text-sm"><strong>{removing.name}</strong><code className="approval-op break-all">{removing.target}</code></div>
   <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={()=>setRemoving(null)} disabled={busy}>{translate("Vazgeç")}</Button><Button variant="danger" disabled={busy} onClick={()=>{const c=removing;void act(()=>deleteCheck(c.id),translate("Uç nokta silindi.")).then(()=>{setRemoving(null);if(selected===c.id)open(null)})}}>{busy?<Spinner label={translate("Siliniyor…")}/>:<><Trash2 className="size-4" aria-hidden="true"/>{translate("Sil")}</>}</Button></div>
  </>}</DialogContent></Dialog>
 </DashboardShell>;
}

function CheckDetail({check,onBack,nav,admin,busy,act,viaText,onEdit,onRemove}:{check:EndpointCheck;onBack:()=>void;nav:Nav;admin:boolean;busy:boolean;act:(work:()=>Promise<unknown>,done:string)=>Promise<void>;viaText:(c:EndpointCheck)=>string;onEdit:(c:EndpointCheck)=>void;onRemove:(c:EndpointCheck)=>void}){
 useLocale();
 const [hours,setHours]=useState(24);
 const [results,setResults]=useState<CheckResult[]|null>(null);
 const [error,setError]=useState("");
 const [muteMinutes,setMuteMinutes]=useState(60);
 const loadResults=useCallback(()=>checkResults(check.id,hours).then(r=>{setResults(r.results);setError("")}).catch(e=>setError((e as Error).message)),[check.id,hours]);
 useEffect(()=>{setResults(null);void loadResults()},[loadResults,check.updatedAt,check.last?.at]);
 const latest=check.last;
 const tlsFrom=results?.find(r=>r.tlsExpiresAt)??(latest?.tlsExpiresAt?latest:undefined);
 const days=tlsDaysLeft(tlsFrom?.tlsExpiresAt);
 const now=Date.now();
 const capped=(results?.length??0)>=RESULTS_MAX_ROWS;
 const chartFrom=capped&&results?Date.parse(results[results.length-1]!.at):now-hours*3_600_000;
 return <div className="grid grid-cols-1 gap-5">
  <div><Button size="sm" variant="ghost" onClick={onBack}><ArrowLeft className="size-4" aria-hidden="true"/>{translate("Tüm uç noktalar")}</Button></div>
  <Card><CardHeader><div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><CardTitle className="flex flex-wrap items-center gap-2">{check.name}<Badge>{kindLabel[check.kind]}</Badge><CheckBadge state={check.state}/></CardTitle><code className="block text-xs mt-2 font-mono muted break-all">{check.target}</code><CardDescription className="mt-1">{intervalText(check.intervalSeconds)} · {viaText(check)} · {fill(translate("zaman aşımı {n} sn"),{n:check.timeoutMs/1000})}</CardDescription></div>
   {admin&&<div className="flex flex-wrap gap-2">
    <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>runCheck(check.id),translate("Kontrol çalıştırıldı."))}><Play className="size-4" aria-hidden="true"/>{translate("Şimdi dene")}</Button>
    <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>updateCheck(check.id,{enabled:!check.enabled}),check.enabled?translate("Kontrol duraklatıldı."):translate("Kontrol yeniden başladı."))}>{check.enabled?<><Square className="size-4" aria-hidden="true"/>{translate("Duraklat")}</>:<><Play className="size-4" aria-hidden="true"/>{translate("Sürdür")}</>}</Button>
    <Button size="sm" variant="ghost" onClick={()=>onEdit(check)}><Pencil className="size-4" aria-hidden="true"/>{translate("Düzenle")}</Button>
    <Button size="sm" variant="ghost" onClick={()=>onRemove(check)}><Trash2 className="size-4" aria-hidden="true"/>{translate("Sil")}</Button>
   </div>}
  </div></CardHeader><CardContent>
   <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
    <Fact label={translate("Son sonuç")}>{latest?<><span className={latest.ok?"text-[var(--success)]":"text-[var(--danger)]"}>{resultText(latest)}</span><span className="block text-xs muted">{dateTime(latest.at)}</span></>:"—"}</Fact>
    <Fact label={translate("Son 24 saatte başarı")}>{uptimeText(check.uptime24h)}</Fact>
    <Fact label={translate("TLS sertifikası")}>{tlsFrom?.tlsExpiresAt?<><span className={days!=null&&days<=3?"text-[var(--danger)]":days!=null&&days<=check.tlsWarnDays?"text-[var(--warning)]":""}>{tlsText(tlsFrom.tlsExpiresAt)}</span><span className="block text-xs muted">{fill(translate("Bitiş: {time}"),{time:dateTime(tlsFrom.tlsExpiresAt)})}</span>{tlsFrom.tlsIssuer&&<span className="block text-xs muted break-all">{tlsFrom.tlsIssuer}</span>}</>:<span className="muted">{check.kind==="tcp"?translate("TCP kontrolünde yok"):translate("Henüz bilinmiyor")}</span>}</Fact>
    <Fact label={translate("Bildirimler")}>{check.mutedUntil?<><span>{fill(translate("Sessizde · bitiş: {time}"),{time:dateTime(check.mutedUntil)})}</span>{admin&&check.muteId&&<Button size="sm" variant="link" className="px-0 h-7" disabled={busy} onClick={()=>void act(()=>removeMute(check.muteId!),translate("Sessize alma kaldırıldı."))}>{translate("Sessizliği kaldır")}</Button>}</>
     :<><span>{translate("Açık")}</span>{admin&&<div className="flex flex-wrap items-center gap-2 mt-1"><select aria-label={translate("Süre")} className="h-9 rounded-lg border border-[var(--stroke)] bg-[var(--input)] px-2 text-xs" value={muteMinutes} onChange={e=>setMuteMinutes(Number(e.target.value))}>{MUTE_CHOICES.map(m=><option key={m} value={m}>{muteChoiceText(m)}</option>)}</select><Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>createMute({endpointCheckId:check.id},muteMinutes),fill(translate("{name} sessize alındı."),{name:check.name}))}>{translate("Sessize al")}</Button></div>}</>}</Fact>
   </div>
   {check.openAlert&&<Alert className="mt-4" tone={check.openAlert.severity==="critical"?"danger":"warning"} title={translate("Bu uç noktada açık alarm var")} action={<Button size="sm" variant="outline" onClick={()=>nav("/alerts")}>{translate("Alarmlar")}</Button>}/>}
  </CardContent></Card>
  <Card><CardHeader><div className="flex flex-wrap items-center justify-between gap-3"><div><CardTitle>{translate("Sonuç geçmişi")}</CardTitle><CardDescription>{translate("Sonuçlar 7 gün saklanır.")}</CardDescription></div>
   <div role="group" aria-label={translate("Zaman aralığı")} className="flex gap-1 rounded-xl border border-[var(--stroke)] p-1">{[[24,"24 saat"],[72,"3 gün"],[168,"7 gün"]].map(([h,label])=><button key={h} type="button" aria-pressed={hours===h} onClick={()=>setHours(h as number)} className={"h-8 rounded-lg px-2.5 text-xs font-semibold "+(hours===h?"bg-[var(--accent)] text-[var(--accent-ink)]":"hover:bg-[var(--hover)]")}>{translate(label as string)}</button>)}</div>
  </div></CardHeader><CardContent>
   {error?<Alert tone="danger">{error}</Alert>:results===null?<div className="grid gap-3" aria-busy="true"><Spinner/><Skeleton className="h-32"/></div>
   :results.length===0?<EmptyState icon={Globe} title={translate("Bu aralıkta sonuç yok")} description={check.enabled?translate("İlk sonuç bir sonraki denemede gelir."):translate("Kontrol duraklatıldı.")}/>
   :<>
    <LineChart label={translate("Yanıt süresi (ms)")} unit="ms" from={chartFrom} to={now} gapMs={check.intervalSeconds*1500} points={[...results].reverse().map(r=>({t:Date.parse(r.at),v:r.ok?r.latencyMs:null}))} format={v=>Math.round(v)+" ms"}/>
    <div className="mt-3 flex h-3 gap-px overflow-hidden rounded" aria-hidden="true">{[...results].reverse().slice(-120).map((r,i)=><span key={i} className="flex-1 min-w-px" style={{background:r.ok?"var(--success)":"var(--danger)"}} title={dateTime(r.at)+" · "+resultText(r)}/>)}</div>
    <p className="text-xs muted mt-1">{fill(translate("{ok} başarılı, {bad} başarısız"),{ok:results.filter(r=>r.ok).length,bad:results.filter(r=>!r.ok).length})}{capped?" · "+fill(translate("en yeni {n} sonuç gösteriliyor"),{n:RESULTS_MAX_ROWS}):""}</p>
    <div className="mt-5 max-h-96 overflow-auto rounded-xl border border-[var(--stroke)]"><table className="w-full text-xs"><thead className="sticky top-0 bg-[var(--surface)]"><tr className="text-left"><th className="p-2">{translate("Zaman")}</th><th className="p-2">{translate("Sonuç")}</th><th className="p-2 text-right">{translate("Süre")}</th><th className="p-2 hidden sm:table-cell">{translate("Ayrıntı")}</th></tr></thead>
     <tbody>{results.map(r=><tr key={r.at} className="border-t border-[var(--stroke)]"><td className="p-2 whitespace-nowrap tabular-nums">{dateTime(r.at)}</td><td className={"p-2 "+(r.ok?"text-[var(--success)]":"text-[var(--danger)]")}>{r.ok?translate("Başarılı"):translate("Başarısız")}</td><td className="p-2 text-right tabular-nums">{r.latencyMs==null?"—":r.latencyMs+" ms"}</td><td className="p-2 hidden sm:table-cell muted">{[r.status!=null?"HTTP "+r.status:null,r.error?probeErrorText(r.error):null].filter(Boolean).join(" · ")||"—"}</td></tr>)}</tbody></table></div>
   </>}
  </CardContent></Card>
 </div>;
}
function Fact({label,children}:{label:string;children:ReactNode}){return <div className="min-w-0 rounded-xl border border-[var(--stroke)] p-3 text-sm"><span className="block text-xs muted mb-1">{label}</span>{children}</div>}

function Field({label,children,hint}:{label:string;children:ReactNode;hint?:string}){return <div className="grid gap-1 text-sm min-w-0"><label className="grid gap-1 min-w-0"><span className="font-semibold">{label}</span>{children}</label>{hint&&<span className="text-xs muted">{hint}</span>}</div>}

function CheckDialog({check,devices,onClose,onSaved}:{check:EndpointCheck|null;devices:Device[];onClose:()=>void;onSaved:(message:string)=>void|Promise<void>}){
 useLocale();
 const [draft,setDraft]=useState<Draft>(()=>check?draftOf(check):emptyDraft());
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 const [tested,setTested]=useState<CheckResult|null>(null);
 const set=(patch:Partial<Draft>)=>{setDraft(d=>({...d,...patch}));setTested(null)};
 const problem=draftError(draft);
 const changeKind=(kind:CheckKind)=>{const t=draft.target.trim();set({kind,target:kind==="http"?(t&&!/^https?:/.test(t)?"https://"+t.replace(/:\d+$/,""):t||"https://"):t.replace(/^https?:\/\//,"").replace(/\/.*$/,"")})};
 const save=async()=>{if(problem){setError(problem);return}setBusy(true);setError("");try{if(check)await updateCheck(check.id,bodyOf(draft));else await createCheck(bodyOf(draft));await onSaved(check?translate("Uç nokta kaydedildi."):translate("Uç nokta eklendi."))}catch(e){setError(checkErrorText(e))}finally{setBusy(false)}};
 const tryNow=async()=>{if(problem&&problem!==translate("Bir ad yaz.")){setError(problem);return}setBusy(true);setError("");setTested(null);try{const {name:_n,...rest}=bodyOf(draft);const r=await testCheck(rest);setTested(r.result)}catch(e){setError(checkErrorText(e))}finally{setBusy(false)}};
 return <Dialog open onOpenChange={o=>{if(!o&&!busy)onClose()}}><DialogContent className="w-[min(94vw,620px)] max-h-[90vh] overflow-y-auto p-5 sm:p-7">
  <DialogTitle className="text-xl font-bold pr-8">{check?translate("Uç noktayı düzenle"):translate("Uç nokta ekle")}</DialogTitle>
  <DialogDescription className="text-sm muted mt-2">{translate("Kontroller yalnız okur: bağlanır, yanıtı ve sertifikayı denetler.")}</DialogDescription>
  <div className="mt-5 grid gap-4">
   <Field label={translate("Ad")}><Input value={draft.name} maxLength={100} onChange={e=>set({name:e.target.value})} placeholder={translate("ör. Web sitesi")}/></Field>
   <div className="grid gap-4 sm:grid-cols-[140px_minmax(0,1fr)]">
    <Field label={translate("Tür")}><select className={selectClass} value={draft.kind} onChange={e=>changeKind(e.target.value as CheckKind)}><option value="http">HTTP</option><option value="tcp">TCP</option><option value="tls">TLS</option></select></Field>
    <Field label={translate("Hedef")} hint={draft.kind==="http"?translate("ör. https://example.com/health"):draft.kind==="tcp"?translate("sunucu:port, ör. db.example.com:5432"):translate("sunucu ya da sunucu:port (port verilmezse 443)")}><Input value={draft.target} onChange={e=>set({target:e.target.value})} spellCheck={false} autoCapitalize="off" className="font-mono"/></Field>
   </div>
   <div className="grid gap-4 sm:grid-cols-2">
    <Field label={translate("Nereden")} hint={draft.via==="gateway"?translate("Yalnız internetteki adresler."):translate("İç ağdaki adresler de olur.")}><select className={selectClass} value={draft.via} onChange={e=>set({via:e.target.value})}><option value="gateway">{translate("WECOMMANDER sunucusundan")}</option>{devices.map(d=><option key={d.id} value={d.id}>{d.name}{d.online?"":" ("+translate("çevrimdışı")+")"}</option>)}</select></Field>
    <Field label={translate("Sıklık")}><select className={selectClass} value={draft.intervalSeconds} onChange={e=>set({intervalSeconds:Number(e.target.value)})}>{CHECK_INTERVALS.map(s=><option key={s} value={s}>{intervalText(s)}</option>)}</select></Field>
    <Field label={translate("Zaman aşımı (sn)")}><Input inputMode="decimal" value={draft.timeoutSec} onChange={e=>set({timeoutSec:e.target.value})}/></Field>
    {draft.kind!=="tcp"&&<Field label={translate("TLS uyarısı (gün)")} hint={translate("Sertifikanın bitmesine bu kadar gün kala uyarır.")}><Input inputMode="numeric" value={draft.tlsWarnDays} onChange={e=>set({tlsWarnDays:e.target.value})}/></Field>}
   </div>
   {draft.kind==="http"&&<fieldset className="grid gap-4 rounded-xl border border-[var(--stroke)] p-4 sm:grid-cols-2"><legend className="px-1 text-sm font-semibold">{translate("HTTP seçenekleri")}</legend>
    <Field label={translate("Yöntem")}><select className={selectClass} value={draft.method} onChange={e=>set({method:e.target.value as "GET"|"HEAD"})}><option value="GET">GET</option><option value="HEAD">HEAD</option></select></Field>
    <Field label={translate("Beklenen durum")} hint={translate("2xx, 2xx-3xx ya da bir kod (ör. 200)")}><Input value={draft.expectStatus} onChange={e=>set({expectStatus:e.target.value})} list="wc-expect-status"/><datalist id="wc-expect-status"><option value="2xx"/><option value="2xx-3xx"/><option value="200"/></datalist></Field>
    {draft.method==="GET"&&<Field label={translate("Yanıtta aranan metin")} hint={translate("İsteğe bağlı; en çok 200 karakter.")}><Input value={draft.contains} maxLength={200} onChange={e=>set({contains:e.target.value})}/></Field>}
    <label className="flex items-center gap-2 text-sm self-end pb-3"><input type="checkbox" checked={draft.followRedirects} onChange={e=>set({followRedirects:e.target.checked})} className="size-4 accent-[var(--accent)]"/>{translate("Yönlendirmeleri izle")}</label>
   </fieldset>}
   <label className="flex items-center gap-2 text-sm"><input type="checkbox" role="switch" checked={draft.enabled} onChange={e=>set({enabled:e.target.checked})} className="size-4 accent-[var(--accent)]"/>{translate("Etkin")}</label>
   {tested&&<Alert tone={tested.ok?"success":"danger"} title={translate("Deneme sonucu")}>{resultText(tested)}{tested.tlsExpiresAt?" · "+tlsText(tested.tlsExpiresAt):""}</Alert>}
   {error&&<Alert tone="danger">{error}</Alert>}
  </div>
  <div className="flex flex-wrap justify-end gap-2 mt-6"><Button variant="ghost" onClick={()=>void tryNow()} disabled={busy}>{translate("Dene")}</Button><Button variant="outline" onClick={onClose} disabled={busy}>{translate("Vazgeç")}</Button><Button onClick={()=>void save()} disabled={busy}>{busy?<Spinner label={translate("Kaydediliyor…")}/>:check?translate("Kaydet"):translate("Ekle")}</Button></div>
 </DialogContent></Dialog>;
}
