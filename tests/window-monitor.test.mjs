import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const source = readFileSync(new URL('../src/lib/window-monitor.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { getNearestMonitor } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
const monitor = (x, y, width, height) => ({ workArea: { position: { x, y }, size: { width, height } } });
test('capsule on large display stays there even when adjacent display center is nearer', () => {
  const large = monitor(0, 0, 3840, 2160);
  const small = monitor(3840, 0, 1920, 1080);
  assert.equal(getNearestMonitor({ x: 3700, y: 500 }, 128, 52, [large, small]), large);
});
test('straddling window selects greatest overlap and supports negative screen coordinates', () => {
  const left = monitor(-1920, 0, 1920, 1080);
  const right = monitor(0, 0, 3840, 2160);
  assert.equal(getNearestMonitor({ x: -100, y: 100 }, 128, 52, [right, left]), left);
  assert.equal(getNearestMonitor({ x: -20, y: 100 }, 128, 52, [left, right]), right);
});
test('off-screen windows use nearest screen edge and missing monitors return null', () => {
  const left = monitor(0, 0, 3840, 2160);
  const right = monitor(5000, 0, 1920, 1080);
  assert.equal(getNearestMonitor({ x: 3900, y: 100 }, 128, 52, [right, left]), left);
  assert.equal(getNearestMonitor({ x: 0, y: 0 }, 128, 52, []), null);
});
