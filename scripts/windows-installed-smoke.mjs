// Only the installed MCP entry point: no GUI, account tool calls or desktop interaction.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.platform, 'win32');
const [exe, sidecar, version] = process.argv.slice(2);
assert.ok(existsSync(exe) && existsSync(sidecar));
const home = mkdtempSync(join(tmpdir(), 'juice-installed-smoke-'));
try {
  const env = { ...process.env, CODEX_HOME: home };
  const input = ['initialize', 'ping', 'tools/list'].map((method, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method, params: {} })).join('\n') + '\n';
  const result = spawnSync(exe, ['--floater-mcp'], { env, input, encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(replies.length, 3);
  assert.equal(replies[0].result.serverInfo.version, version);
  assert.equal(replies[2].result.tools.length, 6);
  assert.equal(existsSync(join(home, 'auth.json')), false);
  const child = spawnSync(sidecar, ['--version'], { env, encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /codex-cli 0\.146\.0/);
  console.log(JSON.stringify({ result: 'PASS', mode: 'installed MCP process, not GUI', appVersion: version, sidecar: child.stdout.trim(), rpcMethods: ['initialize', 'ping', 'tools/list'], isolatedConfig: true }));
} finally { rmSync(home, { recursive: true, force: true }); }
