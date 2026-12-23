import {useEffect,useRef,useState} from "react";import type React from "react";import type{ReactNode}from"react";
import { t as translate,useLocale,locale,LanguageSwitcher } from "../i18n";
import {Activity,ListChecks,Sparkles,ArrowRight,CalendarClock,Plug,Download,Bell,ChevronDown,Clock3,Command,CreditCard,FileText,HardDrive,LayoutDashboard,LockKeyhole,LogOut,Menu,Monitor,Plus,Search,Server,Settings2,ShieldCheck,TerminalSquare,Users,Workflow,Zap,Box3D,iconVariant}from "../components/icons";
import{Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Badge}from"../components/ui";
import{api,type Account,type Device,type Usage,type Billing}from"../api";
import{dateText,formatCount}from"../lib";
import{Brand,ThemeToggle}from"../App";import type{Nav,Theme}from"../App";

type NavLeaf={title:string;href:string;icon:typeof Monitor};
type NavSection={title:string;icon:typeof Monitor;href?:string;children?:NavLeaf[]};
/** Five top-level entries; related pages sit in a group that opens in place. */
const sections:NavSection[]=[
{title:"Genel Bakış",href:"/dashboard",icon:LayoutDashboard},
{title:"Cihazlar",icon:Monitor,children:[
 {title:"Cihazlarım",href:"/devices",icon:Monitor},
 {title:"Test ortamları",href:"/sandboxes",icon:Box3D},
 {title:"Uygulamayı indir",href:"/download",icon:Download}]},
{title:"İzleme ve alarmlar",icon:Activity,children:[
 {title:"İzleme",href:"/monitoring",icon:Activity},
 {title:"Alarmlar",href:"/alerts",icon:Bell},
 {title:"Uç nokta kontrolleri",href:"/endpoints",icon:Server}]},
{title:"Çalışma alanı",icon:TerminalSquare,children:[
 {title:"Terminal",href:"/terminal",icon:TerminalSquare},
 {title:"Dosyalar",href:"/files",icon:FileText},
 {title:"Görevler",href:"/tasks",icon:Workflow},
 {title:"Zamanlanmış görevler",href:"/scheduled-tasks",icon:CalendarClock}]},
{title:"Yapay zekâ",icon:ShieldCheck,children:[
 {title:"Onaylar",href:"/approvals",icon:ShieldCheck},
 {title:"İşlemler",href:"/operations",icon:ListChecks},
 {title:"Öneriler",href:"/proposals",icon:Sparkles},
 {title:"MCP Araçları",href:"/mcp",icon:Command},
 {title:"Bağlı uygulamalar",href:"/connections",icon:Plug}]},
{title:"Yönetim",icon:Users,children:[
 {title:"Ekip",href:"/team",icon:Users},
 {title:"Denetim kaydı",href:"/audit",icon:FileText},
 {title:"Kullanım",href:"/usage",icon:Activity},
 {title:"Paket ve Ödemeler",href:"/billing",icon:CreditCard},
 {title:"Ortaklık",href:"/partner",icon:Users}]}
];
const pages:NavLeaf[]=sections.flatMap(s=>s.children??(s.href?[{title:s.title,href:s.href,icon:s.icon}]:[]));
export function DashboardShell({nav,path,account,theme,toggle,logout,children}:{nav:Nav;path:string;account:Account|null;theme:Theme;toggle:()=>void;logout:()=>void;children:ReactNode}){
 useLocale();
 const [mobile,setMobile]=useState(false);
 // Groups start open when they hold the current page; the choice is kept per browser.
 const [openGroups,setOpenGroups]=useState<Set<string>>(()=>{
  let saved:string[]=[];try{saved=JSON.parse(localStorage.getItem("wc-nav-open")||"[]")}catch{/* storage unavailable */}
  const active=sections.find(s=>s.children?.some(c=>c.href===path))?.title;
  return new Set([...saved.filter(x=>typeof x==="string"),...(active?[active]:[])]);
 });
 const toggleGroup=(title:string)=>setOpenGroups(old=>{const next=new Set(old);if(next.has(title))next.delete(title);else next.add(title);try{localStorage.setItem("wc-nav-open",JSON.stringify([...next]))}catch{/* storage unavailable */}return next});
 const [search,setSearch]=useState("");
 const [profileOpen,setProfileOpen]=useState(false);
 const profileRef=useRef<HTMLDivElement>(null);
 // Pending HIGH-risk AI approvals (admins/owners only; others get 403 and see none).
 const [pendingApprovals,setPendingApprovals]=useState(0);
 // Autonomous mode banner on every dashboard page (admins only; 403 → none).
 const [autonomous,setAutonomous]=useState(0);
 useEffect(()=>{let active=true;const load=()=>api<{items:unknown[]}>("/api/trust/autonomy").then(r=>{if(active)setAutonomous(Array.isArray(r.items)?r.items.length:0)}).catch(()=>{if(active)setAutonomous(0)});load();const timer=setInterval(load,30000);return()=>{active=false;clearInterval(timer)}},[]);
 // Scheduled tasks whose last run failed or was missed (in-app notice next to the e-mail).
 const [failedTasks,setFailedTasks]=useState(0);
 useEffect(()=>{let active=true;const load=()=>api<{items:Array<{lastRun?:{status:string}}>}>("/api/scheduled-tasks").then(r=>{if(active)setFailedTasks(Array.isArray(r.items)?r.items.filter(x=>x.lastRun&&(x.lastRun.status==="failed"||x.lastRun.status==="missed")).length:0)}).catch(()=>{if(active)setFailedTasks(0)});load();const timer=setInterval(load,60000);return()=>{active=false;clearInterval(timer)}},[]);
 useEffect(()=>{let active=true;const load=()=>api<{items:unknown[]}>("/api/approval-requests?status=pending&limit=20").then(r=>{if(active)setPendingApprovals(Array.isArray(r.items)?r.items.length:0)}).catch(()=>{if(active)setPendingApprovals(0)});load();const timer=setInterval(load,30000);return()=>{active=false;clearInterval(timer)}},[]);
 useEffect(()=>{if(!profileOpen)return;const close=(event:PointerEvent)=>{if(profileRef.current&&!profileRef.current.contains(event.target as Node))setProfileOpen(false)};const escape=(event:KeyboardEvent)=>{if(event.key==="Escape")setProfileOpen(false)};document.addEventListener("pointerdown",close);document.addEventListener("keydown",escape);return()=>{document.removeEventListener("pointerdown",close);document.removeEventListener("keydown",escape)}},[profileOpen]);
 useEffect(()=>{if(!mobile)return;const escape=(event:KeyboardEvent)=>{if(event.key==="Escape")setMobile(false)};document.addEventListener("keydown",escape);return()=>document.removeEventListener("keydown",escape)},[mobile]);
 const navTo=(url:string)=>{setMobile(false);setProfileOpen(false);nav(url)};
 const current=pages.find(p=>p.href===path)?.title??(path==="/account"?"Hesabım":"Genel Bakış");
 const follow=(event:React.MouseEvent<HTMLAnchorElement>,url:string)=>{if(event.button===0&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey){event.preventDefault();navTo(url)}};
 return <div className="dashboard-layout">
  <a href="#main-content" className="skip-link">{translate("İçeriğe geç")}</a>
  {mobile&&<button type="button" aria-label={translate("Menüyü kapat")} className="fixed inset-0 bg-[var(--overlay)] z-[92] md:hidden" onClick={()=>setMobile(false)}/>}
  <aside className={"dashboard-sidebar "+(mobile?"open":"")} aria-label={translate("Uygulama menüsü")}>
   <div className="px-3 pt-2"><Brand subtitle onClick={()=>navTo("/")}/></div>
   <nav className="dash-nav" aria-label={translate("Uygulama menüsü")}>{sections.map(sec=>{
    const badge=(href:string)=>href==="/scheduled-tasks"&&failedTasks>0?<span className="ml-auto min-w-5 h-5 px-1.5 rounded-full bg-[var(--warning-soft)] text-[var(--warning)] border border-[var(--warning)] text-[11px] font-bold grid place-items-center"><span aria-hidden="true">{failedTasks}</span><span className="sr-only">{failedTasks} {translate("görevde sorun var")}</span></span>:href==="/approvals"&&pendingApprovals>0?<span className="ml-auto min-w-5 h-5 px-1.5 rounded-full bg-[var(--danger-strong)] text-[var(--danger-ink)] text-[11px] font-bold grid place-items-center"><span aria-hidden="true">{pendingApprovals}</span><span className="sr-only">{pendingApprovals} {translate("bekleyen onay")}</span></span>:null;
    if(!sec.children){const href=sec.href!;return <a key={sec.title} href={href} onClick={e=>follow(e,href)} aria-current={href===path?"page":undefined} className={"dash-link text-left "+(href===path?"active":"")}><sec.icon variant={iconVariant(href===path)} aria-hidden="true"/>{translate(sec.title)}</a>}
    const open=openGroups.has(sec.title);
    const hasActive=sec.children.some(c=>c.href===path);
    const groupBadge=!open&&sec.children.some(c=>c.href==="/approvals")?badge("/approvals"):!open&&sec.children.some(c=>c.href==="/scheduled-tasks")?badge("/scheduled-tasks"):null;
    return <div key={sec.title} className="dash-group">
     <button type="button" aria-expanded={open} onClick={()=>toggleGroup(sec.title)} className={"dash-link dash-group-head text-left "+(hasActive&&!open?"active":"")}><sec.icon variant={iconVariant(hasActive)} aria-hidden="true"/>{translate(sec.title)}{groupBadge}<ChevronDown aria-hidden="true" className={"dash-group-chevron "+(groupBadge?"":"ml-auto ")+(open?"open":"")}/></button>
     {open&&<div className="dash-subnav">{sec.children.map(p=><a key={p.href} href={p.href} onClick={e=>follow(e,p.href)} aria-current={p.href===path?"page":undefined} className={"dash-link dash-sublink text-left "+(p.href===path?"active":"")}>{translate(p.title)}{badge(p.href)}</a>)}</div>}
    </div>})}</nav>
  </aside>
  <div className="dash-main">
   <div className="dash-topbar">
    <div className="flex items-center gap-3 flex-1 min-w-0"><button type="button" aria-expanded={mobile} className="mobile-dash-open size-9 place-items-center rounded-lg border border-[var(--stroke)]" onClick={()=>setMobile(true)} aria-label={translate("Menüyü aç")}><Menu size={18}/></button><div className="text-sm muted hidden sm:block">{translate("Çalışma Alanım")} <span className="mx-2">/</span> <span className="text-[var(--text)]" aria-current="page">{translate(current)}</span></div></div>
    <div className="dash-toolbar"><div className="relative hidden lg:block"><Search size={16} className="absolute left-3 top-2.5 text-[var(--muted)]"/><input value={search} onChange={e=>setSearch(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"&&search.trim())navTo("/devices?search="+encodeURIComponent(search))}} placeholder={translate("Cihazları ve araçları ara…")} className="h-10 w-[270px] rounded-xl border border-[var(--stroke)] bg-[var(--surface)] pl-10 pr-3 text-sm outline-none focus-visible:border-[var(--accent)]"/></div><ThemeToggle theme={theme} onToggle={toggle}/><LanguageSwitcher compact/><Button size="icon" variant="outline" className="relative" title={pendingApprovals?pendingApprovals+" "+translate("bekleyen onay"):translate("Son aktiviteler")} aria-label={pendingApprovals?pendingApprovals+" "+translate("bekleyen onay"):translate("Son aktiviteler")} onClick={()=>navTo(pendingApprovals?"/approvals":"/devices")}><Bell size={18}/>{pendingApprovals>0&&<span className="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-[var(--danger)] text-white text-[11px] font-bold grid place-items-center">{pendingApprovals}</span>}</Button><div ref={profileRef} className="relative">
     <button type="button" onClick={()=>setProfileOpen(value=>!value)} aria-label={translate("Hesap menüsü")} aria-haspopup="menu" aria-expanded={profileOpen} className="flex items-center gap-2 rounded-xl p-1 pr-3 border border-[var(--stroke)] hover:bg-[var(--hover)]"><span className="size-9 rounded-lg bg-[var(--subtle-surface)] text-[var(--accent)] grid place-items-center font-bold">{(account?.email||"WC").slice(0,2).toUpperCase()}</span><span className="hidden sm:block text-sm max-w-[125px] truncate">{account?.email?.split("@")[0]||translate("Misafir")}</span><ChevronDown className={"size-3.5 muted transition-transform "+(profileOpen?"rotate-180":"")}/></button>
     {profileOpen&&<div role="menu" aria-label={translate("Hesap menüsü")} className="absolute right-0 top-[calc(100%+9px)] z-[120] w-[265px] rounded-xl border border-[var(--stroke)] bg-[var(--surface)] p-2 shadow-2xl">
       <div className="border-b border-[var(--stroke)] px-3 py-3 mb-1"><div className="font-semibold text-sm truncate">{account?.email||translate("Misafir")}</div><div className="text-xs muted mt-1">{translate("Çalışma Alanım")}</div></div>
       <button type="button" role="menuitem" onClick={()=>navTo("/account")} className="flex items-center gap-3 w-full rounded-lg px-3 py-3 text-sm text-left hover:bg-[var(--hover)]"><Settings2 size={17}/>{translate("Hesap Ayarları")}</button>
       <button type="button" role="menuitem" onClick={()=>navTo("/account")} className="flex items-center gap-3 w-full rounded-lg px-3 py-3 text-sm text-left hover:bg-[var(--hover)]"><Users size={17}/>{translate("Çalışma Alanları")}</button>
       <div className="border-t border-[var(--stroke)] my-1"/>
       <button type="button" role="menuitem" onClick={()=>{setProfileOpen(false);logout()}} className="flex items-center gap-3 w-full rounded-lg px-3 py-3 text-sm text-left hover:bg-[var(--hover)]"><LogOut size={17}/>{translate("Çıkış Yap")}</button>
     </div>}
    </div></div>
   </div>
   <main id="main-content" tabIndex={-1} className="dash-content outline-none">{autonomous>0&&path!=="/approvals"&&<div role="status" className="autonomy-banner"><span>{translate("Otonom mod açık")}: {autonomous} {translate("cihazda onay istenmiyor.")}</span><a href="/approvals" onClick={e=>follow(e,"/approvals")}>{translate("Yönet")}</a></div>}{children}</main>
   <div className="border-t border-[var(--stroke)] mt-12 pt-5 pb-5 flex justify-between items-center gap-5 flex-wrap text-xs muted"><span>{translate("WECOMMANDER · Güvenli MCP Platformu")}</span><div className="flex gap-4"><button onClick={()=>navTo("/pricing")}>{translate("Planlar")}</button><button onClick={logout} className="inline-flex items-center gap-1"><LogOut size={12}/> {translate("Çıkış")}</button></div></div>
  </div>
 </div>
}
export function DashboardPage({nav,path,account,logout,theme,toggle}:{nav:Nav;path:string;account:Account|null;checking:boolean;refresh:()=>Promise<Account|null>;logout:()=>void;theme:Theme;toggle:()=>void}){
 useLocale();
 const [devices,setDevices]=useState<Device[]>([]);
 const [usage,setUsage]=useState<Usage|null>(null);
 const [bill,setBill]=useState<Billing|null>(null);
 const [activity,setActivity]=useState<Array<{tool:string;outcome:string;created_at:string;device_name?:string}>>([]);
 const [loading,setLoading]=useState(true);
 const [error,setError]=useState("");
 useEffect(()=>{if(!account){setLoading(false);return}let active=true;Promise.allSettled([
  api<{items:Device[]}>("/api/devices"),api<Usage>("/api/usage"),api<{items:typeof activity}>("/api/activity?limit=6"),api<Billing>("/api/billing")
 ]).then(values=>{if(!active)return;const [d,u,a,b]=values;if(d.status==="fulfilled")setDevices(d.value.items);if(u.status==="fulfilled")setUsage(u.value);if(a.status==="fulfilled")setActivity(a.value.items);if(b.status==="fulfilled")setBill(b.value);if(values.every(x=>x.status==="rejected"))setError(translate("Veriler yüklenemedi. Bağlantınızı kontrol edin."));setLoading(false)});return()=>{active=false}},[account]);
 const online=devices.filter(d=>d.online).length;
 const max=Math.max(1,...(usage?.daily||[]).map(x=>x.calls));
 const work=(view:string)=>nav("/"+(view==="settings"?"account":view));
 return <DashboardShell nav={nav} path={path} account={account} theme={theme} toggle={toggle} logout={logout}>
  {path==="/account"?<><span className="dash-kicker">AYARLAR</span><h1 className="dash-title mt-2">{translate("Hesabım")}</h1><p className="muted text-sm mt-2 mb-8">{translate("Hesap, çalışma alanı ve güvenlik seçeneklerini yönetin.")}</p><div className="max-w-3xl grid gap-4"><Card><CardHeader><CardTitle>{translate("Hesap Bilgileri")}</CardTitle><CardDescription>{translate("Mevcut oturumunuz")}</CardDescription></CardHeader><CardContent><div className="data-row"><LockKeyhole size={20}/><div><b>E-posta</b><small>{account?.email||translate("Giriş yapılmadı")}</small></div></div><div className="data-row"><Server size={20}/><div><b>{translate("Rol")}</b><small>{account?.role||"—"}</small></div></div><div className="data-row"><ShieldCheck size={20}/><div><b>{translate("Organizasyon")}</b><small>{account?.organizationId||"—"}</small></div></div><div className="flex gap-3 mt-6 flex-wrap"><Button variant="outline" onClick={()=>work("settings")}>{translate("Hesap ayarları")} <ArrowRight size={15}/></Button><Button variant="outline" onClick={()=>nav("/billing")}>{translate("Abonelik yönetimi")} <ArrowRight size={15}/></Button><Button variant="danger" onClick={logout}>{translate("Çıkış yap")} <LogOut size={15}/></Button></div></CardContent></Card></div></>:
  <>
   <div className="flex justify-between items-end gap-4 flex-wrap"><div><span className="dash-kicker">{translate("GENEL BAKIŞ")}</span><h1 className="dash-title mt-2">{translate("Tekrar hoş geldin")}<span className="text-[var(--accent)]">.</span></h1><p className="muted text-sm mt-2">{translate("Cihazların ve çalışma alanın tek ekranda, kontrol sende.")}</p></div><div className="flex gap-2"><Button variant="outline" onClick={()=>nav("/download")}><Plus size={17}/> {translate("Cihaz Ekle")}</Button><Button onClick={()=>work("tasks")}><Zap size={17}/> {translate("Hızlı Görev")}</Button></div></div>
   {error&&<div className="form-error mt-5">{error}</div>}
   <div className="stat-grid-modern">
    {[{title:translate("Toplam Cihaz"),value:account?formatCount(devices.length):"—",hint:account?online+translate(" çevrimiçi"):translate("Giriş gerekli"),icon:Monitor},{title:translate("Bu Ay İşlem"),value:account?formatCount(usage?.monthCalls):"—",hint:usage?.limit==null?translate("Kullanım verisi"):usage.monthCalls+" / "+usage.limit,icon:Zap},{title:translate("Depolama"),value:"—",hint:translate("Telemetri verisi henüz yok"),icon:HardDrive},{title:"Uptime",value:"—",hint:translate("Geçmiş uptime ölçümü yok"),icon:Clock3}].map(s=><Card className="stat-modern" key={s.title}><div className="icon"><s.icon size={20}/></div><p className="text-[13px] muted mt-4">{s.title}</p><strong>{loading&&account?"…":s.value}</strong><small>{s.hint}</small></Card>)}
   </div>
   <div className="dash-columns">
    <Card><CardHeader className="flex flex-row items-center justify-between"><div><CardTitle>{translate("Cihazlarım")}</CardTitle><CardDescription>{translate("Bağlı cihazlar ve durumları")}</CardDescription></div><Button variant="link" size="sm" onClick={()=>work("devices")}>{translate("Tümü")} <ArrowRight size={15}/></Button></CardHeader><CardContent>{!devices.length?<p className="muted text-sm py-10">{account?translate("Henüz kayıtlı cihaz bulunmuyor."):translate("Cihazları görmek için giriş yapın.")}</p>:devices.slice(0,5).map(d=><div className="data-row" key={d.id}><div className="size-10 rounded-xl bg-[var(--subtle-surface)] grid place-items-center"><Monitor size={19}/></div><div className="flex-1 min-w-0"><b className="truncate block">{d.name}</b><small>{d.platform||translate("Bilinmeyen işletim sistemi")} · {d.last_seen_at?dateText(d.last_seen_at):translate("Henüz görülmedi")}</small></div><Badge className={d.online?"text-[var(--success)]":""}>● {d.online?translate("Çevrimiçi"):translate("Çevrimdışı")}</Badge><Button variant="outline" size="sm" onClick={()=>work("devices")}>{translate("Aç")}</Button></div>)}</CardContent></Card>
    <Card><CardHeader><CardTitle>{translate("Son Aktiviteler")}</CardTitle><CardDescription>{translate("Güncel işlem kayıtları")}</CardDescription></CardHeader><CardContent>{!activity.length?<p className="muted text-sm py-10">{translate("Görüntülenecek aktivite yok.")}</p>:activity.map((item,i)=><div className="data-row" key={i}><div className="size-9 rounded-lg bg-[var(--subtle-surface)] grid place-items-center"><Activity size={18}/></div><div className="flex-1"><b>{item.tool}</b><small>{item.device_name||translate("Çalışma alanı")} · {dateText(item.created_at)}</small></div><span className="text-xs muted">{item.outcome}</span></div>)}</CardContent></Card>
   </div>
   <div className="grid lg:grid-cols-[1.35fr_.65fr] gap-4 mt-4">
    <Card><CardHeader><CardTitle>{translate("Son 7 Günlük Kullanım")}</CardTitle><CardDescription>{translate("Gerçek API işlem sayıları")}</CardDescription></CardHeader><CardContent>{usage?.daily?.length?<div className="h-[160px] grid grid-cols-7 gap-4 items-end pt-4">{usage.daily.map(day=><div className="flex flex-col h-full items-center justify-end gap-2" key={day.day}><div className="w-full rounded-t-md bg-[var(--accent)] transition-[height] min-h-[3px]" style={{height:Math.max(2,Math.round(day.calls/max*135))+"px"}} title={day.calls+translate(" işlem")}/><small className="text-[10px] muted">{new Date(day.day).toLocaleDateString(locale()==="tr"?"tr-TR":"en-US",{weekday:"short"})}</small></div>)}</div>:<p className="py-10 muted text-sm">{translate("Henüz grafik verisi bulunmuyor.")}</p>}</CardContent></Card>
    <Card><CardHeader><CardTitle>{translate("Paket Bilgisi")}</CardTitle><CardDescription>{translate("Abonelik ve kaynak limitleri")}</CardDescription></CardHeader><CardContent><div className="flex gap-3 items-center mb-4"><div className="size-11 rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)] grid place-items-center"><CreditCard size={22}/></div><div><b>{bill?.plan?.name||translate("Paket bilgisi yok")}</b><small className="block muted">{bill?.subscription?.status||translate("Giriş yaparak görüntüle")}</small></div></div><Button className="w-full" variant="outline" onClick={()=>nav("/billing")}>{translate("Aboneliği yönet")} <ArrowRight size={16}/></Button></CardContent></Card>
   </div>
  </>}
 </DashboardShell>;
}
