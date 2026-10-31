import { StrictMode, Suspense, lazy, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  Outlet,
} from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Moon, Sun, LockKeyhole, CircleStop, Contrast } from "lucide-react";
import { ThemeProvider, useTheme } from "@/context/theme-provider";
import { AuthenticatedLayout } from "@/components/layout/authenticated-layout";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Toaster } from "@/components/ui/sonner";
import { api, useResource, useAction, type Runtime } from "@/lib/api";
import { Account, Messages, Tools, Settings } from "@/pages";
const WorkspacePage = lazy(() => import('@/product-pages').then(m => ({ default: m.WorkspacePage })));
const ProvidersPage = lazy(() => import('@/product-pages').then(m => ({ default: m.ProvidersPage })));
const PersonasPage = lazy(() => import('@/product-pages').then(m => ({ default: m.PersonasPage })));
const BotsPage = lazy(() => import('@/product-pages').then(m => ({ default: m.BotsPage })));
const ConversationsPage = lazy(() => import('@/product-pages').then(m => ({ default: m.ConversationsPage })));
const KnowledgePage = lazy(() => import('@/product-pages').then(m => ({ default: m.KnowledgePage })));
const TasksPage = lazy(() => import('@/product-pages').then(m => ({ default: m.TasksPage })));
const SearchSettingsPage = lazy(() => import('@/product-pages').then(m => ({ default: m.SearchSettingsPage })));
const CapabilitiesPage = lazy(() => import('@/product-pages').then(m => ({ default: m.CapabilitiesPage })));
const RepliesPage = lazy(() => import('@/product-pages').then(m => ({ default: m.RepliesPage })));
import "@/styles/index.css";
import "@/styles/product.css";
const DataSourcesPage = lazy(() => import('@/product-data').then(m => ({ default: m.DataSourcesPage })));
const StoragePage = lazy(() => import('@/product-data').then(m => ({ default: m.StoragePage })));
import { AgentWorkspace, AgentConnections, SettingsHub } from '@/agent-pages';
import '@/styles/workbench.css';

const client = new QueryClient({
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false },
    mutations: { retry: false },
  },
});
function EnvironmentTag() {
  const status = useResource<Runtime>("status", true);
  const product = useResource<{
    settings: { testMode: boolean; emergencyStop: boolean };
  }>("product");
  if (!status.data?.verificationMode && !product.data?.settings.testMode) return null;
  return (
    <span className="environment-tag">
      {status.data?.verificationMode
        ? "隔离验证"
        : "测试台已开启"}
    </span>
  );
}
function GlobalStop() {
  const product = useResource<{settings:{emergencyStop:boolean}}>('product');
  const stop = useAction('product/settings', '已停止自动回复、定时投递与本地任务');
  return <Button className="global-stop" variant="ghost" size="sm" disabled={!product.data || product.data.settings.emergencyStop || stop.isPending} onClick={()=>stop.mutate({emergencyStop:true})}><CircleStop size={15}/>{product.data?.settings.emergencyStop ? '已紧急停止' : '紧急停止'}</Button>;
}
function App() {
  const [material, setMaterial] = useState(() => localStorage.getItem('workbench-material') === 'solid' ? 'solid' : 'glass');
  useEffect(() => {
    document.documentElement.dataset.material = material;
    localStorage.setItem('workbench-material', material);
  }, [material]);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [token, setToken] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const theme = useTheme();
  useEffect(() => {
    const fragment = new URLSearchParams(window.location.hash.slice(1)),
      initial = fragment.get("token");
    if (initial) {
      history.replaceState(null, "", window.location.pathname);
      setBusy(true);
      api("auth", { token: initial })
        .then(() => setAuthenticated(true))
        .catch((e) => {
          setError(e.message);
          setAuthenticated(false);
        })
        .finally(() => setBusy(false));
    } else
      void api<{ authenticated: boolean }>("auth")
        .then((d) => setAuthenticated(d.authenticated))
        .catch(() => {
          setError("无法连接本机服务");
          setAuthenticated(false);
        });
    const lost = () => {
      setAuthenticated(false);
      client.clear();
    };
    window.addEventListener("admin-auth-lost", lost);
    return () => window.removeEventListener("admin-auth-lost", lost);
  }, []);
  if (authenticated !== true)
    return (
      <div className="login-screen">
        <div className="login-panel">
          <div className="brand-mark">
            <LockKeyhole />
          </div>
          <h1>Wechat Agent</h1>
          {authenticated === null || busy ? (
            <p role="status">正在连接本机服务…</p>
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setError("");
                try {
                  await api("auth", { token });
                  setAuthenticated(true);
                  setToken("");
                } catch (error) {
                  setError((error as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label htmlFor="admin-token">管理口令</label>
              <Input
                id="admin-token"
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoComplete="current-password"
                required
              />
              <Button type="submit" className="w-full mt-4" disabled={busy}>
                进入工作台
              </Button>
            </form>
          )}
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
          {authenticated === false && <details className="login-help"><summary>查找管理口令</summary><p>使用启动时显示的管理链接，或打开数据目录中的 <code>storage/private/admin-token.json</code>。请勿分享口令。</p></details>}
        </div>
        <Toaster />
      </div>
    );
  return (
    <AuthenticatedLayout>
      <Header fixed className="work-header">
        <div className="ml-auto flex items-center gap-3">
          <EnvironmentTag />
          <GlobalStop />
          <Button size="icon" variant="ghost" aria-label={material === 'glass' ? '减少透明效果' : '开启透明效果'} title={material === 'glass' ? '减少透明效果' : '开启透明效果'} onClick={() => setMaterial(material === 'glass' ? 'solid' : 'glass')}><Contrast /></Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={
              theme.resolvedTheme === "dark" ? "切换浅色主题" : "切换深色主题"
            }
            title={theme.resolvedTheme === "dark" ? "切换浅色主题" : "切换深色主题"}
            onClick={() =>
              theme.setTheme(theme.resolvedTheme === "dark" ? "light" : "dark")
            }
          >
            {theme.resolvedTheme === "dark" ? <Sun /> : <Moon />}
          </Button>
        </div>
      </Header>
      <Main id="main" className="product-main">
        <Suspense fallback={<div className="inline-empty" role="status">正在打开工作区…</div>}><Outlet /></Suspense>
      </Main>
      <Toaster richColors closeButton />
    </AuthenticatedLayout>
  );
}
const rootRoute = createRootRoute({
  component: App,
  notFoundComponent: () => <p>页面不存在，请从左侧导航返回。</p>,
});
const routes = [
  createRoute({getParentRoute:()=>rootRoute,path:'/admin/search',component:SearchSettingsPage}),
  createRoute({getParentRoute:()=>rootRoute,path:'/admin/agents',component:AgentConnections}),
  createRoute({getParentRoute:()=>rootRoute,path:'/admin/preferences',component:SettingsHub}),
  createRoute({getParentRoute:()=>rootRoute,path:'/admin/resources',component:()=> <SettingsHub resources /> }),
  createRoute({getParentRoute:()=>rootRoute,path:'/admin/overview',component:WorkspacePage}),
  createRoute({getParentRoute:()=>rootRoute,path:'/admin/data',component:DataSourcesPage}),
  createRoute({getParentRoute:()=>rootRoute,path:'/admin/storage',component:StoragePage}),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: AgentWorkspace,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/account",
    component: Account,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/models",
    component: ProvidersPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/sessions",
    component: ConversationsPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/messages",
    component: Messages,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/tools",
    component: Tools,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/settings",
    component: Settings,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/bots",
    component: BotsPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/personas",
    component: PersonasPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/knowledge",
    component: KnowledgePage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/tasks",
    component: TasksPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/capabilities",
    component: CapabilitiesPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/replies",
    component: RepliesPage,
  }),
];
const router = createRouter({ routeTree: rootRoute.addChildren(routes) });
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <ThemeProvider defaultTheme="light">
        <RouterProvider router={router} />
      </ThemeProvider>
    </QueryClientProvider>
  </StrictMode>,
);
