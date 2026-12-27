// Standalone InkVoice shell: whiteboard home (/ and /voice), settings (/settings), login (/login),
// and WebSocket /events realtime sync.
import { createContext, lazy, Suspense, useContext, useEffect, useState } from "react";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useNavigate, useRouterState } from "@tanstack/react-router";
import { api } from "./api.js";
import { VoiceHomePage } from "./components/VoiceHomePage.js";

const LoginPage = lazy(() => import("./components/LoginPage.js").then((m) => ({ default: m.LoginPage })));
const SettingsPage = lazy(() => import("./components/SettingsPage.js").then((m) => ({ default: m.SettingsPage })));
import { t } from "./i18n.js";
import { OpenSessionProvider } from "./openSessions.js";
import { usePreferredLocale } from "./preferences.js";
import { configureInkVoiceApi } from "./sdkApi.js";
import {
  applyApprovalToPendingApprovals,
  applySessionEvent,
  applySessionEventToInfiniteData,
  type SessionMessagesInfiniteData
} from "./sessionMessageCache.js";
import type {
  ApprovalRequest,
  BootstrapPayload,
  GatewayEvent,
  SessionMessagesPayload
} from "../shared/types.js";

configureInkVoiceApi(api);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      staleTime: 5000
    }
  }
});

type GatewayConnectionStatus = "connecting" | "connected" | "disconnected";
const GatewayConnectionContext = createContext<GatewayConnectionStatus>("connecting");

function GatewayRealtime({
  enabled,
  onConnectionChange
}: {
  enabled: boolean;
  onConnectionChange: (status: GatewayConnectionStatus) => void;
}) {
  const client = useQueryClient();

  useEffect(() => {
    if (!enabled) return;
    const socketProtocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socketUrl = `${socketProtocol}://${window.location.host}/events`;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    let lastSequence: number | null = null;
    let stopped = false;

    const handleMessage = (message: MessageEvent) => {
      if (typeof message.data !== "string") return;
      const event = JSON.parse(message.data) as GatewayEvent & { seq?: number };
      if (typeof event.seq === "number") {
        if (lastSequence !== null && event.seq !== lastSequence + 1) void client.invalidateQueries();
        lastSequence = event.seq;
      }
      if (event.type === "workspace.updated") {
        if (event.payload.scope === "settings") window.dispatchEvent(new Event("inkvoice-settings-updated"));
        void client.invalidateQueries({ queryKey: ["bootstrap"] });
      }
      if (event.type === "voice.canvas.commit") {
        window.dispatchEvent(new CustomEvent("inkvoice-canvas-commit", { detail: event.payload }));
      }
      const rawType = (event as { type: string; payload?: unknown }).type;
      if (rawType === "canvas.snapshot.request") {
        window.dispatchEvent(new CustomEvent("inkvoice-canvas-snapshot-request", { detail: (event as { payload?: unknown }).payload }));
      }
      if (rawType === "canvas.handoff.requested") {
        window.dispatchEvent(new CustomEvent("inkvoice-canvas-handoff", { detail: { kind: "requested", ...((event as { payload?: Record<string, unknown> }).payload ?? {}) } }));
      }
      if (rawType === "canvas.handoff.resolved") {
        window.dispatchEvent(new CustomEvent("inkvoice-canvas-handoff", { detail: { kind: "resolved", ...((event as { payload?: Record<string, unknown> }).payload ?? {}) } }));
      }
      if (event.type === "bootstrap.updated") {
        client.setQueriesData<BootstrapPayload>({ queryKey: ["bootstrap"] }, (current) => {
          if (!current) return event.payload;
          const currentBoardId = current.activeBoard?.id ?? null;
          if (currentBoardId && event.payload.activeBoard?.id && currentBoardId !== event.payload.activeBoard.id) return current;
          return event.payload;
        });
      }
      if (event.type === "approval.created" || event.type === "approval.updated") {
        client.setQueriesData<ApprovalRequest[]>(
          { queryKey: ["pendingApprovals"] },
          (current) => applyApprovalToPendingApprovals(current, event.payload)
        );
      }
      if (
        event.type === "transcript.event" ||
        event.type === "turn.created" ||
        event.type === "turn.updated" ||
        event.type === "turn.completed" ||
        event.type === "approval.created" ||
        event.type === "approval.updated"
      ) {
        const sessionId = event.payload.sessionId;
        if (sessionId) {
          client.setQueryData<SessionMessagesPayload>(["sessionMessages", sessionId], (current) =>
            applySessionEvent(current, event)
          );
          client.setQueryData<SessionMessagesInfiniteData>(["sessionMessagesInfinite", sessionId], (current) =>
            applySessionEventToInfiniteData(current, event)
          );
        }
      }
    };

    const connect = () => {
      if (stopped) return;
      onConnectionChange("connecting");
      socket = new WebSocket(socketUrl);
      socket.onopen = () => {
        reconnectAttempt = 0;
        onConnectionChange("connected");
      };
      socket.onmessage = handleMessage;
      socket.onclose = () => {
        if (stopped) return;
        onConnectionChange("disconnected");
        const delay = Math.min(8000, 1000 * 2 ** reconnectAttempt);
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(connect, delay);
      };
      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();
    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [client, enabled, onConnectionChange]);

  return null;
}

function RootLayout() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const locale = usePreferredLocale();
  const isLogin = pathname === "/login";
  const isVoiceHome = pathname === "/" || pathname === "/voice" || pathname.startsWith("/voice/");
  const [gatewayConnection, setGatewayConnection] = useState<GatewayConnectionStatus>("connecting");

  return (
    <GatewayConnectionContext.Provider value={gatewayConnection}>
      <GatewayRealtime enabled={!isLogin} onConnectionChange={setGatewayConnection} />
      {isVoiceHome && gatewayConnection !== "connected" ? (
        <div
          className={`voice-connection-pill ${gatewayConnection === "disconnected" ? "is-disconnected" : "is-connecting"}`}
          role="status"
          aria-live="polite"
        >
          <span className="voice-connection-dot" aria-hidden="true" />
          <span>
            {gatewayConnection === "disconnected"
              ? (locale === "zh" ? "网关连接已断开，正在重连…" : "Gateway disconnected, reconnecting...")
              : (locale === "zh" ? "正在连接网关…" : "Connecting to gateway...")}
          </span>
        </div>
      ) : null}
      {!isLogin ? (
        <div
          data-ink-inactive={isVoiceHome ? undefined : "true"}
          aria-hidden={isVoiceHome ? undefined : true}
          style={
            isVoiceHome
              ? { display: "contents" }
              : { position: "fixed", inset: 0, visibility: "hidden", pointerEvents: "none", zIndex: 0 }
          }
        >
          <VoiceHomeShell />
        </div>
      ) : null}
      {!isVoiceHome ? (
        <div style={{ position: "relative", zIndex: 10 }}>
          <Outlet />
        </div>
      ) : null}
    </GatewayConnectionContext.Provider>
  );
}

function VoiceHomeShell() {
  const locale = usePreferredLocale();
  const navigate = useNavigate();

  const { data, isLoading, error } = useQuery({
    queryKey: ["bootstrap", "default"],
    queryFn: () => api.bootstrap()
  });
  const approvalsQuery = useQuery({
    queryKey: ["pendingApprovals"],
    queryFn: () => api.pendingApprovals(),
    enabled: Boolean(data)
  });

  if (isLoading) return <div className="loading-screen voice-loading">{t(locale, "voiceHomeInitializing")}</div>;
  if (error) return <div className="loading-screen error">{t(locale, "workspaceLoadFailed")}</div>;
  if (!data) return <div className="loading-screen">{t(locale, "noData")}</div>;

  return (
    <VoiceHomePage
      key={data.activeBoard?.id}
      data={data}
      locale={locale}
      pendingApprovals={approvalsQuery.data ?? []}
      apiClient={api}
      hostExtension={{
        assistantName: "InkVoice",
        onOpenFullSettings: () => void navigate({ to: "/settings" }),
        fullSettingsLabel: t(locale, "settings")
      }}
    />
  );
}

function SettingsRouteComponent() {
  const locale = usePreferredLocale();
  return (
    <Suspense fallback={<div className="loading-screen">{locale === "zh" ? "加载中…" : "Loading…"}</div>}>
      <SettingsPage locale={locale} />
    </Suspense>
  );
}

function LoginRouteComponent() {
  return (
    <Suspense fallback={<div className="loading-screen">Loading…</div>}>
      <LoginPage />
    </Suspense>
  );
}

function EmptyRouteComponent() {
  return null;
}

const rootRoute = createRootRoute({ component: RootLayout });
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: EmptyRouteComponent });
const voiceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/voice", component: EmptyRouteComponent });
const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: SettingsRouteComponent });
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", component: LoginRouteComponent });

const routeTree = rootRoute.addChildren([indexRoute, voiceRoute, settingsRoute, loginRoute]);
const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function useGatewayConnectionStatus() {
  return useContext(GatewayConnectionContext);
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <OpenSessionProvider>
        <RouterProvider router={router} />
      </OpenSessionProvider>
    </QueryClientProvider>
  );
}
