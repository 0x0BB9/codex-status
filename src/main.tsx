import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { ErrorBoundary } from "./ErrorBoundary";

const rootElement = document.getElementById("root") as HTMLElement;

/** 把错误写进 ~/.codex/status-floater/app-errors.log，并返回用于显示的文字。 */
export function reportAppFailure(scope: string, message: string, detail?: unknown) {
  const text = [
    message,
    detail instanceof Error ? detail.stack : detail ? String(detail) : "",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    void invoke("log_app_error", { scope, message: text.slice(0, 8000) }).catch(
      () => undefined,
    );
  } catch {
    // 记录失败时仍要显示错误面板，避免再次静默空白。
  }
  return text;
}

/** 只有在前端什么都没渲染出来时才接管窗口，避免误伤正常界面。 */
function showFailureIfBlank(scope: string, text: string) {
  if (!rootElement || rootElement.dataset.failed === "true") return;
  if (rootElement.childElementCount > 0) return;
  rootElement.dataset.failed = "true";
  const panel = document.createElement("pre");
  panel.style.cssText =
    "margin:0;padding:14px;box-sizing:border-box;min-height:100vh;white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Menlo,monospace;color:#7a1f1f;background:#fff5f5";
  panel.textContent = `浮窗渲染失败（${scope}）\n\n${text}\n\n详情已写入 ~/.codex/status-floater/app-errors.log`;
  rootElement.appendChild(panel);
}

window.addEventListener("error", (event) => {
  showFailureIfBlank(
    "window.error",
    reportAppFailure("window.error", event.message || "未知脚本错误", event.error),
  );
});

window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  showFailureIfBlank(
    "unhandledrejection",
    reportAppFailure(
      "unhandledrejection",
      reason instanceof Error ? reason.message : String(reason),
      reason,
    ),
  );
});

async function bootstrap() {
  if (location.search.includes("quota=") && "__TAURI_INTERNALS__" in window &&
      (await import("@tauri-apps/api/window")).getCurrentWindow().label === "quota-popup") {
    const { QuotaPopup } = await import("./QuotaPopup");
    ReactDOM.createRoot(rootElement).render(<QuotaPopup />);
    return;
  }
  // Dynamic import lets the startup guard catch errors raised while App is loaded.
  const { default: App } = await import("./App");
  ReactDOM.createRoot(rootElement).render(
    <ErrorBoundary onError={reportAppFailure}>
      <App />
    </ErrorBoundary>,
  );
}

void bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  showFailureIfBlank(
    "bootstrap",
    reportAppFailure("bootstrap", message, error),
  );
});
