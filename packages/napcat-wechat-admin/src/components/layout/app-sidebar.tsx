import { useLayout } from "@/context/layout-provider";
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  SidebarRail,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarGroup,
  SidebarGroupLabel,
  useSidebar,
} from "@/components/ui/sidebar";
import { Link, useLocation } from "@tanstack/react-router";
import {
  LayoutDashboard,
  QrCode,
  BrainCircuit,
  MessagesSquare,
  ScrollText,
  Wrench,
  Settings2,
  MessageCircle,
  Bot,
  ContactRound,
  Library,
  CalendarClock,
  SlidersHorizontal,
  Terminal,
  FolderOpen,
  ChevronRight,
} from "lucide-react";

export const navigation = [
  { url: "/", title: "Agent 对话", icon: MessagesSquare, group: "工作" },
  { url: "/admin/preferences", title: "设置", icon: Settings2, group: "管理" },
  { url: "/admin/resources", title: "资料与工具", icon: FolderOpen, group: "工作" },
  { url: "/admin/agents", title: "Agent 连接", icon: Terminal, group: "secondary" },
  { url: "/admin/overview", title: "微信运行概览", icon: LayoutDashboard, group: "secondary" },
  { url: "/admin/messages", title: "协议消息", icon: MessagesSquare, group: "secondary" },
  { url: "/admin/account", title: "微信账号", icon: QrCode, group: "secondary" },
  {
    url: "/admin/replies",
    title: "AI 对话",
    icon: MessageCircle,
    group: "微信",
  },
  {
    url: "/admin/sessions",
    title: "微信会话",
    icon: MessagesSquare,
    group: "微信",
  },
  {
    url: "/admin/tasks",
    title: "定时投递",
    icon: CalendarClock,
    group: "微信",
  },
  { url: "/admin/bots", title: "机器人", icon: Bot, group: "微信" },
  {
    url: "/admin/personas",
    title: "人格",
    icon: ContactRound,
    group: "secondary",
  },
  {
    url: "/admin/knowledge",
    title: "知识库",
    icon: Library,
    group: "secondary",
  },
  {
    url: "/admin/models",
    title: "模型提供商",
    icon: BrainCircuit,
    group: "secondary",
  },
  {
    url: "/admin/capabilities",
    title: "运行权限",
    icon: SlidersHorizontal,
    group: "secondary",
  },
  { url: "/admin/tools", title: "工具与草稿", icon: Wrench, group: "secondary" },
  { url: '/admin/data', title: '本地资料库', icon: Library, group: 'secondary' },
  { url: '/admin/storage', title: '存储与维护', icon: ScrollText, group: 'secondary' },
  { url: "/admin/settings", title: "OneBot 连接", icon: Settings2, group: "secondary" },
];

export function AppSidebar() {
  const { collapsible, variant } = useLayout();
  const location = useLocation();
  const { setOpenMobile } = useSidebar();
  const activePath = ['/admin/search', '/admin/agents', '/admin/models', '/admin/capabilities', '/admin/account', '/admin/settings', '/admin/storage'].includes(location.pathname) ? '/admin/preferences' : ['/admin/knowledge', '/admin/personas', '/admin/data', '/admin/tools', '/admin/messages', '/admin/overview'].includes(location.pathname) ? '/admin/resources' : location.pathname;
  return (
    <Sidebar collapsible={collapsible} variant={variant} className="work-sidebar">
      <SidebarHeader>
        <Link
          to="/"
          className="brand-link flex items-center gap-3"
          aria-label="Wechat Agent首页"
        >
          <span className="brand-mark">
            <MessageCircle size={30} strokeWidth={1.7} /><ChevronRight className="brand-chevron" size={13} strokeWidth={2} />
          </span>
          <span className="group-data-[collapsible=icon]:hidden">
            <strong className="block text-[15px] tracking-tight">
              Wechat Agent
            </strong>
          </span>
        </Link>
      </SidebarHeader>
      <SidebarContent>
        {["工作", "微信", "管理"].map((group) => (
          <SidebarGroup key={group}>
            {group === '微信' && <SidebarGroupLabel>{group}</SidebarGroupLabel>}
            <SidebarMenu>
              {navigation
                .filter((n) => n.group === group)
                .map((item) => (
                  <SidebarMenuItem key={item.url}>
                    <SidebarMenuButton
                      asChild
                      isActive={activePath === item.url}
                      tooltip={item.title}
                    >
                      <Link to={item.url} onClick={() => setOpenMobile(false)}>
                        <item.icon />
                        <span>{item.title}</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarRail />
    </Sidebar>
  );
}
