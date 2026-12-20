// Build the desktop debug binary first; no real account or Codex process is used.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const home = mkdtempSync(join(tmpdir(), "floater-mcp-"));
const exe = resolve("src-tauri/target/debug/codex-status-floater" + (process.platform === "win32" ? ".exe" : ""));
const dir = join(home, "status-floater");
const tools = ["list_accounts", "get_quotas", "get_current_account", "recommend_account", "switch_account", "switch_previous"];
try {
  mkdirSync(dir);
  writeFileSync(join(home, "config.toml"), '[mcp_servers.codex_status_floater]\ncommand=' + JSON.stringify(exe) + '\nargs=["--floater-mcp"]\n');
  const snapshot = { current: "a", previous: "b", recommended: "b", busy: false, directSwitch: true,
    accounts: ["a","b"].map(id => ({id, invalid:false})), at: Math.floor(Date.now()/1000) };
  const view = join(dir,"mcp-view.json");
  writeFileSync(view, JSON.stringify(snapshot));
  function run(names, confirmed = true) {
    const calls = ["initialize","notifications/initialized","tools/list",...names].map((name,i) => ({
      jsonrpc:"2.0", id:i === 1 ? undefined : i, method:i<3 ? name : "tools/call",
      params:i<3 ? {} : {name,arguments:name==="switch_account" ? {id:"b",confirmed} : name==="switch_previous" ? {confirmed} : {}}
    }));
    const result = spawnSync(exe,["--floater-mcp"],{env:{...process.env,CODEX_HOME:home},
      input:calls.map(c=>JSON.stringify(c)).join("\n")+"\n",encoding:"utf8",timeout:5000});
    assert.equal(result.status,0,result.stderr);
    const replies = result.stdout.trim().split("\n").map(line=>JSON.parse(line).result);
    assert.equal(replies[1].tools.length,6);
    return replies.slice(2);
  }
  assert.equal(run(["switch_account"],false)[0].isError,true);
  const replies = run(tools);
  assert.equal(JSON.parse(replies[2].content[0].text).id,"a");
  assert.equal(JSON.parse(replies[3].content[0].text).id,"b");
  assert.equal(replies[4].isError,false);
  assert.equal(replies[5].isError,true);
  const request = join(dir,"mcp-request.json");
  assert.equal(JSON.parse(readFileSync(request)).id,"b");
  assert.equal(JSON.parse(readFileSync(request)).confirmed,true);
  rmSync(request);
  assert.equal(run(["switch_previous"])[0].isError,false);
  writeFileSync(view,JSON.stringify({...snapshot,at:0}));
  assert.equal(run(["list_accounts"])[0].isError,true);
  console.log("Isolated MCP smoke test passed");
} finally {
  rmSync(home,{recursive:true,force:true});
}
