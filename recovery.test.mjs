import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';

test('manual selection survives reload, follows latest on reset and isolates machines', () => {
  const html = fs.readFileSync('dashboard.html','utf8');
  const script = html.slice(html.indexOf('let state = null;'),html.indexOf('function goalTasks()'));
  const values = new Map();
  const localStorage = {
    getItem: key => values.get(key),
    setItem: (key,value) => values.set(key,value),
    removeItem: key => values.delete(key),
  };
  function page(storage = localStorage) {
    return vm.runInNewContext(script + ';(data, id) => { state=data; reconcileSelection(); if(id) {selectGoal(id);reconcileSelection()} return selectedGoalId; }',{localStorage:storage});
  }
  const data = { machine:{kind:'local'}, latestGoalId:'b', goals:[{id:'b'},{id:'a'}] };
  const live = page();
  assert.equal(live(data), 'b');
  assert.equal(live(data,'a'),'a');
  assert.equal(page()(data),'a');
  assert.equal(page()({...data,machine:{kind:'server'}}),'b');
  data.goals.unshift({id:'c'});
  data.latestGoalId = 'c';
  assert.equal(live(data),'a');
  assert.equal(live(data,'c'),'c');
  assert.equal(values.size,0);
  live(data,'a');
  data.goals.pop();
  assert.equal(live(data),'c');
  assert.equal(values.size,0);
  assert.equal(page({})(data,'b'),'b');
});

test('same stdio survives graceful reload and worker failure without replay', {timeout:15000}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'oc-reload-'));
  let count = 0, notify;
  const entered = new Promise(resolve=>{notify=resolve});
  const api = http.createServer(async (req,res)=>{
    if(req.url==='/health') return res.end('{}');
    let body='';
    for await(const data of req) body+=data;
    const {action}=JSON.parse(body);
    if(action==='session.create') { count++; notify(); return; }
    res.end('{"sessions":[],"projects":[]}');
  }).listen(0,'127.0.0.1');
  await once(api,'listening');
  const port = api.address().port;
  const p = spawn(process.execPath,['server.mjs'],{env:{HOME:home,
    OPENCHAMBER_BRIDGE_URL:'http://127.0.0.1:'+port,
    OPENCHAMBER_BRIDGE_TOKEN:'test-only',OPENCHAMBER_BRIDGE_DASHBOARD_PORT:String(port)}});
  t.after(async()=>{
    p.stdin.end();
    if(p.exitCode===null && !p.signalCode) await once(p,'exit');
    api.close(); api.closeAllConnections();
    fs.rmSync(home,{recursive:true,force:true});
  });
  const lines = readline.createInterface({input:p.stdout})[Symbol.asyncIterator]();
  async function rpc(id,method,params={}) {
    p.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    const reply=JSON.parse((await lines.next()).value);
    assert.equal(reply.id,id);
    return reply;
  }
  function child() {
    const ids=execFileSync('pgrep',['-P',String(p.pid)],{encoding:'utf8'}).trim().split(/\s+/);
    return Number(ids.at(-1));
  }
  assert.equal((await rpc(1,'initialize')).result.serverInfo.version,'1.2.2');
  const first=child();
  p.kill('SIGHUP');
  await new Promise(resolve=>setTimeout(resolve,150));
  assert.equal((await rpc(2,'tools/list')).result.tools.length,9);
  assert.notEqual(first,child());
  const request=rpc(3,'tools/call',{name:'openchamber_dispatch',arguments:{directory:home,prompt:'fixture'}});
  await entered;
  const second=child();
  process.kill(second,'SIGKILL');
  assert.match((await request).error.message,/结果未知/);
  const health=await rpc(4,'tools/call',{name:'openchamber_health'});
  assert.equal(JSON.parse(health.result.content[0].text).connected,true);
  assert.notEqual(second,child());
  assert.equal(count,1);
});
