import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/quota-batch.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } });
const { loadQuotaBatch, rankAccounts, nextQuotaCheck } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
const registry = {
  active_account_key: "live",
  accounts: [
    { account_key: "live" }, { account_key: "api", connection_kind: "api" },
    { account_key: "invalid", invalid_at: 42 },
    ...["a", "b", "c"].map(account_key => ({ account_key })),
  ],
};

test("limits concurrency, skips active and non-subscription accounts and isolates failures", async () => {
  let active = 0, peak = 0;
  const results = {};
  await loadQuotaBatch(registry, async key => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (key === "b") throw "expired";
    return [{ usedPercent: key === "a" ? 10 : 90 }];
  }, (key, result) => { results[key] = result; }, new AbortController().signal);
  assert.equal(peak, 2);
  assert.deepEqual(Object.keys(results).sort(), ["a", "b", "c"]);
  assert.equal(results.a.windows[0].usedPercent, 10);
  assert.equal(results.b.error, "expired");
  assert.equal(results.c.windows[0].usedPercent, 90);
});

test("switching discards pending replies and stops queued account queries", async () => {
  const controller = new AbortController();
  const queried = [];
  const batch = loadQuotaBatch(registry, async key => {
    queried.push(key);
    return [];
  }, () => assert.fail("stale result"), controller.signal);
  controller.abort();
  await batch;
  assert.deepEqual(queried, ["a", "b"]);
});

const quota = (used, weekly, resetsAt = 5000) => ({ windows: [
  { windowDurationMins: 300, usedPercent: used, resetsAt },
  { windowDurationMins: 10080, usedPercent: weekly, resetsAt },
] });

test("keeps current first, sorts by five-hour then weekly balance without mutating registry", () => {
  const accounts = [...registry.accounts].reverse();
  const result = rankAccounts(accounts, "live", {
    a: quota(30, 50), b: quota(30, 20), c: quota(10, 100),
    api: quota(0, 0), invalid: quota(0, 0),
  }, 1000);
  assert.deepEqual(result.ordered.slice(0, 4).map(a => a.account_key), ["live", "c", "b", "a"]);
  assert.equal(result.recommended, "b");
  assert.equal(accounts[0].account_key, "c");
});

test("no recommendation from expired, weekly-only, exhausted or unavailable data", () => {
  const results = {
    a: quota(0, 0, 1), b: { windows: [quota(0, 0).windows[1]] },
    c: quota(100, 0), live: quota(0, 0),
  };
  assert.equal(rankAccounts(registry.accounts, "live", results, 1000).recommended, undefined);
  assert.equal(rankAccounts(registry.accounts, "live", {}, 1000).recommended, undefined);
});

test("refresh follows the earliest reset, backs off on stale data and retains five-minute polling", () => {
  assert.equal(nextQuotaCheck([...quota(75, 20, 30).windows, ...quota(0, 0, 10).windows], 1000), 12000);
  assert.equal(nextQuotaCheck(quota(50, 0, 1).windows, 1000), 61000);
  assert.equal(nextQuotaCheck(quota(50, 0).windows, 1000), 301000);
  assert.equal(nextQuotaCheck([], 1000), 301000);
});

test("only an authentication failure offers a quota re-login", async () => {
  const results = {};
  await loadQuotaBatch(registry, async key => {
    throw key === "a" ? "quota_auth_expired" : "network failure";
  }, (key, result) => { results[key] = result; }, new AbortController().signal);
  assert.equal(results.a.needsLogin, true);
  assert.equal(results.b.needsLogin, false);
});
