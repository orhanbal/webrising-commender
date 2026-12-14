// Monitoring, alerts and endpoint checks: the gateway's own request and
// response shapes (gateway/src/fleet.ts, device-presence.ts, metric-history.ts,
// alerts-api.ts, incident-context.ts, endpoint-checks.ts) and the shared texts.
import {api,type Account} from "./api";
import {t as translate,localizedDate,intlLocale} from "./i18n";

// --- roles ---------------------------------------------------------------------
/** Admin-only actions (rules, mutes, endpoint check changes): admin or owner, as the API enforces. */
export const canAdminister=(account:Account|null)=>["admin","owner"].includes(account?.role||"")||account?.global===true;

// --- fleet (GET /api/fleet/health) ----------------------------------------------
export type DeviceState="online"|"booted"|"offline";
export type FleetGpu={index:number;name:string;vendor:"nvidia"|"amd"|"intel"|"apple"|"other";utilization:number|null;memoryUsedMb:number|null;memoryTotalMb:number|null;temperatureC:number|null;powerW:number|null};
export type FleetHealth={cpuPercent:number|null;memoryPercent:number|null;memoryTotalBytes:number|null;diskPercent:number|null;diskMount:string|null;diskTotalBytes:number|null;diskAvailableBytes:number|null;networkReceivedBytes:number|null;networkTransmittedBytes:number|null;load1:number|null;load5:number|null;load15:number|null;cpuCount:number|null;swapPercent:number|null;swapTotalBytes:number|null;networkErrors:number|null;addresses:string[];hostname:string|null;osVersion:string|null;uptimeSeconds:number|null;bootId:string|null;bootTime:string|null;processCount:number|null;observedAt:string|null;gpus:FleetGpu[];temperatures:{cpuC:number|null}};
export type PresenceDisk={mount:string;usedBytes:number;totalBytes:number};
export type PresenceView={at:string;bootedAt:string|null;metrics:{cpuPercent:number|null;memUsedBytes:number|null;memTotalBytes:number|null;disks:PresenceDisk[]}|null};
export type FleetItem={kind:"agent"|"ssh";id:string;name:string;platform:string|null;agentVersion:string|null;online:boolean;status:"online"|"unresponsive"|"offline";rttMs:number|null;lastSeenAt:string|null;health:FleetHealth|null;error:string|null;via?:string|null;state?:DeviceState;presence?:PresenceView|null};
export const getFleet=()=>api<{items:FleetItem[];observedAt:string}>("/api/fleet/health");
/** online / booted ("Açık, oturum açılmadı") / offline; an SSH server has no presence. */
export function stateOf(item:FleetItem):DeviceState{return item.state??(item.online?"online":"offline")}

// --- metric history (GET /api/devices/:id/metrics, /api/ssh-targets/:id/metrics) -----
export const METRIC_RANGES=["1h","6h","24h","7d","30d","90d","1y"] as const;
export type MetricRange=typeof METRIC_RANGES[number];
export type SeriesName="cpu"|"mem"|"disk"|"load1"|"swap"|"gpuTemp"|"gpuUtil"|"gpuMem"|"cpuTemp";
export type MetricPoint={t:string;online:number;cpu:number|null;cpuMax:number|null;mem:number|null;memMax:number|null;disk:number|null;load1:number|null;swap:number|null;gpuTemp:number|null;gpuUtil:number|null;gpuMem:number|null;cpuTemp:number|null};
export type MetricHistory={target:{kind:"device"|"ssh";id:string;name:string};range:MetricRange;stepSeconds:number;from:string;to:string;points:MetricPoint[];series:SeriesName[]};
export const getMetrics=(kind:"agent"|"ssh",id:string,range:MetricRange)=>api<MetricHistory>((kind==="ssh"?"/api/ssh-targets/":"/api/devices/")+encodeURIComponent(id)+"/metrics?range="+range);
export const rangeText:Record<MetricRange,string>={"1h":"1 saat","6h":"6 saat","24h":"24 saat","7d":"7 gün","30d":"30 gün","90d":"90 gün","1y":"1 yıl"};
export const seriesMeta:Record<SeriesName,{label:string;unit:"%"|"°C"|"";max?:number}>={
 cpu:{label:"İşlemci",unit:"%",max:100},mem:{label:"Bellek",unit:"%",max:100},disk:{label:"Disk",unit:"%",max:100},
 load1:{label:"Yük (1 dk)",unit:""},swap:{label:"Takas alanı",unit:"%",max:100},gpuTemp:{label:"GPU sıcaklığı",unit:"°C"},
 gpuUtil:{label:"GPU kullanımı",unit:"%",max:100},gpuMem:{label:"GPU belleği (VRAM)",unit:"%",max:100},cpuTemp:{label:"İşlemci sıcaklığı",unit:"°C"},
};

// --- alerts (alerts-api.ts) --------------------------------------------------------
export type Severity="warning"|"critical";
export type AlertItem={id:string;deviceId:string|null;sshTargetId:string|null;endpointCheckId:string|null;targetName:string;rule:string;subject:string;severity:Severity|string;state:"open"|"acknowledged"|"resolved";openedAt:string;acknowledgedAt:string|null;acknowledgedBy:string|null;resolvedAt:string|null;value:number|null;message:string;updatedAt:string};
export const listAlerts=(state:"open"|"all",limit=200)=>api<{items:AlertItem[];observedAt:string}>("/api/alerts?state="+state+"&limit="+limit);
export const acknowledgeAlert=(id:string)=>api<AlertItem>("/api/alerts/"+id+"/acknowledge",{method:"POST",body:"{}"});
export type RuleView={rule:string;severity:Severity;kind:string;enabled:boolean;threshold:number|null;clearBelow:number|null;samples:number;source:"default"|"workspace"|"target"};
export type AlertTarget={kind:"agent"|"ssh";deviceId:string|null;sshTargetId:string|null;name:string;rules:RuleView[];mutedUntil:string|null};
export type AlertMute={id:string;deviceId:string|null;sshTargetId:string|null;endpointCheckId:string|null;targetName:string;until:string;createdBy:string};
export type AlertPreferences={push:boolean;email:boolean;minSeverity:Severity};
export type AlertSettings={rules:RuleView[];targets:AlertTarget[];mutes:AlertMute[];workspaceMutedUntil:string|null;preferences:AlertPreferences;canEdit:boolean};
export const getAlertSettings=()=>api<AlertSettings>("/api/alert-settings");
export const savePreferences=(body:Partial<AlertPreferences>)=>api<AlertPreferences>("/api/alert-settings/preferences",{method:"PUT",body:JSON.stringify(body)});
/** One of deviceId, sshTargetId, endpointCheckId, or none (the whole workspace); 1 minute to 30 days. */
export type MuteScope={deviceId?:string;sshTargetId?:string;endpointCheckId?:string};
export const createMute=(scope:MuteScope,minutes:number)=>api<{id:string;until:string}>("/api/alert-settings/mutes",{method:"POST",body:JSON.stringify({...scope,minutes})});
export const removeMute=(id:string)=>api<{ok:true}>("/api/alert-settings/mutes/"+id,{method:"DELETE"});
export const MUTE_CHOICES=[60,480,1440];
export const MAX_MUTE_MINUTES=43_200;

// --- incident evidence (GET /api/alerts/:id/context) --------------------------------
export type TimelineEntry={at:string;kind:"alert_opened"|"alert_resolved"|"alert_acknowledged"|"power"|"control"|"offline"|"online";text:string;ref:Record<string,unknown>};
export type IncidentPoint={at:string;cpu:number|null;memory:number|null;disk:number|null;load1:number|null;swap:number|null;online:boolean;gpuTempMax?:number;gpuUtilMax?:number;gpuMemPct?:number;cpuTemp?:number};
export type LogLine={at:string|null;unit?:string;priority?:string;text:string};
type Section<T>=T|{error:string};
export type IncidentContext={generatedAt:string;window:{from:string;to:string};target:{kind:"device"|"ssh"|"endpoint";id:string;name:string;platform:string|null;online:boolean;lastSeen:string|null};alert:AlertItem|null;openAlerts:AlertItem[];timeline:TimelineEntry[];metrics:{samples:IncidentPoint[];now:Record<string,unknown>|null};services:Section<{failed:Record<string,unknown>[]}>;containers:Section<{unhealthy:Record<string,unknown>[];note?:string}>;logs:Section<{source:string|null;untrusted:true;lines:LogLine[];note?:string}>;partial:boolean;truncated:boolean;notice:string;endpoint?:{check:Record<string,unknown>|null;results:CheckResult[]}};
export const getAlertContext=(id:string,minutes=60)=>api<IncidentContext>("/api/alerts/"+id+"/context?minutes="+minutes+"&log_lines=100");
export const sectionError=(s:unknown):string|null=>s&&typeof s==="object"&&"error" in s&&typeof (s as {error:unknown}).error==="string"?(s as {error:string}).error:null;

// --- endpoint checks (endpoint-checks.ts) -------------------------------------------
export type CheckKind="http"|"tcp"|"tls";
export type ExpectStatus="2xx"|"2xx-3xx"|number;
export type HttpOptions={method:"GET"|"HEAD";expectStatus:ExpectStatus;contains?:string;followRedirects:boolean};
export type Via={kind:"gateway"}|{kind:"device";id:string};
export type CheckInput={name:string;kind:CheckKind;target:string;via:Via;intervalSeconds:number;timeoutMs:number;enabled:boolean;http?:HttpOptions;tlsWarnDays:number};
export type CheckResult={checkId?:string;at:string;ok:boolean;latencyMs:number|null;status?:number;error?:string;tlsExpiresAt?:string;tlsIssuer?:string;tlsSubject?:string};
export type CheckState="up"|"down"|"unknown"|"paused";
export type EndpointCheck=CheckInput&{id:string;createdAt:string;updatedAt:string;last:CheckResult|null;state:CheckState;uptime24h:number|null;openAlert:{id:string;rule:string;severity:string}|null;mutedUntil:string|null;muteId:string|null};
export const CHECK_INTERVALS=[60,300,900,3600];
export const listChecks=()=>api<{checks:EndpointCheck[]}>("/api/endpoint-checks");
export const getCheck=(id:string)=>api<{check:EndpointCheck}>("/api/endpoint-checks/"+id);
export const checkResults=(id:string,hours:number)=>api<{results:CheckResult[]}>("/api/endpoint-checks/"+id+"/results?hours="+hours);
export const createCheck=(body:CheckInput)=>api<{check:EndpointCheck}>("/api/endpoint-checks",{method:"POST",body:JSON.stringify(body)});
export const updateCheck=(id:string,body:Partial<CheckInput>)=>api<{check:EndpointCheck}>("/api/endpoint-checks/"+id,{method:"PATCH",body:JSON.stringify(body)});
export const deleteCheck=(id:string)=>api<{ok:true}>("/api/endpoint-checks/"+id,{method:"DELETE"});
export const runCheck=(id:string)=>api<{result:CheckResult}>("/api/endpoint-checks/"+id+"/run",{method:"POST",body:"{}"});
export const testCheck=(body:Omit<CheckInput,"name">&{name?:string})=>api<{result:CheckResult}>("/api/endpoint-checks/test",{method:"POST",body:JSON.stringify(body)});

// --- texts -------------------------------------------------------------------------
export const fill=(text:string,values:Record<string,string|number>)=>text.replace(/\{(\w+)\}/g,(_,k:string)=>String(values[k]??""));
const whole=(v:number|null|undefined)=>v==null||!Number.isFinite(v)?"?":String(Math.round(v));
/** The rule's name (as in the apps' alert settings). */
export function ruleName(rule:string){
 const names:Record<string,string>={disk_full:"Disk doluluğu",cpu_high:"İşlemci kullanımı",memory_high:"Bellek kullanımı",offline:"Çevrimdışı",service_failed:"Duran servis",container_down:"Duran konteyner",zombies:"Zombi süreçler",gpu_temp_high:"GPU sıcaklığı",cpu_temp_high:"İşlemci sıcaklığı",restart_failed:"Dönmeyen yeniden başlatma",endpoint_down:"Erişilemeyen uç nokta",endpoint_slow:"Yavaş uç nokta",tls_expiry:"Biten TLS sertifikası"};
 return names[rule]?translate(names[rule]):rule;
}
/** "Disk %92 dolu", "Servis durdu: nginx.service" … (the apps' RuleText). */
export function alertText(a:AlertItem){
 const v=whole(a.value);
 switch(a.rule){
  case "disk_full":return fill(translate("Disk %{v} dolu"),{v});
  case "cpu_high":return fill(translate("İşlemci %{v}"),{v});
  case "memory_high":return fill(translate("Bellek %{v} dolu"),{v});
  case "offline":return translate("Çevrimdışı");
  case "service_failed":return fill(translate("Servis durdu: {name}"),{name:a.subject});
  case "container_down":return fill(translate("Konteyner durdu: {name}"),{name:a.subject});
  case "zombies":return fill(translate("Zombi süreç: {v}"),{v});
  case "gpu_temp_high":return fill(translate("GPU sıcaklığı {v} °C"),{v});
  case "cpu_temp_high":return fill(translate("İşlemci sıcaklığı {v} °C"),{v});
  case "restart_failed":return translate("Yeniden başlatma sonrası dönmedi");
  case "endpoint_down":return fill(translate("Uç nokta erişilemiyor: {name}"),{name:a.targetName});
  case "endpoint_slow":return fill(translate("Uç nokta yavaş: {name} ({v} ms)"),{name:a.targetName,v});
  case "tls_expiry":return a.value!=null&&a.value<=0?fill(translate("TLS sertifikasının süresi doldu: {name}"),{name:a.targetName}):fill(translate("TLS sertifikası {v} gün içinde bitiyor: {name}"),{v,name:a.targetName});
  default:return a.message||a.rule;
 }
}
export const severityText=(s:string)=>s==="critical"?translate("Kritik"):translate("Uyarı");
export const alertStateText=(s:string)=>s==="acknowledged"?translate("Onaylandı"):s==="resolved"?translate("Düzeldi"):translate("Açık");
export const muteChoiceText=(minutes:number)=>minutes%60===0?fill(translate("{n} saat"),{n:minutes/60}):fill(translate("{n} dk"),{n:minutes});
export const dateTime=(v:string|null|undefined)=>localizedDate(v,{dateStyle:"medium",timeStyle:"short"});
export function sinceText(v:string|null|undefined){
 if(!v)return "—";
 const s=Math.max(0,(Date.now()-Date.parse(v))/1000);
 const rtf=new Intl.RelativeTimeFormat(intlLocale(),{numeric:"auto"});
 if(s<60)return rtf.format(-Math.round(s),"second");
 if(s<3600)return rtf.format(-Math.round(s/60),"minute");
 if(s<86400)return rtf.format(-Math.round(s/3600),"hour");
 return rtf.format(-Math.round(s/86400),"day");
}
export function bytesText(v:number|null|undefined){
 if(v==null||!Number.isFinite(v))return "—";
 const units=["B","KB","MB","GB","TB","PB"];let n=v,i=0;
 while(n>=1024&&i<units.length-1){n/=1024;i++}
 return new Intl.NumberFormat(intlLocale(),{maximumFractionDigits:n<10&&i>0?1:0}).format(n)+" "+units[i];
}
export function uptimeText(seconds:number|null|undefined){
 if(seconds==null)return "—";
 const d=Math.floor(seconds/86400),h=Math.floor(seconds%86400/3600),m=Math.floor(seconds%3600/60);
 return d>=1?fill(translate("{d} g {h} sa"),{d,h}):h>=1?fill(translate("{h} sa {m} dk"),{h,m}):fill(translate("{m} dk"),{m});
}
export const checkStateText=(s:CheckState)=>s==="up"?translate("Erişilebilir"):s==="down"?translate("Erişilemiyor"):s==="paused"?translate("Duraklatıldı"):translate("Henüz bilinmiyor");
export const intervalText=(seconds:number)=>seconds===60?translate("Her dakika"):seconds===3600?translate("Saatte bir"):fill(translate("{n} dakikada bir"),{n:seconds/60});
/** A probe's error word in the interface language. */
export function probeErrorText(code:string|undefined){
 if(!code)return "";
 const words:Record<string,string>={timeout:"Zaman aşımı",dns:"Ad çözülemedi (DNS)",dns_failed:"Ad çözülemedi (DNS)",not_found:"Ad çözülemedi (DNS)",refused:"Bağlantı reddedildi",connection_refused:"Bağlantı reddedildi",tls_untrusted:"Sertifika güvenilir değil",tls_failed:"TLS el sıkışması başarısız",tls_error:"TLS el sıkışması başarısız",unexpected_status:"Beklenmeyen HTTP durumu",status:"Beklenmeyen HTTP durumu",content_missing:"Aranan metin yanıtta yok",content_mismatch:"Aranan metin yanıtta yok",contains:"Aranan metin yanıtta yok",too_many_redirects:"Çok fazla yönlendirme",invalid_target:"Hedef geçersiz",agent_error:"Ajan kontrolü çalıştıramadı",agent_update_required:"Cihazdaki ajan bu kontrolü desteklemiyor; ajanı güncelle.",agent_offline:"Cihaz çevrimdışı",device_offline:"Cihaz çevrimdışı",device_not_found:"Cihaz çevrimdışı"};
 return words[code]?translate(words[code]):code;
}
/** Days until a TLS certificate expires (negative: expired). */
export const tlsDaysLeft=(iso:string|undefined)=>iso?Math.floor((Date.parse(iso)-Date.now())/86_400_000):null;
export function tlsText(iso:string|undefined){const d=tlsDaysLeft(iso);return d==null?"":d<0?translate("TLS: süresi doldu"):fill(translate("TLS: {n} gün kaldı"),{n:d})}
/** An endpoint check request's error (api() turns the code into words with spaces) in the interface language. */
export function checkErrorText(error:unknown){
 const message=error instanceof Error?error.message:String(error);
 const known:Record<string,string>={"target not public":"Hedef herkese açık değil; ağ geçidi yalnız internetteki adreslere bağlanır. İç ağdaki bir hedef için kontrolü bir cihazdan çalıştır.","limit reached":"En çok 50 uç nokta eklenebilir.","invalid check":"Kontrol geçersiz; alanları kontrol edin.","agent update required":"Cihazdaki ajan bu kontrolü desteklemiyor; ajanı güncelle.","check not found":"Uç nokta bulunamadı"};
 return known[message]?translate(known[message]):message;
}
