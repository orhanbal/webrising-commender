// Shared pieces of İşlemler, Öneriler and the device detail view: state
// texts and colours (as the apps show them: center-windows/Core/Operations.cs,
// Remediations.cs), relative times and the filter row.
import type {ReactNode} from "react";
import {t as translate,intlLocale} from "../i18n";
import {cn} from "../lib";
import {ApiError} from "../api-operations";

/** "{0} adım" → "3 adım": the translated text with its numbered places filled. */
export function fmt(text:string,...args:Array<string|number>){return text.replace(/\{(\d+)\}/g,(m,i)=>i<args.length?String(args[Number(i)]):m)}

/** "5 dk önce" / "in 3 hours", in the chosen language; "—" without a time. */
export function ago(value:string|null|undefined,now=Date.now()){
 if(!value)return "—";
 const t=Date.parse(value);if(Number.isNaN(t))return "—";
 const s=Math.round((t-now)/1000),a=Math.abs(s);
 const rtf=new Intl.RelativeTimeFormat(intlLocale(),{numeric:"auto"});
 if(a<45)return rtf.format(0,"second");
 if(a<3600)return rtf.format(Math.round(s/60),"minute");
 if(a<86400)return rtf.format(Math.round(s/3600),"hour");
 return rtf.format(Math.round(s/86400),"day");
}
export const when=(value:string|null|undefined)=>value?new Intl.DateTimeFormat(intlLocale(),{dateStyle:"short",timeStyle:"short"}).format(new Date(value)):"—";

/** Green succeeded, red failed, amber may-have-run or waiting, grey did not run, blue in progress. */
export type Tone="success"|"danger"|"warning"|"muted"|"info";
const toneClass:Record<Tone,string>={
 success:"border-[color-mix(in_srgb,var(--success)_45%,transparent)] bg-[var(--success-soft)] text-[var(--success)]",
 danger:"border-[color-mix(in_srgb,var(--danger)_45%,transparent)] bg-[var(--danger-soft)] text-[var(--danger)]",
 warning:"border-[color-mix(in_srgb,var(--warning)_50%,transparent)] bg-[var(--warning-soft)] text-[var(--warning)]",
 info:"border-[color-mix(in_srgb,var(--info)_45%,transparent)] bg-[var(--info-soft)] text-[var(--info)]",
 muted:"border-[var(--stroke)] bg-[var(--subtle-surface)] text-[var(--muted)]",
};
export function StatusPill({tone,children,className}:{tone:Tone;children:ReactNode;className?:string}){
 return <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap",toneClass[tone],className)}><span aria-hidden="true" className="size-1.5 rounded-full bg-current"/>{children}</span>;
}

/** A row of choices that filters a list (Tümü / Dikkat gerektiren / …). */
export function FilterRow<K extends string>({value,options,onChange,label}:{value:K;options:{key:K;label:string;count?:number}[];onChange:(k:K)=>void;label:string}){
 return <div role="group" aria-label={label} className="flex flex-wrap gap-2">{options.map(o=><button key={o.key} type="button" aria-pressed={value===o.key} onClick={()=>onChange(o.key)} className={cn("h-9 rounded-xl border px-3 text-sm font-semibold transition-colors",value===o.key?"border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text)]":"border-[var(--stroke)] bg-[var(--surface)] text-[var(--muted)] hover:bg-[var(--subtle-surface)]")}>{o.label}{o.count!=null&&o.count>0&&<span className="ml-1.5 text-xs">({o.count})</span>}</button>)}</div>;
}

// ---- İşlemler ----
export function opTone(state:string):Tone{
 if(state==="SUCCEEDED")return "success";
 if(state==="FAILED")return "danger";
 if(state==="UNKNOWN"||state==="INTERRUPTED")return "warning";
 if(["APPROVED","DISPATCHED","ACCEPTED","RUNNING"].includes(state))return "info";
 return "muted";
}
export function opStateText(state:string){
 switch(state){
  case "APPROVED":return translate("Onaylandı");
  case "DISPATCHED":return translate("Gönderildi");
  case "ACCEPTED":return translate("Kabul edildi");
  case "RUNNING":return translate("Çalışıyor");
  case "SUCCEEDED":return translate("Başarılı");
  case "FAILED":return translate("Başarısız");
  case "INTERRUPTED":return translate("Yarıda kesildi");
  case "UNKNOWN":return translate("Belirsiz");
  case "NOT_EXECUTED_PROVEN":return translate("Çalışmadı");
  case "DENIED":return translate("Reddedildi");
  case "SKIPPED":return translate("Atlandı");
  default:return state;
 }
}
/** The warning under UNKNOWN, INTERRUPTED and NOT_EXECUTED_PROVEN. */
export function opWarning(state:string){
 if(state==="UNKNOWN")return translate("Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister.");
 if(state==="INTERRUPTED")return translate("Ajan yeniden başladı; işlem kısmen çalışmış olabilir. Yeniden denemek yeni onay ister.");
 if(state==="NOT_EXECUTED_PROVEN")return translate("Çalışmadı; onay iade edildi.");
 return null;
}

// ---- Öneriler ----
export function remTone(state:string):Tone{
 if(state==="SUCCEEDED")return "success";
 if(state==="FAILED"||state==="VERIFY_FAILED")return "danger";
 if(state==="PROPOSED"||state==="PARTIAL")return "warning";
 if(state==="APPROVED"||state==="RUNNING"||state==="VERIFYING")return "info";
 return "muted";
}
export function remStateText(state:string){
 switch(state){
  case "PROPOSED":return translate("Onay bekliyor");
  case "APPROVED":return translate("Onaylandı");
  case "REJECTED":return translate("Reddedildi");
  case "EXPIRED":return translate("Süresi doldu");
  case "CANCELLED":return translate("İptal edildi");
  case "RUNNING":return translate("Çalışıyor");
  case "VERIFYING":return translate("Doğrulanıyor");
  case "SUCCEEDED":return translate("Başarılı");
  case "FAILED":return translate("Başarısız");
  case "PARTIAL":return translate("Kısmen çalıştı");
  case "VERIFY_FAILED":return translate("Doğrulama başarısız");
  default:return state;
 }
}
/** What a finished run means for the person (the apps' outcome line). */
export function remOutcome(state:string){
 if(state==="PARTIAL")return translate("Bazı adımlar çalıştı ya da çalışmış olabilir; kalan adımlar çalışmadı. Cihazı kontrol edin; hiçbir şey kendiliğinden yeniden denenmez.");
 if(state==="VERIFY_FAILED")return translate("Adımlar çalıştı ama bir doğrulama geçmedi. Hiçbir şey kendiliğinden yeniden denenmez; sonuçlara bakın.");
 if(state==="FAILED")return translate("Bir adım başarısız oldu; kalan adımlar çalışmadı. Hiçbir şey yeniden denenmez.");
 if(state==="SUCCEEDED")return translate("Tüm adımlar çalıştı ve her doğrulama geçti.");
 if(state==="REJECTED")return translate("Öneri reddedildi; hiçbir şey çalışmadı.");
 if(state==="EXPIRED")return translate("Önerinin süresi doldu; hiçbir şey çalışmadı.");
 if(state==="CANCELLED")return translate("İptal edildi; sonraki adımlar çalışmaz.");
 return null;
}
export function riskTone(risk:string):Tone{return risk==="high"?"danger":risk==="medium"?"warning":"muted"}
export function riskText(risk:string){return risk==="high"?translate("Yüksek risk"):risk==="medium"?translate("Orta risk"):risk==="low"?translate("Düşük risk"):risk}
export function toolText(tool:string){
 switch(tool){
  case "service_action":return translate("Servis işlemi");
  case "docker_container_action":return translate("Konteyner işlemi");
  case "server_restart_owner":return translate("Sahip süreci yeniden başlat");
  case "server_process_signal":return translate("Sürece sinyal");
  case "server_cleanup_run":return translate("Sunucu temizliği");
  case "process_kill":return translate("Süreci sonlandır");
  case "fs_delete":return translate("Dosya sil");
  case "scheduled_task_run_now":return translate("Zamanlanmış görevi şimdi çalıştır");
  case "machine_power":return translate("Makineyi yeniden başlat");
  default:return tool;
 }
}
export function checkText(kind:string){
 switch(kind){
  case "service_active":return translate("Servis durumu");
  case "container_running":return translate("Konteyner çalışıyor mu");
  case "disk_below":return translate("Disk doluluğu sınırın altında mı");
  case "endpoint_ok":return translate("Uç nokta yanıt veriyor mu");
  case "alert_resolved":return translate("Alarm düzeldi mi");
  case "metric_below":return translate("Ölçüm sınırın altında mı");
  default:return kind;
 }
}
/** "unit=nginx.service · action=restart": a step's or check's arguments, on one line. */
export function argsText(args:Record<string,unknown>){return Object.entries(args||{}).map(([k,v])=>k+"="+(typeof v==="string"?v:JSON.stringify(v))).join(" · ")}

/** The person-facing text of a failed call of these screens. */
/** Who asked or decided, without raw ids: "token:<id>" is an API key (the AI over MCP),
 * "user:<id>" is a person: the signed-in one by email, others as a team member. */
let self:{actor:string;email:string|null}|null=null;
export const rememberSelf=(account:{actor:string;email:string|null}|null)=>{self=account};
export const actorText=(s:string|null|undefined)=>!s?"—":s.startsWith("token:")?translate("Yapay zekâ (API anahtarı)")
 :self&&s===self.actor?(self.email||translate("Siz")):s.startsWith("user:")?translate("Bir ekip üyesi"):s;

export function errorMessage(e:unknown){
 if(!(e instanceof ApiError))return e instanceof Error?e.message:String(e);
 switch(e.code){
  case "remediation_not_found":return translate("Bu öneri bulunamadı.");
  case "remediation_expired":return translate("Önerinin süresi doldu; hiçbir şey çalışmadı.");
  case "remediation_not_pending":return translate("Bu öneri artık onay beklemiyor; başka biri karar vermiş olabilir.");
  case "steps_hash_mismatch":return translate("Adımlar siz bakarken değişti; hiçbir şey çalışmadı. Güncel adımlara bakıp yeniden karar verin.");
  case "remediation_not_cancellable":return translate("Bu öneri artık iptal edilemez.");
  case "human_approval_required":return translate("Bunu yalnız oturum açmış bir kişi uygulamadan yapabilir.");
  case "device_online":return translate("Bu cihaz yeniden bağlandı; kaldırılmadı.");
  case "removal_not_found":return translate("Bu öneri bulunamadı.");
  case "removal_expired":return translate("Önerinin süresi doldu; cihaz kaldırılmadı.");
  case "removal_not_pending":return translate("Bu öneri artık onay beklemiyor; başka biri karar vermiş olabilir.");
  case "operation_not_found":return translate("Bu işlem bulunamadı.");
  case "device_offline":return translate("Cihaz çevrimdışı.");
  case "device_not_found":return translate("Cihaz bulunamadı.");
  case "agent_update_required":return translate("Cihazdaki ajan bunu desteklemiyor; ajanı güncelle.");
  case "confirm_name_mismatch":return translate("Ad eşleşmedi.");
  case "power_pending":return translate("Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor.");
  case "update_running":return translate("Güncelleme zaten sürüyor");
  case "needs_root":return translate("Bu sunucuda güncelleme için bir kez sudo izni gerekiyor");
  case "journal_not_corrupt":return translate("Günlük zaten sağlam; sıfırlamaya gerek yok.");
  case "forbidden":return translate("Rolün buna yetmiyor.");
  case "network":return translate("Sunucuya ulaşılamadı. Bağlantınızı kontrol edin.");
 }
 if(e.status===403)return translate("Rolün buna yetmiyor.");
 if(e.status===409&&e.code==="timeout")return translate("Cihaz zamanında yanıt vermedi.");
 return e.message&&e.message!==e.code?e.message:e.code.replaceAll("_"," ");
}
