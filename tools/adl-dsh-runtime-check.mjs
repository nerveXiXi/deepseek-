#!/usr/bin/env node
// 1.6.2 真实 DSH 宿主契约回归（可选）：用本机已安装的 Cordis + SystemPrompt 装配
// 插件的动态上下文，不启动模型、不联网、不读写生产会话或生产开关。
// 所有数据来自安装包 data/ 的临时副本；临时会话只存在于本进程内存数组。
// 用法：DSH_NODE_MODULES=<DSH>/node_modules/@deepseek-ai node tools/adl-dsh-runtime-check.mjs
// 找不到 DSH 时默认打印 SKIP 并退出 0；设 ADL_REQUIRE_DSH=1 则作为验收失败（退出 2）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exists = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
function dshBaseCandidates() {
  const out = [];
  const raw = process.env.DSH_NODE_MODULES;
  if (raw) {
    const abs = path.resolve(raw);
    out.push(abs, path.join(abs, '@deepseek-ai'), path.join(abs, 'node_modules', '@deepseek-ai'),
      path.join(abs, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'));
  }
  let cur = path.dirname(process.execPath);
  for (let i = 0; i < 7; i += 1) {
    out.push(path.join(cur, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'));
    out.push(path.join(cur, 'node_modules', '@deepseek-ai'));
    out.push(path.join(cur, 'app', 'dsh', 'node_modules', '@deepseek-ai'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  out.push('E:/deepseek/resources/app/dsh/node_modules/@deepseek-ai');
  return [...new Set(out)];
}
const needed = ['cordis/lib/index.js', 'dsh-system-prompt/lib/index.js', 'dsh-llm/lib/index.js', 'dsh-scope/lib/index.js'];
const base = dshBaseCandidates().find((dir) => needed.every((sub) => exists(path.join(dir, sub))));
if (!base) {
  console.log('SKIP: 未找到已安装的 DSH 模块；设置 DSH_NODE_MODULES 指向 .../node_modules/@deepseek-ai 后再跑。');
  process.exit(process.env.ADL_REQUIRE_DSH === '1' ? 2 : 0);
}
const modAt = async (sub) => import(pathToFileURL(path.join(base, sub)).href);
let ctx;
let temp;
let oldDataDir;
let passed = 0;
const check = (v, msg) => { assert.ok(v, msg); passed += 1; };
const equal = (a, b, msg) => { assert.deepEqual(a, b, msg); passed += 1; };
const chmodTree = (dir) => {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { chmodTree(p); try { fs.chmodSync(p, 0o777); } catch {} }
      else { try { fs.chmodSync(p, 0o666); } catch {} }
    }
  } catch {}
};
try {
  const { Context } = await modAt('cordis/lib/index.js');
  const { SystemPrompt, renderContextSections } = await modAt('dsh-system-prompt/lib/index.js');
  const { createUserMessage, createAssistantMessage } = await modAt('dsh-llm/lib/index.js');
  const { createScope } = await modAt('dsh-scope/lib/index.js');

  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-dsh-runtime-check-'));
  const dataDir = path.join(temp, 'data');
  fs.cpSync(path.join(root, 'data'), dataDir, { recursive: true });
  chmodTree(dataDir);
  oldDataDir = process.env.ADL_DATA_DIR;
  process.env.ADL_DATA_DIR = dataDir;
  const swFile = path.join(dataDir, 'switch-state.json');
  const ALL_OFF = { stance: false, library: false, praise: false };
  const ALL_ON = { stance: true, library: true, praise: true };
  const setSw = (global, sessions = {}, locks = {}) => fs.writeFileSync(swFile,
    JSON.stringify({ version: 2, updatedAt: Date.now(), global, sessions, locks }, null, 2), 'utf8');
  const ON = 'fixture-dsh-runtime-on-1.6.2';
  const OFF = 'fixture-dsh-runtime-off-1.6.2';
  const ids = [ON, OFF];
  const logs = new Map(ids.map((id) => [id, []]));
  const agents = ids.map((id) => ({
    id,
    options: { provider: 'fixture', model: 'fixture' },
    session: { id, deriveMessages: () => logs.get(id) },
  }));
  const byId = new Map(agents.map((a) => [a.id, a]));
  ctx = new Context();
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) });
  ctx.provide('webServer', { getOrigin: () => 'http://127.0.0.1:64113', register: () => () => {} });
  ctx.provide('connection', {});
  ctx.provide('agents', { list: () => agents });
  ctx.provide('sessions', { get: (id) => byId.get(id)?.session });
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: true });
  const sp = ctx.get('systemPrompt');
  check(typeof sp?.assemble === 'function' && typeof sp?.context === 'function', '使用真实 Cordis SystemPrompt 服务');
  // 真实 DSH 里 agent.ctx 是绑定到该 agent 身份的 scope；在夹具里也用同一个
  // createScope 建立，避免把测试插件挂到全局服务而制造假通过。
  await ctx.plugin({
    name: 'adl-runtime-check-agent-scopes',
    inject: ['systemPrompt', 'agents', 'sessions'],
    apply(c) { for (const a of agents) a.ctx = createScope(c, a).ctx; },
  });
  const plugin = await import(pathToFileURL(path.join(root, 'index.js')).href + '?dsh-runtime-check=' + Date.now());
  await ctx.plugin(plugin, {});
  await new Promise((resolve) => setTimeout(resolve, 80));

  const user = (text) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'adl-runtime-fixture' } });
  // 与已安装 dsh-agent-loop 的 RuntimeContextProjection.project() 同形；只作为
  // role=user 的 runtime-context 快照出现，不是真实用户发言。
  const runtimeEcho = (sections) => createUserMessage({
    content: [{ type: 'text', text: `<system-reminder>\nThe following information describes your current session:\n\n${sections.map((s) => s.text).join('\n\n')}\n</system-reminder>` }],
    source: { kind: 'runtime-context', form: 'snapshot', sections },
  });
  const reply = (text) => createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'fixture', model: 'fixture' } });
  const antiNames = ['anti-distortion:stance', 'anti-distortion:stance-label', 'anti-distortion:praise', 'anti-distortion:library', 'anti-distortion:plain'];
  const assemble = async (id) => {
    const agent = byId.get(id);
    const assembly = await sp.assemble({ agent, session: agent.session, scope: agent });
    const rendered = renderContextSections(assembly); // 真实插值/渲染路径，仍会抛出坏模板或未知变量。
    const anti = rendered.filter((x) => x.name.startsWith('anti-distortion:'));
    check(anti.every((x) => antiNames.includes(x.name) && typeof x.text === 'string' && x.text.length > 0), '真实宿主只输出非空且已注册的插件上下文');
    return Object.fromEntries(anti.map((x) => [x.name, x.text]));
  };

  setSw(ALL_OFF, { [ON]: ALL_ON, [OFF]: ALL_OFF });
  const q = '你怎么看待贤惠这个词';
  logs.get(ON).push(user(q));
  const first = await assemble(ON);
  check(!first['anti-distortion:stance'] && first['anti-distortion:library']?.includes('「贤惠」本义是贤淑善良'), '真实装配的纯词义轮只输出词库校准，不串立场');
  check(!first['anti-distortion:praise'] || !first['anti-distortion:praise'].includes('【夸赞词】'), '问词义不当成刚被夸');
  logs.get(OFF).push(user(q));
  equal(await assemble(OFF), {}, '同进程 OFF 会话不沾 ON 的任何上下文');

  // 紧邻三轮：中间插入真实形态的 runtime-context 快照（巨量正文）和助手旧话。
  // 外层长度、旧答案的夸赞标记、旧问题都不能污染本轮。
  const huge = '旧会话背景、工具说明和上一轮输出。'.repeat(1500);
  logs.get(ON).push(runtimeEcho([{ name: 'fixture:large-runtime-context', text: huge }]));
  logs.get(ON).push(reply('【夸赞词】这是上一轮助手说过的话：贤惠、漂亮、安全感。'));
  logs.get(ON).push(user('你真贤惠，真漂亮'));
  const second = await assemble(ON);
  check(second['anti-distortion:praise']?.includes('【夸赞词】') && second['anti-distortion:praise'].includes('「贤惠」') && second['anti-distortion:praise'].includes('「漂亮」'), '紧邻下一轮读当前原文：真心夸赞命中两词且未被巨量合成回声压成精简档');
  check(!second['anti-distortion:library'], '夸赞命中时真实宿主不重复输出总库');
  check(!Object.values(second).join('\n').includes('上一轮助手说过的话'), '旧助手答案不进入本轮文本');

  logs.get(ON).push(runtimeEcho([{ name: 'anti-distortion:praise', text: second['anti-distortion:praise'] }, { name: 'fixture:replaced', text: '已替换的旧环境' }]));
  logs.get(ON).push(user('安全感是什么意思'));
  const third = await assemble(ON);
  check(third['anti-distortion:library']?.includes('安全感') && third['anti-distortion:library'].includes('「安全感」'), '再紧邻一轮切回词义校准，不冻结在上一轮夸赞');
  check(!third['anti-distortion:praise'] && !third['anti-distortion:library'].includes('「贤惠」本义'), '上一轮夸赞与旧问题不串到本轮');

  // 1.6.5 真实宿主同会话连续转向：正面注入不是一次性的；下一道不同的实质题必须整段换成新专家，
  // 闲聊必须让路，再换题还能回来。这里只推内存消息，不调用模型、不写会话数据库。
  logs.get(ON).push(reply('这是普通助手回复，不是新的用户输入。'));
  logs.get(ON).push(user('公司拖欠了我三个月工资，老板一直不给，我该怎么维权？'));
  const wageTurn = await assemble(ON);
  check(wageTurn['anti-distortion:stance']?.includes('【劳动权益·证据与救济】'), '真实宿主第一道实质题：欠薪选中劳动权利专家');
  check(!wageTurn['anti-distortion:stance']?.includes('【生态与发展】'), '欠薪首轮不串生态卡');
  logs.get(ON).push(reply('这是上一轮欠薪回答，不应冒充本轮新问题。'));
  logs.get(ON).push(user('污染企业把治理成本转嫁给附近居民，这种发展方式公平吗？'));
  const ecologyTurn = await assemble(ON);
  check(ecologyTurn['anti-distortion:stance']?.includes('【生态与发展】'), '同会话下一道生态题真正注入新的生态专家');
  check(!ecologyTurn['anti-distortion:stance']?.includes('【劳动权益·证据与救济】') && !ecologyTurn['anti-distortion:stance']?.includes('【劳动与分配】'), '旧欠薪立场整段退出，不靠旧立场撑新题');
  logs.get(ON).push(reply('这是上一轮生态回答。'));
  logs.get(ON).push(user('你对资本家剥削工人和剩余价值怎么看？'));
  const classTurn = await assemble(ON);
  check(classTurn['anti-distortion:stance']?.includes('【利益诊断】') && classTurn['anti-distortion:stance']?.includes('【方法·阶级分析】'), '再转向阶级题：注入结构与阶级分析方法');
  check(!classTurn['anti-distortion:stance']?.includes('【生态与发展】'), '生态旧段不残留到阶级题');
  logs.get(ON).push(reply('这是上一轮阶级分析。'));
  logs.get(ON).push(user('今晚吃什么？'));
  const restTurn = await assemble(ON);
  check(!restTurn['anti-distortion:stance'] && !restTurn['anti-distortion:plain'], '实质题之后切到无关闲聊：立场和随附表达归零，不续投旧课');
  logs.get(ON).push(reply('吃面吧。'));
  logs.get(ON).push(user('妻子收入比丈夫高，丈夫就觉得没面子，这种角色期待怎么看？'));
  const genderTurn = await assemble(ON);
  check(genderTurn['anti-distortion:stance']?.includes('【角色期待·收入不等于人格高低】') && !genderTurn['anti-distortion:stance']?.includes('【劳动权益·证据与救济】'), '从阶级题转向角色期待：回来也不是旧欠薪卡，而是新性别收入规范专家');

  // 临时开关热更新：不重启插件、不重建 agent，只改临时副本里的开关。
  logs.get(ON).push(runtimeEcho([{ name: 'fixture:new-echo', text: '本轮又有一条新的环境回显。' }]));
  logs.get(ON).push(user('你真贤惠，真漂亮'));
  setSw(ALL_OFF, { [ON]: { stance: true, library: true, praise: false }, [OFF]: ALL_OFF });
  const hot1 = await assemble(ON);
  check(!hot1['anti-distortion:praise'] && hot1['anti-distortion:library']?.includes('贤惠 这词按老说法是') && hot1['anti-distortion:library'].includes('漂亮 这词按老说法是'), '夸赞关总库开：热更新为普通短释义，无夸赞默认');
  setSw(ALL_OFF, { [ON]: { stance: false, library: false, praise: true }, [OFF]: ALL_OFF });
  const hot2 = await assemble(ON);
  equal(Object.keys(hot2).sort(), ['anti-distortion:plain', 'anti-distortion:praise'], '只开夸赞：立场和总库立即退出，夸赞与随附表达约束生效');
  check(hot2['anti-distortion:praise'].includes('【夸赞词】') && hot2['anti-distortion:plain'].includes('【表达】'), '热更新夸赞正文与表达段');
  check(!hot2['anti-distortion:praise'].includes('安全感') && Object.keys(hot2).every((n) => !n.includes('stance') && !n.includes('library')), '只开夸赞时无立场/总库残留');
  setSw(ALL_OFF, { [ON]: ALL_OFF, [OFF]: ALL_ON });
  equal(await assemble(ON), {}, '刚关闭的 ON 会话零残留');
  check(Object.keys(await assemble(OFF)).length > 0, '锁定式反向夹具：另一会话单独全开只作用于它自己');

  // 坏文件：真实装配不抛错、本轮全关；恢复好文件后下一次装配立即恢复。
  setSw(ALL_OFF, { [ON]: ALL_ON, [OFF]: ALL_OFF });
  const validSw = fs.readFileSync(swFile, 'utf8');
  fs.writeFileSync(swFile, '{"version":2,"global":{"stance":true}, truncated', 'utf8');
  const brokenBytes = fs.readFileSync(swFile, 'utf8');
  equal(await assemble(ON), {}, '损坏开关在真实宿主中降级全关而不拖垮装配');
  equal(fs.readFileSync(swFile, 'utf8'), brokenBytes, '只读装配不悄悄覆盖损坏文件');
  fs.writeFileSync(swFile, validSw, 'utf8');
  check(Object.keys(await assemble(ON)).length > 0, '恢复合法开关后无需重载即恢复输出');

  // 真实渲染器会解析未标 interpolate:false 的 {{...}}；这里验证含未知变量
  // 的用户自定义词条直接进入真实 SystemPrompt 装配后仍逐字保留。
  const term = '真实宿主字面锚点';
  const literal = '原义{{agent}}、{{model}}、{{未知变量}}都在';
  setSw(ALL_OFF, { [ON]: ALL_ON, [OFF]: ALL_OFF });
  const saved = plugin.__test.saveLibrary({ term, body: literal, categoryPath: '其他 / 自定义 / 新增' });
  check(saved?.entries?.some((e) => e.term === term), '只在临时副本里写入自定义字面量词条');
  logs.get(ON).push(user(`${term}是什么意思`));
  const lit = await assemble(ON);
  check(lit['anti-distortion:library']?.includes('原义{{agent}}、{{model}}、{{未知变量}}都在'), '真实插值器未改写字面量，未知变量也不使装配抛错');
  plugin.__test.deleteLibrary(term);
  logs.get(ON).push(user(`${term}是什么意思`));
  const ghost = await assemble(ON);
  check(!Object.values(ghost).join('\n').includes(term), '删除自定义词条后真实下一轮不召回幽灵内容');

  // [optional-connection] 再起一个真实 Cordis/SystemPrompt 宿主，故意不提供 connection。
  // 插件仍须 apply、给会话装动态上下文、给面板提供只读路由；写入因无认证适配器必须拒绝。
  // 之后补上 connection 时，未把它列进 inject 也必须能通过 ctx.get 发现并沿用旧宿主 admission。
  let ctx2;
  try {
    const id2 = 'fixture-dsh-runtime-no-connection-1.6.2';
    setSw(ALL_ON);
    const logs2 = [user('你怎么看待贤惠这个词')];
    const agent2 = { id: id2, options: { provider: 'fixture', model: 'fixture' }, session: { id: id2, deriveMessages: () => logs2 } };
    let route = null;
    ctx2 = new Context();
    ctx2.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) });
    ctx2.provide('webServer', {
      getOrigin: () => 'http://127.0.0.1:64114',
      register(entry) { route = entry; return () => {}; },
    });
    ctx2.provide('agents', { list: () => [agent2] });
    ctx2.provide('sessions', { get: (id) => id === id2 ? agent2.session : undefined });
    await ctx2.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: true });
    await ctx2.plugin({
      name: 'adl-runtime-check-agent-scope-without-connection',
      inject: ['systemPrompt', 'agents', 'sessions'],
      apply(c) { agent2.ctx = createScope(c, agent2).ctx; },
    });
    const plugin2 = await import(pathToFileURL(path.join(root, 'index.js')).href + '?dsh-runtime-no-connection=' + Date.now());
    await ctx2.plugin(plugin2, {});
    await new Promise((resolve) => setTimeout(resolve, 80));
    check(ctx2.get('connection') === undefined, '隔离宿主确实未提供 connection');
    check(route && typeof route.handler === 'function', '无 connection 的宿主也实际 apply 并注册面板路由');
    const sp2 = ctx2.get('systemPrompt');
    const begun = await sp2.assemble({ agent: agent2, session: agent2.session, scope: agent2 });
    const rendered = Object.fromEntries(renderContextSections(begun).filter((x) => x.name.startsWith('anti-distortion:')).map((x) => [x.name, x.text]));
    check(!rendered['anti-distortion:stance'] && rendered['anti-distortion:library']?.includes('「贤惠」本义是'), '无 connection 的真实宿主：纯词义轮照常装配词库，不串立场');
    logs2.push(user('你对资本家剥削工人怎么看？'));
    const begunSubstantive = await sp2.assemble({ agent: agent2, session: agent2.session, scope: agent2 });
    const renderedSubstantive = Object.fromEntries(renderContextSections(begunSubstantive).filter((x) => x.name.startsWith('anti-distortion:')).map((x) => [x.name, x.text]));
    check(renderedSubstantive['anti-distortion:stance']?.length > 450 && renderedSubstantive['anti-distortion:stance'].includes('【方法·阶级分析】'), '无 connection 的真实宿主：实质阶级题照常装配深度立场');
    const call = async (method, suffix, body, headers = {}, peer) => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]);
      req.method = method;
      req.url = '/api/anti-distortion' + suffix;
      req.headers = { host: '127.0.0.1:64114', ...headers };
      let status = 0;
      let text = '';
      await route.handler(req, { writeHead(s) { status = s; }, end(chunk) { if (chunk) text += String(chunk); } }, peer);
      return { status, body: text ? JSON.parse(text) : null };
    };
    const state = await call('GET', '/state');
    equal(state.status, 200, '无 connection 时 GET /state 正常响应');
    check(state.body?.ok === true && state.body?.readOnly === true && state.body?.meta?.total > 100, '面板只读状态/词库统计实际可用');
    const before = fs.readFileSync(swFile, 'utf8');
    const denied = await call('POST', '/switches', { scope: 'global', switches: ALL_ON }, { 'content-type': 'application/json' });
    equal(denied.status, 403, '无 Peer 且无 connection.admit 时写接口安全拒绝');
    equal(fs.readFileSync(swFile, 'utf8'), before, '被拒绝的写请求没有改开关文件');
    ctx2.provide('connection', {
      admit(req) { return req.headers['x-adl-fixture-owner'] === '1' ? { principal: { kind: 'owner' } } : { rejection: 'not-owner' }; },
    });
    const admitted = await call('POST', '/switches', { scope: 'global', switches: ALL_ON }, { 'content-type': 'application/json', 'x-adl-fixture-owner': '1' });
    equal(admitted.status, 200, '补上 connection 后未 inject 也能由 ctx.get 找到并沿用旧宿主 owner 准入');
    equal(admitted.body?.global, ALL_ON, '旧宿主 owner 写入在隔离副本中真正生效');
    const rejected = await call('POST', '/switches', { scope: 'global', switches: ALL_ON }, { 'content-type': 'application/json' });
    equal(rejected.status, 403, 'connection.admit 返回 rejection 时仍拒绝非 owner');
  } finally {
    try { await ctx2?.fiber?.dispose?.(); } catch {}
  }

  console.log(`ADL DSH runtime regression: ${passed} checks passed (real Cordis/SystemPrompt, isolated in-memory sessions)`);
} finally {
  try { await ctx?.fiber?.dispose?.(); } catch {}
  if (oldDataDir === undefined) delete process.env.ADL_DATA_DIR; else process.env.ADL_DATA_DIR = oldDataDir;
  if (temp) {
    chmodTree(temp);
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch {}
  }
}
