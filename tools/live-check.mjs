#!/usr/bin/env node
// 活接口自检：不开 DSH，直接把插件的 HTTP handler 挂到本机临时端口上跑一遍。
// 1.6.2 [live-check-isolated]：每次自建临时 data 副本，写开关/自建词条/删除等
// 破坏性检查只落在副本；不再要求调用者手工设 ADL_DATA_DIR，直接运行也不碰安装目录。
// 依赖：本地向量服务可用时顺带验证 /semantic；不可用则只验证降级返回。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IDX = path.join(HERE, '..', 'index.js');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-live-check-'));
const dataDir = path.join(temp, 'data');
fs.cpSync(path.join(HERE, '..', 'data'), dataDir, { recursive: true });
process.env.ADL_DATA_DIR = dataDir;
function chmodTree(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  for (const entry of entries) if (entry.isDirectory()) chmodTree(path.join(dir, entry.name));
  try { fs.chmodSync(dir, 0o777); } catch {}
}
process.once('exit', () => {
  try {
    chmodTree(temp);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {}
});

let handler = null;
const srv = http.createServer((req, res) => {
  if (!handler) { res.writeHead(503); res.end('no handler'); return; }
  handler(req, res);
});
await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
const port = srv.address().port;

const ctx = {
  webServer: {
    register(desc) { handler = desc.handler; return () => {}; },
    getOrigin() { return 'http://127.0.0.1:' + port; },
  },
  effect() { return () => {}; },
  on() {},
  get(name) {
    if (name === 'connection') return { admit() { return { principal: { kind: 'owner' } }; } };
    return undefined;
  },
};

const m = await import(pathToFileURL(IDX).href);
m.apply(ctx);

const base = 'http://127.0.0.1:' + port + '/api/anti-distortion';
async function call(method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: Boolean(cond), extra });
  console.log((cond ? '  ✓ ' : '  ✗ ') + name + (cond ? '' : '：' + JSON.stringify(extra ?? null)));
}

const health = await call('GET', '/health');
check('GET /health 200', health.status === 200 && health.data?.ok === true, health);

const state = await call('GET', '/state');
check('GET /state 词条数', state.status === 200 && state.data?.meta?.total > 0, state.data?.meta);

const list = await call('GET', '/list?q=' + encodeURIComponent('彩礼') + '&limit=5');
check('GET /list 命中彩礼', list.status === 200 && (list.data?.items || []).length > 0, list.data?.total);

const praise = await call('GET', '/praise?q=' + encodeURIComponent('贤'));
check('GET /praise 200', praise.status === 200, praise.status);

const switches = await call('GET', '/switches');
check('GET /switches 200', switches.status === 200 && switches.data?.global, switches.status);

const env = await call('GET', '/env');
check('GET /env ready', env.status === 200 && typeof env.data?.ready === 'number', env.data?.ready);

// 分类三段含斜杠：保存后必须原样回来
const save = await call('POST', '/library/save', {
  term: '门第测试', body: '旧义测试', categoryPath: '家庭/亲属 / 家庭礼教 / 历史与礼教',
});
check('POST /library/save 200', save.status === 200, save);

const list2 = await call('GET', '/list?q=' + encodeURIComponent('门第测试') + '&limit=5');
const row = (list2.data?.items || []).find((x) => x.term === '门第测试');
check('分类含斜杠原样保留', row && row.categoryPath.join('|') === '家庭/亲属|家庭礼教|历史与礼教', row?.categoryPath);
check('列表带 libraryCustom 标记', row && row.libraryCustom === true, row);

// 删除不存在 → 404；删除存在 → 200
const delMiss = await call('POST', '/library/delete', { term: '根本不存在的词' });
check('删除不存在返回 404', delMiss.status === 404, delMiss.status);

// 空词保存 → 400
const bad = await call('POST', '/praise/save', { term: '', body: '' });
check('空词保存返回 400', bad.status === 400, bad.status);

// 锁定 + 覆盖：锁住的会话不该被批量开关改掉
await call('POST', '/switches', { scope: 'lock', sessionId: 'sess-A', value: true });
const before = await call('GET', '/switches');
await call('POST', '/switches', { scope: 'option', option: 'stance', value: true });
const after = await call('GET', '/switches');
check('锁定会话在批量开关后仍是原值', JSON.stringify(before.data.sessions['sess-A']) === JSON.stringify(after.data.sessions['sess-A']), { before: before.data.sessions['sess-A'], after: after.data.sessions['sess-A'] });
check('锁记录仍在', after.data.locks?.['sess-A'] === true, after.data.locks);

// 语义：服务在 → 200 有结果；服务不在 → 200 + degraded:keyword
const sem = await call('GET', '/semantic?q=' + encodeURIComponent('彩礼'));
check('GET /semantic 200', sem.status === 200 && (sem.data?.degraded === 'keyword' || Array.isArray(sem.data?.items)), sem.data);

const badJson = await fetch(base + '/switches', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
check('坏 JSON 返回 400', badJson.status === 400, badJson.status);

srv.close();
const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.log(`FAIL ${failed.length} / PASS ${results.length - failed.length}`);
  process.exitCode = 1;
} else {
  console.log(`ALL PASS (${results.length})`);
}
