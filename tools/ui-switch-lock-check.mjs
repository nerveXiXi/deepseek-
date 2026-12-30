#!/usr/bin/env node
// 启用页回归：宿主写入权限必须用WebServer已认证的owner Peer；锁定键不能被标题裁掉。
//   node tools/ui-switch-lock-check.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { __test } from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const client = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');
const { pluginWindowWrite: gate } = __test;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('当前DSH：WebServer移交的owner Peer可写，且不再重复admit(raw req)', () => {
  let admits = 0;
  const ctx = { get: (key) => key === 'connection' ? { admit() { admits += 1; return { rejection: 403 }; } } : undefined };
  assert.equal(gate(ctx, { headers: {} }, { principal: { kind: 'owner' } }), true);
  assert.equal(admits, 0);
});

test('拒写：非owner、匿名、缺Peer、已撤销或异常对象都不放行', () => {
  const ctx = { get: () => ({ admit: () => { throw new Error('不应调用admit'); } }) };
  const ctrl = new AbortController(); ctrl.abort();
  for (const peer of [null, {}, { principal: { kind: 'member' } }, { principal: { kind: 'owner' }, signal: ctrl.signal }]) {
    assert.equal(gate(ctx, {}, peer), false);
  }
});

test('旧宿主兼容：没有第三参时才走admit，结果仍只接受未过期的owner', () => {
  const ctrl = new AbortController(); ctrl.abort();
  const cases = [
    [{ principal: { kind: 'owner' } }, true],
    [{ principal: { kind: 'owner' }, signal: new AbortController().signal }, true],
    [{ principal: { kind: 'owner' }, signal: ctrl.signal }, false],
    [{ principal: { kind: 'member' } }, false],
    [{ rejection: 403 }, false], [undefined, false],
  ];
  for (const [admission, want] of cases) {
    let admits = 0;
    const ctx = { get: () => ({ admit(req) { admits += 1; assert.deepEqual(req, { legacy: true }); return admission; } }) };
    assert.equal(gate(ctx, { legacy: true }, undefined), want);
    assert.equal(admits, 1);
  }
  assert.equal(gate({ get: () => undefined }, {}, undefined), false);
});

test('启用反馈：顶部固定、预留高度不跳，成功/失败/保存中分态且读屏可读', () => {
  assert.match(client, /\.adl-scope-feedback\{[^}]*min-height:36px;[^}]*padding:8px 10px;border:1px solid transparent/);
  assert.match(client, /\.adl-scope-feedback:not\(:empty\)\{position:sticky;top:6px;z-index:8;color:var\(--dsw-alias-label-primary\)/);
  assert.match(client, /\.adl-scope-feedback\.ok:not\(:empty\)\{border-color:var\(--dsw-alias-state-success-primary\)/);
  assert.match(client, /\.adl-scope-feedback\.busy:not\(:empty\)\{border-color:var\(--dsw-alias-brand-primary\)/);
  assert.match(client, /\.adl-scope-feedback\.err:not\(:empty\)\{border-color:var\(--dsw-alias-state-error-primary\)/);
  assert.match(client, /const switchClass = switchMsg\.includes\('失败'\) \? ' err' : switchMsg\.startsWith\('正在保存'\) \? ' busy' : switchMsg \? ' ok' : '';/);
  assert.match(client, /className: 'adl-scope-feedback' \+ switchClass, role: 'status', 'aria-live': 'polite'/);
  assert.ok(client.indexOf("className: 'adl-scope-feedback'") < client.indexOf("className: 'adl-scope-panel'"));
  assert.ok(!client.includes("className: 'adl-switch-msg'"));
  assert.ok(client.includes("setSwitchMsg(notice || '正在保存…');"));
});

test('长标题：省略只作用于标题文字，锁定键是独立不收缩的兄弟节点', () => {
  assert.match(client, /\.adl-session-main\{min-width:0\}/);
  assert.match(client, /\.adl-session-title\{font-weight:600;min-width:0;display:flex;align-items:center;gap:6px\}/);
  assert.ok(!/\.adl-session-title\{[^}]*overflow:hidden/.test(client));
  assert.match(client, /\.adl-session-name\{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);
  assert.match(client, /\.adl-lock\{flex:0 0 28px;width:28px;height:28px;/);
  assert.match(client, /h\('span', \{ className: 'adl-session-name', title: s\.title \|\| s\.id \}, s\.title \|\| s\.id\)/);
  const titleStart = client.indexOf("className: 'adl-session-title' },", client.indexOf("open ? w.sessions.map"));
  const lockStart = client.indexOf("className: 'adl-lock' +", titleStart);
  assert.ok(titleStart > 0 && lockStart > titleStart);
  assert.equal((client.slice(titleStart, lockStart).match(/className: 'adl-session-title'/g) || []).length, 1);
});

test('开关列与标题共用可用宽度：三列收窄为72px，首列允许收缩，三个表头一致', () => {
  const grids = [...client.matchAll(/\.adl-(?:scope-head|session-row|workspace-head)\{[^}]*grid-template-columns:([^;}]+)/g)].map((m) => m[1]);
  // 表头与会话行共用一条规则，工作区头单独一条；三条布局必须完全同列宽。
  assert.equal(grids.length, 2);
  assert.match(client, /\.adl-scope-head,\.adl-session-row\{[^}]*grid-template-columns:minmax\(0,1fr\) repeat\(3,72px\)/);
  assert.ok(grids.every((g) => g === 'minmax(0,1fr) repeat(3,72px)'));
  assert.ok(!grids.some((g) => /minmax\(220px/.test(g)));
  assert.match(client, /\.adl-workspace-head>span:first-child\{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);
});

test('锁键明暗可见且读屏能定位：语义token描边、实心金锁、动作名带会话标题', () => {
  assert.match(client, /\.adl-lock\{[^}]*border:1px solid var\(--dsw-alias-label-secondary\);[^}]*background:var\(--dsw-alias-bg-layer-2\);color:var\(--dsw-alias-label-secondary\);/);
  assert.match(client, /\.adl-lock:hover\{border-color:var\(--dsw-alias-label-primary\);color:var\(--dsw-alias-label-primary\)\}/);
  assert.match(client, /\.adl-lock\.locked\{color:#1a1305;border-color:var\(--dsw-alias-label-primary\);background:var\(--dsw-alias-state-warn-primary\)\}/);
  assert.ok(!/\.adl-lock\{[^}]*opacity:\.6/.test(client));
  assert.match(client, /h\('svg', \{ viewBox: '0 0 20 20', width: 16, height: 16, 'aria-hidden': 'true' \}/);
  assert.match(client, /'aria-label': '锁定会话：' \+ \(s\.title \|\| s\.id\)/);
  assert.match(client, /'aria-pressed': locks\[s\.id\] \? 'true' : 'false'/);
  assert.ok(client.includes("点击解锁") && client.includes("点击锁定，防止被批量开关覆盖"));
});

test('保存串行：快速连点锁定/单会话或锁定后立刻批量都不能越过在途请求', () => {
  assert.match(client, /const scopeWriteRef = useRef\(false\);/);
  assert.match(client, /if \(scopeWriteRef\.current\) return false;[\s\S]*?scopeWriteRef\.current = true;[\s\S]*?setSwitchBusy\(true\);/);
  assert.equal((client.match(/if \(!beginScopeWrite\(\)\) return;/g) || []).length, 3); // 单会话、总开关、工作区
  assert.match(client, /toggleLock\(id\) \{\s*if \(!beginScopeWrite\('正在保存锁定状态…'\)\) return;/);
  assert.equal((client.match(/if \(scopeWriteRef\.current\) return;/g) || []).length, 2); // toggleSession、setAll：在乐观更新之前拦
  assert.equal((client.match(/finally \{ endScopeWrite\(\); \}/g) || []).length, 4); // 四个写路径成功/失败都释放
  assert.match(client, /setSwitchMsg\('锁定切换失败：' \+ e\.message\);\s*await loadSwitchDoc\(true\);\s*\} finally \{ endScopeWrite\(\); \}/);
});

let pass = 0;
for (const [name, fn] of tests) {
  try { await fn(); pass += 1; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + '：' + (e?.message || e)); process.exitCode = 1; }
}
if (!process.exitCode) console.log(`ALL PASS (${pass}/${tests.length})`);
