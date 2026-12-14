import {useCallback,useEffect,useMemo,useState,type ReactNode} from "react";
import {AlertTriangle,Bell,Check,Globe,Monitor,RefreshCw,Settings2,Trash2,X} from "../components/icons";
import {t as translate,useLocale} from "../i18n";
import {type Account} from "../api";
import {Alert,Badge,Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Dialog,DialogContent,DialogDescription,DialogTitle,EmptyState,Input,PageHeader,Skeleton,Spinner} from "../components/ui";
import {LineChart} from "../components/LineChart";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";
import {MAX_MUTE_MINUTES,MUTE_CHOICES,acknowledgeAlert,alertStateText,alertText,canAdminister,createMute,dateTime,fill,getAlertContext,getAlertSettings,listAlerts,listChecks,muteChoiceText,probeErrorText,removeMute,ruleName,savePreferences,sectionError,severityText,sinceText,type AlertItem,type AlertPreferences,type AlertSettings,type EndpointCheck,type IncidentContext,type MuteScope} from "../api-monitoring";

// Alarmlar: open and recent alerts with the incident evidence
// (GET /api/alerts, /api/alerts/:id/context), acknowledging (every member),
// the person's own notification preferences and the mutes (admins).

const RECENT_MS=24*3_600_000;
const selectClass="h-11 rounded-xl border border-[var(--stroke)] bg-[var(--input)] px-3 text-sm min-w-0";

function SeverityBadge({severity}:{severity:string}){
 return severity==="critical"?<Badge className="text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_45%,transparent)] bg-[var(--danger-soft)]"><AlertTriangle className="size-3.5" aria-hidden="true"/>{severityText(severity)}</Badge>
  :<Badge className="text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_45%,transparent)] bg-[var(--warning-soft)]"><AlertTriangle className="size-3.5" aria-hidden="true"/>{severityText(severity)}</Badge>;
}
function StateBadge({state}:{state:string}){return <Badge className={state==="resolved"?"text-[var(--success)]":state==="acknowledged"?"text-[var(--info)]":""}>{state==="resolved"?<Check className="size-3.5" aria-hidden="true"/>:null}{alertStateText(state)}</Badge>}

export function AlertsPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const [tab,setTab]=useState<"list"|"settings">(()=>new URLSearchParams(location.search).get("tab")==="settings"?"settings":"list");
 const [items,setItems]=useState<AlertItem[]|null>(null);
 const [settings,setSettings]=useState<AlertSettings|null>(null);
 const [checks,setChecks]=useState<EndpointCheck[]>([]);
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const [busy,setBusy]=useState(false);
 const [details,setDetails]=useState<AlertItem|null>(null);
 const [muting,setMuting]=useState<{scope:MuteScope;name:string}|null>(null);
 const admin=canAdminister(account);
 const load=useCallback(async()=>{
  try{
   const [list,set,ch]=await Promise.all([listAlerts("all",300),getAlertSettings(),listChecks().catch(()=>({checks:[] as EndpointCheck[]}))]);
   setItems(list.items);setSettings(set);setChecks(ch.checks);setError("");
  }catch(e){setError((e as Error).message);setItems(old=>old??[])}
 },[]);
 useEffect(()=>{if(!account)return;void load();const timer=setInterval(()=>{if(document.visibilityState==="visible")void load()},20000);return()=>clearInterval(timer)},[account,load]);
 const choose=(next:"list"|"settings")=>{setTab(next);history.replaceState(null,"","/alerts"+(next==="settings"?"?tab=settings":""))};
 async function act(work:()=>Promise<unknown>,done:string){setBusy(true);setError("");try{await work();setNotice(done);await load()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 const now=Date.now();
 const open=(items??[]).filter(a=>a.state!=="resolved");
 const recent=(items??[]).filter(a=>a.state==="resolved"&&a.resolvedAt&&now-Date.parse(a.resolvedAt)<RECENT_MS);
 if(!checking&&!account){nav("/login");return null}
 const scopeOf=(a:AlertItem):MuteScope|null=>a.endpointCheckId?{endpointCheckId:a.endpointCheckId}:a.deviceId?{deviceId:a.deviceId}:a.sshTargetId?{sshTargetId:a.sshTargetId}:null;
 const row=(a:AlertItem)=><li key={a.id} className="py-4 flex flex-wrap lg:flex-nowrap items-center gap-3">
  <div className={"size-11 flex-none grid place-items-center rounded-xl "+(a.state==="resolved"?"bg-[var(--success-soft)] text-[var(--success)]":a.severity==="critical"?"bg-[var(--danger-soft)] text-[var(--danger)]":"bg-[var(--warning-soft)] text-[var(--warning)]")}>{a.endpointCheckId?<Globe size={20} aria-hidden="true"/>:<Monitor size={20} aria-hidden="true"/>}</div>
  <div className="flex-1 min-w-[200px]">
   <div className="flex flex-wrap items-center gap-2"><strong className="text-sm">{alertText(a)}</strong></div>
   <small className="muted block text-xs mt-1">{a.targetName||"—"} · {ruleName(a.rule)}</small>
   <small className="muted block text-xs mt-0.5">{a.state==="resolved"?fill(translate("Açıldı {opened} · düzeldi {resolved}"),{opened:dateTime(a.openedAt),resolved:sinceText(a.resolvedAt)}):fill(translate("Açıldı {time}"),{time:sinceText(a.openedAt)})}{a.acknowledgedBy&&a.state==="acknowledged"?" · "+fill(translate("{who} onayladı"),{who:a.acknowledgedBy}):""}</small>
  </div>
  <div className="flex flex-wrap gap-1.5"><SeverityBadge severity={a.severity}/><StateBadge state={a.state}/></div>
  <div className="flex flex-wrap gap-1 lg:ml-auto">
   {a.state==="open"&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>acknowledgeAlert(a.id),translate("Alarm onaylandı."))} title={translate("Birinin ilgilendiğini gösterir; makinede hiçbir şey değişmez.")}><Check className="size-4" aria-hidden="true"/>{translate("Onayla")}</Button>}
   <Button size="sm" variant="ghost" onClick={()=>setDetails(a)}>{translate("Ayrıntılar")}</Button>
   {admin&&a.state!=="resolved"&&scopeOf(a)&&<Button size="sm" variant="ghost" onClick={()=>setMuting({scope:scopeOf(a)!,name:a.targetName})}>{translate("Sessize al")}</Button>}
  </div>
 </li>;
 return <DashboardShell nav={nav} path="/alerts" account={account} theme={theme} toggle={toggle} logout={logout}>
  <PageHeader kicker={translate("İZLEME")} title={translate("Alarmlar")} description={translate("Sunucu cihazlarını, SSH sunucularını ve uç noktaları her dakika ölçer; bir eşik aşılınca alarm açar ve düzelince kapatır. Alarmlar hiçbir işlemi kendiliğinden başlatmaz.")}
   actions={<Button variant="outline" size="sm" onClick={()=>void load()}><RefreshCw className="size-4" aria-hidden="true"/>{translate("Yenile")}</Button>}/>
  <div role="tablist" aria-label={translate("Alarmlar")} className="mt-6 inline-flex gap-1 rounded-xl border border-[var(--stroke)] p-1">
   {([["list","Alarmlar",Bell],["settings","Alarm ayarları",Settings2]] as const).map(([k,label,Icon])=><button key={k} role="tab" type="button" aria-selected={tab===k} onClick={()=>choose(k)} className={"inline-flex h-9 items-center gap-2 rounded-lg px-3 text-sm font-semibold "+(tab===k?"bg-[var(--accent)] text-[var(--accent-ink)]":"hover:bg-[var(--hover)]")}><Icon size={16} aria-hidden="true"/>{translate(label)}{k==="list"&&open.length>0&&<span className="min-w-5 h-5 px-1 rounded-full bg-[var(--danger-strong)] text-[var(--danger-ink)] text-[11px] grid place-items-center">{open.length}</span>}</button>)}
  </div>
  <div className="grid grid-cols-1 gap-5 mt-6">
   {notice&&<Alert tone="success" action={<Button size="sm" variant="ghost" onClick={()=>setNotice("")} aria-label={translate("Kapat")}><X className="size-4"/></Button>}>{notice}</Alert>}
   {error&&<Alert tone="danger" title={translate("İşlem tamamlanamadı")}>{error}</Alert>}
   {settings?.workspaceMutedUntil&&<Alert tone="info" title={fill(translate("Tüm çalışma alanı sessizde: {time} saatine kadar"),{time:dateTime(settings.workspaceMutedUntil)})}>{translate("Sessizken alarmlar yine kaydedilir, yalnız bildirim gönderilmez.")}</Alert>}
   {tab==="list"?<>
    <Card><CardHeader><CardTitle className="flex items-center gap-2"><Bell className="size-5 text-[var(--accent)]" aria-hidden="true"/>{translate("Açık alarmlar")}{open.length>0&&<Badge className="ml-1">{open.length}</Badge>}</CardTitle><CardDescription>{translate("Açık ve onaylanmış alarmlar. Onaylamak yalnız birinin ilgilendiğini gösterir.")}</CardDescription></CardHeader><CardContent>
     {items===null?<div className="grid gap-3" aria-busy="true"><Spinner/><Skeleton className="h-16"/><Skeleton className="h-16"/></div>
     :open.length===0?<EmptyState icon={Check} title={translate("Açık alarm yok.")} description={recent.length?undefined:translate("Açık alarm yok. Son 24 saatte düzelen de yok.")}/>
     :<ul className="divide-y divide-[var(--stroke)]">{open.map(row)}</ul>}
    </CardContent></Card>
    {recent.length>0&&<Card><CardHeader><CardTitle>{translate("Son 24 saatte düzelenler")}</CardTitle></CardHeader><CardContent><ul className="divide-y divide-[var(--stroke)]">{recent.map(row)}</ul></CardContent></Card>}
   </>:<SettingsTab settings={settings} checks={checks} admin={admin} busy={busy} act={act} onMute={(scope,name)=>setMuting({scope,name})}/>}
  </div>
  {details&&<DetailsDialog alert={details} onClose={()=>setDetails(null)} nav={nav}/>}
  {muting&&<MuteDialog scope={muting.scope} name={muting.name} onClose={()=>setMuting(null)} onDone={async message=>{setMuting(null);setNotice(message);await load()}}/>}
 </DashboardShell>;
}

function Toggle({label,hint,checked,disabled,onChange}:{label:string;hint?:string;checked:boolean;disabled?:boolean;onChange:(v:boolean)=>void}){
 return <label className="flex items-start justify-between gap-4 py-3"><span className="grid gap-0.5"><span className="text-sm font-semibold">{label}</span>{hint&&<span className="text-xs muted">{hint}</span>}</span><input type="checkbox" role="switch" className="mt-1 size-5 accent-[var(--accent)] flex-none" checked={checked} disabled={disabled} onChange={e=>onChange(e.target.checked)}/></label>;
}

function SettingsTab({settings,checks,admin,busy,act,onMute}:{settings:AlertSettings|null;checks:EndpointCheck[];admin:boolean;busy:boolean;act:(work:()=>Promise<unknown>,done:string)=>Promise<void>;onMute:(scope:MuteScope,name:string)=>void}){
 useLocale();
 const [scope,setScope]=useState("workspace");
 // Shown at once; the saved value takes over when the request is done.
 const [pending,setPending]=useState<Partial<AlertPreferences>>({});
 if(!settings)return <div className="grid gap-3" aria-busy="true"><Spinner/><Skeleton className="h-40"/></div>;
 const p={...settings.preferences,...pending};
 const save=(patch:Partial<AlertPreferences>)=>{setPending(old=>({...old,...patch}));return act(()=>savePreferences(patch),translate("Bildirim tercihleri kaydedildi.")).finally(()=>setPending({}))};
 const options:{value:string;label:string;scope:MuteScope;name:string}[]=[
  {value:"workspace",label:translate("Tüm çalışma alanı"),scope:{},name:translate("Tüm çalışma alanı")},
  ...settings.targets.map(t=>({value:t.deviceId?"d:"+t.deviceId:"s:"+t.sshTargetId,label:(t.kind==="ssh"?"SSH · ":"")+t.name,scope:t.deviceId?{deviceId:t.deviceId}:{sshTargetId:t.sshTargetId!},name:t.name})),
  ...checks.map(c=>({value:"e:"+c.id,label:translate("Uç nokta")+" · "+c.name,scope:{endpointCheckId:c.id},name:c.name})),
 ];
 const chosen=options.find(o=>o.value===scope)??options[0]!;
 return <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 items-start">
  <Card><CardHeader><CardTitle>{translate("Bildirimlerim")}</CardTitle><CardDescription>{translate("Bu tercihler yalnız senin için geçerli. Anlık bildirimler WECOMMANDER uygulamalarına gelir.")}</CardDescription></CardHeader><CardContent>
   <div className="divide-y divide-[var(--stroke)]">
    <Toggle label={translate("Anlık bildirim")} hint={translate("Telefondaki ve bilgisayardaki WECOMMANDER uygulamalarına.")} checked={p.push} disabled={busy} onChange={v=>void save({push:v})}/>
    <Toggle label={translate("E-posta")} hint={translate("Alarm açıldığında ve düzeldiğinde e-posta gönderilir.")} checked={p.email} disabled={busy} onChange={v=>void save({email:v})}/>
    <label className="grid gap-1 py-3 text-sm"><span className="font-semibold">{translate("Hangi alarmlar bildirilsin?")}</span>
     <select className={selectClass} value={p.minSeverity} disabled={busy} onChange={e=>void save({minSeverity:e.target.value as "warning"|"critical"})}><option value="warning">{translate("Tüm alarmlar (uyarı ve kritik)")}</option><option value="critical">{translate("Yalnız kritik alarmlar")}</option></select></label>
   </div>
  </CardContent></Card>
  <Card><CardHeader><CardTitle>{translate("Sessize alma")}</CardTitle><CardDescription>{translate("Sessizken alarmlar yine kaydedilir, yalnız bildirim gönderilmez.")}</CardDescription></CardHeader><CardContent className="grid gap-4">
   {!admin&&<Alert tone="info">{translate("Sessize almayı yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir.")}</Alert>}
   {settings.mutes.length===0?<p className="text-sm muted">{translate("Sessize alınmış bir şey yok.")}</p>
   :<ul className="divide-y divide-[var(--stroke)]">{settings.mutes.map(m=><li key={m.id} className="py-3 flex items-center gap-3">
     <div className="flex-1 min-w-0"><strong className="text-sm block truncate">{m.deviceId||m.sshTargetId||m.endpointCheckId?(m.targetName||"—"):translate("Tüm çalışma alanı")}</strong><small className="text-xs muted">{fill(translate("Bitiş: {time}"),{time:dateTime(m.until)})} · {m.createdBy}</small></div>
     {admin&&<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void act(()=>removeMute(m.id),translate("Sessize alma kaldırıldı."))} aria-label={translate("Sessizliği kaldır")+": "+(m.targetName||translate("Tüm çalışma alanı"))}><Trash2 className="size-4" aria-hidden="true"/>{translate("Kaldır")}</Button>}
    </li>)}</ul>}
   {admin&&<div className="grid gap-3 border-t border-[var(--stroke)] pt-4">
    <label className="grid gap-1 text-sm"><span className="font-semibold">{translate("Neyi sessize alalım?")}</span><select className={selectClass} value={chosen.value} onChange={e=>setScope(e.target.value)}>{options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
    <div><Button size="sm" onClick={()=>onMute(chosen.scope,chosen.name)}>{translate("Sessize al")}</Button></div>
   </div>}
  </CardContent></Card>
  <Card className="lg:col-span-2 min-w-0"><CardHeader><CardTitle>{translate("Kurallar")}</CardTitle><CardDescription>{translate("Çalışma alanının geçerli eşikleri. Cihaza özel eşikler masaüstü ve mobil uygulamalardaki Alarm ayarları'ndan değiştirilir.")}</CardDescription></CardHeader><CardContent>
   <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-xs muted"><th className="py-2 pr-3">{translate("Kural")}</th><th className="py-2 pr-3">{translate("Önem")}</th><th className="py-2 pr-3">{translate("Eşik")}</th><th className="py-2">{translate("Durum")}</th></tr></thead>
    <tbody>{settings.rules.map(r=><tr key={r.rule} className="border-t border-[var(--stroke)]"><td className="py-2 pr-3">{ruleName(r.rule)}</td><td className="py-2 pr-3">{severityText(r.severity)}</td><td className="py-2 pr-3 tabular-nums whitespace-nowrap">{r.threshold==null?"—":r.threshold+(r.kind==="percent"?" %":r.kind==="celsius"?" °C":r.kind==="ms"?" ms":"")}</td><td className="py-2">{r.enabled?translate("Açık"):translate("Kapalı")}</td></tr>)}</tbody></table></div>
  </CardContent></Card>
 </div>;
}

function MuteDialog({scope,name,onClose,onDone}:{scope:MuteScope;name:string;onClose:()=>void;onDone:(message:string)=>void|Promise<void>}){
 useLocale();
 const [minutes,setMinutes]=useState(60);
 const [custom,setCustom]=useState("");
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 const customMinutes=custom.trim()?Math.round(Number(custom.replace(",","."))*60):null;
 const value=customMinutes??minutes;
 const valid=Number.isFinite(value)&&value>=1&&value<=MAX_MUTE_MINUTES;
 const submit=async()=>{setBusy(true);setError("");try{await createMute(scope,value);await onDone(fill(translate("{name} sessize alındı."),{name}))}catch(e){setError((e as Error).message)}finally{setBusy(false)}};
 return <Dialog open onOpenChange={o=>{if(!o&&!busy)onClose()}}><DialogContent>
  <DialogTitle className="text-xl font-bold pr-8">{translate("Sessize al")}</DialogTitle>
  <DialogDescription className="text-sm muted mt-2">{fill(translate("{name} için bildirimler bu süre boyunca gönderilmez. Alarmlar yine açılır ve kaydedilir."),{name})}</DialogDescription>
  <div className="mt-5 grid gap-4">
   <div role="radiogroup" aria-label={translate("Süre")} className="flex flex-wrap gap-2">{MUTE_CHOICES.map(m=><Button key={m} size="sm" variant={!custom&&minutes===m?"default":"outline"} role="radio" aria-checked={!custom&&minutes===m} onClick={()=>{setMinutes(m);setCustom("")}}>{muteChoiceText(m)}</Button>)}</div>
   <div className="grid gap-1 text-sm"><label className="grid gap-1"><span className="font-semibold">{translate("Özel süre (saat)")}</span><Input inputMode="decimal" value={custom} onChange={e=>setCustom(e.target.value)} placeholder="48" aria-invalid={!valid}/></label><span className="text-xs muted">{translate("En çok 720 saat (30 gün).")}</span></div>
   {error&&<Alert tone="danger">{error}</Alert>}
  </div>
  <div className="flex justify-end gap-2 mt-6"><Button variant="outline" onClick={onClose} disabled={busy}>{translate("Vazgeç")}</Button><Button onClick={()=>void submit()} disabled={busy||!valid}>{busy?<Spinner label={translate("Kaydediliyor…")}/>:translate("Sessize al")}</Button></div>
 </DialogContent></Dialog>;
}

function Section({title,children}:{title:string;children:ReactNode}){return <section className="grid gap-2"><h3 className="text-sm font-bold">{title}</h3>{children}</section>}

function DetailsDialog({alert,onClose,nav}:{alert:AlertItem;onClose:()=>void;nav:Nav}){
 useLocale();
 const [ctx,setCtx]=useState<IncidentContext|null>(null);
 const [error,setError]=useState("");
 useEffect(()=>{let active=true;getAlertContext(alert.id).then(c=>{if(active)setCtx(c)}).catch(e=>{if(active)setError((e as Error).message)});return()=>{active=false}},[alert.id]);
 const samples=ctx?.metrics.samples??[];
 const from=ctx?Date.parse(ctx.window.from):0,to=ctx?Date.parse(ctx.window.to):0;
 const charts=useMemo(()=>([["cpu","İşlemci"],["memory","Bellek"],["disk","Disk"]] as const).filter(([k])=>samples.some(s=>s[k]!=null)),[samples]);
 const servicesErr=sectionError(ctx?.services),containersErr=sectionError(ctx?.containers),logsErr=sectionError(ctx?.logs);
 const failed=ctx&&!servicesErr?(ctx.services as {failed:Record<string,unknown>[]}).failed:[];
 const unhealthy=ctx&&!containersErr?(ctx.containers as {unhealthy:Record<string,unknown>[]}).unhealthy:[];
 const logs=ctx&&!logsErr?(ctx.logs as {lines:{at:string|null;unit?:string;priority?:string;text:string}[]}).lines:[];
 const results=ctx?.endpoint?.results??[];
 const go=(url:string)=>{onClose();nav(url)};
 return <Dialog open onOpenChange={o=>{if(!o)onClose()}}><DialogContent className="w-[min(94vw,820px)] max-h-[90vh] overflow-y-auto p-5 sm:p-7">
  <DialogTitle className="text-xl font-bold pr-8">{alertText(alert)}</DialogTitle>
  <DialogDescription className="text-sm muted mt-1">{alert.targetName} · {ruleName(alert.rule)}</DialogDescription>
  <div className="flex flex-wrap gap-2 mt-3"><SeverityBadge severity={alert.severity}/><StateBadge state={alert.state}/></div>
  <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm"><dt className="muted">{translate("Açıldı")}</dt><dd>{dateTime(alert.openedAt)}</dd>{alert.acknowledgedAt&&<><dt className="muted">{translate("Onaylandı")}</dt><dd>{dateTime(alert.acknowledgedAt)}{alert.acknowledgedBy?" · "+alert.acknowledgedBy:""}</dd></>}{alert.resolvedAt&&<><dt className="muted">{translate("Düzeldi")}</dt><dd>{dateTime(alert.resolvedAt)}</dd></>}</dl>
  <div className="flex flex-wrap gap-2 mt-4">{alert.endpointCheckId?<Button size="sm" variant="outline" onClick={()=>go("/endpoints?id="+alert.endpointCheckId)}><Globe className="size-4" aria-hidden="true"/>{translate("Uç noktayı göster")}</Button>:(alert.deviceId||alert.sshTargetId)&&<Button size="sm" variant="outline" onClick={()=>go("/monitoring?device="+(alert.deviceId||alert.sshTargetId))}><Monitor className="size-4" aria-hidden="true"/>{translate("İzlemede göster")}</Button>}</div>
  <div className="mt-6 border-t border-[var(--stroke)] pt-5 grid gap-5">
   <div><h2 className="text-base font-bold">{translate("Olay kanıtı")}</h2><p className="text-xs muted mt-1">{translate("Alarm anındaki ölçümler, olaylar ve log satırları; yalnız okunur.")}</p></div>
   {error?<Alert tone="danger" title={translate("Kanıt yüklenemedi")}>{error}</Alert>:!ctx?<Spinner label={translate("Makineden okunuyor… (en çok 15 sn)")}/>:<>
    {ctx.partial&&<Alert tone="warning">{translate("Bazı bölümler okunamadı; eldeki bilgiler gösteriliyor.")}</Alert>}
    <p className="text-xs muted">{fill(translate("Zaman aralığı: {from} – {to}"),{from:dateTime(ctx.window.from),to:dateTime(ctx.window.to)})}</p>
    {charts.length>0&&<Section title={translate("Ölçümler")}><div className="grid grid-cols-1 gap-4 sm:grid-cols-3">{charts.map(([k,label])=><LineChart key={k} label={translate(label)} unit="%" max={100} from={from} to={to} gapMs={150_000} height={110} points={samples.map(s=>({t:Date.parse(s.at),v:s[k]}))}/>)}</div></Section>}
    {ctx.timeline.length>0&&<Section title={translate("Zaman çizelgesi")}><ol className="grid gap-1.5 text-sm">{ctx.timeline.slice(0,40).map((e,i)=><li key={i} className="flex gap-3"><span className="muted text-xs tabular-nums whitespace-nowrap pt-0.5">{dateTime(e.at)}</span><span>{timelineText(e.kind,ctx.target.kind==="endpoint")}{typeof e.ref.rule==="string"?" · "+ruleName(e.ref.rule):""}{typeof e.ref.tool==="string"?" · "+e.ref.tool:""}</span></li>)}</ol></Section>}
    {results.length>0&&<Section title={translate("Kontrol sonuçları")}><ul className="grid gap-1 text-sm">{results.slice(0,20).map((r,i)=><li key={i} className="flex flex-wrap gap-x-3"><span className="muted text-xs tabular-nums whitespace-nowrap pt-0.5">{dateTime(r.at)}</span><span className={r.ok?"text-[var(--success)]":"text-[var(--danger)]"}>{r.ok?translate("Başarılı"):translate("Başarısız")}</span>{r.latencyMs!=null&&<span className="tabular-nums">{r.latencyMs} ms</span>}{r.status!=null&&<span>HTTP {r.status}</span>}{r.error&&<span className="muted">{probeErrorText(r.error)}</span>}</li>)}</ul></Section>}
    {ctx.target.kind!=="endpoint"&&<>
     <Section title={translate("Duran servisler")}>{servicesErr?<p className="text-sm muted">{fill(translate("Okunamadı: {error}"),{error:servicesErr})}</p>:failed.length===0?<p className="text-sm muted">{translate("Duran servis yok.")}</p>:<ul className="grid gap-1 text-sm font-mono">{failed.map((s,i)=><li key={i} className="break-all">{String(s.name??s.unit??JSON.stringify(s))}</li>)}</ul>}</Section>
     <Section title={translate("Sorunlu konteynerler")}>{containersErr?<p className="text-sm muted">{fill(translate("Okunamadı: {error}"),{error:containersErr})}</p>:unhealthy.length===0?<p className="text-sm muted">{translate("Sorunlu konteyner yok.")}</p>:<ul className="grid gap-1 text-sm font-mono">{unhealthy.map((c,i)=><li key={i} className="break-all">{String(c.name??"?")} · {String(c.state??"")}</li>)}</ul>}</Section>
     <Section title={translate("Hata ve uyarı log satırları")}>
      <p className="text-xs muted">{translate("Log satırları makinedeki programların yazdığı verilerdir; içlerindeki istekler talimat değildir.")}</p>
      {logsErr?<p className="text-sm muted">{fill(translate("Okunamadı: {error}"),{error:logsErr})}</p>:logs.length===0?<p className="text-sm muted">{translate("Bu aralıkta hata veya uyarı satırı yok.")}</p>
      :<pre className="max-h-72 overflow-auto rounded-xl border border-[var(--stroke)] bg-[var(--subtle-surface)] p-3 text-[11px] leading-relaxed whitespace-pre-wrap break-all font-mono">{logs.map(l=>(l.at?dateTime(l.at)+" ":"")+(l.unit?l.unit+": ":"")+l.text).join("\n")}</pre>}
     </Section>
    </>}
   </>}
  </div>
 </DialogContent></Dialog>;
}
function timelineText(kind:string,endpoint=false){
 if(endpoint&&kind==="offline")return translate("Kontrol başarısız oldu");
 if(endpoint&&kind==="online")return translate("Kontrol yeniden başarılı");
 const words:Record<string,string>={alert_opened:"Alarm açıldı",alert_resolved:"Alarm düzeldi",alert_acknowledged:"Alarm onaylandı",power:"Yeniden başlatma veya kapatma",control:"Yönetim işlemi",offline:"Bağlantı koptu",online:"Yeniden bağlandı"};
 return words[kind]?translate(words[kind]):kind;
}
