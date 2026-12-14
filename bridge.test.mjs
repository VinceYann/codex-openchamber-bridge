import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { safeJSON } from './privacy.mjs';

test('mask structured secrets and free text', () => {
  const sample = safeJSON({password:'fakeA', detail:'Bearer fakeB password="fake C" token=fakeD oc_client_desktop_fakeE'});
  assert.doesNotMatch(sample, /fake/);
});

test('isolated MCP and dashboard', {timeout:20000}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
  const dir = path.join(home,'.config/codex-openchamber-bridge');
  const alias = path.join(home,'alias');
  fs.symlinkSync(home, alias);
  const children = [];
  const token = 'synthetic-value-458';
  let sessions = [], created = 0, payload;
  let resume, started;
  const entered = new Promise(r=>{started=r});
  const hold = new Promise(r=>{resume=r});
  const mock = http.createServer(async (req,res)=>{
    if (req.url === '/health') return res.end('{}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const { action, input } = JSON.parse(body);
    if (action === 'session.messages') return res.end('{"messages":[]}');
    if (action === 'session.list') return res.end(JSON.stringify({sessions}));
    if (action === 'session.create') {
      created++;
      payload = input;
      started();
      await hold;
      return res.end(JSON.stringify({sessionId:'test-id'}));
    }
    res.writeHead(500);
    res.end(token + ' password=fakeError');
  });
  t.after(async ()=>{
    resume();
    for (const p of children) if (p.exitCode === null && !p.signalCode) {
      const ended = once(p,'exit'); p.kill(); await ended;
    }
    mock.close();
    fs.rmSync(home,{recursive:true,force:true});
  });
  mock.listen(0,'127.0.0.1');
  await once(mock,'listening');
  const port = mock.address().port;
  function launch(file, dashboardPort=port) {
    const p = spawn(process.execPath,[file],{env:{
      HOME:home, OPENCHAMBER_BRIDGE_URL:'http://127.0.0.1:'+port,
      OPENCHAMBER_BRIDGE_TOKEN:token, OPENCHAMBER_BRIDGE_DASHBOARD_PORT:String(dashboardPort)
    }});
    children.push(p);
    return p;
  }
  function bridge() {
    const p = launch('server.mjs');
    const lines = readline.createInterface({input:p.stdout})[Symbol.asyncIterator]();
    return async (directory, name='dispatch')=>{
      p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{
        name:'openchamber_'+name, arguments:{directory,prompt:'password=fakeValue '+token}
      }})+'\n');
      const raw = (await lines.next()).value;
      assert.doesNotMatch(raw,/synthetic-value|fakeError/);
      return JSON.parse(raw).result;
    };
  }
  const a = bridge(), b = bridge();
  const first = a(home);
  await entered;
  assert.match((await b(alias)).content[0].text,/锁/);
  resume();
  assert.ok(!(await first).isError);
  assert.equal(payload.variant,'max');
  assert.equal(payload.agent,'build');
  assert.equal(payload.model,'opencode-go/deepseek-v4.1-flash');
  assert.ok(payload.prompt.includes(token));
  assert.equal((await b(home,'projects')).isError,true);
  assert.match((await b(home)).content[0].text,/刚下发/);
  const idle = {status:{type:'idle'}};
  sessions = Array(40).fill(idle);
  for (const type of ['busy','waiting']) {
    sessions.push({status:{type}});
    assert.match((await b(home)).content[0].text,/busySessions/);
    sessions.pop();
  }
  sessions = Array(100).fill(idle);
  assert.equal((await b(home)).isError,true);
  assert.equal(created,1);
  const events = path.join(dir,'events.jsonl');
  assert.doesNotMatch(fs.readFileSync(events,'utf8'),/fakeValue|synthetic-value/);
  fs.appendFileSync(events, JSON.stringify({type:'goal',ts:Date.now(),goalId:'g',title:'password=fakeHistory '+token,directory:home})+'\n');
  const tmp = http.createServer().listen(0,'127.0.0.1');
  await once(tmp,'listening');
  const dp = tmp.address().port;
  tmp.close();
  const dashboard = launch('dashboard.mjs',dp);
  await once(dashboard.stdout,'data');
  const data = await (await fetch('http://127.0.0.1:'+dp+'/api/state')).text();
  assert.doesNotMatch(data,/fakeHistory|synthetic-value/);
  assert.equal(JSON.parse(data).connected,true);
  assert.ok(JSON.parse(data).goals.some(g=>g.id==='g'));
});

test('dashboard limits, portable startup and tunnel match documentation', () => {
  const read = file => fs.readFileSync(file,'utf8');
  const doc = read('README.md'), html = read('dashboard.html');
  assert.doesNotMatch(doc + html, /\/Users\/[^/\s]+|ssh -L 4780:/);
  assert.match(doc, /ssh -L 4781:127\.0\.0\.1:4780/);
  assert.match(doc, /nohup node dashboard.mjs/);
  assert.match(html, /machine\?\.display.*node dashboard\.mjs/);
  assert.match(html, /SSH 隧道/);
  for (const [file, fragment, limit] of [
    ['bridge-worker.mjs','truncateText(latest.text, ',12000],
    ['dashboard.mjs','events.slice(-',160],
    ['dashboard.html','reverse().slice(0, ',60],
  ]) {
    assert.ok(read(file).includes(fragment+limit));
    assert.ok(doc.includes(' '+limit+' '));
  }
});
