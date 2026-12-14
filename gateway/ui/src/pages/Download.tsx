import {useEffect,useState} from "react";
import { t as translate,useLocale,intlLocale } from "../i18n";
import {Check,Copy,Download,ExternalLink,Laptop,Monitor,Sparkles,TerminalSquare,iconVariant} from "../components/icons";
import {api,type Account} from "../api";
import{Badge,Button,Card}from"../components/ui";
import{DashboardShell}from"./Dashboard";import type{Nav,Theme}from"../App";

type Platform="windows"|"macos"|"linux";
const platforms:{key:Platform;name:string;kind:string;icon:typeof Monitor}[]=[
 {key:"windows",name:"Windows",kind:"Windows 10/11 · x64",icon:Monitor},
 {key:"macos",name:"macOS",kind:"Apple Silicon / Intel",icon:Laptop},
 {key:"linux",name:"Linux",kind:"x64 · systemd",icon:TerminalSquare}
];
const command=(p:Platform)=>p==="windows"?`irm ${location.origin}/install.ps1 | iex`:`curl -fsSL ${location.origin}/install.sh | sh`;

/** In the panel: get the WECOMMANDER app (agent inside) for this computer. */
export function DownloadPage({nav,account,theme,toggle,logout}:{nav:Nav;account:Account|null;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const guess:Platform=/Mac/i.test(navigator.platform)?"macos":/Linux/i.test(navigator.platform)&&!/Android/i.test(navigator.userAgent)?"linux":"windows";
 const [platform,setPlatform]=useState<Platform>(guess);
 const [copied,setCopied]=useState(false);
 const copy=async()=>{try{await navigator.clipboard.writeText(command(platform));setCopied(true);setTimeout(()=>setCopied(false),2000)}catch{/* clipboard unavailable */}};
 const steps=platform==="windows"
  ?[translate("Aşağıdaki düğmeyle kurulum dosyasını indir ve çift tıkla (Windows sorarsa “Yine de çalıştır”)."),translate("Uygulama açılır; tarayıcıda hesabınla giriş yap."),translate("Bu bilgisayar kendiliğinden bağlanır, ajan arka planda çalışır. Yönetici izni gerekmez.")]
  :platform==="macos"
  ?[translate("Kurulum komutunu kopyala ve Terminal'e yapıştır."),translate("Uygulama açılır; tarayıcıda hesabınla giriş yap."),translate("Bu Mac kendiliğinden bağlanır, ajan arka planda çalışır. Parola gerekmez.")]
  :[translate("Sunucuda kurulum komutunu çalıştır."),translate("Komutun verdiği bağlantıyı tarayıcıda açıp cihazı onayla."),translate("Ajan, root olmayan bir servis kullanıcısıyla arka planda çalışır.")];
 return <DashboardShell nav={nav} path="/download" account={account} theme={theme} toggle={toggle} logout={logout}>
  <div><span className="dash-kicker">{translate("KURULUM")}</span><h1 className="dash-title mt-2">{translate("Uygulamayı indir")}<span className="text-[var(--accent)]">.</span></h1><p className="muted text-sm mt-2">{translate("Tek uygulama: kur, tarayıcıda giriş yap, gerisi arka planda. Ajan uygulamanın içinde gelir.")}</p></div>
  <div className="install-platforms mt-6">{platforms.map(p=><button key={p.key} type="button" className={"install-platform "+(platform===p.key?"active":"")} aria-pressed={platform===p.key} onClick={()=>setPlatform(p.key)}><p.icon size={22} variant={iconVariant(platform===p.key)} aria-hidden="true"/><span><strong>{p.name}</strong><small>{p.kind}</small></span>{platform===p.key&&<Check size={18} className="install-platform-check"/>}</button>)}</div>
  <Card className="p-6 mt-5">
   <Badge><Check size={14}/> {platform==="linux"?translate("Sunucu ajanı"):translate("Tek uygulama, ajan içinde")}</Badge>
   <ol className="mt-4 grid gap-2 text-sm">{steps.map((s,i)=><li key={i} className="flex gap-3"><span className="font-semibold text-[var(--accent)]">{i+1}.</span><span>{s}</span></li>)}</ol>
   <div className="flex flex-wrap gap-3 mt-5">
    {platform==="windows"
     ?<a className="install-primary-link" href="/install/WECOMMANDER-Kur.cmd" download><Download size={18}/> {translate("WECOMMANDER'ı indir (Windows)")}</a>
     :<Button onClick={()=>void copy()}><Copy size={17}/> {copied?translate("Kopyalandı"):translate("Kurulum komutunu kopyala")}</Button>}
   </div>
   <div className="install-code-wrap mt-5"><div className="install-code-top"><span>{platform==="windows"?translate("Ya da PowerShell'e yapıştır"):translate("Komut")}</span><button type="button" className="install-code-copy" onClick={()=>void copy()}><Copy size={14}/> {copied?translate("Kopyalandı"):translate("Kopyala")}</button></div><pre className="install-code">{command(platform)}</pre></div>
  </Card>
  <AllApps/>
  <p className="text-sm mt-5"><a href="/changelog" className="inline-flex items-center gap-2 text-[var(--accent)] font-semibold" onClick={e=>{e.preventDefault();nav("/changelog")}}><Sparkles size={16} aria-hidden="true"/>{translate("Her güncellemede neler değişti: Yenilikler")}</a></p>
 </DashboardShell>;
}

// Uygulamaları indir: every app, as the apps' download screen lists them
// (center-windows/Core/AppDownloads.cs; gateway/src/downloads.ts): Windows
// (direct and Microsoft Store), macOS, Linux, Android and iPhone. Each has the
// short /download/<platform> link that always leads to the newest verified
// package, and its QR code for a phone.
type AppPlatform="windows"|"macos"|"linux"|"android"|"ios";
type Asset={name:string;size:number;url:string;platform:Exclude<AppPlatform,"ios">};
type Downloads={available:boolean;releaseUrl:string;tagName:string|null;assets:Asset[];macosBuild?:number|null};
/** The Microsoft Store listing of the Windows app (center-windows/App/Packaging.cs StoreProductId). */
const STORE_URL="https://apps.microsoft.com/detail/9P66C88PSBP6";
const appRows:{key:AppPlatform;icon:typeof Monitor}[]=[{key:"windows",icon:Monitor},{key:"macos",icon:Laptop},{key:"linux",icon:TerminalSquare},{key:"android",icon:Monitor},{key:"ios",icon:Monitor}];
function appTitle(p:AppPlatform){return p==="windows"?translate("Windows — Yönetim Merkezi"):p==="macos"?translate("macOS — Yönetim Merkezi"):p==="linux"?translate("Linux — ajan"):p==="android"?"Android":"iPhone (iOS)"}
function sizeText(bytes:number){return bytes>0?new Intl.NumberFormat(intlLocale(),{maximumFractionDigits:1}).format(Math.max(bytes/1048576,0.1))+" MB":""}
function AllApps(){
 const [info,setInfo]=useState<Downloads|null|"failed">(null);
 const [qr,setQr]=useState<AppPlatform|null>(null);
 const [copied,setCopied]=useState<AppPlatform|null>(null);
 useEffect(()=>{api<Downloads>("/api/public/downloads").then(setInfo).catch(()=>setInfo("failed"))},[]);
 const link=(p:AppPlatform)=>location.origin+"/download/"+p;
 const copy=async(p:AppPlatform)=>{try{await navigator.clipboard.writeText(link(p));setCopied(p);setTimeout(()=>setCopied(null),2000)}catch{/* clipboard unavailable */}};
 const data=info&&info!=="failed"?info:null;
 const tag=(p:AppPlatform)=>p==="ios"?null:p==="macos"?(data?.macosBuild?"macos-preview-"+data.macosBuild:null):data?.tagName??null;
 return <Card className="p-6 mt-5">
  <h2 className="text-lg font-bold">{translate("Uygulamaları indir")}</h2>
  <p className="muted text-sm mt-1">{translate("Her platformun en yeni doğrulanmış paketi. Kısa bağlantı hep en yeni sürüme gider; telefonda QR kodunu okutabilirsin.")}</p>
  {info==="failed"&&<p className="text-sm text-[var(--danger)] mt-3">{translate("İndirme bilgisi şu an okunamadı.")}</p>}
  {data&&!data.available&&<p className="text-sm muted mt-3">{translate("Şu an yayımlanmış paket yok.")} <a className="text-[var(--accent)] font-semibold" href={data.releaseUrl} target="_blank" rel="noreferrer">GitHub</a></p>}
  <ul className="mt-4 divide-y divide-[var(--stroke)]">{appRows.map(({key,icon:Icon})=>{
   const asset=data?.assets.find(a=>a.platform===key)??null;
   const meta=[asset?sizeText(asset.size):"",tag(key)].filter(Boolean).join(" · ");
   return <li key={key} className="py-4 grid gap-2">
    <div className="flex flex-wrap items-center gap-3">
     <div className="size-10 flex-none grid place-items-center rounded-xl bg-[var(--subtle-surface)] text-[var(--accent)]"><Icon size={19} aria-hidden="true"/></div>
     <div className="min-w-0 flex-1 basis-[160px]"><strong className="text-sm">{appTitle(key)}</strong><small className="block muted text-xs">{key==="ios"?translate("App Store'a yakında; şimdilik Mac'te Xcode ile kurulur"):data&&!asset?translate("Bu paket şu an yayımlanmış değil."):meta||"\u00a0"}</small></div>
     {key!=="ios"&&<div className="flex flex-wrap gap-2">
      <a className="inline-flex items-center gap-2 h-9 px-3 rounded-xl text-sm font-semibold bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]" href={"/download/"+key}><Download size={16} aria-hidden="true"/>{key==="windows"?translate("Doğrudan indir"):translate("İndir")}</a>
      {key==="windows"&&<a className="inline-flex items-center gap-2 h-9 px-3 rounded-xl text-sm font-semibold border border-[var(--stroke)] bg-[var(--surface)] hover:bg-[var(--subtle-surface)]" href={STORE_URL} target="_blank" rel="noreferrer"><ExternalLink size={16} aria-hidden="true"/>Microsoft Store</a>}
      <Button size="sm" variant="outline" aria-expanded={qr===key} onClick={()=>setQr(qr===key?null:key)}>{translate("QR kodu")}</Button>
     </div>}
    </div>
    {key==="windows"&&<p className="text-xs muted sm:pl-13">{translate("Store kopyası güncellemelerini Microsoft Store'dan alır; doğrudan kurulum kendini günceller.")}</p>}
    {key!=="ios"&&qr===key&&<div className="flex flex-wrap items-center gap-4 sm:pl-13">
     <img src={"/api/public/download-qr/"+key+".svg"} alt={translate("QR kodu")+": "+link(key)} width={132} height={132} className="rounded-lg bg-white p-2 border border-[var(--stroke)]"/>
     <div className="grid gap-2 min-w-0"><code className="text-xs break-all">{link(key)}</code><Button size="sm" variant="outline" onClick={()=>void copy(key)}><Copy size={14}/>{copied===key?translate("Kopyalandı"):translate("Bağlantıyı kopyala")}</Button></div>
    </div>}
   </li>})}</ul>
 </Card>;
}
