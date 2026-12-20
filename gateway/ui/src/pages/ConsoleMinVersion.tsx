import {useEffect,useState} from "react";
import {api} from "../api";
import {useLocale} from "../i18n";
import {consoleText} from "../console-text";
import {Panel,fieldClass,smallButton} from "./ConsoleParts";

type State={build:number|null;macBuild:number|null;latest:{build:number|null;macBuild:number|null};
 devicesBelow:number;devicesBelowOnline:number;storeCopies:number};

/**
 * Console > System: En düşük sürüm. Devices below it get the usual remote
 * update from the gateway, without anyone pressing Güncelle (min-version.ts).
 */
export function MinVersionPanel(){
 const locale=useLocale()==="tr"?"tr":"en",ui=(s:string)=>consoleText(s,locale);
 const [state,setState]=useState<State|null>(null);
 const [build,setBuild]=useState(""),[macBuild,setMacBuild]=useState(""),[password,setPassword]=useState("");
 const [busy,setBusy]=useState(false),[message,setMessage]=useState("");
 const load=async()=>{
  const value=await api<State>("/api/console/settings/min-version");
  setState(value);setBuild(value.build?String(value.build):"");setMacBuild(value.macBuild?String(value.macBuild):"");
 };
 useEffect(()=>{void load().catch(e=>setMessage(String(e)))},[]);
 const parse=(v:string)=>v.trim()===""?null:Number(v.replace(/^\d+\.\d+\./,""));
 const save=async(nextBuild:number|null=parse(build),nextMac:number|null=parse(macBuild))=>{
  setBusy(true);setMessage("");
  try{
   await api("/api/console/settings/min-version",{method:"POST",body:JSON.stringify({build:nextBuild,macBuild:nextMac,currentPassword:password})});
   setPassword("");await load();setMessage(ui("Saved. Devices below it are being updated now; offline ones when they connect."));
  }catch(e){setMessage(String(e))}finally{setBusy(false)}
 };
 const valid=(v:string)=>v.trim()===""||Number.isSafeInteger(parse(v))&&(parse(v)??0)>0;
 return <Panel title={ui("Minimum app version")} description={ui("Apps and agents below this build are updated automatically and silently in the background, even while the computer is in use. Empty turns it off.")}>
  <div className="grid gap-4 sm:grid-cols-2 max-w-2xl">
   <label className="grid gap-1 text-sm"><span className="font-semibold">{ui("Windows and Linux (build)")}</span>
    <input inputMode="numeric" className={fieldClass} value={build} onChange={e=>setBuild(e.target.value)} placeholder={state?.latest.build?String(state.latest.build):""}/>
    <span className="text-xs text-[var(--muted)]">{ui("Newest published")}: {state?.latest.build??"—"}</span></label>
   <label className="grid gap-1 text-sm"><span className="font-semibold">{ui("macOS (build)")}</span>
    <input inputMode="numeric" className={fieldClass} value={macBuild} onChange={e=>setMacBuild(e.target.value)} placeholder={state?.latest.macBuild?String(state.latest.macBuild):""}/>
    <span className="text-xs text-[var(--muted)]">{ui("Newest published")}: {state?.latest.macBuild??"—"}</span></label>
  </div>
  {state&&<p className="mt-4 text-sm">{ui("Devices below the minimum")}: <strong className="tabular-nums">{state.devicesBelow}</strong> ({ui("online")}: {state.devicesBelowOnline}) · {ui("Microsoft Store copies (updated by the Store)")}: {state.storeCopies}</p>}
  <div className="mt-4 grid gap-2 max-w-md">
   <label className="text-sm font-semibold" htmlFor="min-version-password">{ui("Current administrator password")}</label>
   <input id="min-version-password" type="password" autoComplete="current-password" className={fieldClass} value={password} onChange={e=>setPassword(e.target.value)}/>
   <div className="flex flex-wrap gap-2">
    <button type="button" className={smallButton} disabled={busy||password.length<12||!valid(build)||!valid(macBuild)} onClick={()=>void save()}>{ui("Save")}</button>
    <button type="button" className={smallButton+" border-[var(--accent)] text-[var(--accent)]"} disabled={busy||password.length<12||!state||(state.latest.build===null&&state.latest.macBuild===null)}
     onClick={()=>void save(state?.latest.build??parse(build),state?.latest.macBuild??parse(macBuild))}>{ui("Update everyone to the newest version")}</button>
   </div>
  </div>
  <p className="mt-3 text-sm" role="status">{message}</p>
 </Panel>;
}
