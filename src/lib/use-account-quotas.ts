import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { RateLimitWindow } from "../generated/v2";
import type { StoredCodexRegistry } from "./local-codex-accounts";

import { loadQuotaBatch, nextQuotaCheck, type QuotaResult } from "./quota-batch";
const directKey = "codex-status-floater.quotaDirect";

export function useAccountQuotas(registry: StoredCodexRegistry | null, paused: boolean, includeActive: boolean) {
  const [results, setResults] = useState<Record<string, QuotaResult>>({});
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [direct, setDirect] = useState(() => window.localStorage.getItem(directKey) === "true");

  useEffect(() => {
    if (!registry || paused) {
      setLoading(false);
      if (!registry) setResults({});
      return;
    }
    const controller = new AbortController();
    const snapshot = {
      ...registry,
      active_account_key: includeActive ? null : registry.active_account_key,
    };
    const deadlines = new Map<string, number>();
    let timer: number;
    async function refresh() {
      setLoading(true);
      const now = Date.now();
      const accounts = snapshot.accounts.filter(a => (deadlines.get(a.account_key) ?? 0) <= now);
      const batch: Record<string, QuotaResult> = {};
      await loadQuotaBatch({ ...snapshot, accounts },
        accountKey => invoke<RateLimitWindow[]>("read_saved_account_quota", { accountKey, direct }),
        (key, result) => {
          deadlines.set(key, nextQuotaCheck(result.windows, Date.now()));
          batch[key] = result;
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        // Reorder the switch buttons once per batch, not after each network response.
        setResults(previous => ({ ...previous, ...batch }));
        setLoading(false);
        if (deadlines.size) {
          timer = window.setTimeout(refresh, Math.max(0, Math.min(...deadlines.values()) - Date.now()));
        }
      }
    }
    timer = window.setTimeout(refresh, 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [registry, paused, revision, direct, includeActive]);

  return { results, loading, refresh: () => setRevision(n => n + 1), direct,
    changeDirect(next: boolean) {
      window.localStorage.setItem(directKey, String(next));
      setDirect(next);
    },
  };
}
