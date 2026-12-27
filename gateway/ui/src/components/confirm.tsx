import {useEffect,useState} from "react";
import {t as translate} from "../i18n";
import {Button,Dialog,DialogContent,DialogDescription,DialogTitle} from "./ui";

// The app's own confirmation dialog, in place of window.confirm(): mobile
// Safari stops showing a page's confirm() for good once the person ticks
// "don't allow this page to show dialogs", after which every button that asked
// first silently did nothing. Mount <ConfirmHost/> once (App).

type Pending={text:string;resolve:(ok:boolean)=>void};
let show:((p:Pending)=>void)|null=null;

/** Asks the person; resolves true for "Onayla". Without a mounted host, falls back to window.confirm. */
export function askConfirm(text:string):Promise<boolean>{
 if(!show)return Promise.resolve(typeof window!=="undefined"&&window.confirm(text));
 return new Promise(resolve=>show!({text,resolve}));
}

export function ConfirmHost(){
 const [pending,setPending]=useState<Pending|null>(null);
 useEffect(()=>{
  show=p=>setPending(old=>{old?.resolve(false);return p});
  return()=>{show=null};
 },[]);
 const close=(ok:boolean)=>{pending?.resolve(ok);setPending(null)};
 const [title,...rest]=(pending?.text??"").split("\n");
 return <Dialog open={!!pending} onOpenChange={open=>{if(!open)close(false)}}>
  <DialogContent>
   <DialogTitle className="pr-8 text-lg font-semibold break-words">{title}</DialogTitle>
   <DialogDescription className="mt-3 whitespace-pre-wrap break-words text-sm muted">{rest.join("\n").trim()}</DialogDescription>
   <div className="mt-6 flex justify-end gap-2">
    <Button variant="outline" onClick={()=>close(false)}>{translate("Vazgeç")}</Button>
    <Button autoFocus onClick={()=>close(true)}>{translate("Onayla")}</Button>
   </div>
  </DialogContent>
 </Dialog>;
}
