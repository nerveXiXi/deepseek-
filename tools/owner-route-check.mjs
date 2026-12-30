#!/usr/bin/env node
// [owner-route] 不只测单个布尔函数：在独立临时副本里加载真实插件并调用它注册的 /switches 路由。
// 模拟当前 DSH WebServer 已经准入后调用 handler(req,res,peer)；绝不动运行实例的插件和用户开关。
//   node tools/owner-route-check.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.dirname(HERE);
const pkg = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-owner-route-'));
const ORIGIN = 'http://127.0.0.1:27004';
const SID = 'session-c4dda4ba-f438-4356-a342-e74e9e40c378';
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function copyPackage() {
  for (const pattern of [...pkg.files, 'package.json']) {
    const rels = pattern.includes('*') ? fs.readdirSync(path.join(SRC, path.dirname(pattern))).filter((n) => n.endsWith('.json')).map((n) => path.posix.join(path.dirname(pattern), n)) : [pattern];
    for (const rel of rels) {
      const dst = path.join(TMP, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(SRC, rel), dst);
    }
  }
  // switch-state.json 是用户运行数据，不进发布包。1.6.2 [owner-route-hermetic]：
  // 临时夹具每次写一份固定关态，既让纯解压包可直接自检，也不读取用户真实
  // 全局 stance=on 之类的状态（否则前提断言会随用户设置偶发失败）。
  const state = path.join('data', 'switch-state.json');
  fs.mkdirSync(path.dirname(path.join(TMP, state)), { recursive: true });
  fs.writeFileSync(path.join(TMP, state), JSON.stringify({
    version: 2, updatedAt: 1700000000000,
    global: { stance: false, library: false, praise: false }, sessions: {}, locks: {},
  }, null, 2));
}
function clean(dir) {
  try { for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, ent.name); if (ent.isDirectory()) clean(p); else { try { fs.chmodSync(p, 0o644); } catch {} } } } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }); } catch {}
}

async function main() {
  copyPackage();
  const plugin = await import(pathToFileURL(path.join(TMP, 'index.js')).href);
  let route;
  const ctx = {
    effect() {},
    on() {},
    get(key) { if (key === 'connection') return { admit() { throw new Error('宿主已移交Peer后不应再次admit原始请求'); } }; return undefined; },
    webServer: { getOrigin: () => ORIGIN, register(r) { route = r; return () => {}; } },
  };
  plugin.apply(ctx);
  assert.equal(route?.kind, 'prefix');
  assert.equal(route?.path, '/api/anti-distortion');
  const statePath = path.join(TMP, 'data', 'switch-state.json');
  const disk = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const baseline = disk();
  assert.equal(baseline.sessions[SID]?.stance ?? baseline.global.stance, false, 'fixture前提：首个会话立场原本关');

  async function call(method, payload, peer) {
    const req = new EventEmitter();
    Object.assign(req, { method, url: '/api/anti-distortion/switches', headers: { host: '127.0.0.1:27004' }, socket: {} });
    let status = 0, body = '';
    const res = { writeHead(s) { status = s; }, end(s = '') { body += s; } };
    const pending = route.handler(req, res, peer);
    if (payload !== undefined) { req.emit('data', Buffer.from(JSON.stringify(payload), 'utf8')); req.emit('end'); }
    await pending;
    return { status, json: body ? JSON.parse(body) : null };
  }
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const ctrl = new AbortController(); ctrl.abort();
  const revoked = { principal: { kind: 'owner' }, signal: ctrl.signal };
  const member = { principal: { kind: 'member' }, signal: new AbortController().signal };

  test('真实路由：宿主已认证的owner Peer可把原本关闭的会话开启并落盘', async () => {
    const r = await call('POST', { scope: SID, sessionId: SID, switches: { stance: true, library: false, praise: false } }, owner);
    assert.equal(r.status, 200); assert.equal(r.json.ok, true);
    const d = disk(); assert.equal(d.sessions[SID].stance, true);
    assert.ok(d.updatedAt > baseline.updatedAt);
  });
  test('真实路由：已开启的会话可再次关闭并落盘，不会回滚', async () => {
    const r = await call('POST', { scope: SID, sessionId: SID, switches: { stance: false, library: false, praise: false } }, owner);
    assert.equal(r.status, 200); assert.equal(r.json.ok, true);
    const got = await call('GET', undefined, owner); assert.equal(got.status, 200);
    assert.equal(got.json.sessions[SID].stance, false);
    assert.equal(disk().sessions[SID].stance, false);
  });
  test('真实路由：锁定写入落盘，锁后批量workspaceOption跳过它', async () => {
    const r = await call('POST', { scope: 'lock', sessionId: SID, value: true }, owner);
    assert.equal(r.status, 200); assert.equal(r.json.locks[SID], true);
    const before = disk().sessions[SID];
    const bulk = await call('POST', { scope: 'workspaceOption', option: 'praise', sessionIds: [SID], value: true }, owner);
    assert.equal(bulk.status, 200);
    assert.deepEqual(disk().sessions[SID], before, '锁定会话不应被批量写改掉');
    const un = await call('POST', { scope: 'lock', sessionId: SID, value: false }, owner);
    assert.equal(un.status, 200); assert.equal(Boolean(disk().locks[SID]), false);
  });
  test('真实路由：非owner、已撤销、无Peer且旧admit拒绝的请求均403且不改盘', async () => {
    const before = fs.readFileSync(statePath, 'utf8');
    const body = { scope: SID, sessionId: SID, switches: { stance: true, library: false, praise: false } };
    for (const peer of [member, revoked, null]) { const r = await call('POST', body, peer); assert.equal(r.status, 403); assert.match(r.json.error, /只允许插件窗口写入/); }
    const old = await call('POST', body, undefined); assert.equal(old.status, 403);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before);
  });
}

try {
  await main();
  let pass = 0;
  for (const [name, fn] of tests) {
    try { await fn(); pass += 1; console.log('  ✓ ' + name); }
    catch (e) { console.log('  ✗ ' + name + '：' + (e?.stack || e)); process.exitCode = 1; }
  }
  if (!process.exitCode) console.log(`ALL PASS (${pass}/${tests.length}) · 真实apply→注册路由→POST落盘/GET回读→撤销拒绝`);
} catch (e) { console.log('ROUTE CHECK FAILED：' + (e?.stack || e)); process.exitCode = 1; }
finally { await new Promise((r) => setTimeout(r, 120)); clean(TMP); }
