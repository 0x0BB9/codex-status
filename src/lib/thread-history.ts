import type { ClientRequest } from "../generated";
import type { Thread, ThreadListParams, ThreadListResponse } from "../generated/v2";

export type HistoryClient = {
  listThreads(params: ThreadListParams): Promise<ThreadListResponse>;
  request<T>(method: ClientRequest["method"], params?: unknown): Promise<T>;
};

export function actionableNotice(message: string | null) {
  if (!message || /^\d+ 条旧记录没有可读取的聊天文件，已跳过并保存索引/.test(message) ||
      /^(切换后|客户端重启后)：已自动取消归档 \d+ 条聊天。备份：/.test(message)) return null;
  return message;
}

export type HistoryEntry = { thread: Thread; archived: boolean };

export function selectHistory(entries: HistoryEntry[], scope: string, query: string, providerNames: Record<string, string>) {
  const needle = query.toLocaleLowerCase();
  const filtered = entries.filter(({ thread, archived }) =>
    (scope === "all" || archived === (scope === "archived")) &&
    [thread.name, thread.preview, thread.id, thread.modelProvider, providerNames[thread.modelProvider], thread.cwd]
      .join(" ").toLocaleLowerCase().includes(needle),
  );
  return { filtered, targets: filtered.filter((entry) => entry.archived) };
}

export async function listThreadHistory(client: Pick<HistoryClient, "listThreads">) {
  const entries = new Map<string, HistoryEntry>();
  for (const archived of [false, true]) {
    let cursor: string | null = null;
    const cursors = new Set<string>();
    do {
      const page = await client.listThreads({
        cursor, limit: 100, modelProviders: [], archived,
        sortKey: "updated_at", sortDirection: "desc",
      });
      for (const thread of page.data) entries.set(thread.id, { thread, archived });
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("历史列表分页异常，请重新连接后重试。");
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  return [...entries.values()].sort((a, b) => b.thread.updatedAt - a.thread.updatedAt);
}

export function compareThreadHistory(before: HistoryEntry[], after: HistoryEntry[]) {
  const current = new Map(after.map((entry) => [entry.thread.id, entry]));
  return {
    missing: before.filter((entry) => !current.has(entry.thread.id)),
    newlyArchived: before.filter((entry) => !entry.archived && current.get(entry.thread.id)?.archived),
    providerChanged: before.filter((entry) => {
      const next = current.get(entry.thread.id);
      return next && next.thread.modelProvider !== entry.thread.modelProvider;
    }),
  };
}

export function describeHistoryChanges(before: HistoryEntry[], after: HistoryEntry[]) {
  const changes = compareThreadHistory(before, after);
  const details = [
    changes.missing.length ? `${changes.missing.length} 条记录暂时无法查询` : "",
    changes.newlyArchived.length ? `${changes.newlyArchived.length} 条记录变为已归档` : "",
    changes.providerChanged.length ? `${changes.providerChanged.length} 条记录的服务商发生变化` : "",
  ].filter(Boolean);
  return details.length
    ? `${details.join("；")}。新增归档会在切换时自动取消，也可通过“找回记录”手动处理。`
    : `已按 ID 核对 ${before.length} 条历史记录，均可查询，服务商与归档状态未发现上述异常。`;
}
