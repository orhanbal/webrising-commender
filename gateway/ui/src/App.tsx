import {InAppMessages} from "./components/MessageCard";
import {lazy,startTransition,Suspense,useEffect,useRef,useState} from "react";
import type {ReactNode} from "react";
import {ArrowUpRight,Menu,Moon,Sun,X} from "./components/icons";
import {Button,Spinner} from "./components/ui";
import {getMe,api,type Account,type Pricing} from "./api";
import {Landing} from "./pages/Landing";
// Page chunks: loaded on demand, and prefetched in the background once the
// app is idle so moving between pages never waits for a download.
const pages={
 Auth:()=>import("./pages/Auth"),
 Plans:()=>import("./pages/Plans"),
 Dashboard:()=>import("./pages/Dashboard"),
 Billing:()=>import("./pages/Billing"),
 Devices:()=>import("./pages/Devices"),
 Workspace:()=>import("./pages/Workspace"),
 Approvals:()=>import("./pages/Approvals"),
 ScheduledTasks:()=>import("./pages/ScheduledTasks"),
 Sandboxes:()=>import("./pages/Sandboxes"),
 Team:()=>import("./pages/Team"),
 Audit:()=>import("./pages/Audit"),
 Invite:()=>import("./pages/Invite"),
 Usage:()=>import("./pages/Usage"),
 Download:()=>import("./pages/Download"),
 Account:()=>import("./pages/Account"),
 Install:()=>import("./pages/Install"),
 Console:()=>import("./pages/Console"),
 Legal:()=>import("./pages/Legal"),
 Content:()=>import("./pages/Content"),
 Unsubscribe:()=>import("./pages/Unsubscribe"),
 Changelog:()=>import("./pages/Changelog"),
 Partner:()=>import("./pages/Partner"),
 Connections:()=>import("./pages/Connections"),
 Operations:()=>import("./pages/Operations"),
 Proposals:()=>import("./pages/Proposals"),
 Monitoring:()=>import("./pages/Monitoring"),
 Alerts:()=>import("./pages/Alerts"),
 Endpoints:()=>import("./pages/Endpoints"),
};
const AuthPage=lazy(()=>pages.Auth().then(m=>({default:m.AuthPage})));
const PlansPage=lazy(()=>pages.Plans().then(m=>({default:m.PlansPage})));
const DashboardPage=lazy(()=>pages.Dashboard().then(m=>({default:m.DashboardPage})));
const BillingPage=lazy(()=>pages.Billing().then(m=>({default:m.BillingPage})));
const DevicesPage=lazy(()=>pages.Devices().then(m=>({default:m.DevicesPage})));
const WorkspacePage=lazy(()=>pages.Workspace().then(m=>({default:m.WorkspacePage})));
const ApprovalsPage=lazy(()=>pages.Approvals().then(m=>({default:m.ApprovalsPage})));
const ScheduledTasksPage=lazy(()=>pages.ScheduledTasks().then(m=>({default:m.ScheduledTasksPage})));
const SandboxesPage=lazy(()=>pages.Sandboxes().then(m=>({default:m.SandboxesPage})));
const TeamPage=lazy(()=>pages.Team().then(m=>({default:m.TeamPage})));
const AuditPage=lazy(()=>pages.Audit().then(m=>({default:m.AuditPage})));
const InvitePage=lazy(()=>pages.Invite().then(m=>({default:m.InvitePage})));
const UsagePage=lazy(()=>pages.Usage().then(m=>({default:m.UsagePage})));
const DownloadPage=lazy(()=>pages.Download().then(m=>({default:m.DownloadPage})));
const AccountPage=lazy(()=>pages.Account().then(m=>({default:m.AccountPage})));
const InstallPage=lazy(()=>pages.Install().then(m=>({default:m.InstallPage})));
const ConsolePage=lazy(()=>pages.Console().then(m=>({default:m.ConsolePage})));
const ContentPage=lazy(()=>pages.Content().then(m=>({default:m.ContentPage})));
const UnsubscribePage=lazy(()=>pages.Unsubscribe().then(m=>({default:m.UnsubscribePage})));
const LegalPage=lazy(()=>pages.Legal().then(m=>({default:m.LegalPage})));
const ChangelogPage=lazy(()=>pages.Changelog().then(m=>({default:m.ChangelogPage})));
const PartnerPage=lazy(()=>pages.Partner().then(m=>({default:m.PartnerPage})));
const PartnersInfoPage=lazy(()=>pages.Partner().then(m=>({default:m.PartnersInfoPage})));
const ConnectionsPage=lazy(()=>pages.Connections().then(m=>({default:m.ConnectionsPage})));
// İşlemler and Öneriler (approved operations, AI remediation and device-removal proposals).
const OperationsPage=lazy(()=>pages.Operations().then(m=>({default:m.OperationsPage})));
const ProposalsPage=lazy(()=>pages.Proposals().then(m=>({default:m.ProposalsPage})));
// Test ortamları (every device's sandboxes) shares the same panel lists.
const opsRoutes=["/operations","/proposals","/sandboxes"];
// İzleme, Alarmlar and Uç nokta kontrolleri (signed-in panel pages).
const MonitoringPage=lazy(()=>pages.Monitoring().then(m=>({default:m.MonitoringPage})));
const AlertsPage=lazy(()=>pages.Alerts().then(m=>({default:m.AlertsPage})));
const EndpointsPage=lazy(()=>pages.Endpoints().then(m=>({default:m.EndpointsPage})));
const monitoringRoutes=["/monitoring","/alerts","/endpoints"];
import { LanguageSwitcher,useLocale,t as translate } from "./i18n";
import { ConfirmHost } from "./components/confirm";

export type Nav=(path:string)=>void;
export type Theme="light"|"dark";
/** Public docs and guides (text in gateway/src/site-content.ts). */
const contentPaths=["/docs","/docs/getting-started","/docs/install","/docs/web-dashboard","/docs/desktop-app","/docs/hosts","/docs/terminals","/docs/sftp","/docs/tunnels","/docs/protocols","/docs/keys-and-identities","/docs/sync-and-backup","/docs/team-library","/docs/windows-dock","/docs/macos-menu-bar","/docs/linux-management-center","/docs/android-app","/docs/server-overview","/docs/disk-cleanup","/docs/processes","/docs/server-timers","/docs/docker","/docs/services","/docs/alerts","/docs/machine-power","/docs/network-security","/docs/scheduled-tasks","/docs/sandboxes","/docs/mcp","/docs/connect-claude","/docs/connect-chatgpt","/docs/connect-other-clients","/docs/local-mcp","/docs/agent","/docs/hybrid-access","/docs/mcp-tools","/docs/ai-permissions","/docs/approvals","/docs/audit-log","/docs/secret-masking","/docs/security-model","/docs/teams-and-roles","/docs/plans-and-billing","/docs/troubleshooting","/docs/glossary","/faq","/alternatives","/security","/guides/claude-server-terminal","/guides/remote-mcp-server","/guides/chatgpt-windows-files","/guides/ai-approvals"];
const routes=new Set(["/download","/console","/console/users","/console/organizations","/console/devices","/console/operations","/console/landing","/console/billing","/console/system","/console/brand","/console/legal","/console/marketing","/console/email","/unsubscribe","/","/features","/how-it-works","/login","/register","/forgot-password","/reset-password","/verify","/pricing","/checkout","/install","/dashboard","/account","/billing","/devices","/terminal","/files","/tasks","/scheduled-tasks","/mcp","/usage","/approvals","/team","/audit","/invite","/privacy","/terms","/refund","/changelog","/console/growth","/console/growth/traffic","/console/growth/crawlers","/console/growth/connections","/console/growth/downloads","/console/growth/usage","/console/growth/feedback","/console/growth/directories","/console/partners","/partner","/partners","/connections",...opsRoutes,...monitoringRoutes,...contentPaths]);
export function Brand({onClick,subtitle=false}:{onClick?:()=>void;subtitle?:boolean}){return <a href="/" onClick={e=>{if(onClick){e.preventDefault();onClick()}}} aria-label={translate("WECOMMANDER ana sayfa")} className="inline-flex flex-col gap-1 items-start"><img className="logo-light" src="/api/public/brand/logo_light" alt="WECOMMANDER"/><img className="logo-dark" src="/api/public/brand/logo_dark" alt="" aria-hidden="true"/>{subtitle&&<span className="text-[11px] tracking-wide text-[var(--muted)]">SSH · Server management · MCP</span>}</a>}
export function NavLink({to,nav,children,className}:{to:string;nav:Nav;children:ReactNode;className?:string}){return <a href={to} className={className} onClick={e=>{if(e.button===0&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey){e.preventDefault();nav(to)}}}>{children}</a>}
export function ThemeToggle({theme,onToggle}:{theme:Theme;onToggle:()=>void}){return <button type="button" className="theme-button" onClick={onToggle} aria-label={theme==="dark"?translate("Açık temaya geç"):translate("Koyu temaya geç")} title={theme==="dark"?translate("Windows açık tema"):translate("Windows koyu tema")}>{theme==="dark"?<Sun className="size-[19px]"/>:<Moon className="size-[19px]"/>}</button>}
/** Pages that need a signed-in account; without one they go to the login page. */
const accountRoutes=new Set(["/dashboard","/account","/billing","/devices","/terminal","/files","/tasks","/scheduled-tasks","/mcp","/usage","/approvals","/team","/audit","/download","/partner","/connections",...opsRoutes,...monitoringRoutes]);
function getPath(){const p=window.location.pathname;if(/^#(invite|token)=/.test(window.location.hash))return "/invite";if(p==="/app"||p==="/app/")return "/dashboard";return routes.has(p)?p:"/"}
export default function App(){
 const chosenLocale=useLocale();
 const [path,setPath]=useState(getPath);
 const [theme,setTheme]=useState<Theme>(()=>{const saved=localStorage.getItem("wecommander-theme");return saved==="dark"||saved==="light"?saved:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"});
 const [account,setAccount]=useState<Account|null>(null);
 const [checking,setChecking]=useState(true);
 const [pricing,setPricing]=useState<Pricing|null>(null);
 const [signupEnabled,setSignupEnabled]=useState<boolean|null>(null);
 const [mobile,setMobile]=useState(false);
 useEffect(()=>{const fn=()=>{startTransition(()=>setPath(getPath()));setMobile(false)};window.addEventListener("popstate",fn);return()=>window.removeEventListener("popstate",fn)},[]);
 useEffect(()=>{const mq=matchMedia("(prefers-color-scheme: dark)");const sync=()=>{if(!localStorage.getItem("wecommander-theme"))setTheme(mq.matches?"dark":"light")};mq.addEventListener("change",sync);return()=>mq.removeEventListener("change",sync)},[]);
 useEffect(()=>{document.documentElement.classList.toggle("light",theme==="light");document.documentElement.style.colorScheme=theme;document.querySelector('meta[name="theme-color"]')?.setAttribute("content",theme==="light"?"#f3f3f3":"#202020")},[theme]);
 useEffect(()=>{getMe().then(me=>{setAccount(me);setChecking(false)});
  const idle=(cb:()=>void)=>"requestIdleCallback" in window?(window as Window&{requestIdleCallback:(cb:()=>void)=>number}).requestIdleCallback(cb):setTimeout(cb,1200);
  idle(()=>{for(const load of Object.values(pages))load().catch(()=>undefined)});api<Pricing>("/api/public/plans").then(setPricing).catch(()=>setPricing(null));api<{signupEnabled:boolean}>("/api/public/config").then(config=>setSignupEnabled(config.signupEnabled)).catch(()=>setSignupEnabled(null))},[]);
 const navigate:Nav=to=>{
  const u=new URL(to,location.origin);
  if(u.origin!==location.origin){location.assign(to);return}
  history.pushState(null,"",u.pathname+u.search+u.hash);
  // Keep the current page on screen until the next one is ready (no blank
  // spinner screen while a page chunk loads).
  startTransition(()=>setPath(getPath()));setMobile(false);
  if(u.pathname==="/features"||u.pathname==="/how-it-works"){
    requestAnimationFrame(()=>document.getElementById(u.pathname.slice(1))?.scrollIntoView({behavior:"smooth",block:"start"}))
  }else window.scrollTo({top:0,behavior:"instant"});
 };
 // Cookieless page-view count for public pages: the server counts the first
 // page it renders; later in-app navigations send one tiny beacon (path and
 // query string only, no identifiers). Private pages are never reported.
 const firstView=useRef(true);
 useEffect(()=>{
  if(firstView.current){firstView.current=false;return}
  if(path.startsWith("/console")||accountRoutes.has(path))return;
  try{navigator.sendBeacon?.("/api/t",JSON.stringify({p:path,r:location.origin+"/",q:location.search.slice(0,1000)}))}catch{/* counting is best effort */}
 },[path]);
 useEffect(()=>{if(path==="/features"||path==="/how-it-works"){requestAnimationFrame(()=>document.getElementById(path.slice(1))?.scrollIntoView({behavior:"smooth",block:"start"}))}},[path]);
 // Signed out (never signed in, logged out, or the session expired on the
 // server): account pages go to the login page and come back afterwards.
 useEffect(()=>{
  if(checking||account||!accountRoutes.has(path))return;
  const next=path+window.location.search;
  history.replaceState(null,"","/login?next="+encodeURIComponent(next));
  setPath("/login");
 },[checking,account,path]);
 useEffect(()=>{const expired=()=>setAccount(null);window.addEventListener("wc:unauthorized",expired);return()=>window.removeEventListener("wc:unauthorized",expired)},[]);
 const refresh=async()=>{const me=await getMe();setAccount(me);return me};
 const toggle=()=>{setTheme(old=>{const next=old==="dark"?"light":"dark";localStorage.setItem("wecommander-theme",next);return next})};
 const logout=async()=>{try{await api("/api/auth/logout",{method:"POST"})}catch{}setAccount(null);navigate("/login")};
 useEffect(()=>{document.documentElement.lang=chosenLocale},[chosenLocale]);
 const content=<>
 {["/","/features","/how-it-works"].includes(path)&&<Landing nav={navigate} pricing={pricing} signupEnabled={signupEnabled}/>}
  {["/login","/register","/forgot-password","/reset-password","/verify"].includes(path)&&<AuthPage path={path} nav={navigate} refresh={refresh} pricing={pricing} signupEnabled={signupEnabled}/>}
  {path==="/install"&&<InstallPage nav={navigate}/>}
  {path==="/pricing"&&<PlansPage nav={navigate} pricing={pricing} account={account} signupEnabled={signupEnabled}/>}
  {path==="/checkout"&&<PlansPage nav={navigate} pricing={pricing} account={account} signupEnabled={signupEnabled} checkoutMode theme={theme}/>}
  {path.startsWith("/console")&&<ConsolePage nav={navigate} path={path} theme={theme} toggle={toggle} logout={logout}/>}
  {path==="/dashboard"&&<DashboardPage nav={navigate} path={path} account={account} checking={checking} refresh={refresh} logout={logout} theme={theme} toggle={toggle}/>}
  {path==="/billing"&&<BillingPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout} pricing={pricing}/>}
  {path==="/account"&&<AccountPage nav={navigate} account={account} checking={checking} refresh={refresh} logout={logout} theme={theme} toggle={toggle}/>} 
  {path==="/devices"&&<DevicesPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
  {["/terminal","/files","/tasks","/mcp"].includes(path)&&<WorkspacePage nav={navigate} path={path.slice(1) as "terminal"|"files"|"tasks"|"mcp"} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
  {path==="/approvals"&&<ApprovalsPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
  {path==="/scheduled-tasks"&&<ScheduledTasksPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
  {path==="/sandboxes"&&<SandboxesPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/team"&&<TeamPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/audit"&&<AuditPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/invite"&&<InvitePage nav={navigate} refresh={refresh}/>}
 {path==="/download"&&<DownloadPage nav={navigate} account={account} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/connections"&&<ConnectionsPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/partner"&&<PartnerPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/partners"&&<PartnersInfoPage nav={navigate} account={account}/>}
 {path==="/usage"&&<UsagePage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/operations"&&<OperationsPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/proposals"&&<ProposalsPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/monitoring"&&<MonitoringPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/alerts"&&<AlertsPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}
 {path==="/endpoints"&&<EndpointsPage nav={navigate} account={account} checking={checking} theme={theme} toggle={toggle} logout={logout}/>}

  {account&&["/dashboard","/account","/billing","/devices","/terminal","/files","/tasks","/scheduled-tasks","/mcp","/usage","/approvals","/team","/audit","/download","/partner","/connections",...opsRoutes,...monitoringRoutes].includes(path)&&<InAppMessages/>}
  <ConfirmHost/>
  {contentPaths.includes(path)&&<ContentPage path={path} nav={navigate}/>}
  {path==="/unsubscribe"&&<UnsubscribePage/>}
  {path==="/changelog"&&<ChangelogPage/>}
  {(path==="/privacy"||path==="/terms"||path==="/refund")&&<LegalPage page={path==="/privacy"?"privacy":path==="/refund"?"refund":"terms"}/>}
 </>;
 const globalHeader=!path.startsWith("/console")&&!["/dashboard","/account","/billing","/devices","/terminal","/files","/tasks","/scheduled-tasks","/mcp","/usage","/approvals","/team","/audit","/download","/partner","/connections",...opsRoutes,...monitoringRoutes].includes(path);
 return <div className="app-shell">
  {globalHeader&&<header className="site-header"><div className="container-w">
  <Brand onClick={()=>navigate("/")}/>
  <nav className="site-nav" aria-label={translate("Ana gezinme")}>
   <NavLink to="/features" nav={navigate} className="hide-sm">{translate("Özellikler")}</NavLink>
   <NavLink to="/how-it-works" nav={navigate} className="hide-sm">{translate("Nasıl çalışır?")}</NavLink>
   <NavLink to="/pricing" nav={navigate}>{translate("Fiyatlandırma")}</NavLink>
   <NavLink to="/docs" nav={navigate} className="hide-sm">{translate("Dokümantasyon")}</NavLink>
  </nav>
  <div className="nav-actions">
   <LanguageSwitcher compact/>
   <ThemeToggle theme={theme} onToggle={toggle}/>
   <span className="nav-sep hide-sm" aria-hidden="true"/>
   <Button size="sm" variant="ghost" className="hide-sm wc-nav-signin" onClick={()=>navigate(account?"/dashboard":"/login")}>{account?translate("Panelim"):translate("Giriş Yap")}</Button>
   <Button size="sm" className="wc-nav-install" onClick={()=>navigate("/install")}>{translate("Kurulum")} <ArrowUpRight className="size-4" aria-hidden="true"/></Button>
   <button type="button" aria-label={translate("Menü")} aria-expanded={mobile} className="mobile-menu" onClick={()=>setMobile(x=>!x)}>{mobile?<X/>:<Menu/>}</button>
  </div></div>
  {mobile&&<nav className="wc-mobile-nav" aria-label={translate("Mobil gezinme")}>
   <NavLink to="/features" nav={navigate}>{translate("Özellikler")}</NavLink>
   <NavLink to="/how-it-works" nav={navigate}>{translate("Nasıl çalışır?")}</NavLink>
   <NavLink to="/pricing" nav={navigate}>{translate("Fiyatlandırma")}</NavLink>
   <NavLink to="/docs" nav={navigate}>{translate("Dokümantasyon")}</NavLink>
   <NavLink to={account?"/dashboard":"/login"} nav={navigate}>{account?translate("Panelim"):translate("Giriş Yap")}</NavLink>
   <NavLink to="/install" nav={navigate}>{translate("Kurulum")} <ArrowUpRight size={15}/></NavLink>
   <LanguageSwitcher compact/>
  </nav>}
 </header>}
   <Suspense fallback={<div className="grid min-h-[50vh] place-items-center"><Spinner/></div>}>{globalHeader?<main id="main-content" tabIndex={-1} className="outline-none">{content}</main>:content}</Suspense>
 </div>;
}
