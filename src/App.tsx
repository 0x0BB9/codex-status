import { createPortal } from "react-dom";
import {
  startTransition,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import {
  availableMonitors,
  getCurrentWindow,
  PhysicalPosition,
  PhysicalSize,
} from "@tauri-apps/api/window";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { ThreadHistory } from "./ThreadHistory";
import { useAccountQuotas } from "./lib/use-account-quotas";
import { rankAccounts } from "./lib/quota-batch";
import { checkQuota, countdown, type Sample } from "./lib/quota-alerts";
import { getErrorMessage } from "./lib/error-message";
import { listThreadHistory, compareThreadHistory, describeHistoryChanges, type HistoryClient, type HistoryEntry } from "./lib/thread-history";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import type { PlanType, ServerNotification } from "./generated";
import type {
  Account,
  AccountLoginCompletedNotification,
  ConfigReadParams,
  ConfigReadResponse,
  GetAccountRateLimitsResponse,
  LoginAccountParams,
  LoginAccountResponse,
  RateLimitSnapshot,
  RateLimitWindow,
  Thread,
  ThreadListParams,
  ThreadListResponse,
  ThreadStartParams,
  ThreadStartResponse,
} from "./generated/v2";
import { CodexAppServerClient, DEFAULT_CODEX_WS_URL } from "./lib/codex-app-server";
import {
  clearLocalCodexAccountInvalid,
  deleteLocalCodexAccount,
  ensureFileAuthCredentialsStore,
  ensureHistoryProviderDefinitions,
  listLocalCodexAccounts,
  markLocalCodexAccountInvalid,
  readDesktopBridgeStatus,
  restartCodexDesktopClient,
  saveApiConnectionProfile,
  saveCurrentCodexAccount,
  switchLocalCodexAccount,
  testApiConnectionProfile,
  type SaveApiConnectionParams,
  type DesktopBridgeStatus,
  type StoredCodexRegistry,
} from "./lib/local-codex-accounts";
import {
  EMPTY_THREAD_BOARD_METADATA,
  listThreadBoardMetadata,
  setThreadBoardMetadata,
  type ThreadBoardMetadata,
  type ThreadBoardState,
  type ThreadPriority,
  type ThreadStage,
} from "./lib/thread-board";
import {
  CodexAppServerShellClient,
  isTauriRuntime,
} from "./lib/tauri-shell";
import {
  readCodexResetCredits,
  type ResetCreditsSnapshot,
} from "./lib/reset-credits";
import "./App.css";

type ConnectionState = "disconnected" | "connecting" | "connected" | "error";
type FloatingMode = "expanded" | "peek";
type AppTheme =
  | "ember"
  | "ocean"
  | "aurora"
  | "forest"
  | "coral"
  | "graphite";
const pages = { accounts: "账号", board: "看板", more: "更多" } as const;
type Page = keyof typeof pages;
type ThreadFilter = "active" | "waiting" | "pinned" | "all" | "recent" | "idle" | "systemError";
type ThreadGroupBy = "none" | "project" | "priority" | "stage";
type AppUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "installing"
  | "current"
  | "error";
type AppUpdateState = {
  error: string | null;
  phase: AppUpdatePhase;
  progress: number | null;
  version: string | null;
};
type CompletedUpdateNotice = {
  fromVersion: string | null;
  notes: string;
  toVersion: string;
};
type PendingAppUpdate = CompletedUpdateNotice & {
  startedAt: number;
};
type AccountLoginFlow = {
  authUrl?: string;
  loginId: string;
  startedAt: number;
  targetAccountKey?: string;
  targetAccountTitle?: string;
  type: "chatgpt" | "chatgptDeviceCode";
  userCode?: string;
  verificationUrl?: string;
};
type ApiConnectionDraft = SaveApiConnectionParams;
type DashboardClient = HistoryClient & {
  cancelAccountLogin: (loginId: string) => Promise<unknown>;
  connect: (target: string) => Promise<unknown>;
  disconnect: (reason?: string) => void;
  getAccount: (refreshToken?: boolean) => Promise<{ account: Account | null }>;
  getRateLimits: () => Promise<GetAccountRateLimitsResponse>;
  isConnected: () => boolean;
  listThreads: (params: ThreadListParams) => Promise<ThreadListResponse>;
  readConfig: (params?: ConfigReadParams) => Promise<ConfigReadResponse>;
  startAccountLogin: (params: LoginAccountParams) => Promise<LoginAccountResponse>;
  startThread: (params: ThreadStartParams) => Promise<ThreadStartResponse>;
};

class HistoryVerificationError extends Error {}

const HISTORY_NOTICE_STORAGE_KEY = "codex-status-floater.historyNotice";

const MAX_LOG_LINES = 6;
const RESET_CREDITS_REFRESH_MS = 5 * 60_000;
const RESET_CREDITS_RETRY_MS = 60_000;
const BRIDGE_STATUS_REFRESH_MS = 3_000;
const RESTART_CODEX_CLIENT_AFTER_SWITCH_KEY =
  "codex-status-floater.restartCodexClientAfterSwitch";
const APP_THEME_STORAGE_KEY = "codex-status-floater.theme";
const LAST_RUN_APP_VERSION_KEY = "codex-status-floater.lastRunAppVersion";
const PENDING_APP_UPDATE_KEY = "codex-status-floater.pendingAppUpdate";
const CURRENT_RELEASE_VERSION = "0.1.32";
const CURRENT_RELEASE_NOTES = [
  "启动时及每 6 小时检查小工具更新。",
  "发现新版时，点击版本号旁的绿色箭头更新。",
].join("\n");

function normalizeBridgeStatusMessage(status: DesktopBridgeStatus) {
  if (/high demand|429|too many requests/i.test(status.message)) {
    return "GPT 服务端当前负载较高，Codex 正在等待后重试。";
  }
  if (/expected an id that begins with ['\"]fc_/i.test(status.message)) {
    return "这条聊天的工具调用格式与当前模型不兼容。浮窗不会改写聊天记录，请切回原连接或新建聊天。";
  }
  if (/array too long/i.test(status.message)) {
    return "这条聊天的推理数据与当前模型不兼容。浮窗不会改写聊天记录，请切回原连接或新建聊天。";
  }
  return status.message;
}

function bridgeStatusIsVisible(status: DesktopBridgeStatus, now = Date.now()) {
  const age = now - status.updatedAtMs;
  const ttl = status.state === "completed"
    ? 60_000
    : status.state === "failed"
      ? 15 * 60_000
      : 30 * 60_000;
  return age >= 0 && age <= ttl;
}
const EMPTY_API_CONNECTION_DRAFT: ApiConnectionDraft = {
  profileId: null,
  label: "DeepSeek API",
  apiKey: "",
  baseUrl: "",
  model: "deepseek-v4.1-flash",
  workspaceName: null,
  workspaceId: null,
};
const APP_THEMES: Array<{
  id: AppTheme;
  label: string;
  swatch: string;
}> = [
  {
    id: "ember",
    label: "奶油",
    swatch: "linear-gradient(135deg, #c96f35 0 48%, #fffaf1 48%)",
  },
  {
    id: "ocean",
    label: "雾蓝",
    swatch: "linear-gradient(135deg, #397e9d 0 48%, #f9fcfd 48%)",
  },
  {
    id: "aurora",
    label: "极光",
    swatch:
      "linear-gradient(135deg, #397ae0 0 34%, #8ed9cd 34% 58%, #f5f9fe 58%)",
  },
  {
    id: "forest",
    label: "鼠尾草",
    swatch: "linear-gradient(135deg, #4f825a 0 48%, #fbfdf9 48%)",
  },
  {
    id: "coral",
    label: "蜜桃",
    swatch: "linear-gradient(135deg, #c96355 0 48%, #fffaf7 48%)",
  },
  {
    id: "graphite",
    label: "云灰",
    swatch: "linear-gradient(135deg, #5b6f82 0 48%, #fbfcfd 48%)",
  },
];
const PLAN_TYPE_LABELS: Record<PlanType, string> = {
  free: "免费版",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  team: "Team",
  self_serve_business_usage_based: "Business 按量版",
  business: "Business",
  enterprise_cbp_usage_based: "Enterprise 按量版",
  enterprise: "Enterprise",
  edu: "教育版",
  unknown: "未知套餐",
};
const THREAD_FILTER_LABELS: Record<ThreadFilter, string> = {
  all: "全部",
  active: "进行中", waiting: "待处理", pinned: "关注",
  recent: "最近活跃",
  idle: "空闲",
  systemError: "异常",
};
const THREAD_GROUP_LABELS: Record<ThreadGroupBy, string> = {
  none: "不分组",
  project: "按项目",
  priority: "按优先级",
  stage: "按阶段",
};
const PRIORITY_LABELS: Record<ThreadPriority, string> = {
  none: "未设优先级",
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级",
};
const STAGE_LABELS: Record<ThreadStage, string> = {
  none: "未设阶段",
  todo: "待处理",
  doing: "进行中",
  waiting: "等待中",
  done: "已完成",
};
const PRIORITY_ORDER: ThreadPriority[] = ["high", "medium", "low", "none"];
const STAGE_ORDER: ThreadStage[] = ["todo", "doing", "waiting", "done", "none"];
const RECENT_THREAD_ACTIVITY_SECONDS = 10 * 60;
const SNAP_EDGE_DISTANCE = 28;
const SNAP_SETTLE_DELAY_MS = 160;
const FLOATING_DIM_DELAY_MS = 2_500;
const FLOATING_COLLAPSE_DELAY_MS = 7_000;
const FLOATING_RIGHT_DOCK_TOLERANCE = SNAP_EDGE_DISTANCE + 8;
const FLOATING_PEEK_LOGICAL_SIZE = { width: 82, height: 168 };
const FLOATING_EXPANDED_MIN_LOGICAL_SIZE = { width: 360, height: 620 };
const FLOATING_DEFAULT_EXPANDED_LOGICAL_SIZE = { width: 430, height: 860 };
const IS_WINDOWS =
  typeof navigator !== "undefined" && navigator.userAgent.includes("Windows");
const IS_MACOS =
  typeof navigator !== "undefined" && navigator.userAgent.includes("Macintosh");
const CAN_INSTALL_APP_UPDATE = IS_WINDOWS || IS_MACOS;
const RELEASE_URL = "https://github.com/0x0BB9/codex-status/releases";
const INITIAL_APP_UPDATE_STATE: AppUpdateState = {
  error: null,
  phase: "idle",
  progress: null,
  version: null,
};

function isAppTheme(value: string | null): value is AppTheme {
  return APP_THEMES.some((theme) => theme.id === value);
}

function getReleaseUrl(version: string) {
  return `${RELEASE_URL}/tag/v${version.replace(/^v/, "")}`;
}

function compactUpdateNotes(notes: string) {
  const lines = notes
    .split("\n")
    .map((line) => line.trim().replace(/^#+\s*/, "").replace(/^-\s*/, ""))
    .filter(
      (line) =>
        line && !["更新内容", "更新说明", "安全说明"].includes(line),
    )
    .slice(0, 4);

  return lines.length > 0 ? lines.join("\n") : "新版已经安装完成。";
}

function readPendingAppUpdate(): PendingAppUpdate | null {
  if (typeof window === "undefined") {
    return null;
  }

  const rawValue = window.localStorage.getItem(PENDING_APP_UPDATE_KEY);
  if (!rawValue) {
    return null;
  }

  try {
    const value = JSON.parse(rawValue) as Partial<PendingAppUpdate>;
    if (
      typeof value.toVersion !== "string" ||
      typeof value.notes !== "string" ||
      typeof value.startedAt !== "number"
    ) {
      return null;
    }

    return {
      fromVersion: typeof value.fromVersion === "string" ? value.fromVersion : null,
      notes: value.notes,
      startedAt: value.startedAt,
      toVersion: value.toVersion,
    };
  } catch {
    return null;
  }
}

function getCompletedUpdateNotice(
  currentVersion: string,
  hadExistingAppState: boolean,
): CompletedUpdateNotice | null {
  const pendingUpdate = readPendingAppUpdate();
  if (pendingUpdate?.toVersion === currentVersion) {
    window.localStorage.removeItem(PENDING_APP_UPDATE_KEY);
    return pendingUpdate;
  }

  const previousVersion = window.localStorage.getItem(LAST_RUN_APP_VERSION_KEY);
  if (previousVersion && previousVersion !== currentVersion) {
    return {
      fromVersion: previousVersion,
      notes:
        currentVersion === CURRENT_RELEASE_VERSION
          ? CURRENT_RELEASE_NOTES
          : "新版已经安装完成，可在更新日志中查看详细变化。",
      toVersion: currentVersion,
    };
  }

  if (
    !previousVersion &&
    hadExistingAppState &&
    currentVersion === CURRENT_RELEASE_VERSION
  ) {
    return {
      fromVersion: null,
      notes: CURRENT_RELEASE_NOTES,
      toVersion: currentVersion,
    };
  }

  return null;
}

type AppWindow = ReturnType<typeof getCurrentWindow>;
type MonitorInfo = Awaited<ReturnType<typeof availableMonitors>>[number];
type FloatingWindowSnapshot = {
  position: {
    x: number;
    y: number;
  };
  size: {
    height: number;
    width: number;
  };
};

function formatPlanType(planType: PlanType | null | undefined) {
  if (!planType) {
    return "未知套餐";
  }

  return PLAN_TYPE_LABELS[planType] ?? planType;
}

function formatPercent(value: number | null | undefined) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return "暂无";
  }

  return `${Math.round(value)}%`;
}

function getUsageTone(value: number | null | undefined) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return "unknown";
  }

  if (value >= 90) {
    return "danger";
  }

  if (value >= 70) {
    return "warning";
  }

  return "safe";
}

function getUsageToneText(
  value: number | null | undefined,
  label = "短周期用量",
) {
  switch (getUsageTone(value)) {
    case "danger":
      return `${label}紧张`;
    case "warning":
      return `${label}偏高`;
    case "safe":
      return `${label}正常`;
    default:
      return `${label}未知`;
  }
}

function ResetClock({ reset, wide }: { reset?: number | null; wide: boolean }) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (wide && reset && reset > now) {
    const minutes = Math.ceil((reset - now) / 60);
    const h = Math.floor(minutes / 60);
    const label = h >= 24 ? Math.floor(h / 24) + "天" + h % 24 + "时"
      : h ? h + "h" + minutes % 60 + "m" : minutes + "m";
    return <small>{label} 后重置</small>;
  }
  return <small>{countdown(reset, now)}{reset && reset > now ? <><br />后重置</> : null}</small>;
}

function shortName(name: string) {
  return name.trim().split(/[@\s]/)[0];
}

function formatRateLimitWindowSummaryLabel(
  window: { windowDurationMins: number | null } | null | undefined,
  fallback = "短周期用量",
) {
  const durationMins = window?.windowDurationMins;
  if (!durationMins) {
    return fallback;
  }

  if (durationMins === 300) {
    return "五小时用量";
  }

  if (durationMins === 10_080) {
    return "一周用量";
  }

  if (durationMins % 10_080 === 0) {
    return `${durationMins / 10_080} 周用量`;
  }

  if (durationMins % 1_440 === 0) {
    return `${durationMins / 1_440} 天用量`;
  }

  if (durationMins % 60 === 0) {
    return `${durationMins / 60} 小时用量`;
  }

  return `${durationMins} 分钟用量`;
}

function formatRateLimitWindowCompactLabel(
  window: { windowDurationMins: number | null } | null | undefined,
) {
  const durationMins = window?.windowDurationMins;
  if (!durationMins) {
    return "短周期";
  }

  if (durationMins === 300) {
    return "5小时";
  }

  if (durationMins === 10_080) {
    return "1周";
  }

  if (durationMins % 10_080 === 0) {
    return `${durationMins / 10_080}周`;
  }

  if (durationMins % 1_440 === 0) {
    return `${durationMins / 1_440}天`;
  }

  if (durationMins % 60 === 0) {
    return `${durationMins / 60}小时`;
  }

  return `${durationMins}分钟`;
}

function getGlobalPrimaryUsage(rateLimits: RateLimitSnapshot[]) {
  const primaryWindows = rateLimits
    .map((snapshot) => ({
      poolLabel: snapshot.limitName ?? snapshot.limitId ?? "默认额度池",
      secondary: snapshot.secondary,
      window: snapshot.primary,
    }))
    .filter((entry) => entry.window?.usedPercent !== undefined);
  const fiveHourWindows = primaryWindows.filter(
    (entry) => entry.window?.windowDurationMins === 300,
  );
  const candidates = fiveHourWindows.length > 0 ? fiveHourWindows : primaryWindows;
  const tightest = candidates.reduce<(typeof candidates)[number] | null>(
    (current, entry) => {
      if (!current) {
        return entry;
      }

      return (entry.window?.usedPercent ?? -1) > (current.window?.usedPercent ?? -1)
        ? entry
        : current;
    },
    null,
  );
  const selectedWindow = tightest?.window ?? null;
  const usedPercent = selectedWindow?.usedPercent ?? null;

  return {
    windows: [selectedWindow, tightest?.secondary],
    compactLabel: formatRateLimitWindowCompactLabel(selectedWindow),
    label: formatRateLimitWindowSummaryLabel(selectedWindow),
    poolLabel: tightest?.poolLabel ?? null,
    resetsAt: selectedWindow?.resetsAt ?? null,
    tone: getUsageTone(usedPercent),
    usedPercent,
  };
}

function clamp(value: number, min: number, max: number) {
  if (max < min) {
    return min;
  }

  return Math.min(Math.max(value, min), max);
}

function getNearestMonitor(
  position: PhysicalPosition,
  width: number,
  height: number,
  monitors: MonitorInfo[],
) {
  const centerX = position.x + width / 2;
  const centerY = position.y + height / 2;

  return monitors.reduce<MonitorInfo | null>((nearest, monitor) => {
    if (!nearest) {
      return monitor;
    }

    const monitorCenterX = monitor.workArea.position.x + monitor.workArea.size.width / 2;
    const monitorCenterY = monitor.workArea.position.y + monitor.workArea.size.height / 2;
    const nearestCenterX = nearest.workArea.position.x + nearest.workArea.size.width / 2;
    const nearestCenterY = nearest.workArea.position.y + nearest.workArea.size.height / 2;
    const monitorDistance =
      (centerX - monitorCenterX) ** 2 + (centerY - monitorCenterY) ** 2;
    const nearestDistance =
      (centerX - nearestCenterX) ** 2 + (centerY - nearestCenterY) ** 2;

    return monitorDistance < nearestDistance ? monitor : nearest;
  }, null);
}

async function snapWindowToScreenEdge(appWindow: AppWindow) {
  const [position, size, monitors] = await Promise.all([
    appWindow.outerPosition(),
    appWindow.outerSize(),
    availableMonitors(),
  ]);
  const monitor = getNearestMonitor(position, size.width, size.height, monitors);

  if (!monitor) {
    return;
  }

  const minX = monitor.workArea.position.x;
  const minY = monitor.workArea.position.y;
  const maxX = minX + monitor.workArea.size.width - size.width;
  const maxY = minY + monitor.workArea.size.height - size.height;
  const rightEdge = minX + monitor.workArea.size.width;
  const bottomEdge = minY + monitor.workArea.size.height;
  let nextX = clamp(position.x, minX, maxX);
  let nextY = clamp(position.y, minY, maxY);

  if (Math.abs(position.x - minX) <= SNAP_EDGE_DISTANCE) {
    nextX = minX;
  } else if (Math.abs(position.x + size.width - rightEdge) <= SNAP_EDGE_DISTANCE) {
    nextX = maxX;
  }

  if (Math.abs(position.y - minY) <= SNAP_EDGE_DISTANCE) {
    nextY = minY;
  } else if (Math.abs(position.y + size.height - bottomEdge) <= SNAP_EDGE_DISTANCE) {
    nextY = maxY;
  }

  nextX = Math.round(nextX);
  nextY = Math.round(nextY);

  if (nextX !== position.x || nextY !== position.y) {
    await appWindow.setPosition(new PhysicalPosition(nextX, nextY));
  }
}

function getPhysicalSizeFromLogical(
  logicalSize: { height: number; width: number },
  monitor: MonitorInfo,
) {
  return new PhysicalSize(
    Math.round(logicalSize.width * monitor.scaleFactor),
    Math.round(logicalSize.height * monitor.scaleFactor),
  );
}

function getRightDockPosition(
  monitor: MonitorInfo,
  width: number,
  height: number,
  preferredY: number,
) {
  const minY = monitor.workArea.position.y;
  const maxY = minY + monitor.workArea.size.height - height;

  return new PhysicalPosition(
    Math.round(monitor.workArea.position.x + monitor.workArea.size.width - width),
    Math.round(clamp(preferredY, minY, maxY)),
  );
}

function isNearRightDock(
  position: PhysicalPosition,
  width: number,
  monitor: MonitorInfo,
) {
  const rightEdge = monitor.workArea.position.x + monitor.workArea.size.width;

  return Math.abs(position.x + width - rightEdge) <= FLOATING_RIGHT_DOCK_TOLERANCE;
}

function formatRelativeTime(timestampSeconds: number) {
  const formatter = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
  const diffSeconds = Math.round(timestampSeconds - Date.now() / 1000);

  if (Math.abs(diffSeconds) < 60) {
    return formatter.format(diffSeconds, "second");
  }

  const diffMinutes = Math.round(diffSeconds / 60);
  if (Math.abs(diffMinutes) < 60) {
    return formatter.format(diffMinutes, "minute");
  }

  const diffHours = Math.round(diffMinutes / 60);
  if (Math.abs(diffHours) < 24) {
    return formatter.format(diffHours, "hour");
  }

  return formatter.format(Math.round(diffHours / 24), "day");
}

function formatResetTime(unixSeconds: number | null | undefined) {
  if (!unixSeconds) {
    return "暂无重置时间";
  }

  return new Intl.DateTimeFormat("zh-CN", {
    hour: "numeric",
    minute: "2-digit",
    month: "short",
    day: "numeric",
  }).format(unixSeconds * 1000);
}

function formatResetTimeDetails(unixSeconds: number | null | undefined) {
  if (!unixSeconds) {
    return "暂无重置时间";
  }

  const relative = formatRelativeTime(unixSeconds);
  return `${relative} · ${formatResetTime(unixSeconds)}`;
}

function AccountQuota({ windows, error }: {
  windows?: (RateLimitWindow | null | undefined)[];
  error?: string | null;
}) {
  if (error) return <p className="quota-unavailable">{error}</p>;
  if (!windows) return <p>正在读取额度…</p>;
  if (!windows.some(Boolean)) return <p>暂无额度数据</p>;
  return <div className="account-quota">
    {windows.map((item, index) => {
      if (!item) return null;
      const remaining = clamp(100 - item.usedPercent, 0, 100);
      const expired = item.resetsAt != null && item.resetsAt * 1000 <= Date.now();
      return <div className={"quota-line " + (expired ? "expired" : getUsageTone(item.usedPercent))} key={index}>
        <span>{item.windowDurationMins ? formatRateLimitWindowCompactLabel(item) : "额度"}剩余</span>
        <strong>{expired ? "待更新" : formatPercent(remaining)}</strong>
        <span>{item.resetsAt ? formatResetTime(item.resetsAt) + " 重置" : "重置时间未知"}</span>
        <span className="quota-track" aria-hidden="true">
          <span style={{ width: expired ? "0%" : remaining + "%" }} />
        </span>
      </div>;
    })}
  </div>;
}

function parseResetCreditExpiration(value: string) {
  if (/^\d+$/.test(value)) {
    const numeric = Number(value);
    return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  }

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function getNearestResetCreditExpiration(values: string[]) {
  const timestamps = values
    .map(parseResetCreditExpiration)
    .filter((value): value is number => value !== null)
    .sort((left, right) => left - right);
  const future = timestamps.find((value) => value >= Date.now());
  return future ?? timestamps[timestamps.length - 1] ?? null;
}

function formatResetCreditExpiration(values: string[]) {
  const timestamp = getNearestResetCreditExpiration(values);
  if (!timestamp) {
    return null;
  }

  return new Intl.DateTimeFormat("zh-CN", {
    hour: "numeric",
    minute: "2-digit",
    month: "short",
    day: "numeric",
  }).format(timestamp);
}

function formatRateLimitWindowLabel(
  window: { windowDurationMins: number | null } | null | undefined,
  fallback: string,
) {
  const durationMins = window?.windowDurationMins;
  if (!durationMins) {
    return fallback;
  }

  if (durationMins === 300) {
    return "五小时使用量";
  }

  if (durationMins === 10_080) {
    return "一周使用量";
  }

  if (durationMins % 10_080 === 0) {
    return `${durationMins / 10_080} 周使用量`;
  }

  if (durationMins % 1_440 === 0) {
    return `${durationMins / 1_440} 天使用量`;
  }

  if (durationMins % 60 === 0) {
    return `${durationMins / 60} 小时使用量`;
  }

  return `${durationMins} 分钟使用量`;
}

function shortenPath(path: string) {
  const segments = path.split("/").filter(Boolean);
  return segments.slice(-2).join("/") || path;
}

function getThreadLabel(thread: Thread) {
  return thread.name?.trim() || thread.preview?.trim() || "未命名任务";
}

function isRecentlyUpdatedThread(thread: Thread) {
  const ageSeconds = Date.now() / 1000 - thread.updatedAt;
  return ageSeconds >= 0 && ageSeconds <= RECENT_THREAD_ACTIVITY_SECONDS;
}

function getThreadStatusTone(thread: Thread) {
  const { status } = thread;

  switch (status.type) {
    case "active":
      if (status.activeFlags.includes("waitingOnApproval")) {
        return "approval";
      }

      if (status.activeFlags.includes("waitingOnUserInput")) {
        return "input";
      }

      return "active";
    case "systemError":
      return "error";
    default:
      return isRecentlyUpdatedThread(thread) ? "recent" : status.type === "idle" ? "idle" : "not-loaded";
  }
}

function getThreadStatusText(thread: Thread) {
  const { status } = thread;

  switch (status.type) {
    case "active":
      if (status.activeFlags.includes("waitingOnApproval")) {
        return "等待审批";
      }

      if (status.activeFlags.includes("waitingOnUserInput")) {
        return "等待输入";
      }

      return "进行中";
    case "systemError":
      return "系统异常";
    case "idle":
      return isRecentlyUpdatedThread(thread) ? "最近活跃" : "空闲";
    case "notLoaded":
      return isRecentlyUpdatedThread(thread) ? "最近活跃" : "未加载";
    default:
      return "未知";
  }
}

function getThreadFilterKey(thread: Thread): ThreadFilter {
  if (thread.status.type === "systemError") {
    return "systemError";
  }

  if (thread.status.type === "active" || isRecentlyUpdatedThread(thread)) {
    return "recent";
  }

  return "idle";
}

function mergeRateLimitSnapshot(
  current: RateLimitSnapshot | null,
  incoming: RateLimitSnapshot,
) {
  if (!current) {
    return incoming;
  }

  return {
    limitId: incoming.limitId ?? current.limitId,
    limitName: incoming.limitName ?? current.limitName,
    primary: incoming.primary ?? current.primary,
    secondary: incoming.secondary ?? current.secondary,
    credits: incoming.credits ?? current.credits,
    individualLimit: incoming.individualLimit ?? current.individualLimit,
    planType: incoming.planType ?? current.planType,
    rateLimitReachedType:
      incoming.rateLimitReachedType ?? current.rateLimitReachedType,
  };
}

function normalizeRateLimits(payload: GetAccountRateLimitsResponse) {
  const entries = Object.entries(payload.rateLimitsByLimitId ?? {});
  if (entries.length === 0) {
    return [payload.rateLimits];
  }

  return entries
    .map(([, snapshot]) => snapshot)
    .filter((snapshot): snapshot is RateLimitSnapshot => Boolean(snapshot));
}

function describeAccount(account: Account | null) {
  if (!account) {
    return "未登录";
  }

  switch (account.type) {
    case "chatgpt":
      return `${account.email} · ${formatPlanType(account.planType)}`;
    case "apiKey":
      return "API Key 模式";
    case "amazonBedrock":
      return "Amazon Bedrock";
    default:
      return "已连接";
  }
}

function formatEventName(method: string) {
  switch (method) {
    case "account/updated":
      return "账号已更新";
    case "account/rateLimits/updated":
      return "用量已更新";
    case "account/switched":
      return "账号已切换";
    case "account/switch-verified":
      return "账号切换已验证";
    case "account/switch-rolled-back":
      return "账号切换已回滚";
    case "account/saved":
      return "当前账号已保存";
    case "account/login/completed":
      return "账号登录已完成";
    case "account/login/started":
      return "账号登录已开始";
    case "account/deleted":
      return "本地账号已删除";
    case "codex-client/restarted":
      return "Codex 客户端已重启";
    case "thread/status/changed":
      return "任务状态已更新";
    case "thread/started":
      return "任务已启动";
    case "thread/archived":
      return "任务已归档";
    case "thread/unarchived":
      return "任务已恢复";
    case "thread/name/updated":
      return "任务名称已更新";
    case "thread/goal/updated":
      return "目标已更新";
    case "thread/goal/cleared":
      return "目标已清除";
    default:
      return method;
  }
}

function formatConnectionError(message: string | null) {
  if (!message) {
    return null;
  }

  if (message.includes("timed out waiting for Codex app-server")) {
    return "等待 Codex app-server 响应超时。";
  }

  if (message.startsWith("Unable to start codex app-server.")) {
    return "无法启动内置 Codex 服务。请重新安装应用或查看下方日志。";
  }

  switch (message) {
    case "Unable to connect to Codex app-server.":
      return "无法连接到 Codex app-server。";
    case "Timed out while connecting to Codex app-server.":
      return "连接 Codex app-server 超时。";
    case "WebSocket refused the connection.":
      return "WebSocket 连接被拒绝。";
    case "Codex app-server encountered a websocket error.":
      return "Codex app-server 的 WebSocket 连接异常。";
    case "Codex app-server exited.":
      return "Codex app-server 已退出。";
    case "Codex app-server is not running.":
    case "Not connected to Codex app-server.":
      return "Codex app-server 未运行。";
    case "The stdio transport is only available inside Tauri.":
      return "stdio 连接只能在 Tauri 客户端内使用。";
    case "Disconnected":
      return "已断开连接。";
    case "Reconnecting":
      return "正在重连。";
    default:
      return message;
  }
}

function formatLocalAccountError(error: unknown, fallback: string) {
  const message = getErrorMessage(error, fallback);
  const normalizedMessage = message.toLowerCase();

  if (
    normalizedMessage.includes("refresh token was already used") ||
    normalizedMessage.includes("refresh_token_reused")
  ) {
    return "该账号的刷新凭据已被其他 Codex 进程使用，请重新登录并添加该账号。";
  }

  if (
    normalizedMessage.includes("refresh token has expired") ||
    normalizedMessage.includes("refresh token was revoked") ||
    normalizedMessage.includes("refresh_token_expired") ||
    normalizedMessage.includes("refresh_token_invalidated")
  ) {
    return "该账号的刷新凭据已过期或被撤销，请重新登录并添加该账号。";
  }

  if (
    normalizedMessage.includes("signed out or signed in to another account") ||
    normalizedMessage.includes("since logged out or signed in to another account") ||
    normalizedMessage.includes("refresh_token_account_mismatch")
  ) {
    return "该账号在其他 Codex 会话中退出或切换过账号，请重新登录并添加该账号。";
  }

  if (message.includes("Current ~/.codex/auth.json")) {
    return "当前 ~/.codex/auth.json 里没有可保存的 ChatGPT 登录状态或 API Key。";
  }

  if (message.includes("Saved auth snapshot is missing")) {
    return "目标账号的本地认证快照不存在，无法切换。";
  }

  if (message.includes("Account is not saved in the local registry")) {
    return "账号列表中找不到这个账号，请刷新账号列表后重试。";
  }

  if (message.includes("The active account cannot be deleted")) {
    return "当前正在使用的账号不能删除，请先切换到其他账号。";
  }

  if (message.includes("Unable to read") || message.includes("Unable to parse")) {
    return `本地 Codex 账号文件读取失败：${message}`;
  }

  return message;
}

function formatRateLimitError(message: string | null) {
  if (!message) {
    return null;
  }

  if (
    message.includes("failed to fetch codex rate limits") ||
    message.includes("/backend-api/wham/usage")
  ) {
    return "用量接口暂不可用，不影响账号和任务状态。可能是当前账号、网络或 Codex 服务端限制。";
  }

  if (message.includes("account/rateLimits/read timed out")) {
    return "读取用量超时，不影响账号和任务状态。";
  }

  return `用量暂不可用：${message}`;
}

function formatAuthPlan(plan: string | null | undefined) {
  if (!plan) {
    return "未知套餐";
  }

  return PLAN_TYPE_LABELS[plan as PlanType] ?? plan;
}

function formatUnixTime(unixSeconds: number | null | undefined) {
  if (!unixSeconds) {
    return "暂无使用记录";
  }

  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(unixSeconds * 1000);
}

function getAuthAccountTitle(account: StoredCodexRegistry["accounts"][number]) {
  return (
    account.alias?.trim() ||
    account.account_name?.trim() ||
    account.email?.trim() ||
    "未命名账号"
  );
}

function getAuthAccountEmail(account: StoredCodexRegistry["accounts"][number]) {
  const email = account.email?.trim();
  if (!email || email === "API Key") {
    return null;
  }

  const title = getAuthAccountTitle(account);
  return title.toLocaleLowerCase() === email.toLocaleLowerCase() ? null : email;
}

function parseCsvRecords(content: string) {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (quoted) {
      if (character === '"' && content[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
      continue;
    }

    if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      record.push(field);
      field = "";
    } else if (character === "\n") {
      record.push(field.replace(/\r$/, ""));
      if (record.some((value) => value.trim())) {
        records.push(record);
      }
      record = [];
      field = "";
    } else {
      field += character;
    }
  }

  record.push(field.replace(/\r$/, ""));
  if (record.some((value) => value.trim())) {
    records.push(record);
  }
  return records;
}

function apiConnectionDraftFromCsv(content: string): ApiConnectionDraft {
  const values = new Map(
    parseCsvRecords(content).map((record) => [
      record[0]?.replace(/^\uFEFF/, "").trim(),
      record.slice(1).join(",").trim(),
    ]),
  );
  const apiKey = values.get("apiKey") ?? "";
  const baseUrl = values.get("openAiCompatible") ?? values.get("apiHost") ?? "";
  if (!apiKey || !baseUrl) {
    throw new Error("CSV 中缺少 apiKey 或 openAiCompatible 字段。");
  }
  const workspaceName = values.get("workspaceName") || null;

  return {
    ...EMPTY_API_CONNECTION_DRAFT,
    label: workspaceName ? `${workspaceName} · DeepSeek` : "DeepSeek API",
    apiKey,
    baseUrl,
    workspaceName,
    workspaceId: values.get("workspaceId") || null,
  };
}

function isApiConnectionAccount(
  account: StoredCodexRegistry["accounts"][number] | null | undefined,
) {
  return account?.connection_kind === "api";
}

function normalizeBoardText(value: string | null | undefined) {
  return value?.trim() ?? "";
}

function normalizeThreadBoardMetadata(metadata: ThreadBoardMetadata) {
  return {
    pinned: Boolean(metadata.pinned),
    note: normalizeBoardText(metadata.note),
    project: normalizeBoardText(metadata.project),
    priority: metadata.priority ?? "none",
    stage: metadata.stage ?? "none",
    updatedAtMs: metadata.updatedAtMs ?? null,
  } satisfies ThreadBoardMetadata;
}

function getThreadBoardMetadata(
  boardState: ThreadBoardState,
  threadId: string,
) {
  return normalizeThreadBoardMetadata({
    ...EMPTY_THREAD_BOARD_METADATA,
    ...(boardState.threads[threadId] ?? {}),
  });
}

function getBoardChips(metadata: ThreadBoardMetadata) {
  const chips: Array<{ className: string; label: string }> = [];

  if (metadata.pinned) {
    chips.push({ className: "board-chip pinned", label: "关注" });
  }

  if (metadata.project) {
    chips.push({ className: "board-chip project", label: `项目 ${metadata.project}` });
  }

  if (metadata.priority && metadata.priority !== "none") {
    chips.push({
      className: `board-chip priority-${metadata.priority}`,
      label: PRIORITY_LABELS[metadata.priority],
    });
  }

  if (metadata.stage && metadata.stage !== "none") {
    chips.push({
      className: `board-chip stage-${metadata.stage}`,
      label: STAGE_LABELS[metadata.stage],
    });
  }

  return chips;
}

function hasBoardDetails(metadata: ThreadBoardMetadata) {
  return getBoardChips(metadata).length > 0 || Boolean(metadata.note);
}

function isEmptyBoardMetadata(metadata: ThreadBoardMetadata) {
  return (
    !metadata.pinned &&
    !metadata.note &&
    !metadata.project &&
    (!metadata.priority || metadata.priority === "none") &&
    (!metadata.stage || metadata.stage === "none")
  );
}

function mergeThreadBoardState(
  state: ThreadBoardState,
  threadId: string,
  metadata: ThreadBoardMetadata,
) {
  const threads = { ...state.threads };
  if (isEmptyBoardMetadata(metadata)) {
    delete threads[threadId];
  } else {
    threads[threadId] = metadata;
  }

  return {
    ...state,
    threads,
  };
}

function getThreadGroupLabel(metadata: ThreadBoardMetadata, groupBy: ThreadGroupBy) {
  switch (groupBy) {
    case "project":
      return metadata.project || "未分类项目";
    case "priority":
      return PRIORITY_LABELS[metadata.priority ?? "none"];
    case "stage":
      return STAGE_LABELS[metadata.stage ?? "none"];
    default:
      return "全部任务";
  }
}

function getThreadGroupSortValue(label: string, metadata: ThreadBoardMetadata, groupBy: ThreadGroupBy) {
  switch (groupBy) {
    case "priority":
      return PRIORITY_ORDER.indexOf(metadata.priority ?? "none");
    case "stage":
      return STAGE_ORDER.indexOf(metadata.stage ?? "none");
    case "project":
      return label === "未分类项目" ? `~${label}` : label;
    default:
      return 0;
  }
}

function App() {
  const isTauri = isTauriRuntime();
  const [page, setPage] = useState<Page>(isTauri ? "accounts" : "board");
  const [managingAccounts, setManagingAccounts] = useState(false);
  function navigate(next: Page) {
    if (page !== next && !isApiConnectionFormOpen) {
      setManagingAccounts(false);
      setConfirmingDeleteAccountKey(null);
    }
    setPage(next);
    setIsThemePickerOpen(false);
    window.scrollTo(0, 0);
  }
  const clientRef = useRef<DashboardClient | null>(null);
  const appUpdateRef = useRef<Update | null>(null);
  const isCheckingForUpdateRef = useRef(false);
  const hadExistingAppStateRef = useRef(
    typeof window !== "undefined" &&
      (window.localStorage.getItem(APP_THEME_STORAGE_KEY) !== null ||
        window.localStorage.getItem(RESTART_CODEX_CLIENT_AFTER_SWITCH_KEY) !== null),
  );
  const collapseTimerRef = useRef<number | null>(null);
  const dimTimerRef = useRef<number | null>(null);
  const lastExpandedWindowRef = useRef<FloatingWindowSnapshot | null>(null);
  const resetCreditsGenerationRef = useRef(0);
  const resetCreditsLastAttemptAtRef = useRef(0);
  const [connectionState, setConnectionState] =
    useState<ConnectionState>("disconnected");
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [appUpdate, setAppUpdate] = useState<AppUpdateState>(
    INITIAL_APP_UPDATE_STATE,
  );
  const [completedUpdateNotice, setCompletedUpdateNotice] =
    useState<CompletedUpdateNotice | null>(null);
  const [appTheme, setAppTheme] = useState<AppTheme>(() => {
    if (typeof window === "undefined") {
      return "ember";
    }

    const storedTheme = window.localStorage.getItem(APP_THEME_STORAGE_KEY);
    return isAppTheme(storedTheme) ? storedTheme : "ember";
  });
  const [isThemePickerOpen, setIsThemePickerOpen] = useState(false);
  const serverUrl = DEFAULT_CODEX_WS_URL;
  const [account, setAccount] = useState<Account | null>(null);
  const [rateLimits, setRateLimits] = useState<RateLimitSnapshot[]>([]);
  const [resetCredits, setResetCredits] = useState<ResetCreditsSnapshot | null>(null);
  const [resetCreditsError, setResetCreditsError] = useState<string | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [lastEvent, setLastEvent] = useState<string>("暂无事件");
  const [lastError, setLastError] = useState<string | null>(null);
  const [rateLimitError, setRateLimitError] = useState<string | null>(null);
  const [authRegistry, setAuthRegistry] = useState<StoredCodexRegistry | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [threadBoard, setThreadBoard] = useState<ThreadBoardState>({
    schemaVersion: 1,
    threads: {},
  });
  const [threadBoardError, setThreadBoardError] = useState<string | null>(null);
  const [serverLogs, setServerLogs] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ThreadFilter>("all");
  const [groupBy, setGroupBy] = useState<ThreadGroupBy>("none");
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null);
  const [floatingMode, setFloatingMode] = useState<FloatingMode>("expanded");
  const [privacy, setPrivacy] = useState(() => localStorage.getItem("ui.private") === "true");
  const [horizontal, setHorizontal] = useState(() => localStorage.getItem("ui.horizontal") !== "false");
  const [testStatus, setTestStatus] = useState("");
  const [mcpOn, setMcpOn] = useState(false);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [mcpMessage, setMcpMessage] = useState("");
  useEffect(() => {
    if (!isTauri) return;
    setMcpSaving(true);
    void invoke<boolean>("mcp_startup").then(setMcpOn)
      .catch(error => setMcpMessage(String(error)))
      .finally(() => setMcpSaving(false));
  }, [isTauri]);
  const [isFloatingDimmed, setIsFloatingDimmed] = useState(false);
  const [isLaunching, setIsLaunching] = useState(false);
  const [isStartingAccountLogin, setIsStartingAccountLogin] = useState(false);
  const [isSavingAccount, setIsSavingAccount] = useState(false);
  const [isHistoryBusy, setIsHistoryBusy] = useState(false);
  const [desktopBridgeStatus, setDesktopBridgeStatus] =
    useState<DesktopBridgeStatus | null>(null);
  const [historyNotice, setHistoryNotice] = useState<string | null>(() => {
    try { return window.localStorage.getItem(HISTORY_NOTICE_STORAGE_KEY); }
    catch { return null; }
  });
  const [historyRecoveryOpen, setHistoryRecoveryOpen] = useState(false);
  useEffect(() => {
    try {
      if (historyNotice) window.localStorage.setItem(HISTORY_NOTICE_STORAGE_KEY, historyNotice);
      else window.localStorage.removeItem(HISTORY_NOTICE_STORAGE_KEY);
    } catch { /* Keep the in-memory notice when storage is unavailable. */ }
  }, [historyNotice]);
  const [isApiConnectionFormOpen, setIsApiConnectionFormOpen] = useState(false);
  const [apiConnectionDraft, setApiConnectionDraft] =
    useState<ApiConnectionDraft>(EMPTY_API_CONNECTION_DRAFT);
  const [isSavingApiConnection, setIsSavingApiConnection] = useState(false);
  const [testingApiConnectionKey, setTestingApiConnectionKey] = useState<
    string | null
  >(null);
  const [apiConnectionMessage, setApiConnectionMessage] = useState<string | null>(null);
  const [isRestartingCodexClient, setIsRestartingCodexClient] = useState(false);
  const [accountLoginFlow, setAccountLoginFlow] = useState<AccountLoginFlow | null>(
    null,
  );
  const [accountLoginMessage, setAccountLoginMessage] = useState<string | null>(null);
  const [codexClientRestartMessage, setCodexClientRestartMessage] = useState<
    string | null
  >(null);
  const [restartCodexClientAfterSwitch, setRestartCodexClientAfterSwitch] =
    useState(() => {
      if (typeof window === "undefined") {
        return true;
      }

      const storedValue = window.localStorage.getItem(
        RESTART_CODEX_CLIENT_AFTER_SWITCH_KEY,
      );
      return storedValue === null ? true : storedValue === "true";
    });
  const [switchingAccountKey, setSwitchingAccountKey] = useState<string | null>(null);
  const [deletingAccountKey, setDeletingAccountKey] = useState<string | null>(null);
  const [confirmingDeleteAccountKey, setConfirmingDeleteAccountKey] = useState<
    string | null
  >(null);
  const deferredQuery = useDeferredValue(query);

  const appendServerLog = useEffectEvent((line: string) => {
    const normalized = line.trim();
    if (!normalized) {
      return;
    }

    startTransition(() => {
      setServerLogs((current) => [...current, normalized].slice(-MAX_LOG_LINES));
    });
  });

  const loadAuthAccounts = useEffectEvent(async () => {
    if (!isTauri) {
      return;
    }

    try {
      const registry = await listLocalCodexAccounts();
      startTransition(() => {
        setAuthRegistry(registry);
        setAuthError(null);
      });
    } catch (error) {
      startTransition(() => {
        setAuthError(formatLocalAccountError(error, "无法读取本地 Codex 账号列表。"));
      });
    }
  });

  const loadThreadBoard = useEffectEvent(async () => {
    if (!isTauri) {
      return;
    }

    try {
      const state = await listThreadBoardMetadata();
      startTransition(() => {
        setThreadBoard(state);
        setThreadBoardError(null);
      });
    } catch (error) {
      startTransition(() => {
        setThreadBoardError(getErrorMessage(error, "无法读取本地任务看板数据。"));
      });
    }
  });

  const persistThreadBoardMetadata = useEffectEvent(
    async (threadId: string, metadata: ThreadBoardMetadata) => {
      try {
        const state = await setThreadBoardMetadata(
          threadId,
          normalizeThreadBoardMetadata(metadata),
        );
        startTransition(() => {
          setThreadBoard(state);
          setThreadBoardError(null);
        });
      } catch (error) {
        startTransition(() => {
          setThreadBoardError(getErrorMessage(error, "保存任务看板数据失败。"));
        });
      }
    },
  );

  const updateThreadBoardMetadata = (
    threadId: string,
    patch: Partial<ThreadBoardMetadata>,
    options: { persist?: boolean } = {},
  ) => {
    const nextMetadata = normalizeThreadBoardMetadata({
      ...getThreadBoardMetadata(threadBoard, threadId),
      ...patch,
    });

    setThreadBoard((current) =>
      mergeThreadBoardState(current, threadId, nextMetadata),
    );

    if (options.persist !== false) {
      void persistThreadBoardMetadata(threadId, nextMetadata);
    }
  };

  const disconnectClient = useEffectEvent(async (reason = "Disconnected") => {
    const activeClient = clientRef.current;
    clientRef.current = null;

    if (activeClient) {
      activeClient.disconnect(reason);
    }

    setConnectionState("disconnected");
    if (reason !== "Disconnected" && reason !== "Reconnecting") {
      setLastError(reason);
    }
  });

  const refreshResetCredits = useEffectEvent(
    async (options: { force?: boolean } = {}) => {
      if (!isTauri) {
        return;
      }
      const activeConnection = authRegistry?.accounts.find(
        (account) => account.account_key === authRegistry.active_account_key,
      );
      if (isApiConnectionAccount(activeConnection)) {
        setResetCredits(null);
        setResetCreditsError(null);
        return;
      }

      const now = Date.now();
      const refreshDelay = resetCreditsError
        ? RESET_CREDITS_RETRY_MS
        : RESET_CREDITS_REFRESH_MS;
      if (
        !options.force &&
        now - resetCreditsLastAttemptAtRef.current < refreshDelay
      ) {
        return;
      }

      resetCreditsLastAttemptAtRef.current = now;
      const requestGeneration = resetCreditsGenerationRef.current;
      try {
        const snapshot = await readCodexResetCredits();
        if (requestGeneration !== resetCreditsGenerationRef.current) {
          return;
        }
        startTransition(() => {
          setResetCredits(snapshot);
          setResetCreditsError(null);
        });
      } catch {
        if (requestGeneration !== resetCreditsGenerationRef.current) {
          return;
        }
        startTransition(() => {
          setResetCreditsError("重置次数暂不可用，稍后会自动重试。");
        });
      }
    },
  );

  const refreshSnapshot = useEffectEvent(
    async (
      options: { forceResetCredits?: boolean; apiConnection?: boolean } = {},
    ) => {
    const client = clientRef.current;
    if (!client || !client.isConnected()) {
      return;
    }

    const activeConnection = authRegistry?.accounts.find(
      (account) => account.account_key === authRegistry.active_account_key,
    );
    const apiConnection =
      options.apiConnection ?? isApiConnectionAccount(activeConnection);
    if (apiConnection) {
      setRateLimits([]);
      setRateLimitError(null);
      setResetCredits(null);
      setResetCreditsError(null);
    } else {
      void refreshResetCredits({ force: options.forceResetCredits });
    }

    const [accountResult, rateLimitResult, threadResult] = await Promise.allSettled([
      client.getAccount(),
      apiConnection ? Promise.resolve(null) : client.getRateLimits(),
      client.listThreads({
        limit: 40,
        modelProviders: [],
        sortKey: "updated_at",
        sortDirection: "desc",
      }),
    ]);

    if (clientRef.current !== client) return;
    startTransition(() => {
      if (accountResult.status === "fulfilled") {
        setAccount(accountResult.value.account);
      }

      if (rateLimitResult.status === "fulfilled" && rateLimitResult.value) {
        setRateLimits(normalizeRateLimits(rateLimitResult.value));
        setRateLimitError(null);
      } else if (!apiConnection && rateLimitResult.status === "rejected") {
        setRateLimitError(
          getErrorMessage(rateLimitResult.reason, "无法读取 Codex 用量数据。"),
        );
      }

      if (threadResult.status === "fulfilled") {
        setThreads(threadResult.value.data);
      }

      if (accountResult.status === "fulfilled" || threadResult.status === "fulfilled") {
        setLastError(null);
      } else {
        setLastError("账号和任务状态暂时无法同步。");
      }

      setLastSyncAt(Date.now());
    });
    },
  );

  const handleRestartCodexClient = useEffectEvent(async () => {
    if (!isTauri || isRestartingCodexClient) {
      return false;
    }

    setIsRestartingCodexClient(true);
    setAuthError(null);
    setCodexClientRestartMessage(null);

    try {
      await restartCodexDesktopClient();
      setCodexClientRestartMessage(authRegistry?.accounts.some(isApiConnectionAccount)
        ? "客户端已重启，历史兼容连接已启动；重新打开的旧聊天将使用当前连接和配置模型。"
        : "Codex 客户端已重新启动。");
      setLastEvent("codex-client/restarted");
      return true;
    } catch (error) {
      setAuthError(getErrorMessage(error, "重启 Codex 客户端失败。"));
      return false;
    } finally {
      setIsRestartingCodexClient(false);
    }
  });

  const handleAccountLoginCompleted = useEffectEvent(
    async (params: AccountLoginCompletedNotification) => {
      if (params.loginId && accountLoginFlow && accountLoginFlow.loginId !== params.loginId) {
        return;
      }

      const targetAccountKey = accountLoginFlow?.targetAccountKey;
      const targetAccountTitle = accountLoginFlow?.targetAccountTitle;

      setIsStartingAccountLogin(false);
      setAccountLoginFlow((current) => {
        if (!current || !params.loginId || current.loginId === params.loginId) {
          return null;
        }

        return current;
      });

      if (!params.success) {
        setAuthError(params.error || "账号登录失败。");
        setAccountLoginMessage(null);
        return;
      }

      resetCreditsGenerationRef.current += 1;
      setResetCredits(null);
      setResetCreditsError(null);
      resetCreditsLastAttemptAtRef.current = 0;
      setAccountLoginMessage("登录成功，正在保存账号快照...");
      setAuthError(null);

      try {
        let registry = await saveCurrentCodexAccount();
        if (registry.active_account_key) {
          registry = await clearLocalCodexAccountInvalid(
            registry.active_account_key,
          );
        }
        setAuthRegistry(registry);
        setLastEvent("account/login/completed");
        await refreshSnapshot({ forceResetCredits: true });

        if (targetAccountKey && registry.active_account_key !== targetAccountKey) {
          setAuthError(
            `登录完成，但不是“${targetAccountTitle ?? "目标账号"}”。新登录账号已保存，原账号仍标记为需要重新登录。`,
          );
          setAccountLoginMessage("请在原账号卡片上再次点击“重新登录”。");
          return;
        }

        setAccountLoginMessage(
          targetAccountKey
            ? `“${targetAccountTitle ?? "目标账号"}”已重新登录，失效标记已清除。`
            : "登录成功，已添加到账号列表并设为当前账号。",
        );

        if (restartCodexClientAfterSwitch) {
          const restarted = await handleRestartCodexClient();
          if (restarted) {
            setCodexClientRestartMessage(
              "新账号已保存，已重启官方客户端。新版 ChatGPT 客户端如使用独立会话，可能仍需在客户端内确认账号。",
            );
          }
        } else {
          setCodexClientRestartMessage(
            "新账号已在浮窗和 CLI 中生效；官方桌面客户端尚未重启。",
          );
        }
      } catch (error) {
        setAuthError(formatLocalAccountError(error, "登录成功，但保存账号快照失败。"));
      }
    },
  );

  const handleNotification = useEffectEvent((notification: ServerNotification) => {
    startTransition(() => {
      setLastEvent(notification.method);
      setLastSyncAt(Date.now());
    });

    switch (notification.method) {
      case "account/updated":
        resetCreditsGenerationRef.current += 1;
        setResetCredits(null);
        setResetCreditsError(null);
        resetCreditsLastAttemptAtRef.current = 0;
        void refreshSnapshot({ forceResetCredits: true });
        break;
      case "account/login/completed":
        void handleAccountLoginCompleted(notification.params);
        break;
      case "account/rateLimits/updated":
        startTransition(() => {
          setRateLimitError(null);
          setRateLimits((current) => {
            if (current.length === 0) {
              return [notification.params.rateLimits];
            }

            const targetKey =
              notification.params.rateLimits.limitId ??
              notification.params.rateLimits.limitName;
            let updated = false;
            const next = current.map((snapshot) => {
              const snapshotKey = snapshot.limitId ?? snapshot.limitName;
              if (snapshotKey === targetKey) {
                updated = true;
                return mergeRateLimitSnapshot(snapshot, notification.params.rateLimits);
              }

              return snapshot;
            });

            if (!updated) {
              next.unshift(notification.params.rateLimits);
            }

            return next;
          });
        });
        break;
      case "thread/status/changed":
        startTransition(() => {
          setThreads((current) =>
            current.map((thread) =>
              thread.id === notification.params.threadId
                ? { ...thread, status: notification.params.status }
                : thread,
            ),
          );
        });
        break;
      case "thread/started":
      case "thread/archived":
      case "thread/unarchived":
      case "thread/name/updated":
      case "thread/goal/updated":
      case "thread/goal/cleared":
        void refreshSnapshot();
        break;
      default:
        break;
    }
  });

  const connectToServer = useEffectEvent(
    async (options?: { launchIfNeeded?: boolean }) => {
      setConnectionState("connecting");
      setRateLimits([]);
      setLastError(null);
      setRateLimitError(null);

      await disconnectClient("Reconnecting");

      const createClient = () =>
        new CodexAppServerClient({
          onNotification: handleNotification,
          onDisconnect: (reason) => {
            clientRef.current = null;
            setConnectionState("disconnected");
            if (reason !== "Disconnected") {
              setLastError(reason);
            }
          },
        });

      const createShellClient = () =>
        new CodexAppServerShellClient({
          onNotification: handleNotification,
          onDisconnect: (reason) => {
            clientRef.current = null;
            setConnectionState("disconnected");
            if (reason !== "Disconnected") {
              setLastError(reason);
            }
          },
          onServerLog: appendServerLog,
        });

      const attemptConnection = async () => {
        const nextClient = isTauri ? createShellClient() : createClient();
        if (isTauri) {
          await nextClient.connect(serverUrl);
        } else {
          await nextClient.connect(serverUrl);
        }
        clientRef.current = nextClient;
      };

      try {
        setIsLaunching(isTauri && Boolean(options?.launchIfNeeded));
        if (isTauri) await ensureHistoryProviderDefinitions();
        await attemptConnection();

        setConnectionState("connected");
        await refreshSnapshot();
      } catch (error) {
        clientRef.current = null;
        setConnectionState("error");
        setLastError(
          error instanceof Error ? error.message : "无法连接到 Codex app-server。",
        );
      } finally {
        setIsLaunching(false);
      }
    },
  );

  const clearFloatingIdleTimers = useEffectEvent(() => {
    if (dimTimerRef.current !== null) {
      window.clearTimeout(dimTimerRef.current);
      dimTimerRef.current = null;
    }

    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  });

  const collapseFloatingWindow = useEffectEvent(
    async (options: { force?: boolean } = {}) => {
      if (!isTauri || floatingMode === "peek") {
        return;
      }

      try {
        const appWindow = getCurrentWindow();
        const [position, size, monitors] = await Promise.all([
          appWindow.outerPosition(),
          appWindow.outerSize(),
          availableMonitors(),
        ]);
        const monitor = getNearestMonitor(position, size.width, size.height, monitors);

        if (!monitor || (!options.force && !isNearRightDock(position, size.width, monitor))) {
          return;
        }

        clearFloatingIdleTimers();
        // setSize restores the content area, not the decorated frame.
        const contentSize = await appWindow.innerSize();
        lastExpandedWindowRef.current = {
          position: {
            x: position.x,
            y: position.y,
          },
          size: {
            height: contentSize.height,
            width: contentSize.width,
          },
        };

        const peekSize = getPhysicalSizeFromLogical(
          horizontal ? { width: 270, height: 52 } : FLOATING_PEEK_LOGICAL_SIZE,
          monitor,
        );
        const nextPosition = getRightDockPosition(
          monitor,
          peekSize.width,
          peekSize.height,
          position.y,
        );

        await appWindow.setDecorations(false);
        await appWindow.setMinSize(peekSize);
        await appWindow.setSize(peekSize);
        await appWindow.setPosition(nextPosition);

        setFloatingMode("peek");
        setIsFloatingDimmed(false);
      } catch {
        await getCurrentWindow().setDecorations(true).catch(() => {});
      }
    },
  );

  const expandFloatingWindow = useEffectEvent(async () => {
    if (!isTauri || floatingMode !== "peek") {
      return;
    }

    try {
      clearFloatingIdleTimers();
      const appWindow = getCurrentWindow();
      const [position, size, monitors] = await Promise.all([
        appWindow.outerPosition(),
        appWindow.outerSize(),
        availableMonitors(),
      ]);
      const snapshot = lastExpandedWindowRef.current;
      // Use the capsule's real bounds so a docked window cannot be assigned to
      // the adjacent display merely because its expanded width crosses the seam.
      const monitor = getNearestMonitor(
        position,
        size.width,
        size.height,
        monitors,
      );

      if (!monitor) {
        return;
      }

      const expandedMinSize = getPhysicalSizeFromLogical(
        FLOATING_EXPANDED_MIN_LOGICAL_SIZE,
        monitor,
      );
      const defaultExpandedSize = getPhysicalSizeFromLogical(
        FLOATING_DEFAULT_EXPANDED_LOGICAL_SIZE,
        monitor,
      );
      const targetSize = new PhysicalSize(
        Math.max(snapshot?.size.width ?? defaultExpandedSize.width, expandedMinSize.width),
        Math.max(
          snapshot?.size.height ?? defaultExpandedSize.height,
          expandedMinSize.height,
        ),
      );
      await appWindow.setDecorations(true);
      await appWindow.setMinSize(expandedMinSize);
      await appWindow.setSize(targetSize);
      const frame = await appWindow.outerSize();
      const nextPosition = getRightDockPosition(
        monitor, frame.width, frame.height, snapshot?.position.y ?? position.y,
      );
      await appWindow.setPosition(nextPosition);

      setFloatingMode("expanded");
      setIsFloatingDimmed(false);
    } catch {
      await getCurrentWindow().setDecorations(true).catch(() => {});
      setFloatingMode("expanded");
      setIsFloatingDimmed(false);
    }
  });

  const scheduleFloatingIdle = useEffectEvent(() => {
    if (!isTauri || floatingMode === "peek") {
      return;
    }

    clearFloatingIdleTimers();
    dimTimerRef.current = window.setTimeout(() => {
      setIsFloatingDimmed(true);
    }, FLOATING_DIM_DELAY_MS);
    collapseTimerRef.current = window.setTimeout(() => {
      void collapseFloatingWindow();
    }, FLOATING_COLLAPSE_DELAY_MS);
  });

  const handleFloatingMouseEnter = useEffectEvent(() => {
    clearFloatingIdleTimers();
    setIsFloatingDimmed(false);
  });

  const handleFloatingMouseLeave = useEffectEvent(() => {
    scheduleFloatingIdle();
  });

  const handleHideFloatingWindow = useEffectEvent(async () => {
    if (!isTauri) {
      return;
    }

    try {
      await getCurrentWindow().hide();
    } catch {
      // The tray and global shortcut remain available if hiding is unsupported.
    }
  });

  const checkForAppUpdate = useEffectEvent(
    async (options: { silent?: boolean } = {}) => {
      if (!isTauri || isCheckingForUpdateRef.current ||
          appUpdate.phase === "downloading" || appUpdate.phase === "installing") {
        return;
      }

      isCheckingForUpdateRef.current = true;
      if (!options.silent) {
        setAppUpdate((current) => ({
          ...current,
          error: null,
          phase: "checking",
          progress: null,
        }));
      }

      try {
        const previous = appUpdateRef.current;
        const update = await check({ timeout: 15_000 });
        // A download may have started while the background request was in flight.
        if (previous !== appUpdateRef.current) {
          await update?.close();
          return;
        }
        if (previous) {
          appUpdateRef.current = null;
          void previous.close().catch(() => {});
        }
        if (!update) {
          setAppUpdate({
            error: null,
            phase: options.silent ? "idle" : "current",
            progress: null,
            version: null,
          });
          return;
        }

        if (CAN_INSTALL_APP_UPDATE) {
          appUpdateRef.current = update;
        } else {
          await update.close();
        }

        setAppUpdate({
          error: null,
          phase: "available",
          progress: null,
          version: update.version,
        });
      } catch (error) {
        if (!options.silent) {
          setAppUpdate({
            error: getErrorMessage(error, "检查更新失败，请稍后重试。"),
            phase: "error",
            progress: null,
            version: null,
          });
        }
      } finally {
        isCheckingForUpdateRef.current = false;
      }
    },
  );

  const handleAppUpdate = useEffectEvent(async () => {
    if (appUpdate.phase !== "available" || !appUpdate.version) {
      await checkForAppUpdate();
      return;
    }

    if (!CAN_INSTALL_APP_UPDATE) {
      try {
        await openUrl(getReleaseUrl(appUpdate.version));
      } catch (error) {
        setAppUpdate((current) => ({
          ...current,
          error: getErrorMessage(error, "无法打开新版下载页面。"),
          phase: "error",
        }));
      }
      return;
    }

    const update = appUpdateRef.current;
    if (!update) {
      await checkForAppUpdate();
      return;
    }

    let downloaded = 0;
    appUpdateRef.current = null;
    let total: number | null = null;
    setAppUpdate((current) => ({
      ...current,
      error: null,
      phase: "downloading",
      progress: 0,
    }));

    try {
      const pendingUpdate: PendingAppUpdate = {
        fromVersion: update.currentVersion || appVersion,
        notes: compactUpdateNotes(update.body?.trim() || "新版已经安装完成。"),
        startedAt: Date.now(),
        toVersion: update.version,
      };
      window.localStorage.setItem(
        PENDING_APP_UPDATE_KEY,
        JSON.stringify(pendingUpdate),
      );
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? null;
          return;
        }

        if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          const progress = total
            ? Math.min(100, Math.round((downloaded / total) * 100))
            : null;
          setAppUpdate((current) => ({ ...current, progress }));
          return;
        }

        setAppUpdate((current) => ({
          ...current,
          phase: "installing",
          progress: 100,
        }));
      });
      await relaunch();
    } catch (error) {
      window.localStorage.removeItem(PENDING_APP_UPDATE_KEY);
      void update.close().catch(() => {});
      setAppUpdate((current) => ({
        ...current,
        error: getErrorMessage(
          error,
          IS_MACOS
            ? "新版安装失败，请确认应用位于 /Applications 且当前用户可以写入。"
            : "新版安装失败，请重试。",
        ),
        phase: "error",
      }));
    }
  });

  const handleOpenReleaseNotes = useEffectEvent(async (version: string) => {
    try {
      await openUrl(getReleaseUrl(version));
    } catch (error) {
      setAppUpdate((current) => ({
        ...current,
        error: getErrorMessage(error, "无法打开更新日志页面。"),
        phase: "error",
      }));
    }
  });

  const handleOpenAccountLoginUrl = useEffectEvent(async (url?: string) => {
    if (!url) {
      return;
    }

    try {
      await openUrl(url);
    } catch (error) {
      setAuthError(getErrorMessage(error, "无法打开登录页面。"));
    }
  });

  const handleCopyAccountLoginCode = useEffectEvent(async () => {
    const code = accountLoginFlow?.userCode;
    if (!code) {
      return;
    }

    try {
      if (!navigator.clipboard) {
        throw new Error("当前环境不支持剪贴板。");
      }

      await navigator.clipboard.writeText(code);
      setAccountLoginMessage("验证码已复制。");
    } catch (error) {
      setAuthError(getErrorMessage(error, "复制验证码失败，请手动复制。"));
    }
  });

  const handleStartAccountLogin = useEffectEvent(async (targetAccountKey?: string) => {
    if (
      !isTauri ||
      isHistoryBusy ||
      switchingAccountKey ||
      isStartingAccountLogin ||
      accountLoginFlow ||
      deletingAccountKey ||
      connectionState === "connecting" ||
      isLaunching
    ) {
      return;
    }

    const targetAccount = targetAccountKey
      ? authRegistry?.accounts.find(
          (savedAccount) => savedAccount.account_key === targetAccountKey,
        )
      : undefined;
    if (targetAccountKey && !targetAccount) {
      setAuthError("账号列表中找不到需要重新登录的账号，请刷新账号列表后重试。");
      return;
    }
    const targetAccountTitle = targetAccount
      ? getAuthAccountTitle(targetAccount)
      : undefined;

    if (targetAccountKey) window.scrollTo(0, 0);
    setIsStartingAccountLogin(true);
    setAuthError(null);
    setAccountLoginMessage(null);
    setCodexClientRestartMessage(null);

    try {
      const authStorage = await ensureFileAuthCredentialsStore();
      if (authStorage.changed) {
        setAccountLoginMessage("已启用本机多账号存储，正在启动登录...");
      }

      if (
        authStorage.changed ||
        !clientRef.current ||
        !clientRef.current.isConnected()
      ) {
        await connectToServer({ launchIfNeeded: true });
      }

      const client = clientRef.current;
      if (!client || !client.isConnected()) {
        throw new Error("Codex app-server 未连接。");
      }

      const currentAccount = await client.getAccount();
      if (currentAccount.account) {
        const registry = await saveCurrentCodexAccount();
        setAuthRegistry(registry);
      }

      let response: LoginAccountResponse;
      try {
        response = await client.startAccountLogin({
          type: "chatgpt",
        });
      } catch (browserLoginError) {
        const browserLoginMessage = getErrorMessage(
          browserLoginError,
          "浏览器登录启动失败。",
        );
        appendServerLog(`Browser login unavailable: ${browserLoginMessage}`);

        try {
          response = await client.startAccountLogin({
            type: "chatgptDeviceCode",
          });
        } catch (deviceLoginError) {
          const deviceLoginMessage = getErrorMessage(
            deviceLoginError,
            "设备码登录启动失败。",
          );
          throw new Error(
            `浏览器登录启动失败：${browserLoginMessage}；设备码登录也不可用：${deviceLoginMessage}`,
          );
        }
      }

      if (response.type === "chatgptDeviceCode") {
        setAccountLoginFlow({
          type: "chatgptDeviceCode",
          loginId: response.loginId,
          targetAccountKey,
          targetAccountTitle,
          verificationUrl: response.verificationUrl,
          userCode: response.userCode,
          startedAt: Date.now(),
        });
        setAccountLoginMessage(
          targetAccount
            ? `请登录“${targetAccountTitle}”对应的 ChatGPT 账号。`
            : "请在浏览器完成登录，完成后会自动保存到账号列表。",
        );
        setLastEvent("account/login/started");
        void handleOpenAccountLoginUrl(response.verificationUrl);
        return;
      }

      if (response.type === "chatgpt") {
        setAccountLoginFlow({
          type: "chatgpt",
          loginId: response.loginId,
          targetAccountKey,
          targetAccountTitle,
          authUrl: response.authUrl,
          startedAt: Date.now(),
        });
        setAccountLoginMessage(
          targetAccount
            ? `请在浏览器选择“${targetAccountTitle}”对应的 ChatGPT 账号。`
            : "请在浏览器选择要添加的 ChatGPT 账号；完成后会自动保存到账号列表。",
        );
        setLastEvent("account/login/started");
        void handleOpenAccountLoginUrl(response.authUrl);
        return;
      }

      setAccountLoginMessage("登录请求已提交，等待 Codex 返回结果。");
    } catch (error) {
      setAuthError(getErrorMessage(error, "启动账号登录失败。"));
    } finally {
      setIsStartingAccountLogin(false);
    }
  });

  const handleCancelAccountLogin = useEffectEvent(async () => {
    const flow = accountLoginFlow;
    const client = clientRef.current;

    if (!flow || !client || !client.isConnected()) {
      setAccountLoginFlow(null);
      return;
    }

    try {
      await client.cancelAccountLogin(flow.loginId);
      setAccountLoginFlow(null);
      setAccountLoginMessage("已取消账号登录。");
    } catch (error) {
      setAuthError(getErrorMessage(error, "取消账号登录失败。"));
    }
  });

  const handleApiCsvSelected = useEffectEvent(async (file: File) => {
    setAuthError(null);
    setApiConnectionMessage(null);
    try {
      const content = await file.text();
      setApiConnectionDraft(apiConnectionDraftFromCsv(content));
      setApiConnectionMessage("CSV 已读取，请确认模型后保存连接。API Key 不会显示在账号列表中。");
    } catch (error) {
      setAuthError(getErrorMessage(error, "读取 API CSV 失败。"));
    }
  });

  const handleTestApiConnection = useEffectEvent(async (accountKey: string) => {
    if (testingApiConnectionKey) {
      return;
    }
    setTestingApiConnectionKey(accountKey);
    setAuthError(null);
    setApiConnectionMessage("正在读取模型列表，不会发起模型推理...");
    try {
      const result = await testApiConnectionProfile(accountKey);
      setApiConnectionMessage(
        result.modelFound
          ? `连接正常，已读取 ${result.modelCount} 个模型，目标模型可用。`
          : `连接正常，已读取 ${result.modelCount} 个模型，但没有找到目标模型，请检查模型 ID。`,
      );
    } catch (error) {
      setAuthError(getErrorMessage(error, "API 连接测试失败。"));
      setApiConnectionMessage(null);
    } finally {
      setTestingApiConnectionKey(null);
    }
  });

  const handleSaveApiConnection = useEffectEvent(async () => {
    if (isSavingApiConnection || switchingAccountKey) {
      return;
    }
    setIsSavingApiConnection(true);
    setAuthError(null);
    setApiConnectionMessage(
      apiConnectionDraft.apiKey.trim()
        ? "正在将 API Key 保存到系统凭据库..."
        : "正在沿用已保存的 Key 校验目标模型...",
    );
    try {
      const registry = await saveApiConnectionProfile(apiConnectionDraft);
      setAuthRegistry(registry);
      const normalizedBaseUrl = apiConnectionDraft.baseUrl.replace(/\/+$/, "");
      const savedAccount = registry.accounts.find(
        (account) =>
          account.account_key === apiConnectionDraft.profileId ||
          (isApiConnectionAccount(account) &&
            account.base_url === normalizedBaseUrl &&
            (account.workspace_id ?? null) ===
              (apiConnectionDraft.workspaceId?.trim() || null)),
      );
      if (!savedAccount) {
        throw new Error("连接已保存，但无法在本地账号列表中定位。请点击刷新账号。");
      }
      const shouldReloadActiveConnection =
        registry.active_account_key === savedAccount.account_key;
      setApiConnectionDraft({
        ...EMPTY_API_CONNECTION_DRAFT,
        label: savedAccount.alias ?? "DeepSeek API",
      });
      setIsApiConnectionFormOpen(false);
      setLastEvent("api-connection/saved");
      if (shouldReloadActiveConnection) {
        setApiConnectionMessage("连接测试通过，正在重新加载当前 API 连接...");
        await handleSwitchAccount(savedAccount.account_key);
      } else {
        setApiConnectionMessage("连接测试通过，连接已保存。");
      }
    } catch (error) {
      setAuthError(getErrorMessage(error, "保存 API 连接失败。"));
      setApiConnectionMessage(null);
    } finally {
      setIsSavingApiConnection(false);
    }
  });

  const handleSwitchAccount = useEffectEvent(async (accountKey: string, viaMcp = false) => {
    if (!isTauri || switchingAccountKey || isRestartingCodexClient || isHistoryBusy) {
      return;
    }

    const previousAccountKey = authRegistry?.active_account_key ?? null;
    const targetAccount = authRegistry?.accounts.find(
      (account) => account.account_key === accountKey,
    );
    const previousAccount = authRegistry?.accounts.find(
      (account) => account.account_key === previousAccountKey,
    );
    const targetIsApi = isApiConnectionAccount(targetAccount);
    let previousHistory: HistoryEntry[] = [];
    let accountWasReplaced = false;
    let apiThreadId: string | null = null;
    window.scrollTo(0, 0);
    setSwitchingAccountKey(accountKey);
    setHistoryRecoveryOpen(false);
    setApiConnectionMessage(null);
    setAuthError(null);
    setCodexClientRestartMessage(null);
    setAccountLoginMessage("正在切换并验证账号...");
    setLastError(null);
    setRateLimitError(null);
    resetCreditsGenerationRef.current += 1;
    setResetCredits(null);
    setResetCreditsError(null);
    resetCreditsLastAttemptAtRef.current = 0;

    try {
      const currentClient = clientRef.current;
      if (!currentClient?.isConnected()) throw new Error("请先重新连接，完成聊天备份后再切换。");
      setAccountLoginMessage("正在读取全部服务商历史并备份聊天文件...");
      let backup: { directory: string; copied: number; skipped: string[] };
      try {
        previousHistory = await listThreadHistory(currentClient);
        backup = await invoke<typeof backup>("backup_thread_history", {
          entries: previousHistory.map(({ thread, archived }) => ({ id: thread.id, path: thread.path, provider: thread.modelProvider, archived })),
        });
      } catch (error) {
        const message = `切换前的聊天保护未完成，已停止切换：${getErrorMessage(error, "历史查询或备份失败。")}`;
        setHistoryNotice(message);
        throw new HistoryVerificationError(message);
      }
      if (backup.skipped.length) {
        setHistoryNotice(`${backup.skipped.length} 条旧记录没有可读取的聊天文件，已跳过并保存索引，其余 ${backup.copied} 条已备份。可继续切换。备份：${backup.directory}`);
      }
      await ensureFileAuthCredentialsStore();
      await disconnectClient("Reconnecting");
      const recent = previousHistory.find(({ archived, thread }) =>
        !archived && thread.modelProvider === "openai" &&
        ["vscode", "appServer", "cli"].includes(String(thread.source)) &&
        thread.updatedAt * 1000 >= Date.now() - 30 * 60_000);
      const result = await switchLocalCodexAccount(accountKey, recent?.thread.path ?? null);
      accountWasReplaced = true;
      setAuthRegistry(result.registry);
      setLastEvent("account/switched");
      await connectToServer({ launchIfNeeded: true });

      const client = clientRef.current;
      if (!client || !client.isConnected()) {
        throw new Error("切换后无法连接 Codex app-server，目标账号尚未验证。");
      }

      // Do not rotate a saved refresh token just to verify a local account switch.
      const accountResult = await client.getAccount();
      if (!targetIsApi && !accountResult.account) {
        throw new Error("Codex 未能读取目标账号登录状态，请重新登录并添加该账号。");
      }
      if (
        !targetIsApi &&
        accountResult.account?.type !== "chatgpt"
      ) {
        throw new Error("切换后的认证类型与目标连接不一致，已停止继续切换。");
      }

      if (targetIsApi) {
        const providerId = targetAccount?.provider_id?.trim();
        const model = targetAccount?.model?.trim();
        if (!providerId || !model) {
          throw new Error("API 连接缺少模型或 provider 配置，已停止继续切换。");
        }

        const configResult = await client.readConfig({
          cwd: null,
          includeLayers: false,
        });
        if (
          configResult.config.model_provider !== providerId ||
          configResult.config.model !== model
        ) {
          throw new Error("Codex 未加载目标 API provider，已停止继续切换。");
        }

        const apiThread = await client.startThread({
          cwd: threads[0]?.cwd ?? null,
          model,
          modelProvider: providerId,
          sessionStartSource: "clear",
          threadSource: "user",
        });
        if (apiThread.modelProvider !== providerId) {
          throw new Error("新任务仍绑定了错误的 provider，已停止继续切换。");
        }
        apiThreadId = apiThread.thread.id;
      }

      let verifiedRegistry = await saveCurrentCodexAccount();
      if (verifiedRegistry.active_account_key !== accountKey) {
        throw new Error("切换后的账号与目标账号不一致，已停止继续切换。");
      }
      verifiedRegistry = await clearLocalCodexAccountInvalid(accountKey);

      setAuthRegistry(verifiedRegistry);
      setAccount(accountResult.account);
      setLastEvent("account/switch-verified");
      setAccountLoginMessage(
        targetIsApi ? "API 连接已切换，provider 验证成功。" : "Plus 账号已切换，认证验证成功。",
      );
      await refreshSnapshot({ apiConnection: targetIsApi });

      // 切换会把另一服务商的聊天归档，这里把它们还原回切换前的归档状态。
      const restoreNewlyArchivedHistory = async (entries: HistoryEntry[]) => {
        const activeClient = clientRef.current;
        if (!activeClient?.isConnected()) return 0;
        let restored = 0;
        for (const entry of entries) {
          try {
            await activeClient.request("thread/unarchive", { threadId: entry.thread.id });
            restored += 1;
          } catch {
            // 单条失败不阻断其余记录，最终以复核结果呈现。
          }
        }
        return restored;
      };

      // A visibility change is not an authentication failure: report it without marking the account invalid.
      const verifyHistory = async (phase: string, stopOnMissing = false) => {
        try {
          let after = await listThreadHistory(client);
          let changes = compareThreadHistory(previousHistory, after);
          let restoreNote = "";
          if (changes.newlyArchived.length) {
            const restored = await restoreNewlyArchivedHistory(changes.newlyArchived);
            if (restored > 0) {
              after = await listThreadHistory(client);
              changes = compareThreadHistory(previousHistory, after);
              restoreNote = `已自动取消归档 ${restored} 条聊天。`;
            }
          }
          if (changes.missing.length || changes.newlyArchived.length || changes.providerChanged.length) {
            setHistoryNotice(
              `${phase}：${describeHistoryChanges(previousHistory, after)}${restoreNote} 备份：${backup.directory}`,
            );
          } else if (restoreNote) {
            setHistoryNotice(`${phase}：${restoreNote}备份：${backup.directory}`);
          }
          if (stopOnMissing && (changes.missing.length || changes.providerChanged.length)) {
            throw new HistoryVerificationError(`历史检查未通过，已停止继续切换：${describeHistoryChanges(previousHistory, after)} 备份：${backup.directory}`);
          }
        } catch (error) {
          setHistoryNotice(error instanceof HistoryVerificationError ? error.message : `${phase}历史复查未完成，可通过“找回记录”检查。切换前备份：${backup.directory}`);
          if (stopOnMissing) throw error instanceof HistoryVerificationError ? error : new HistoryVerificationError(`历史复查失败，已停止继续切换。备份：${backup.directory}`);
        }
      };
      await verifyHistory("切换后", true);
      if (previousAccountKey) {
        try { localStorage.setItem("previousAccountKey", previousAccountKey); } catch { /* optional history */ }
      }

      if (restartCodexClientAfterSwitch) {
        if (viaMcp) await new Promise(resolve => window.setTimeout(resolve, 3000));
        const restarted = await handleRestartCodexClient();
        if (restarted) {
          await new Promise((resolve) => window.setTimeout(resolve, 2000));
          await verifyHistory("客户端重启后");
          setCodexClientRestartMessage(
            targetIsApi
              ? "已重启并启动历史兼容连接，旧聊天将使用当前 API 连接和配置模型。"
              : "已重启官方客户端，重新打开的旧聊天将使用当前 GPT 连接和配置模型；宿主独立登录可能仍需确认。",
          );
        }
      } else {
        setCodexClientRestartMessage(
          targetIsApi
            ? "API 连接已切换；请点击“立即重启 Codex 客户端”，再继续旧聊天。"
            : "浮窗账号已切换；请点击“立即重启 Codex 客户端”，再继续旧聊天。",
        );
      }

      if (apiThreadId) {
        try {
          await openUrl(`codex://threads/${encodeURIComponent(apiThreadId)}`);
          setCodexClientRestartMessage(
            "已打开 API 新任务。旧聊天会在客户端重启并重新打开后使用当前连接，不改写历史正文。",
          );
        } catch (openError) {
          appendServerLog(
            `Unable to open API thread: ${getErrorMessage(openError, "unknown error")}`,
          );
          setCodexClientRestartMessage(
            "API 新任务已创建，但未能自动打开；可在官方客户端的任务列表中打开最新任务。",
          );
        }
      }
    } catch (error) {
      const switchError = formatLocalAccountError(error, "切换账号失败。");
      let rollbackError: string | null = null;
      let rollbackSucceeded = false;
      const shouldMarkInvalid =
        !(error instanceof HistoryVerificationError) && (accountWasReplaced ||
        /auth snapshot is missing|认证快照不存在/i.test(switchError));

      if (
        accountWasReplaced &&
        previousAccountKey &&
        previousAccountKey !== accountKey
      ) {
        setAccountLoginMessage("切换检查未通过，正在恢复原连接...");

        try {
          await disconnectClient("Reconnecting");
          const rollbackResult = await switchLocalCodexAccount(previousAccountKey);
          setAuthRegistry(rollbackResult.registry);
          resetCreditsGenerationRef.current += 1;
          setResetCredits(null);
          setResetCreditsError(null);
          resetCreditsLastAttemptAtRef.current = 0;
          await connectToServer({ launchIfNeeded: true });

          const rollbackClient = clientRef.current;
          if (!rollbackClient || !rollbackClient.isConnected()) {
            throw new Error("恢复后无法连接 Codex app-server。");
          }

          const rollbackAccount = await rollbackClient.getAccount();
          if (!rollbackAccount.account) {
            throw new Error("Codex 也未能读取原账号登录状态。");
          }

          let restoredRegistry = await saveCurrentCodexAccount();
          if (restoredRegistry.active_account_key !== previousAccountKey) {
            throw new Error("恢复后的账号与原账号不一致。");
          }
          restoredRegistry = await clearLocalCodexAccountInvalid(previousAccountKey);

          setAuthRegistry(restoredRegistry);
          setAccount(rollbackAccount.account);
          setLastEvent("account/switch-rolled-back");
          setAccountLoginMessage("切换检查未通过，已自动恢复原连接。");
          await refreshSnapshot({
            apiConnection: isApiConnectionAccount(previousAccount),
          });
          rollbackSucceeded = true;
        } catch (rollbackFailure) {
          rollbackError = formatLocalAccountError(
            rollbackFailure,
            "自动恢复原账号失败。",
          );
        }
      }

      if (shouldMarkInvalid) {
        try {
          const invalidRegistry = await markLocalCodexAccountInvalid(
            accountKey,
            switchError,
          );
          setAuthRegistry(invalidRegistry);
        } catch (markError) {
          appendServerLog(
            `Unable to mark account invalid: ${getErrorMessage(markError, "unknown error")}`,
          );
        }
      }

      if (!rollbackSucceeded) {
        setConnectionState("error");
        setAccountLoginMessage(null);
      }

      setAuthError(
        rollbackError
          ? `${switchError} 自动恢复原账号也失败：${rollbackError}`
          : rollbackSucceeded
            ? `${switchError} 已自动恢复原账号。`
            : switchError,
      );
    } finally {
      setSwitchingAccountKey(null);
    }
  });

  const handleSaveCurrentAccount = useEffectEvent(async () => {
    if (!isTauri || isSavingAccount || isStartingAccountLogin) {
      return;
    }

    setIsSavingAccount(true);
    setAuthError(null);
    setAccountLoginMessage(null);

    try {
      await ensureFileAuthCredentialsStore();
      const registry = await saveCurrentCodexAccount();
      setAuthRegistry(registry);
      setLastEvent("account/saved");
    } catch (error) {
      setAuthError(formatLocalAccountError(error, "保存当前账号失败。"));
    } finally {
      setIsSavingAccount(false);
    }
  });

  const handleDeleteAccount = useEffectEvent(async (accountKey: string) => {
    if (
      !isTauri ||
      deletingAccountKey ||
      switchingAccountKey ||
      accountLoginFlow ||
      isRestartingCodexClient
    ) {
      return;
    }

    if (authRegistry?.active_account_key === accountKey) {
      setAuthError("当前正在使用的账号不能删除，请先切换到其他账号。");
      setConfirmingDeleteAccountKey(null);
      return;
    }

    setDeletingAccountKey(accountKey);
    setAuthError(null);
    setAccountLoginMessage(null);

    try {
      const registry = await deleteLocalCodexAccount(accountKey);
      setAuthRegistry(registry);
      setAccountLoginMessage("账号及其本地认证快照已删除。");
      setLastEvent("account/deleted");
    } catch (error) {
      setAuthError(formatLocalAccountError(error, "删除账号失败。"));
    } finally {
      setDeletingAccountKey(null);
      setConfirmingDeleteAccountKey(null);
    }
  });

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    window.localStorage.setItem(
      RESTART_CODEX_CLIENT_AFTER_SWITCH_KEY,
      String(restartCodexClientAfterSwitch),
    );
  }, [restartCodexClientAfterSwitch]);

  useEffect(() => {
    document.documentElement.dataset.theme = appTheme;
    window.localStorage.setItem(APP_THEME_STORAGE_KEY, appTheme);
  }, [appTheme]);

  useEffect(() => {
    if (isTauri) {
      void loadAuthAccounts();
      void loadThreadBoard();
      void connectToServer({ launchIfNeeded: true });
    }

    return () => {
      void disconnectClient();
    };
  }, [isTauri]);

  useEffect(() => {
    if (!isTauri) {
      return undefined;
    }

    let disposed = false;
    const refreshBridgeStatus = async () => {
      try {
        const status = await readDesktopBridgeStatus();
        if (!disposed) {
          setDesktopBridgeStatus(
            status && bridgeStatusIsVisible(status) ? status : null,
          );
        }
      } catch {
        if (!disposed) {
          setDesktopBridgeStatus(null);
        }
      }
    };

    void refreshBridgeStatus();
    const interval = window.setInterval(
      () => void refreshBridgeStatus(),
      BRIDGE_STATUS_REFRESH_MS,
    );
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, [isTauri]);

  useEffect(() => {
    if (!isTauri) {
      return undefined;
    }

    let disposed = false;
    void getVersion()
      .then((version) => {
        if (!disposed) {
          const updateNotice = getCompletedUpdateNotice(
            version,
            hadExistingAppStateRef.current,
          );
          setAppVersion(version);
          setCompletedUpdateNotice(updateNotice);
          window.localStorage.setItem(LAST_RUN_APP_VERSION_KEY, version);
        }
      })
      .catch(() => {
        // Version display is informational and should not affect the dashboard.
      });

    return () => {
      disposed = true;
    };
  }, [isTauri]);

  useEffect(() => {
    if (!isTauri) {
      return undefined;
    }

    const timer = window.setTimeout(() => {
      void checkForAppUpdate({ silent: true });
    }, 2_000);
    const interval = window.setInterval(() => {
      void checkForAppUpdate({ silent: true });
    }, 6 * 60 * 60 * 1000);

    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
      if (appUpdateRef.current) {
        void appUpdateRef.current.close();
        appUpdateRef.current = null;
      }
    };
  }, [isTauri]);

  useEffect(() => {
    if (!isTauri) {
      return undefined;
    }

    const appWindow = getCurrentWindow();
    let disposed = false;
    let isSnapping = false;
    let snapTimer: number | null = null;
    let unlistenMoved: (() => void) | null = null;

    void appWindow
      .onMoved(() => {
        if (disposed || isSnapping) {
          return;
        }

        if (snapTimer !== null) {
          window.clearTimeout(snapTimer);
        }

        snapTimer = window.setTimeout(() => {
          isSnapping = true;
          void snapWindowToScreenEdge(appWindow).finally(() => {
            scheduleFloatingIdle();
            window.setTimeout(() => {
              isSnapping = false;
            }, SNAP_SETTLE_DELAY_MS);
          });
        }, SNAP_SETTLE_DELAY_MS);
      })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenMoved = unlisten;
        }
      })
      .catch(() => {
        // Window snapping is a convenience layer; the status board should still work without it.
      });

    return () => {
      disposed = true;
      if (snapTimer !== null) {
        window.clearTimeout(snapTimer);
      }
      clearFloatingIdleTimers();
      unlistenMoved?.();
    };
  }, [isTauri]);

  useEffect(() => {
    if (!isTauri) {
      return undefined;
    }

    scheduleFloatingIdle();

    return () => {
      clearFloatingIdleTimers();
    };
  }, [isTauri]);

  useEffect(() => {
    if (connectionState !== "connected") {
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      void refreshSnapshot();
    }, 20_000);

    return () => window.clearInterval(intervalId);
  }, [connectionState]);

  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const visibleThreads = threads
    .filter((thread) => {
      const tone = getThreadStatusTone(thread);
      if (filter === "active" ? tone !== "active"
        : filter === "waiting" ? tone !== "approval" && tone !== "input"
        : filter === "pinned" ? !getThreadBoardMetadata(threadBoard, thread.id).pinned
        : filter !== "all" && getThreadFilterKey(thread) !== filter) {
        return false;
      }

      if (!normalizedQuery) {
        return true;
      }

      const metadata = getThreadBoardMetadata(threadBoard, thread.id);
      const haystack = [
        getThreadLabel(thread),
        thread.preview,
        thread.cwd,
        thread.modelProvider,
        thread.source,
        metadata.note,
        metadata.project,
        metadata.priority ? PRIORITY_LABELS[metadata.priority] : null,
        metadata.stage ? STAGE_LABELS[metadata.stage] : null,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      return haystack.includes(normalizedQuery);
    })
    .sort((left, right) => {
      const leftPinned = getThreadBoardMetadata(threadBoard, left.id).pinned;
      const rightPinned = getThreadBoardMetadata(threadBoard, right.id).pinned;

      if (leftPinned !== rightPinned) {
        return leftPinned ? -1 : 1;
      }

      return right.updatedAt - left.updatedAt;
    });

  const connectionBadge =
    connectionState === "connected"
      ? "已连接"
      : connectionState === "connecting"
        ? "连接中"
        : connectionState === "error"
          ? "需要处理"
          : "未连接";
  const isConnected = connectionState === "connected";
  const isBusy = connectionState === "connecting" || isLaunching;
  const displayedError = formatConnectionError(lastError);
  const displayedRateLimitError = formatRateLimitError(rateLimitError);
  const resetCreditExpiration = formatResetCreditExpiration(
    resetCredits?.expiresAt ?? [],
  );
  const authAccounts = authRegistry?.accounts ?? [];
  const activeAuthKey = authRegistry?.active_account_key ?? null;
  const activeAuthAccount = authAccounts.find(
    (account) => account.account_key === activeAuthKey,
  );
  const activeConnectionIsApi = isApiConnectionAccount(activeAuthAccount);
  const globalPrimaryUsage = activeConnectionIsApi
    ? {
        windows: [],
        compactLabel: "API",
        label: "API 独立计费",
        poolLabel: activeAuthAccount?.model ?? null,
        resetsAt: null,
        tone: "safe" as const,
        usedPercent: null,
      }
    : getGlobalPrimaryUsage(rateLimits);
  const threadGroups = (() => {
    if (groupBy === "none") {
      return [{ key: "all", label: "全部任务", threads: visibleThreads }];
    }

    const groups = new Map<
      string,
      { label: string; sortValue: number | string; threads: Thread[] }
    >();

    for (const thread of visibleThreads) {
      const metadata = getThreadBoardMetadata(threadBoard, thread.id);
      const label = getThreadGroupLabel(metadata, groupBy);
      const key = `${groupBy}:${label}`;

      if (!groups.has(key)) {
        groups.set(key, {
          label,
          sortValue: getThreadGroupSortValue(label, metadata, groupBy),
          threads: [],
        });
      }

      groups.get(key)?.threads.push(thread);
    }

    return Array.from(groups.entries())
      .map(([key, value]) => ({ key, ...value }))
      .sort((left, right) => {
        if (typeof left.sortValue === "number" && typeof right.sortValue === "number") {
          return left.sortValue - right.sortValue;
        }

        return String(left.sortValue).localeCompare(String(right.sortValue), "zh-CN");
      });
  })();
  const navigationLocked = isHistoryBusy || Boolean(switchingAccountKey) ||
    isStartingAccountLogin || Boolean(accountLoginFlow) || isRestartingCodexClient ||
    isSavingAccount || isSavingApiConnection || Boolean(deletingAccountKey);
  const liveQuotaMatches = isConnected && account?.type === "chatgpt" &&
    Boolean(activeAuthAccount?.email) &&
    activeAuthAccount?.email?.toLowerCase() === account.email.toLowerCase() &&
    !rateLimitError && globalPrimaryUsage.windows.some(Boolean);
  const quotaPaused = Boolean(switchingAccountKey || accountLoginFlow || isStartingAccountLogin);
  const quotas = useAccountQuotas(authRegistry, quotaPaused,
    !liveQuotaMatches && !isBusy && !activeConnectionIsApi);
  const { ordered, recommended } = rankAccounts(authAccounts, activeAuthKey, quotas.results);
  const acceptMcp = useEffectEvent(async (key: string, from: string | null) => {
    if (!mcpOn || navigationLocked || mcpSaving || activeAuthKey !== from || key === from) return;
    const target = authAccounts.find(a => a.account_key === key);
    if (!target || target.invalid_at || quotas.results[key]?.needsLogin) return;
    await handleSwitchAccount(key, true);
  });
  const publishMcp = useEffectEvent(async () => {
    if (!authRegistry || !mcpOn) return;
    const ids = authAccounts.map(a => {
      const key = "mcp.id." + a.account_key;
      const id = localStorage.getItem(key) || crypto.randomUUID();
      if (!localStorage.getItem(key)) localStorage.setItem(key, id);
      return id;
    });
    const idFor = (key: string | null | undefined) => ids[authAccounts.findIndex(a => a.account_key === key)] ?? null;
    const accounts = authAccounts.map((a, index) => {
      const active = a.account_key === activeAuthKey;
      const saved = quotas.results[a.account_key];
      const live = active && liveQuotaMatches;
      const windows = live ? globalPrimaryUsage.windows : saved?.error ? [] : saved?.windows ?? [];
      const name = getAuthAccountTitle(a);
      return {
        id: ids[index], name: privacy || name.includes("@") || isApiConnectionAccount(a) ? "账号" + (index + 1) : name,
        active, kind: isApiConnectionAccount(a) ? "api" : "chatgpt",
        invalid: Boolean(a.invalid_at || (!live && saved?.needsLogin)),
        quotas: windows.flatMap(w => !w || (w.resetsAt && w.resetsAt * 1000 <= Date.now()) ? [] :
          [{ minutes: w.windowDurationMins, remaining: clamp(100 - w.usedPercent, 0, 100), reset: w.resetsAt }]),
      };
    });
    const target = await invoke<string | null>("mcp_exchange", { snapshot: {
      accounts, current: idFor(activeAuthKey), previous: idFor(localStorage.getItem("previousAccountKey")),
      recommended: idFor(recommended), busy: navigationLocked || mcpSaving, directSwitch: true,
    } });
    if (!target) return;
    const index = ids.indexOf(target);
    if (index >= 0) await acceptMcp(authAccounts[index].account_key, activeAuthKey);
  });
  useEffect(() => {
    if (!mcpOn) return;
    let running = false;
    const tick = () => {
      if (running) return;
      running = true;
      void publishMcp().catch(() => setMcpMessage("MCP 同步失败，请重新启用。"))
        .finally(() => { running = false; });
    };
    tick();
    const timer = window.setInterval(tick, 2000);
    return () => window.clearInterval(timer);
  }, [mcpOn]);
  const [alerts, setAlerts] = useState(() => ({
    low: localStorage.getItem("quota.low") !== "false",
    reset: localStorage.getItem("quota.reset") !== "false",
  }));
  const [alertError, setAlertError] = useState(false);
  useEffect(() => {
    if (!isTauri || !activeAuthKey || !authRegistry || quotaPaused) return;
    const now = Date.now() / 1000;
    for (const entry of authRegistry.accounts) {
      if (isApiConnectionAccount(entry) || entry.invalid_at) continue;
      const active = entry.account_key === activeAuthKey;
      const saved = quotas.results[entry.account_key];
      const windows = active && liveQuotaMatches ? getGlobalPrimaryUsage(rateLimits).windows
        : saved?.error || saved?.needsLogin ? [] : saved?.windows ?? [];
      for (const item of windows) {
        if (!item || ![300, 10080].includes(item.windowDurationMins ?? 0)) continue;
        const key = "quota.sample." + entry.account_key + "." + item.windowDurationMins;
        const raw = localStorage.getItem(key);
        let previous: Sample | undefined;
        try { previous = raw ? JSON.parse(raw) : undefined; } catch { /* replace broken cache */ }
        const next = checkQuota(previous, item, active, now);
        if (!next) continue;
        const data = JSON.stringify(next.sample);
        if (raw !== data) localStorage.setItem(key, data);
        if (!next.alert || !(next.alert === "low" ? alerts.low : alerts.reset)) continue;
        void invoke("notify_quota", {
          title: next.alert === "low" ? "Codex 额度不足" : "Codex 额度已重置",
          body: (privacy ? "账号" + (authRegistry.accounts.indexOf(entry) + 1) : shortName(getAuthAccountTitle(entry))) + " · " + formatRateLimitWindowCompactLabel(item)
            + "剩余 " + formatPercent(next.sample.remaining),
        }).then(() => setAlertError(false)).catch(() => setAlertError(true));
      }
    }
  }, [isTauri, activeAuthKey, authRegistry, quotaPaused, quotas.results, liveQuotaMatches, rateLimits, alerts, privacy]);
  const savedActive = activeAuthKey ? quotas.results[activeAuthKey] : undefined;
  const peekWindows = quotaPaused ? [] : liveQuotaMatches || !activeAuthAccount
    ? globalPrimaryUsage.windows : savedActive?.error ? [] : savedActive?.windows ?? [];
  const peek = peekWindows.find(w => w?.windowDurationMins === 300) ?? peekWindows.find(Boolean);
  const peekName = privacy ? (activeAuthAccount ? "账号" + (authAccounts.indexOf(activeAuthAccount) + 1) : "当前账号")
    : activeAuthAccount ? getAuthAccountTitle(activeAuthAccount)
    : account?.type === "chatgpt" ? account.email : "未登录";
  const liveReset = Math.min(...globalPrimaryUsage.windows.map(item =>
    item?.resetsAt ? item.resetsAt * 1000 : Infinity));
  useEffect(() => {
    if (quotaPaused || !liveQuotaMatches || !Number.isFinite(liveReset)) return;
    const delay = liveReset - Date.now();
    // Regular polling covers stale timestamps and timers beyond the browser limit.
    if (delay <= 0 || delay > 2_147_480_000) return;
    const timer = window.setTimeout(() => void refreshSnapshot(), delay + 2_000);
    return () => window.clearTimeout(timer);
  }, [activeAuthKey, liveReset, liveQuotaMatches, quotaPaused]);
  const isPeekMode = floatingMode === "peek";
  const activeTheme =
    APP_THEMES.find((theme) => theme.id === appTheme) ?? APP_THEMES[0];
  const shellClassName = [
    "shell",
    IS_WINDOWS ? "platform-windows" : null,
    `quota-${globalPrimaryUsage.tone}`,
    `floating-${floatingMode}`,
    isFloatingDimmed ? "floating-dimmed" : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <main
      className={shellClassName}
      onMouseEnter={() => handleFloatingMouseEnter()}
      onMouseLeave={() => handleFloatingMouseLeave()}
    >
      {isPeekMode ? (
        <button
          aria-label="点击展开 Codex 状态浮窗"
          className={`peek-capsule ${horizontal ? "peek-wide" : ""} peek-${activeConnectionIsApi ? "safe" : getUsageTone(peek?.usedPercent)}`}
          title="点击展开状态看板"
          type="button"
          onClick={() => void expandFloatingWindow()}
        >
          <span className="peek-grip" data-tauri-drag-region />
          <span className="peek-name">{shortName(peekName)}</span>
          <span className="peek-label">{activeConnectionIsApi ? "API" : peek ? formatRateLimitWindowCompactLabel(peek) + "剩余" : "剩余额度"}</span>
          <strong>
            {activeConnectionIsApi ? (isConnected ? "已连接" : "未连接") : peek ? formatPercent(Math.max(0, 100 - peek.usedPercent)) : "暂无"}
          </strong>
          {activeConnectionIsApi ? <small>{activeAuthAccount?.model ?? "API 模型"}</small>
            : <ResetClock wide={horizontal} reset={peek?.resetsAt} />}
        </button>
      ) : (
        <>
      <header className="topbar" data-tauri-drag-region>
        <div>
          <p className="eyebrow">
            <span>Codex 状态</span>
            {appVersion ? (
              <button
                className={`app-version update-${appUpdate.phase}`}
                aria-label={appUpdate.phase === "available" ? `当前 v${appVersion}，点击更新至 v${appUpdate.version}` : undefined}
                disabled={
                  appUpdate.phase === "checking" ||
                  appUpdate.phase === "downloading" ||
                  appUpdate.phase === "installing"
                }
                title={
                  appUpdate.phase === "available"
                    ? `发现 v${appUpdate.version}，点击${
                        CAN_INSTALL_APP_UPDATE ? "更新" : "下载"
                      }`
                    : appUpdate.error ?? "点击检查更新"
                }
                type="button"
                onClick={() => void handleAppUpdate()}
              >
                {appUpdate.phase === "checking"
                  ? "检查中"
                  : appUpdate.phase === "available"
                    ? <>
                        v{appVersion}
                        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
                          <circle cx="8" cy="8" r="8" fill="currentColor" />
                          <path d="M8 4v8M4.5 8 8 4.5 11.5 8" fill="none" stroke="white" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </>
                    : appUpdate.phase === "downloading"
                      ? appUpdate.progress === null
                        ? "下载中"
                        : `下载 ${appUpdate.progress}%`
                      : appUpdate.phase === "installing"
                        ? "安装中"
                        : appUpdate.phase === "current"
                          ? `v${appVersion} 最新`
                          : `v${appVersion}`}
              </button>
            ) : null}
          </p>
          <h1>
            {privacy && account ? peekName : activeConnectionIsApi && activeAuthAccount
              ? `${getAuthAccountTitle(activeAuthAccount)} · ${activeAuthAccount.model ?? "API"}`
              : describeAccount(account)}
          </h1>
          <p className="subtitle">
            {lastSyncAt ? `${formatRelativeTime(lastSyncAt / 1000)}更新` : "等待数据"}
          </p>
        </div>
        <div className="topbar-actions">
          <div className={`status-pill tone-${connectionState}`}>{connectionBadge}</div>
          <button
            aria-controls="theme-picker"
            aria-expanded={isThemePickerOpen}
            className="theme-toggle"
            title={`当前主题：${activeTheme.label}`}
            type="button"
            onClick={() => setIsThemePickerOpen((current) => !current)}
          >
            <span
              aria-hidden="true"
              className="theme-toggle-swatch"
              style={{ background: activeTheme.swatch }}
            />
            主题
          </button>
          {isTauri ? (
            <button
              aria-label="切换为悬浮胶囊"
              className="floating-toggle"
              title="收起为右侧悬浮胶囊"
              type="button"
              onClick={() => {
                setIsThemePickerOpen(false);
                void collapseFloatingWindow({ force: true });
              }}
            >
              <span aria-hidden="true" className="floating-toggle-icon" />
              悬浮
            </button>
          ) : null}
          {IS_WINDOWS && isTauri ? (
            <button
              aria-label="隐藏到系统托盘"
              className="window-hide-button"
              title="隐藏到系统托盘"
              type="button"
              onClick={() => void handleHideFloatingWindow()}
            >
              −
            </button>
          ) : null}
        </div>
      </header>

      {page !== "accounts" && isTauri && (
        <button className="switch-shortcut" disabled={navigationLocked} onClick={() => navigate("accounts")}>
          <span>{activeConnectionIsApi ? "API 独立计费" : "当前连接"}</span>
          <strong>切换账号 ›</strong>
        </button>
      )}
      {isThemePickerOpen ? (
        <section aria-label="界面主题" className="theme-picker" id="theme-picker">
          <div className="theme-picker-heading">
            <strong>界面主题</strong>
            <span>当前：{activeTheme.label}</span>
          </div>
          <div className="theme-options">
            {APP_THEMES.map((theme) => (
              <button
                aria-pressed={theme.id === appTheme}
                className={
                  theme.id === appTheme ? "theme-option active" : "theme-option"
                }
                key={theme.id}
                type="button"
                onClick={() => {
                  setAppTheme(theme.id);
                  setIsThemePickerOpen(false);
                }}
              >
                <span
                  aria-hidden="true"
                  className="theme-option-swatch"
                  style={{ background: theme.swatch }}
                />
                <span>{theme.label}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {completedUpdateNotice ? (
        <section className="update-complete-banner" aria-live="polite">
          <div className="update-complete-mark" aria-hidden="true">
            ✓
          </div>
          <div className="update-complete-content">
            <span>更新完成</span>
            <strong>
              {completedUpdateNotice.fromVersion
                ? `v${completedUpdateNotice.fromVersion} → v${completedUpdateNotice.toVersion}`
                : `已升级到 v${completedUpdateNotice.toVersion}`}
            </strong>
            <p>{completedUpdateNotice.notes}</p>
          </div>
          <div className="update-complete-actions">
            <button
              type="button"
              onClick={() =>
                void handleOpenReleaseNotes(completedUpdateNotice.toVersion)
              }
            >
              完整日志
            </button>
            <button
              className="icon-button"
              aria-label="关闭更新完成提示"
              title="关闭"
              type="button"
              onClick={() => setCompletedUpdateNotice(null)}
            >
              ×
            </button>
          </div>
        </section>
      ) : null}

      {appUpdate.phase === "downloading" ||
      appUpdate.phase === "installing" ||
      appUpdate.phase === "error" ? (
        <section className={`update-banner update-banner-${appUpdate.phase}`}>
          <div>
            <strong>
              {appUpdate.phase === "downloading"
                  ? "正在下载新版"
                  : appUpdate.phase === "installing"
                    ? "正在安装新版"
                    : "更新暂未完成"}
            </strong>
            <p>
              {appUpdate.error
                ? appUpdate.error
                : appUpdate.phase === "downloading"
                    ? appUpdate.progress === null
                      ? "正在获取安装包，请保持网络连接。"
                      : `安装包已下载 ${appUpdate.progress}%。`
                    : "安装程序即将接管，应用会自动重新启动。"}
            </p>
          </div>
          {appUpdate.phase === "error" ? (
            <button className="primary" type="button" onClick={() => void handleAppUpdate()}>
              重试
            </button>
          ) : null}
        </section>
      ) : null}

      {(page === "board" || (page === "accounts" && !activeAuthAccount)) && isConnected && !activeConnectionIsApi && (
        <button className="balance" disabled={navigationLocked} onClick={() => navigate("more")} title="查看额度详情">
          {globalPrimaryUsage.windows.map((item, i) => {
            if (!item) return null;
            const remaining = item.usedPercent == null ? null : clamp(100 - item.usedPercent, 0, 100);
            return <span className={"balance-row " + getUsageTone(item.usedPercent)} key={i}>
              <span>{formatRateLimitWindowCompactLabel(item)}剩余</span>
              <strong>{formatPercent(remaining)}</strong>
              <small>{item.resetsAt ? formatResetTimeDetails(item.resetsAt) + " 重置" : "重置时间未知"}</small>
              <span className="track"><span style={{width: (remaining ?? 0) + "%"}} /></span>
            </span>;
          })}
          {globalPrimaryUsage.usedPercent == null || displayedRateLimitError ? <span>{displayedRateLimitError || "暂无额度，查看详情 ›"}</span> : null}
        </button>
      )}

      {page === "board" && desktopBridgeStatus ? (
        <aside
          className={`bridge-status bridge-status-${desktopBridgeStatus.state}`}
          role={desktopBridgeStatus.state === "failed" ? "alert" : "status"}
        >
          <div>
            <span>Codex 客户端</span>
            <strong>
              {desktopBridgeStatus.state === "preparing"
                ? "正在检查聊天兼容性"
                : desktopBridgeStatus.state === "working"
                  ? "模型处理中"
                  : desktopBridgeStatus.state === "retrying"
                    ? `正在重试${desktopBridgeStatus.retryCount ? ` ${desktopBridgeStatus.retryCount}` : ""}`
                    : desktopBridgeStatus.state === "completed"
                      ? "处理完成"
                      : "处理失败"}
            </strong>
          </div>
          <p>{normalizeBridgeStatusMessage(desktopBridgeStatus)}</p>
        </aside>
      ) : null}

      {(page === "more" || !isConnected || displayedError) && <section className="panel connection-panel">
        <div className="action-row">
          <button
            className="primary"
            type="button"
            onClick={() => void connectToServer({ launchIfNeeded: isTauri })}
            disabled={isBusy || !isTauri}
          >
            {isBusy ? "连接中..." : isConnected ? "重新连接" : "重试连接"}
          </button>
          <button
            type="button"
            onClick={() => void refreshSnapshot({ forceResetCredits: true })}
            disabled={!isConnected}
          >
            刷新
          </button>
        </div>

        {!isTauri ? (
          <p className="hint">
            请在 Tauri 客户端内运行，才能使用本地 stdio 桥接；浏览器预览仅用于查看界面。
          </p>
        ) : null}

        {displayedError ? <p className="error-text">{displayedError}</p> : null}
        {lastError && serverLogs.length > 0 ? (
          <div className="log-list compact-log">
            {serverLogs.map((line, index) => (
              <code className="log-line" key={`${line}-${index}`}>
                {line}
              </code>
            ))}
          </div>
        ) : null}
      </section>}

      {isTauri && page === "accounts" ? (
        <section className={`panel account-panel${managingAccounts ? "" : " quick-switch"}`}>
          <div className="section-header">
            <h2>账号切换 <span className="section-note">{authAccounts.length}</span></h2>
            <button className="chip" aria-pressed={privacy} onClick={() => {
              localStorage.setItem("ui.private", String(!privacy));
              setPrivacy(!privacy);
            }}>{privacy ? "退出隐私" : "隐私"}</button>
            {authAccounts.some(a => !isApiConnectionAccount(a)) && (
              <button type="button" className="chip quota-refresh" disabled={navigationLocked || quotas.loading}
                title="刷新所有 ChatGPT 账号的额度。每 5 分钟及额度重置后自动刷新"
                onClick={() => {
                  quotas.refresh();
                  if (isConnected) void refreshSnapshot();
                }}>
                {quotas.loading ? "刷新中…" : "刷新额度"}
              </button>
            )}
            {authAccounts.length > 0 && (
              <button type="button" className="chip" aria-expanded={managingAccounts}
                disabled={navigationLocked || isApiConnectionFormOpen}
                onClick={() => {
                  setConfirmingDeleteAccountKey(null);
                  setManagingAccounts(!managingAccounts);
                }}>
                {managingAccounts ? "完成" : "管理"}
              </button>
            )}
          </div>

          {managingAccounts && (
            <label className="switch-row quota-network">
              <input type="checkbox" checked={quotas.direct} disabled={navigationLocked}
                onChange={event => quotas.changeDirect(event.currentTarget.checked)} />
              <span>仅额度查询直连
                <small>跳过系统代理查询账号列表额度，不影响聊天连接。</small>
              </span>
            </label>
          )}
          {(managingAccounts || authAccounts.length === 0) && (
          <div className="action-row account-actions">
            <button
              type="button"
              onClick={() => void handleSaveCurrentAccount()}
              disabled={
                isSavingAccount ||
                isStartingAccountLogin ||
                Boolean(accountLoginFlow) ||
                Boolean(switchingAccountKey) ||
                Boolean(deletingAccountKey) ||
                isRestartingCodexClient
              }
            >
              {isSavingAccount ? "保存中..." : "保存当前账号"}
            </button>
            <button
              className="primary"
              type="button"
              onClick={() => void handleStartAccountLogin()}
              disabled={
                !isTauri ||
                isStartingAccountLogin ||
                Boolean(accountLoginFlow) ||
                Boolean(switchingAccountKey) ||
                Boolean(deletingAccountKey) ||
                isRestartingCodexClient ||
                connectionState === "connecting" ||
                isLaunching
              }
            >
              {isStartingAccountLogin ? "启动登录..." : "登录添加账号"}
            </button>
            <button
              type="button"
              onClick={() => {
                setApiConnectionDraft(EMPTY_API_CONNECTION_DRAFT);
                setApiConnectionMessage(null);
                setIsApiConnectionFormOpen((current) => !current);
              }}
              disabled={
                isSavingApiConnection ||
                Boolean(switchingAccountKey) ||
                Boolean(deletingAccountKey) ||
                isRestartingCodexClient
              }
            >
              添加 API 连接
            </button>
            <button
              type="button"
              onClick={() => void loadAuthAccounts()}
              disabled={
                isSavingAccount ||
                isStartingAccountLogin ||
                Boolean(switchingAccountKey) ||
                Boolean(deletingAccountKey) ||
                isRestartingCodexClient
              }
            >
              刷新账号
            </button>
          </div>
          )}

          {isApiConnectionFormOpen ? (
            <div className="api-connection-form">
              <div className="api-connection-heading">
                <div>
                  <strong>
                    {apiConnectionDraft.profileId ? "更新 API 连接" : "添加 API 连接"}
                  </strong>
                  <small>支持导入阿里云 Model Studio 两列 CSV，也可以手动填写。</small>
                </div>
                <label className="file-import-button">
                  导入 CSV
                  <input
                    accept=".csv,text/csv"
                    type="file"
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = "";
                      if (file) {
                        void handleApiCsvSelected(file);
                      }
                    }}
                  />
                </label>
              </div>
              <div className="api-connection-grid">
                <label>
                  <span>连接名称</span>
                  <input
                    value={apiConnectionDraft.label}
                    onChange={(event) =>
                      setApiConnectionDraft((current) => ({
                        ...current,
                        label: event.currentTarget.value,
                      }))
                    }
                  />
                </label>
                <label>
                  <span>模型 ID</span>
                  <input
                    value={apiConnectionDraft.model}
                    onChange={(event) =>
                      setApiConnectionDraft((current) => ({
                        ...current,
                        model: event.currentTarget.value,
                      }))
                    }
                  />
                </label>
                <label className="api-field-wide">
                  <span>Base URL</span>
                  <input
                    placeholder="https://.../compatible-mode/v1"
                    value={apiConnectionDraft.baseUrl}
                    onChange={(event) =>
                      setApiConnectionDraft((current) => ({
                        ...current,
                        baseUrl: event.currentTarget.value,
                      }))
                    }
                  />
                </label>
                <label className="api-field-wide">
                  <span>API Key</span>
                  <input
                    autoComplete="off"
                    placeholder={
                      apiConnectionDraft.profileId
                        ? "留空表示沿用已保存的 Key"
                        : "仅保存到系统凭据库"
                    }
                    type="password"
                    value={apiConnectionDraft.apiKey}
                    onChange={(event) =>
                      setApiConnectionDraft((current) => ({
                        ...current,
                        apiKey: event.currentTarget.value,
                      }))
                    }
                  />
                </label>
              </div>
              {apiConnectionDraft.profileId ? (
                <p className="hint">
                  只调整模型 ID 或名称时 API Key 可以留空，保存后会自动刷新模型目录并重新加载当前连接。
                </p>
              ) : null}
              <div className="action-row api-connection-actions">
                <button
                  className="primary"
                  type="button"
                  disabled={
                    isSavingApiConnection ||
                    !apiConnectionDraft.label.trim() ||
                    !apiConnectionDraft.baseUrl.trim() ||
                    !apiConnectionDraft.model.trim() ||
                    (!apiConnectionDraft.profileId && !apiConnectionDraft.apiKey.trim())
                  }
                  onClick={() => void handleSaveApiConnection()}
                >
                  {isSavingApiConnection ? "保存中..." : "保存并测试"}
                </button>
                <button
                  type="button"
                  disabled={isSavingApiConnection}
                  onClick={() => {
                    setIsApiConnectionFormOpen(false);
                    setApiConnectionDraft(EMPTY_API_CONNECTION_DRAFT);
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}

          {accountLoginFlow ? (
            <div className="account-login-box">
              <div>
                <strong>
                  {accountLoginFlow.targetAccountKey
                    ? `重新登录 ${accountLoginFlow.targetAccountTitle ?? "目标账号"}`
                    : "等待浏览器登录"}
                </strong>
                <small>
                  {accountLoginFlow.targetAccountKey
                    ? "请在网页中选择对应账号。登录成功后会将它设为当前账号。"
                    : "登录完成后会自动保存为本地账号快照，并设为当前账号。"}
                </small>
              </div>
              {accountLoginFlow.userCode ? (
                <div className="login-code-row">
                  <span>验证码</span>
                  <code>{accountLoginFlow.userCode}</code>
                </div>
              ) : null}
              <div className="action-row account-login-actions">
                <button
                  type="button"
                  onClick={() =>
                    void handleOpenAccountLoginUrl(
                      accountLoginFlow.verificationUrl ?? accountLoginFlow.authUrl,
                    )
                  }
                  disabled={!accountLoginFlow.verificationUrl && !accountLoginFlow.authUrl}
                >
                  打开登录页面
                </button>
                {accountLoginFlow.userCode ? (
                  <button
                    type="button"
                    onClick={() => void handleCopyAccountLoginCode()}
                  >
                    复制验证码
                  </button>
                ) : null}
                <button type="button" onClick={() => void handleCancelAccountLogin()}>
                  取消登录
                </button>
              </div>
            </div>
          ) : null}

          {authError ? <p role="alert" className="error-text">{authError}</p> : null}
          {accountLoginMessage ? <p role="status" className="hint">{accountLoginMessage}</p> : null}
          {codexClientRestartMessage ? (
            <p className="hint">{codexClientRestartMessage}</p>
          ) : null}

          {authAccounts.length === 0 ? (
            <p className="empty-state">
              暂无已保存账号。点击“登录添加账号”完成登录，或先用官方 Codex 登录一次再保存当前账号。
            </p>
          ) : (
            <div className="account-list">
              {ordered.map((authAccount) => {
                const isActiveAccount = authAccount.account_key === activeAuthKey;
                const isSwitching = switchingAccountKey === authAccount.account_key;
                const isDeleting = deletingAccountKey === authAccount.account_key;
                const isConfirmingDelete =
                  confirmingDeleteAccountKey === authAccount.account_key;
                const isInvalid = Boolean(authAccount.invalid_at);
                const number = authAccounts.indexOf(authAccount) + 1;
                const accountTitle = privacy ? "账号" + number : getAuthAccountTitle(authAccount);
                const accountEmail = privacy ? null : getAuthAccountEmail(authAccount);
                const hue = Array.from(authAccount.account_key).reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0);
                const savedQuota = quotas.results[authAccount.account_key];
                const quotaNeedsLogin = !isApiConnectionAccount(authAccount) &&
                  !(isActiveAccount && liveQuotaMatches) && savedQuota?.needsLogin;
                const showRecommendation = !quotas.loading && !quotaPaused &&
                  recommended === authAccount.account_key;

                return (
                  <article
                    className={`account-card${isInvalid ? " account-card-invalid" : ""}${showRecommendation ? " recommended" : ""}`}
                    key={authAccount.account_key}
                  >
                    <div>
                      <h3>
                        <span className="account-avatar" aria-hidden="true" style={{backgroundColor: "hsl(" + hue + " 42% 38%)"}}>
                          {privacy ? number : Array.from(accountTitle)[0]?.toUpperCase()}
                        </span>
                        <span className="account-title">{accountTitle}</span>
                        {!managingAccounts && !isApiConnectionAccount(authAccount) && <small>{formatAuthPlan(authAccount.plan)}</small>}
                        {showRecommendation && (
                          <span className="quota-pick" title="可用备选账号中五小时剩余额度最高，同等条件优先周额度更多的账号">推荐</span>
                        )}
                        {accountEmail ? (
                          <span className="account-email" title={accountEmail}>
                            {accountEmail}
                          </span>
                        ) : null}
                      </h3>
                      {(managingAccounts || isApiConnectionAccount(authAccount)) && <p>
                        {isApiConnectionAccount(authAccount)
                          ? `API 计费 · ${authAccount.model ?? "未设置模型"} · ${
                              privacy ? "Key 已保护" : authAccount.key_hint ?? "Key 已保护"
                            }`
                          : managingAccounts
                            ? `${formatAuthPlan(authAccount.plan)} · 最近使用 ${formatUnixTime(authAccount.last_used_at)}`
                            : formatAuthPlan(authAccount.plan)}
                      </p>}
                      {!isApiConnectionAccount(authAccount) && !isInvalid && (
                        switchingAccountKey || accountLoginFlow || isStartingAccountLogin
                          ? <p>等待账号验证…</p>
                          : isActiveAccount && liveQuotaMatches
                            ? <AccountQuota windows={globalPrimaryUsage.windows} />
                            : <AccountQuota windows={savedQuota?.windows} error={savedQuota?.error} />
                      )}
                      {(quotaNeedsLogin || isInvalid) && !isApiConnectionAccount(authAccount) && (
                        <p className="relogin-note">
                          登录成功后将设为当前账号{restartCodexClientAfterSwitch ? "并重启客户端" : ""}。
                        </p>
                      )}
                      {isInvalid ? (
                        <p
                          className="account-invalid-message"
                          title={authAccount.invalid_reason ?? undefined}
                        >
                          上次验证失败 · {formatUnixTime(authAccount.invalid_at)}
                        </p>
                      ) : null}
                    </div>
                    <div className="account-card-actions">
                      <div className="account-statuses">
                        {isActiveAccount ? (
                          <span className="status-pill tone-connected">当前</span>
                        ) : null}
                        {isInvalid ? (
                          <span className="status-pill tone-error">需要重新登录</span>
                        ) : null}
                      </div>
                      {!isActiveAccount ? (
                        <button
                          type="button"
                          className="chip primary switch-account"
                          disabled={navigationLocked}
                          aria-label={`切换到 ${accountTitle}`}
                          onClick={() => void handleSwitchAccount(authAccount.account_key)}
                        >
                          {isSwitching ? "切换中..." : "切换"}
                        </button>
                      ) : null}
                      {managingAccounts && isApiConnectionAccount(authAccount) ? (
                        <button
                          type="button"
                          className="chip"
                          disabled={Boolean(testingApiConnectionKey) || isSavingApiConnection}
                          onClick={() =>
                            void handleTestApiConnection(authAccount.account_key)
                          }
                        >
                          {testingApiConnectionKey === authAccount.account_key
                            ? "测试中..."
                            : "测试"}
                        </button>
                      ) : null}
                      {managingAccounts && !isInvalid && isApiConnectionAccount(authAccount) ? (
                        <button
                          type="button"
                          className="chip"
                          disabled={isSavingApiConnection || Boolean(switchingAccountKey)}
                          onClick={() => {
                            setApiConnectionDraft({
                              profileId: authAccount.account_key,
                              label: getAuthAccountTitle(authAccount),
                              apiKey: "",
                              baseUrl: authAccount.base_url ?? "",
                              model: authAccount.model ?? "deepseek-v4.1-flash",
                              workspaceName: authAccount.workspace_name ?? null,
                              workspaceId: authAccount.workspace_id ?? null,
                            });
                            setApiConnectionMessage(null);
                            setIsApiConnectionFormOpen(true);
                          }}
                        >
                          编辑连接
                        </button>
                      ) : null}
                      {isInvalid || quotaNeedsLogin ? (
                        <button
                          type="button"
                          className="chip account-relogin-button"
                          disabled={navigationLocked || isBusy}
                          onClick={() => {
                            setConfirmingDeleteAccountKey(null);
                            if (isApiConnectionAccount(authAccount)) {
                              setApiConnectionDraft({
                                profileId: authAccount.account_key,
                                label: getAuthAccountTitle(authAccount),
                                apiKey: "",
                                baseUrl: authAccount.base_url ?? "",
                                model: authAccount.model ?? "deepseek-v4.1-flash",
                                workspaceName: authAccount.workspace_name ?? null,
                                workspaceId: authAccount.workspace_id ?? null,
                              });
                              setIsApiConnectionFormOpen(true);
                            } else {
                              void handleStartAccountLogin(authAccount.account_key);
                            }
                          }}
                        >
                          {isApiConnectionAccount(authAccount) ? "编辑连接" : "重新登录"}
                        </button>
                      ) : null}
                      {managingAccounts && !isActiveAccount && isConfirmingDelete ? (
                        <div className="account-delete-confirm">
                          <button
                            type="button"
                            className="chip danger"
                            disabled={isDeleting}
                            onClick={() =>
                              void handleDeleteAccount(authAccount.account_key)
                            }
                          >
                            {isDeleting ? "删除中..." : "确认删除"}
                          </button>
                          <button
                            type="button"
                            className="chip"
                            disabled={isDeleting}
                            onClick={() => setConfirmingDeleteAccountKey(null)}
                          >
                            取消
                          </button>
                        </div>
                      ) : managingAccounts && !isActiveAccount ? (
                        <button
                          type="button"
                          className="chip account-delete-button"
                          disabled={
                            Boolean(switchingAccountKey) ||
                            Boolean(deletingAccountKey) ||
                            Boolean(accountLoginFlow) ||
                            isRestartingCodexClient
                          }
                          onClick={() =>
                            setConfirmingDeleteAccountKey(authAccount.account_key)
                          }
                        >
                          删除
                        </button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}


          {managingAccounts && <p className="hint">
            Plus 与 API 连接会切换模型 provider；失败时自动恢复原连接。API Key 长期保存在系统凭据库，激活期间只写入权限受限的 provider 配置，Plus 登录保持不变。
          </p>}
          {apiConnectionMessage ? <p className="hint">{apiConnectionMessage}</p> : null}
        </section>
      ) : null}

      {page === "more" && (
        <section className="panel">
          {isTauri && (
            <div className="account-restart-box">
              <label className="switch-row">
                <input
                  checked={restartCodexClientAfterSwitch}
                  disabled={Boolean(switchingAccountKey) || isRestartingCodexClient}
                  type="checkbox"
                  onChange={(event) =>
                    setRestartCodexClientAfterSwitch(event.currentTarget.checked)
                  }
                />
                <span>
                  <strong>账号变更后自动重启 Codex 客户端</strong>
                  <small>
                    添加或切换账号成功后关闭并重新打开官方客户端；新版 ChatGPT 客户端的独立登录会话可能仍需手动确认。
                  </small>
                </span>
              </label>
              <button
                type="button"
                onClick={() => void handleRestartCodexClient()}
                disabled={Boolean(switchingAccountKey) || isRestartingCodexClient}
              >
                {isRestartingCodexClient ? "重启中..." : "立即重启 Codex 客户端"}
              </button>
            </div>
          )}
          <label className="switch-row">
            <input type="checkbox" checked={horizontal} onChange={e => {
              localStorage.setItem("ui.horizontal", String(e.target.checked));
              setHorizontal(e.target.checked);
            }} />横向悬浮胶囊
          </label>
          {isTauri && <label className="switch-row">
            <input type="checkbox" checked={mcpOn} disabled={navigationLocked || mcpSaving}
              onChange={async e => {
                const enable = e.target.checked;
                setMcpSaving(true);
                try {
                  setMcpOn(await invoke<boolean>("mcp_config", { enable }));
                  setMcpMessage("已更新 config.toml，请重启 Codex 加载配置。");
                } catch (error) { setMcpMessage(String(error)); }
                finally { setMcpSaving(false); }
              }} />
            <span><strong>Codex MCP</strong>
              <small>对话可查询账号和额度，明确请求后直接切换，可能重启 Codex。隐私模式可隐藏名称。</small>
              {mcpMessage && <small role="status">{mcpMessage}</small>}
            </span>
          </label>}
          <strong>系统通知</strong>
          {(["low", "reset"] as const).map(kind => (
            <label className="switch-row" key={kind}>
              <input type="checkbox" checked={alerts[kind]} onChange={event => {
                const enabled = event.currentTarget.checked;
                localStorage.setItem("quota." + kind, String(enabled));
                setAlerts(old => ({ ...old, [kind]: enabled }));
              }} />
              <span>{kind === "low" ? "当前账号剩余 10% 和 5% 时提醒" : "其他账号额度重置并恢复后提醒"}</span>
            </label>
          ))}
          <button className="chip" disabled={testStatus === "发送中"} onClick={async () => {
            setTestStatus("发送中");
            try {
              await invoke("notify_quota", { title: "Codex 通知测试", body: "这是测试通知，不代表实际额度变化。" });
              setTestStatus("已提交给系统，未看到横幅请检查通知权限。");
            } catch { setTestStatus("发送失败，请检查系统通知权限。"); }
          }}>发送测试通知</button>
          <small role="status">{testStatus}</small>
          {alertError && <small>通知发送失败，请检查系统通知权限。</small>}
        </section>
      )}
      {page === "more" && !historyNotice && (
        <button disabled={!isConnected || navigationLocked}
          onClick={() => setHistoryRecoveryOpen(!historyRecoveryOpen)}>
          {historyRecoveryOpen ? "收起聊天记录" : "查找聊天与恢复归档"}
        </button>
      )}
      {page === "more" && isConnected && activeConnectionIsApi ? (
        <section className="panel api-billing-panel">
          <div className="section-header">
            <div>
              <p className="section-eyebrow">用量</p>
              <h2>API 独立计费</h2>
            </div>
            <span className="section-note">不使用 Plus 额度</span>
          </div>
          <p className="hint">
            当前模型 {activeAuthAccount?.model ?? "未设置"}。五小时和一周额度仅适用于
            ChatGPT 订阅；API 消耗请到对应服务商控制台查看。
          </p>
        </section>
      ) : null}

      {page === "more" && isConnected && !activeConnectionIsApi ? (
        <section className="panel">
        <div className="section-header">
          <div>
            <p className="section-eyebrow">用量</p>
            <h2>额度状态</h2>
          </div>
          <span className="section-note">{rateLimits.length || 0} 个额度池</span>
        </div>

        {displayedRateLimitError ? (
          <p className="warning-text">{displayedRateLimitError}</p>
        ) : null}

        <div className="reset-credit-summary">
          <div>
            <span>可用重置次数</span>
            <strong>
              {resetCredits?.availableCount === null || !resetCredits
                ? "暂无"
                : `${resetCredits.availableCount} 次`}
            </strong>
          </div>
          <p>
            {resetCreditsError
              ? resetCreditsError
              : !resetCredits
                ? "正在读取当前账号的重置次数..."
                : resetCredits.availableCount === null
                ? "当前账号的额度服务未提供重置次数。"
                : resetCredits.availableCount === 0
                  ? "当前没有可用的额度重置机会。"
                  : resetCreditExpiration
                    ? `最近到期 ${resetCreditExpiration}`
                    : "额度服务未提供到期时间。"}
          </p>
        </div>

        {rateLimits.length === 0 ? (
          <p className="empty-state">
            {displayedRateLimitError
              ? "任务看板会继续同步；可以稍后点击刷新重试用量读取。"
              : "暂无额度数据。连接已登录的 Codex 会话后，这里会自动显示剩余用量。"}
          </p>
        ) : (
          <div className="usage-list">
            {rateLimits.map((snapshot, index) => {
              const primaryTone = getUsageTone(snapshot.primary?.usedPercent);

              return (
                <article
                  className={`usage-card usage-${primaryTone}`}
                  key={`${snapshot.limitId ?? snapshot.limitName ?? "default"}-${index}`}
                >
                  <div className="usage-header">
                    <div>
                      <h3>{snapshot.limitName ?? snapshot.limitId ?? "默认额度池"}</h3>
                      <p>{formatPlanType(snapshot.planType)}</p>
                    </div>
                    <div className="usage-badge-stack">
                      <span className={`usage-badge usage-badge-${primaryTone}`}>
                        {getUsageToneText(
                          snapshot.primary?.usedPercent,
                          formatRateLimitWindowSummaryLabel(snapshot.primary),
                        )}
                      </span>
                      <span className="usage-badge">
                        {snapshot.rateLimitReachedType ? "受限" : "正常"}
                      </span>
                    </div>
                  </div>

                <div className="meter-group">
                  <div className="meter-copy">
                    <span>
                      {formatRateLimitWindowLabel(snapshot.primary, "短周期使用量")}
                    </span>
                    <strong>{formatPercent(snapshot.primary?.usedPercent)}</strong>
                  </div>
                  <div className="meter-track">
                    <div
                      className={`meter-fill primary usage-fill-${primaryTone}`}
                      style={{
                        width: `${Math.min(snapshot.primary?.usedPercent ?? 0, 100)}%`,
                      }}
                    />
                  </div>
                  <span className="meter-note">
                    重置时间 {formatResetTimeDetails(snapshot.primary?.resetsAt)}
                  </span>
                </div>

                <div className="meter-group">
                  <div className="meter-copy">
                    <span>
                      {formatRateLimitWindowLabel(snapshot.secondary, "长周期使用量")}
                    </span>
                    <strong>{formatPercent(snapshot.secondary?.usedPercent)}</strong>
                  </div>
                  <div className="meter-track">
                    <div
                      className="meter-fill secondary"
                      style={{
                        width: `${Math.min(snapshot.secondary?.usedPercent ?? 0, 100)}%`,
                      }}
                    />
                  </div>
                  <span className="meter-note">
                    重置时间 {formatResetTimeDetails(snapshot.secondary?.resetsAt)}
                  </span>
                </div>

                <div className="usage-footer">
                  <span>
                    点数{" "}
                    {snapshot.credits?.unlimited
                      ? "不限"
                      : snapshot.credits?.balance ?? "暂无"}
                  </span>
                  <span>
                    剩余额度{" "}
                    {snapshot.individualLimit
                      ? `${Math.round(snapshot.individualLimit.remainingPercent)}%`
                      : "暂无"}
                  </span>
                </div>
                </article>
              );
            })}
          </div>
        )}
        </section>
      ) : null}

      {historyNotice ? (
        <section className="panel history-notice" role="alert">
          <h2>聊天记录需要检查</h2>
          <p className="error-text">{historyNotice}</p>
          <div className="action-row">
            <button type="button" disabled={!isConnected || navigationLocked}
              onClick={() => { navigate("more"); setHistoryRecoveryOpen(page !== "more" || !historyRecoveryOpen); }}>
              {page === "more" && historyRecoveryOpen ? "收起找回工具" : "找回记录"}
            </button>
            <button type="button" disabled={navigationLocked}
              onClick={() => { setHistoryNotice(null); setHistoryRecoveryOpen(false); }}>已了解，关闭提示</button>
          </div>
          {!isConnected ? <p className="section-note">重新连接后可打开找回工具。</p> : null}
        </section>
      ) : null}

      {page === "more" && historyRecoveryOpen && isConnected && clientRef.current ? (
        <ThreadHistory
          client={clientRef.current}
          busy={Boolean(switchingAccountKey) || Boolean(accountLoginFlow) || isStartingAccountLogin || isRestartingCodexClient}
          providerNames={Object.fromEntries([
            ["openai", "OpenAI"],
            ...(authRegistry?.accounts.filter((account) => account.provider_id).map((account) => [account.provider_id!, account.alias || account.provider_id!]) ?? []),
          ])}
          onRestored={() => void refreshSnapshot()}
          onBusyChange={setIsHistoryBusy}
        />
      ) : null}

      {page === "board" && isConnected ? (
        <section className="panel board-panel">
        <div className="section-header">
          <div>

            <h2>状态看板</h2>
          </div>
          <span className="section-note">显示 {visibleThreads.length} 个</span>
        </div>

        <div className="toolbar">
          <input
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder="搜索标题、备注、项目、阶段或路径"
          />
          <select
            aria-label="任务分组方式"
            value={groupBy}
            onChange={(event) => setGroupBy(event.currentTarget.value as ThreadGroupBy)}
          >
            {(["none", "project", "priority", "stage"] as const).map((value) => (
              <option key={value} value={value}>
                {THREAD_GROUP_LABELS[value]}
              </option>
            ))}
          </select>
          <div className="filter-row">
            {(Object.keys(THREAD_FILTER_LABELS) as ThreadFilter[]).map((value) => (
              <button
                key={value}
                type="button"
                className={filter === value ? "chip active" : "chip"}
                onClick={() => setFilter(value)}
              >
                {THREAD_FILTER_LABELS[value]}
              </button>
            ))}
          </div>
        </div>

        {threadBoardError ? <p className="error-text">{threadBoardError}</p> : null}

        {visibleThreads.length === 0 ? (
          <p className="empty-state">
            暂无匹配任务。可以放宽筛选条件，或等待下一次同步。
          </p>
        ) : (
          <div className="thread-list">
            {threadGroups.map((group) => (
              <div className="thread-group" key={group.key}>
                {groupBy !== "none" ? (
                  <div className="thread-group-header">
                    <span>{group.label}</span>
                    <span>{group.threads.length} 个</span>
                  </div>
                ) : null}

                {group.threads.map((thread) => {
                  const metadata = getThreadBoardMetadata(threadBoard, thread.id);
                  const boardChips = getBoardChips(metadata);
                  const isEditingBoard = editingThreadId === thread.id;
                  const threadTone = getThreadStatusTone(thread);

                  return (
                    <article
                      className={`thread-card thread-${threadTone} ${
                        metadata.pinned ? "thread-pinned" : ""
                      }`}
                      key={thread.id}
                    >
                      <div className="thread-topline">
                        <div>
                          <h3>{getThreadLabel(thread)}</h3>
                          <p className="thread-meta">
                            {shortenPath(thread.cwd)} / {thread.modelProvider} /{" "}
                            {String(thread.source)}
                          </p>
                        </div>
                        <div className="thread-actions">
                          <button
                            className={
                              metadata.pinned
                                ? "icon-button pinned active"
                                : "icon-button pinned"
                            }
                            title={metadata.pinned ? "取消关注" : "标记关注"}
                            type="button"
                            onClick={() =>
                              updateThreadBoardMetadata(thread.id, {
                                pinned: !metadata.pinned,
                              })
                            }
                          >
                            {metadata.pinned ? "★" : "☆"}
                          </button>
                          <div className={`status-pill tone-${threadTone}`}>
                            {getThreadStatusText(thread)}
                          </div>
                        </div>
                      </div>

                      {hasBoardDetails(metadata) ? (
                        <div className="board-chip-row">
                          {boardChips.map((chip) => (
                            <span className={chip.className} key={chip.label}>
                              {chip.label}
                            </span>
                          ))}
                          {metadata.note ? (
                            <span className="board-note">备注：{metadata.note}</span>
                          ) : null}
                        </div>
                      ) : null}

                      {isEditingBoard ? (
                        <div className="thread-board-editor">
                          <label>
                            备注
                            <input
                              value={metadata.note ?? ""}
                              onBlur={() =>
                                void persistThreadBoardMetadata(thread.id, metadata)
                              }
                              onChange={(event) =>
                                updateThreadBoardMetadata(
                                  thread.id,
                                  { note: event.currentTarget.value },
                                  { persist: false },
                                )
                              }
                              placeholder="等接口 / 等设计 / 今日处理"
                            />
                          </label>
                          <label>
                            项目
                            <input
                              value={metadata.project ?? ""}
                              onBlur={() =>
                                void persistThreadBoardMetadata(thread.id, metadata)
                              }
                              onChange={(event) =>
                                updateThreadBoardMetadata(
                                  thread.id,
                                  { project: event.currentTarget.value },
                                  { persist: false },
                                )
                              }
                              placeholder="项目名"
                            />
                          </label>
                          <label>
                            优先级
                            <select
                              value={metadata.priority ?? "none"}
                              onChange={(event) =>
                                updateThreadBoardMetadata(thread.id, {
                                  priority: event.currentTarget.value as ThreadPriority,
                                })
                              }
                            >
                              {(["none", "high", "medium", "low"] as const).map(
                                (value) => (
                                  <option key={value} value={value}>
                                    {PRIORITY_LABELS[value]}
                                  </option>
                                ),
                              )}
                            </select>
                          </label>
                          <label>
                            阶段
                            <select
                              value={metadata.stage ?? "none"}
                              onChange={(event) =>
                                updateThreadBoardMetadata(thread.id, {
                                  stage: event.currentTarget.value as ThreadStage,
                                })
                              }
                            >
                              {(["none", "todo", "doing", "waiting", "done"] as const).map(
                                (value) => (
                                  <option key={value} value={value}>
                                    {STAGE_LABELS[value]}
                                  </option>
                                ),
                              )}
                            </select>
                          </label>
                        </div>
                      ) : null}

                      <div className="thread-footer">
                        <span>{formatRelativeTime(thread.updatedAt)}</span>
                        <span>{thread.cliVersion}</span>
                        <button
                          className="link-button"
                          type="button"
                          onClick={() =>
                            setEditingThreadId(isEditingBoard ? null : thread.id)
                          }
                        >
                          {isEditingBoard ? "收起看板" : "编辑看板"}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            ))}
          </div>
        )}
        <p className="event-line">最近事件：{formatEventName(lastEvent)}</p>
        </section>
      ) : null}
      {createPortal(<nav className="dock" aria-label="主导航">
        {(Object.keys(pages) as Page[]).map(key => (
          <button key={key} aria-current={page === key ? "page" : undefined}
            disabled={navigationLocked || (key === "accounts" && !isTauri)}
            onClick={() => navigate(key)}>{pages[key]}</button>
        ))}
      </nav>, document.body)}
        </>
      )}
    </main>
  );
}

export default App;
