import { Component, type ErrorInfo, type ReactNode } from "react";

type Props = {
  onError: (scope: string, message: string, detail?: unknown) => string;
  children: ReactNode;
};

type State = { detail: string | null };

const FAILURE_STYLE = {
  margin: 0,
  padding: "14px",
  minHeight: "100vh",
  boxSizing: "border-box",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  font: "12px/1.5 ui-monospace, Menlo, monospace",
  color: "#7a1f1f",
  background: "#fff5f5",
} as const;

/**
 * 渲染期异常以前只会留下一个空白窗口，既看不到原因也无从排查。
 * 现在把错误显示在窗口里，同时写入本机日志文件。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { detail: null };

  static getDerivedStateFromError(error: Error): State {
    return { detail: error.message || "渲染时发生未知错误。" };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    this.props.onError(
      "react.render",
      error.message || "渲染时发生未知错误。",
      `${error.stack ?? ""}\n${info.componentStack ?? ""}`,
    );
  }

  render() {
    if (this.state.detail === null) {
      return this.props.children;
    }
    return (
      <pre style={FAILURE_STYLE}>
        {`浮窗渲染失败（react.render）\n\n${this.state.detail}\n\n详情已写入 ~/.codex/status-floater/app-errors.log`}
      </pre>
    );
  }
}
