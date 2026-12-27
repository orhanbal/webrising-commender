import {useEffect,useState} from "react";
import {askConfirm} from "../components/confirm";
import {t as translate,useLocale} from "../i18n";
import {Plug,ShieldCheck,Trash2} from "../components/icons";
import {Button,Card,CardContent,CardDescription,CardHeader,CardTitle,Input} from "../components/ui";
import {api,type Account} from "../api";
import {dateText} from "../lib";
import {DashboardShell} from "./Dashboard";
import type {Nav,Theme} from "../App";

/**
 * Connected AI apps (Marketplace Sprint 2, MR-03): the OAuth connections of
 * the workspace, their profile (what the app may do) and disconnect.
 * Profiles are enforced by the gateway (mcp-call-context.ts).
 */
type Profile="read_only"|"managed"|"trusted";
type Connection={id:string;client:string;kind:string;host:string;user:string;mine:boolean;profile:Profile;createdAt:string;lastUsedAt:string|null};

const field="w-full rounded-xl border border-[var(--stroke)] bg-[var(--surface)] p-2.5 text-sm";

export function ConnectionsPage({nav,account,checking,theme,toggle,logout}:{nav:Nav;account:Account|null;checking:boolean;theme:Theme;toggle:()=>void;logout:()=>void}){
 useLocale();
 const [items,setItems]=useState<Connection[]|null>(null);
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const [busy,setBusy]=useState<string|null>(null);
 const [pending,setPending]=useState<{id:string;profile:Profile}|null>(null);
 const [password,setPassword]=useState("");
 const profiles:Array<[Profile,string,string]>=[
  ["managed",translate("Her değişiklikten önce sor"),translate("Okumalar doğrudan çalışır; her komut ve dosya değişikliği onayını bekler.")],
  ["read_only",translate("Yalnızca okuma"),translate("Okuyabilir, hiçbir şeyi değiştiremez.")],
  ["trusted",translate("Cihazların kendi yetkileri"),translate("Tam yetkideki cihazlarda komutlar sormadan çalışır.")],
 ];
 const load=()=>api<{items:Connection[]}>("/api/connections").then(r=>{setItems(r.items);setError("")}).catch(e=>setError(e instanceof Error?e.message:String(e)));
 useEffect(()=>{if(account)void load()},[account]);
 const setProfile=async(id:string,profile:Profile,currentPassword?:string)=>{
  setBusy(id);setError("");setNotice("");
  try{
   await api(`/api/connections/${id}/profile`,{method:"POST",body:JSON.stringify({profile,...(currentPassword?{currentPassword}:{})})});
   setPending(null);setPassword("");setNotice(translate("Profil değiştirildi. Bir sonraki araç çağrısından itibaren geçerli."));
   await load();
  }catch(e){setError(e instanceof Error?e.message:String(e))}
  finally{setBusy(null)}
 };
 const choose=(c:Connection,profile:Profile)=>{
  if(profile===c.profile)return;
  if(profile==="trusted"){setPending({id:c.id,profile});setPassword("");return}
  void setProfile(c.id,profile);
 };
 const revoke=async(c:Connection)=>{
  if(!await askConfirm(translate("Bu bağlantı kesilsin mi? Uygulama yeniden bağlanana kadar hiçbir araç çalıştıramaz.")))return;
  setBusy(c.id);setError("");setNotice("");
  try{await api(`/api/connections/${c.id}/revoke`,{method:"POST",body:"{}"});setNotice(translate("Bağlantı kesildi."));await load()}
  catch(e){setError(e instanceof Error?e.message:String(e))}
  finally{setBusy(null)}
 };
 return <DashboardShell nav={nav} path="/connections" account={account} logout={logout} theme={theme} toggle={toggle}>
  <span className="dash-kicker">{translate("YAPAY ZEKÂ")}</span><h1 className="dash-title mt-2">{translate("Bağlı uygulamalar")}</h1>
  <p className="muted text-sm mt-2">{translate("Claude, ChatGPT gibi hesabına bağlanan yapay zekâ uygulamaları. Her birinin neler yapabileceğini buradan seç ya da bağlantıyı kes.")}</p>
  {error&&<div role="alert" className="form-error mt-5">{error}</div>}
  {notice&&<p role="status" className="text-sm muted mt-4">{notice}</p>}
  {!account&&!checking?null:items===null?<p className="muted mt-8 text-sm" role="status">{translate("Yükleniyor…")}</p>:
  items.length===0?<Card className="p-7 mt-8"><div className="flex items-center gap-3"><Plug size={22} className="text-[var(--accent)]"/><h2 className="text-lg font-semibold">{translate("Bağlı yapay zekâ uygulaması yok")}</h2></div>
   <p className="muted mt-3 text-sm">{translate("Claude veya ChatGPT'ye uzak MCP sunucusu olarak wecommander.app/mcp adresini ekleyip giriş yaptığında burada görünür.")}</p></Card>:
  <div className="grid gap-4 mt-8">{items.map(c=><Card key={c.id}><CardHeader>
   <div className="flex flex-wrap items-start justify-between gap-3"><div><CardTitle>{c.client}</CardTitle>
    <CardDescription>{[c.host,c.mine?translate("sen"):c.user].filter(Boolean).join(" · ")}</CardDescription></div>
    <Button variant="outline" size="sm" disabled={busy===c.id} onClick={()=>void revoke(c)}><Trash2 size={15}/> {translate("Bağlantıyı kes")}</Button></div>
  </CardHeader><CardContent>
   <div className="grid sm:grid-cols-3 gap-2" role="radiogroup" aria-label={translate("Bu uygulama neler yapabilsin?")}>
    {profiles.map(([value,title,text])=><button key={value} type="button" role="radio" aria-checked={c.profile===value} disabled={busy===c.id}
     onClick={()=>choose(c,value)}
     className={"text-left rounded-xl border p-3 text-sm transition-colors "+(c.profile===value?"border-[var(--accent)] bg-[var(--subtle-surface)]":"border-[var(--stroke)] hover:bg-[var(--hover)]")}>
     <strong className="block">{title}</strong><span className="muted text-xs">{text}</span></button>)}
   </div>
   {pending?.id===c.id&&<div className="mt-4 rounded-xl border border-[var(--stroke)] p-4 grid gap-3">
    <p className="text-sm flex gap-2"><ShieldCheck size={18} className="text-[var(--accent)] shrink-0"/>{translate("Cihazların kendi yetkilerine geçmek için hesap şifreni gir. Yöneticilere e-posta gider.")}</p>
    <Input type="password" autoComplete="current-password" className={field} value={password} onChange={e=>setPassword(e.target.value)} placeholder={translate("Mevcut şifre")}/>
    <div className="flex gap-2"><Button size="sm" disabled={busy===c.id||password.length<1} onClick={()=>void setProfile(c.id,"trusted",password)}>{translate("Onayla")}</Button>
     <Button size="sm" variant="outline" onClick={()=>{setPending(null);setPassword("")}}>{translate("Vazgeç")}</Button></div>
   </div>}
   <p className="muted text-xs mt-4">{translate("Bağlandı")}: {dateText(c.createdAt)} · {translate("Son kullanım")}: {c.lastUsedAt?dateText(c.lastUsedAt):"—"}</p>
  </CardContent></Card>)}</div>}
  <p className="muted text-xs mt-6">{translate("Her profilde cihazların güvenlik ağı, root kuralları ve klasör sınırları geçerlidir.")}</p>
 </DashboardShell>;
}
