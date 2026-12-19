import type { StoredCodexAccount, StoredCodexRegistry } from "./local-codex-accounts";
import type { RateLimitWindow } from "../generated/v2";

export type QuotaResult = { windows: RateLimitWindow[]; error?: string; needsLogin?: boolean };

export function rankAccounts(
  accounts: StoredCodexAccount[],
  activeKey: string | null,
  results: Record<string, QuotaResult>,
  now = Date.now(),
) {
  const rows = accounts.map(account => {
    const active = account.account_key === activeKey;
    const result = results[account.account_key];
    const windows = result?.windows ?? [];
    const eligible = !active && account.connection_kind !== "api" && !account.invalid_at &&
      !result?.error && !windows.some(w => w.resetsAt != null && w.resetsAt * 1000 <= now);
    const remaining = (minutes: number) => {
      const window = windows.find(w => w.windowDurationMins === minutes);
      return eligible && window ? 100 - window.usedPercent : -1;
    };
    return { account, active, five: remaining(300), week: remaining(10080) };
  });
  rows.sort((a, b) => Number(b.active) - Number(a.active) || b.five - a.five ||
    (a.five >= 0 ? b.week - a.week : 0));
  return {
    ordered: rows.map(row => row.account),
    recommended: rows.find(row => row.five > 0 && row.week !== 0)?.account.account_key,
  };
}

export function nextQuotaCheck(windows: RateLimitWindow[], now: number) {
  // Give the service time to roll over. Never loop on an old reset timestamp.
  let next = now + 300_000;
  for (const window of windows) {
    if (!window.resetsAt) continue;
    const reset = window.resetsAt * 1000;
    next = Math.min(next, reset > now ? reset + 2_000 : now + 60_000);
  }
  return next;
}

export async function loadQuotaBatch(
  registry: StoredCodexRegistry,
  read: (key: string) => Promise<RateLimitWindow[]>,
  publish: (key: string, result: QuotaResult) => void,
  signal: AbortSignal,
) {
  const pending = registry.accounts.filter(a => a.account_key !== registry.active_account_key &&
    a.connection_kind !== "api" && !a.invalid_at);
  async function worker() {
    while (!signal.aborted) {
      const next = pending.shift();
      if (!next) return;
      let result: QuotaResult;
      try {
        result = { windows: await read(next.account_key) };
      } catch (reason) {
        const needsLogin = reason === "quota_auth_expired";
        const message = typeof reason === "string" ? reason : "额度查询失败";
        result = { windows: [], error: needsLogin ? "额度查询凭据已过期" : message, needsLogin };
      }
      if (!signal.aborted) publish(next.account_key, result);
    }
  }
  await Promise.all([worker(), worker()]);
}
