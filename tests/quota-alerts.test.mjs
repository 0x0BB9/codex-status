import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/quota-alerts.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } });
const { checkQuota, countdown } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
const read = (old, usedPercent, active = true, resetsAt = 100, now = 50) =>
  checkQuota(old, { usedPercent, resetsAt }, active, now);

test("warn once per level even after reload and jitter", () => {
  let sample;
  for (const used of [89, 90, 92, 89, 94, 95, 99]) {
    const result = read(sample, used);
    assert.equal(result.alert, [90, 95].includes(used) ? "low" : null);
    sample = JSON.parse(JSON.stringify(result.sample));
  }
  assert.equal(read(sample, 90, true, 200, 101).alert, "low");
});

test("jumping directly below 5 only issues the urgent warning", () => {
  const result = read(undefined, 98);
  assert.equal(result.alert, "low");
  assert.equal(result.sample.threshold, 5);
  assert.equal(read(result.sample, 92).alert, null);
});

test("only confirmed inactive recovery triggers reset", () => {
  const first = read(undefined, 98, false);
  assert.equal(first.alert, null);
  assert.equal(read(first.sample, 0, false, 101, 99).alert, null);
  assert.equal(read(first.sample, 0, true, 200, 101).alert, null);
  assert.equal(read(first.sample, 99, false, 200, 101).alert, null);
  assert.equal(read(first.sample, 0, false, 100, 101), undefined);
  const recovered = read(first.sample, 0, false, 200, 101);
  assert.equal(recovered.alert, "reset");
  assert.equal(read(recovered.sample, 0, false, 200, 102).alert, null);
});

test("countdown handles missing, expired and weekly windows", () => {
  assert.equal(countdown(null, 1), "暂无时间");
  assert.equal(countdown(1, 1), "待刷新");
  assert.equal(countdown(62, 1), "1分1秒");
  assert.equal(countdown(3661, 1), "1时1分");
  assert.equal(countdown(90001, 1), "1天1时");
});
