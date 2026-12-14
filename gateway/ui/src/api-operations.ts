// REST helpers for İşlemler, Öneriler and the device detail view. Shapes are
// copied from the gateway (operations.ts, remediation.ts, device-removal.ts,
// machine-power.ts, device-update.ts, device-presence.ts, network-security.ts,
// device-containers.ts, device-services.ts) and the apps' readers
// (center-windows/Core/*.cs). Unlike api() in api.ts, failures keep the
// server's error code so a screen can say exactly what happened.
import {intlLocale} from "./i18n";

/** A failed call: HTTP status, the server's error code and its message, if any. */
export class ApiError extends Error {
 constructor(public status:number,public code:string,message:string,public body:Record<string,unknown>={}){super(message)}
}
function readCookie(name:string){const value=document.cookie.split("; ").find(x=>x.startsWith(name+"="));return value?decodeURIComponent(value.slice(name.length+1)):""}
/** Same session, CSRF and sign-out handling as api(); throws ApiError with the code intact. */
export async function call<T>(path:string,options:RequestInit={}):Promise<T>{
 const method=(options.method||"GET").toUpperCase();
 const headers=new Headers(options.headers||{});
 if(!["GET","HEAD"].includes(method))headers.set("X-CSRF-Token",readCookie("commender_csrf"));
 if(options.body&&typeof options.body==="string")headers.set("Content-Type","application/json");
 let res:Response;
 try{res=await fetch(path,{...options,headers,credentials:"same-origin",cache:"no-store"})}
 catch(e){throw new ApiError(0,"network",e instanceof Error?e.message:"network")}
 const body=await res.json().catch(()=>({})) as Record<string,unknown>;
 if(res.status===401&&!path.startsWith("/api/auth/"))window.dispatchEvent(new Event("wc:unauthorized"));
 if(!res.ok||body.ok===false){
  const code=typeof body.error==="string"?body.error:"http_"+res.status;
  const message=typeof body.message==="string"?body.message:code;
  throw new ApiError(res.status,code,message,body);
 }
 return body as T;
}
const post=<T>(path:string,body:unknown)=>call<T>(path,{method:"POST",body:JSON.stringify(body??{})});

// ---- roles -------------------------------------------------------------------
const rank:Record<string,number>={viewer:1,operator:2,admin:3,owner:4};
/** Workspace role at least `role` (viewer < operator < admin < owner). */
export function roleAtLeast(role:string|undefined,need:"viewer"|"operator"|"admin"){return (rank[role||""]??0)>=rank[need]!}

// ---- İşlemler (docs/OPERATION_STATE_MACHINE.md) -------------------------------
export type OperationState="APPROVED"|"DISPATCHED"|"ACCEPTED"|"RUNNING"|"SUCCEEDED"|"FAILED"|"INTERRUPTED"|"UNKNOWN"|"NOT_EXECUTED_PROVEN"|"DENIED";
export type Operation={id:string;deviceId:string|null;deviceName:string|null;targetKind:"agent"|"ssh";actionKind:string;summary:string;state:OperationState|string;error:string|null;requestedBy:string;createdAt:string;updatedAt:string;finishedAt:string|null;result?:unknown;message?:string};
export const OP_IN_PROGRESS=new Set(["APPROVED","DISPATCHED","ACCEPTED","RUNNING"]);
export const OP_FINAL=new Set(["SUCCEEDED","FAILED","INTERRUPTED","NOT_EXECUTED_PROVEN","DENIED"]);
export const OP_ATTENTION=new Set(["UNKNOWN","INTERRUPTED"]);
const deviceIdOk=(id:string)=>/^([0-9a-f-]{36}|ssh-[0-9a-f]{24})$/i.test(id);
export function listOperations(deviceId?:string|null,limit=200){
 const q="limit="+Math.max(1,Math.min(200,limit))+(deviceId&&deviceIdOk(deviceId)?"&deviceId="+deviceId.toLowerCase():"");
 return call<{items:Operation[];observedAt:string}>("/api/operations?"+q);
}
export const getOperation=(id:string)=>call<{item:Operation}>("/api/operations/"+encodeURIComponent(id));
/** The count on Onaylar: UNKNOWN, and INTERRUPTED of the last 7 days (as the apps count it). */
export function attentionCount(items:Operation[],now=Date.now()){return items.filter(i=>i.state==="UNKNOWN"||(i.state==="INTERRUPTED"&&now-Date.parse(i.updatedAt||i.createdAt)<=7*86400_000)).length}

// ---- Öneriler (docs/REMEDIATION.md) --------------------------------------------
export type RemediationState="PROPOSED"|"APPROVED"|"REJECTED"|"EXPIRED"|"CANCELLED"|"RUNNING"|"VERIFYING"|"SUCCEEDED"|"FAILED"|"PARTIAL"|"VERIFY_FAILED";
export type Remediation={id:string;deviceId:string|null;deviceName:string|null;targetKind:"agent"|"ssh";alertId:string|null;title:string;risk:"low"|"medium"|"high"|string;state:RemediationState|string;createdBy:string;createdAt:string;expiresAt:string;decidedBy:string|null;finishedAt:string|null};
export type RemediationStep={tool:string;args:Record<string,unknown>;why:string;risk:string;result?:{state:string;operationId:string|null;error:string|null;runId?:string}};
export type RemediationCheck={kind:string;args:Record<string,unknown>;expect:string;result?:{ok:boolean;observed?:unknown}};
export type RemediationDetail=Remediation&{diagnosis:string;steps:RemediationStep[];verify:RemediationCheck[];waitSeconds:number;stepsHash:string;decidedAt:string|null;decisionReason:string|null;startedAt:string|null;updatedAt:string;error:string|null;message:string};
export const REM_IN_PROGRESS=new Set(["APPROVED","RUNNING","VERIFYING"]);
export const REM_FINAL=new Set(["REJECTED","EXPIRED","CANCELLED","SUCCEEDED","FAILED","PARTIAL","VERIFY_FAILED"]);
/** canApprove: only an explicit false hides Onayla (an older gateway sends none), as in the apps. */
const flag=(v:unknown)=>v!==false;
export async function listRemediations(deviceId?:string|null,limit=100){
 const q="limit="+Math.max(1,Math.min(200,limit))+(deviceId&&deviceIdOk(deviceId)?"&deviceId="+deviceId.toLowerCase():"");
 const r=await call<{items:Remediation[];pendingCount?:number;canApprove?:boolean;observedAt:string}>("/api/remediations?"+q);
 return {...r,pendingCount:r.pendingCount??r.items.filter(i=>i.state==="PROPOSED").length,canApprove:flag(r.canApprove)};
}
export async function getRemediation(id:string){const r=await call<{item:RemediationDetail;canApprove?:boolean}>("/api/remediations/"+encodeURIComponent(id));return {item:r.item,canApprove:flag(r.canApprove)}}
/** Approve exactly the steps on screen: the server refuses another stepsHash (409 steps_hash_mismatch). */
export const approveRemediation=(id:string,stepsHash:string)=>post<{item:RemediationDetail}>("/api/remediations/"+encodeURIComponent(id)+"/approve",{stepsHash});
export const rejectRemediation=(id:string,reason?:string)=>post<{item:RemediationDetail}>("/api/remediations/"+encodeURIComponent(id)+"/reject",reason?.trim()?{reason:reason.trim().slice(0,500)}:{});
export const cancelRemediation=(id:string)=>post<{item:RemediationDetail}>("/api/remediations/"+encodeURIComponent(id)+"/cancel",{});

// ---- Cihaz kaldırma önerileri (docs/DEVICE_IDENTITY.md) --------------------------
export type DeviceRemoval={id:string;deviceId:string;deviceName:string|null;hostname:string|null;platform:string|null;lastSeenAt:string|null;online?:boolean;reason:string;createdBy:string;state:"PROPOSED"|"REMOVED"|"REJECTED"|"EXPIRED"|string;createdAt:string;expiresAt:string;decidedBy:string|null;decidedAt:string|null;decisionReason:string|null;message:string};
export async function listRemovals(){const r=await call<{items:DeviceRemoval[];pendingCount?:number;canApprove?:boolean}>("/api/device-removals");return {...r,pendingCount:r.pendingCount??r.items.filter(i=>i.state==="PROPOSED").length,canApprove:r.canApprove===true}}
export const approveRemoval=(id:string)=>post<{item:DeviceRemoval}>("/api/device-removals/"+encodeURIComponent(id)+"/approve",{});
export const rejectRemoval=(id:string,reason?:string)=>post<{item:DeviceRemoval}>("/api/device-removals/"+encodeURIComponent(id)+"/reject",reason?.trim()?{reason:reason.trim().slice(0,500)}:{});

// ---- devices (GET /api/devices items) ------------------------------------------
export type PresenceDisk={mount:string;usedBytes:number;totalBytes:number};
export type Presence={at:string;bootedAt:string|null;metrics:{cpuPercent:number|null;memUsedBytes:number|null;memTotalBytes:number|null;disks:PresenceDisk[]}|null};
export type UpdateStage="waiting_app"|"starting"|"downloading"|"installing"|"restarting"|"done"|"failed";
export type DeviceUpdate={stage:UpdateStage|string;percent:number|null;message:string|null;startedAt:string;updatedAt:string;fromVersion:string|null;toVersion:string|null};
/** The fields of a device the detail view and the cards read, besides the basic Device ones. */
export type DeviceFacts={state?:"online"|"booted"|"offline";presence?:Presence|null;supersededBy?:string|null;updateOffline?:boolean;update_available?:boolean|null;app_store?:boolean;update_via?:"app"|"installer"|"needs_root";update_requested_at?:string|null;update?:DeviceUpdate|null;operationJournal?:"ok"|"corrupt";capabilities?:string[]|null};
export const hasCapability=(d:{capabilities?:string[]|null},c:string)=>Array.isArray(d.capabilities)&&d.capabilities.includes(c);
export const updateRunning=(u:DeviceUpdate|null|undefined)=>!!u&&!["done","failed"].includes(u.stage);
/** POST /api/devices/:id/update (admin). The click is the approval of that one fixed update. */
export const requestUpdate=(id:string)=>post<{ok:true;status:"requested"|"started";via:string}>("/api/devices/"+encodeURIComponent(id)+"/update",{});
export const resetJournal=(id:string)=>post<{ok:true;operationJournal:"ok";movedTo:string|null}>("/api/devices/"+encodeURIComponent(id)+"/operation-journal/reset",{});
export const revokeDevice=(id:string)=>post<unknown>("/api/devices/"+encodeURIComponent(id)+"/revoke",{});

// ---- Yeniden başlat / Kapat (machine-power.ts) ------------------------------------
export type PowerOperation={id:string;action:"restart"|"shutdown";state:"scheduled"|"went_down"|"back"|"failed"|"timed_out";requestedAt:string|null;requestedBy:string;delaySeconds:number;scheduledAt:string|null;deadlineAt:string|null;wentDownAt:string|null;backAt:string|null;bootTime:string|null;bootId:string|null;previousBootTime:string|null;error:string|null};
export const getPower=(id:string)=>call<{operation:PowerOperation|null}>("/api/devices/"+encodeURIComponent(id)+"/power");
/** The admin's click after typing the machine's exact name is the approval of that one action. */
export const requestPower=(id:string,body:{action:"restart"|"shutdown";confirmName:string;delaySeconds:number})=>post<{ok:true;operation:PowerOperation|null;data:unknown}>("/api/devices/"+encodeURIComponent(id)+"/power",body);
export const POWER_MAX_DELAY=300;

// ---- read-only views ------------------------------------------------------------
export type Container={id:string;name:string;image:string;state:string;status:string;created?:string|number;ports?:string;health?:string|null;restartCount?:number;composeProject?:string;composeService?:string};
export type ContainerDaemon={daemon:string;kind?:string;label?:string;user?:string;socket?:string;truncated?:boolean;error?:string;containers:Container[]};
export type ContainerList={dockerInstalled?:boolean;daemons?:ContainerDaemon[];summary?:{total:number;running:number;stopped:number;unhealthy:number;restarting:number};observedAt?:string};
export const getContainers=(id:string)=>call<ContainerList>("/api/devices/"+encodeURIComponent(id)+"/containers");
export type Service={unit:string;description?:string;loadState?:string;activeState?:string;subState?:string;unitFileState?:string;mainPid?:number;memoryBytes?:number;since?:number;restarts?:number;protected?:boolean};
export type ServiceList={items:Service[];privilege?:string;windowsHelper?:boolean;summary?:{total:number;running:number;failed:number};truncated?:boolean;observedAt?:string};
export const getServices=(id:string)=>call<ServiceList>("/api/devices/"+encodeURIComponent(id)+"/services");
export type Port={proto?:string;address?:string;port:number;exposed?:boolean;pid?:number;process?:string;user?:string};
export type Firewall={active?:boolean|null;product?:string;summary?:string;profiles?:{name:string;enabled?:boolean;defaultInbound?:string}[];rules?:number;error?:string};
export type NetworkInfo={ports:{ports?:Port[];partial?:boolean;note?:string;error?:string};firewall:Firewall&{error?:string}};
export const getNetwork=(id:string)=>call<NetworkInfo>("/api/devices/"+encodeURIComponent(id)+"/network");
export type SecurityCheck={id:string;status:"ok"|"warn"|"critical"|"unknown"|string;title:string;detail:string};
export const getSecurity=(id:string)=>call<{checks:SecurityCheck[];generatedAt?:string}>("/api/devices/"+encodeURIComponent(id)+"/security");
export type ProcessItem={pid:number;name?:string;exe?:string;cpu?:number|null;memory?:number|null;startTime?:number;user?:string|null};
export const getProcesses=(id:string)=>call<{items:ProcessItem[];cpuSampleMs?:number;observedAt?:string}>("/api/devices/"+encodeURIComponent(id)+"/processes");

// ---- small formatters ---------------------------------------------------------
export function bytesText(n:number|null|undefined){
 if(n==null||!Number.isFinite(n)||n<0)return "";
 const units=["B","KB","MB","GB","TB"];let v=n,i=0;while(v>=1024&&i<units.length-1){v/=1024;i++}
 return (v>=100||i===0?Math.round(v):v.toFixed(1))+" "+units[i];
}
export const percentText=(n:number|null|undefined)=>n==null||!Number.isFinite(n)?"":new Intl.NumberFormat(intlLocale(),{style:"percent",maximumFractionDigits:0}).format(Math.max(0,Math.min(100,n))/100);
