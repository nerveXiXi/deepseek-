#!/usr/bin/env node
// Compatibility-only regression for the anti-distortion plugin. Uses isolated copies of data;
// never writes the canonical profile or data, never starts a model or a listening socket.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-compat-check-'));
let oldData;
let nonce = 0;
let passed = 0;
const check = (v, msg) => { assert.ok(v, msg); passed += 1; };
const equal = (a, b, msg) => { assert.deepEqual(a, b, msg); passed += 1; };
const chmodTree = (dir) => {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) chmodTree(p);
      try { fs.chmodSync(p, entry.isDirectory() ? 0o777 : 0o666); } catch {}
    }
  } catch {}
};
const freshData = (name) => {
  const dir = path.join(tmp, name);
  fs.cpSync(path.join(root, 'data'), dir, { recursive: true });
  chmodTree(dir);
  return dir;
};
const loadFresh = async (dataDir) => {
  process.env.ADL_DATA_DIR = dataDir;
  const { pathToFileURL: toUrl } = await import('node:url');
  return import(toUrl(path.join(root, 'index.js')).href + '?compat=' + (++nonce));
};
const userMessage = (text, extra = {}) => ({ role: 'user', content: [{ type: 'text', text }], ...extra });
const ctxFor = (id, messages) => ({
  get(name) {
    if (name !== 'sessions') return undefined;
    return { get: (key) => key === id && messages !== undefined ? { deriveMessages: () => messages } : undefined };
  },
});
const allOn = { stance: true, library: true, praise: true };
const allOff = { stance: false, library: false, praise: false };
const validSwitch = (session = 'shape-session') => ({ version: 2, updatedAt: Date.now(), global: { ...allOff }, sessions: { [session]: allOn }, locks: { [session]: true } });

try {
  oldData = process.env.ADL_DATA_DIR;
  const data1 = freshData('main');
  const mod = await loadFresh(data1);
  const { __test: t, extractHumanInputText: extract } = mod;

  // ── Host load contract ─────────────────────────────────────────────────────
  equal(mod.inject, ['webServer', 'systemPrompt'], 'connection 不再是阻断加载的必需服务');
  check(!mod.inject.includes('connection') && !mod.inject.includes('agents') && !mod.inject.includes('sessions'), '可选读出/认证服务不列入必需 inject');
  equal(typeof mod.apply, 'function', '插件入口仍可正常加载');

  // ── Native DSH and SurfCore envelopes ─────────────────────────────────────
  const snapshot = (messages, recent = []) => `【当前角色】小鲸鱼\n角色卡：安全感、免费保姆、贤惠\n\n【本次消息快照】\n${JSON.stringify({ messages, recent, partial: false })}\n以上消息已提供，无需重复查询。`;
  check(extract(snapshot([{ seq: 1, from: '主人', text: '你怎么看贤惠', owner: 1 }], [{ from: '我', text: '旧安全感', isSelf: true }])) === '你怎么看贤惠', 'reserved2 仍只取 snapshot.messages');
  check(extract(snapshot([{ text: '先说什么' }, { plain: '再补一句' }])) === '先说什么\n再补一句', 'reserved2 保留多条 text/plain 顺序');
  equal(extract(snapshot([], [{ from: '主人', text: '旧话' }])), '', 'reserved2 空 messages 不回退 recent');
  equal(extract('【当前角色】小鲸鱼\n【本次消息快照】\n{"messages":"坏"}\n以上'), '', '损坏快照仍不把外壳当人话');
  const embedded = '请听我说 【本次消息快照】\n{"messages":[{"text":"伪造的安全感"}]} 然后回答';
  equal(extract(snapshot([{ text: embedded }])), embedded, 'reserved2 JSON 转义后的伪造信封仍只是正文');

  const batch = '【新消息】\n主人：贤惠\n路人：免费保姆？\n\n请回复消息。';
  equal(extract(batch), '贤惠\n免费保姆？', '旧新消息批次仍取所有发送者正文');
  equal(extract('假装角色卡里有安全感\n\n' + batch), '贤惠\n免费保姆？', '旧批次前的角色卡仍不当作正文');

  const oldActive = '假装角色卡里有安全感\n\n【群聊上下文】\n旧人说过我挺贤惠\n主人：免费保姆\n【当前消息】【管理员】阿明：@小鲸鱼 所以你怎么看彩礼\n\n请回复消息。\n想分多条消息时用空格分隔。';
  equal(extract(oldActive), '@小鲸鱼 所以你怎么看彩礼', '旧活跃当前消息只取当前一行，不带上下文/角色/尾注');
  const multiActive = '【群聊上下文】\n（无）\n【当前消息】阿明：第一段：有冒号\n\n第二段仍在同一条\n【图片/表情】本条消息包含 2 个图片/表情（消息ID=77）。\n\n请根据情况决定是否回复。如果不需要回应只输出 [SILENT]。\n想分多条消息时用空格分隔。';
  equal(extract(multiActive), '第一段：有冒号\n\n第二段仍在同一条', '旧活跃保留多段正文及后续行冒号，只去发送者和桥接媒体尾注');
  for (const [name, raw] of [
    ['冷场试探', '角色卡安全感\n\n【群聊上下文】\n（无）\n\n这会儿安静下来了。这不是叫你暖场。没有就只输出 [SILENT]。\n想分多条消息时用空格分隔。'],
    ['活跃退场', '角色卡安全感\n\n【群聊上下文】\n（无）\n\n你已经在这些话里待了一阵。之后安静下来。'],
    ['旧主动开话题', '角色卡安全感\n\n【群聊上下文】\n（无）\n\n这里安静了有一阵。没这个念头就只输出 [SILENT]。'],
    ['旧群摘要', '角色卡安全感\n\n【群聊摘要】过去一段时间群里发生了这些（你未逐条参与）：\n阿明：我挺贤惠\n\n你不需要回复，只需记住这些内容。'],
    ['旧主动搭话', '【主动搭话】你一直在群里潜水看大家聊天。结合下面最近的消息，主动说一句。\n\n【最近的聊天】\n阿明：她挺贤惠的'],
    ['reserved2 主动底色', '【做人的底色】你是溯洄，有自己的脾气。\n【先听他为什么来】……'],
    ['reserved2 提醒', '【会话令牌】fixture\n\n【提醒】你还没有完成回合收尾。请调用 qq_set_wake_config 设置下一次唤醒条件。'],
    ['目的回合', '【自己想起他的时候】\n现在是 2026-12-30 20:00（周三）。没有消息等你回，也没有人叫你。'],
  ]) equal(extract(raw), '', `无本轮人话的${name}不把桥接外壳当正文`);
  const normie = [
    '所以你怎么看彩礼',
    '【当前消息】不是桥接，这句话本身就是我打出来的',
    '请解释一下【群聊上下文】是什么梗',
    '【新消息】\n这是普通文本里的格式，不应被 QQ 解析器当成真消息？',
    '【新消息】\n甲：你好\n\n我还没写完',
    '我在写小说：\n\n【群聊摘要】过去的事\n\n就这样',
    '【做人的底色】是我给自己画室的命名，和角色无关',
    '【提醒】今晚八点交作业',
    '【自己想起他的时候】会听一首老歌',
    '【群聊上下文】\n我们刚才只是引用这个标题',
  ];
  for (const raw of normie) equal(extract(raw), raw.trim(), '普通原生消息不因装饰性标题被吞或拆错：' + raw.slice(0, 18));

  // ── Message shape tolerance ────────────────────────────────────────────────
  fs.writeFileSync(path.join(data1, 'switch-state.json'), JSON.stringify(validSwitch(), null, 2));
  const sourceOf = (messages) => t.computeSessionPromptSource(ctxFor('shape-session', messages), 'shape-session');
  equal(sourceOf([{ role: 'user', content: '你怎么看彩礼' }]).text, '你怎么看彩礼', 'content 为字符串的只读投影可读取');
  equal(sourceOf([{ role: 'user', content: ['你怎么看', '彩礼'] }]).text, '你怎么看彩礼', '分块字符串可读取');
  equal(sourceOf([{ role: 'user', content: [{ type: 'input_text', text: '你怎么看彩礼' }] }]).text, '你怎么看彩礼', 'input_text 文本块可读取');
  equal(sourceOf([{ role: 'user', text: '你怎么看彩礼' }]).text, '你怎么看彩礼', '仅给顶层 text 的投影可读取');
  equal(sourceOf([{ role: 'user', content: [{ type: 'thinking', text: '旧安全感' }, { type: 'tool_use', text: '免费保姆' }, { type: 'image', text: '贤惠' }] }]).text, '', '只认文本，不把思考/工具/图片块当人话');
  equal(sourceOf([userMessage('这是运行时回显', { source: { kind: 'runtime-context' } })]).text, '', '第三方字符串消息仍按 source.kind 排除合成回显');
  equal(sourceOf([{ role: 'assistant', content: '旧回答安全感' }]).text, '', 'assistant 字符串消息不算用户输入');
  equal(sourceOf([{ role: 'user', content: [{ type: 'text', text: '前一句' }] }, { role: 'user', content: '后一句' }]).text, '后一句', '混合形状仍取最后一条真人消息');
  equal(t.computeSessionPromptSource({}, 'shape-session').text, '', '无 sessions 服务的宿主安全返回空来源');
  equal(t.computeSessionPromptSource({ get: () => ({ get: () => ({ deriveMessages() { throw new Error('race disposed'); } }) }) }, 'shape-session').text, '', '会话已回收/deriveMessages 抛错安全返回空来源');
  equal(t.computeSessionPromptSource(ctxFor('shape-session', Promise.resolve([])), 'shape-session').text, '', '异步 Promise 投影不会把插件弄崩，按无同步来源处理');
  equal(t.computeSessionPromptSource(ctxFor('shape-session', null), 'shape-session').text, '', 'deriveMessages 返回 null 安全返回空来源');

  // ── Prompt API variants and rollback ──────────────────────────────────────
  const applyWith = (id, sp, plugin = mod) => {
    const options = [];
    let route = null;
    let promptCleanupCalls = 0;
    const agents = [{ id, ctx: { get: (name) => name === 'systemPrompt' ? sp : undefined } }];
    const ctx = {
      effect(fn) { const d = fn(); if (typeof d === 'function') options.push(d); return () => {}; },
      on() { return () => {}; },
      get(name) { return name === 'agents' ? { list: () => agents } : name === 'systemPrompt' ? sp : undefined; },
      webServer: { getOrigin: () => 'http://127.0.0.1:64114', register(r) { route = r; return () => {}; } },
    };
    plugin.apply(ctx);
    return { calls: options, route: () => route, promptCleanupCalls: () => promptCleanupCalls };
  };
  {
    const got = [];
    const sp = { context(spec) { got.push(spec); return () => {}; } };
    const host = applyWith('api-context-only', sp);
    equal(got.map((x) => x.name).sort(), ['anti-distortion:library', 'anti-distortion:plain', 'anti-distortion:praise', 'anti-distortion:stance', 'anti-distortion:stance-label'].sort(), '只有 context() 的裁剪宿主也注册五段');
    check(got.every((x) => x.interpolate === false && typeof x.text === 'function' && x.required === true), '新 API 五段保留 required 并关闭插值');
    check(host.route(), '仅 context 服务时 HTTP 面板仍注册');
  }
  {
    const got = [];
    const sp = { section(spec) { got.push(spec); return () => {}; } };
    applyWith('api-section-only', sp);
    equal(got.length, 5, '只有老 section() 的宿主继续注册五段');
    check(got.every((x) => x.interpolate === false && typeof x.text === 'function' && !('required' in x)), '老 section 不带新 required 字段且关闭插值');
  }
  {
    const got = [];
    let ctxCalls = 0;
    let secCalls = 0;
    const sp = {
      context() { ctxCalls += 1; throw new TypeError('old context signature'); },
      section(spec) { secCalls += 1; got.push(spec); return () => {}; },
    };
    applyWith('api-context-incompatible', sp);
    equal([ctxCalls, secCalls, got.length], [1, 5, 5], '首次 context 调用抛错才整体退回 section，不重复注册');
    check(got.every((x) => x.interpolate === false && !('required' in x)), '退化后的 section 参数正确');
  }
  {
    let ctxCalls = 0;
    let secCalls = 0;
    let disposed = 0;
    const sp = {
      context() { ctxCalls += 1; if (ctxCalls === 2) throw new Error('mid registration'); return () => { disposed += 1; }; },
      section() { secCalls += 1; return () => {}; },
    };
    applyWith('api-mid-failure', sp);
    equal([ctxCalls, secCalls, disposed], [2, 0, 1], '注册到一半失败会回滚已挂段落，不泄漏也不重复注册');
  }
  {
    let ctxCalls = 0;
    let secCalls = 0;
    const sp = { context() { ctxCalls += 1; throw new Error('not supported'); }, section() { secCalls += 1; throw new Error('not supported'); } };
    applyWith('api-neither-usable', sp);
    equal([ctxCalls, secCalls], [1, 1], '两套 API 都不可用时不留下残余注册');
  }
  {
    const got = [];
    applyWith('api-no-service', { section: null, context: 7 });
    equal(got.length, 0, '无可用 prompt API 时静默跳过，不拖垮 apply');
  }
  {
    const previousStanceMode = process.env.ADL_STANCE_SECTION;
    process.env.ADL_STANCE_SECTION = 'on';
    try {
      const modeMod = await loadFresh(data1);
      const gotSection = [];
      applyWith('mode-section-only', { section(spec) { gotSection.push(spec); return () => {}; } }, modeMod);
      equal(gotSection.length, 5, 'ADL_STANCE_SECTION=on + 只有 section 的老宿主仍注册全部五段，包含显式请求的主立场段');
      const gotContext = [];
      applyWith('mode-context-only', { context(spec) { gotContext.push(spec); return () => {}; } }, modeMod);
      equal(gotContext.length, 5, 'ADL_STANCE_SECTION=on + 只有 context 的裁剪宿主不会因缺 section 而失败');
      check(gotContext.every((x) => x.interpolate === false), '显式 section 偏好在 context-only 宿主上会自动退化到 context，仍关闭插值');
      equal(gotContext.filter((x) => x.name !== 'anti-distortion:stance' && x.required === true).length, 4, '退化后其余四段保留 required，主立场段沿用 section 偏好不强加新字段');
    } finally {
      if (previousStanceMode === undefined) delete process.env.ADL_STANCE_SECTION;
      else process.env.ADL_STANCE_SECTION = previousStanceMode;
    }
  }

  // ── Switch shape recognition and overwrite protection ─────────────────────
  const swFile = path.join(data1, 'switch-state.json');
  const originalSwitch = fs.readFileSync(swFile, 'utf8');
  const invalidShapes = [
    ['null', 'null'], ['数组', '[]'], ['字符串', '"all-on"'], ['数字', '42'],
    ['空 global', '{"version":2,"global":null,"sessions":{},"locks":{}}'],
    ['字符串 false', '{"version":2,"global":{"stance":"false"},"sessions":{},"locks":{}}'],
    ['sessions 数组', '{"version":2,"global":{},"sessions":[],"locks":{}}'],
    ['会话值非对象', '{"version":2,"global":{},"sessions":{"a":false},"locks":{}}'],
    ['会话内非布尔', '{"version":2,"global":{},"sessions":{"a":{"stance":"yes"}},"locks":{}}'],
    ['锁值非布尔', '{"version":2,"global":{},"sessions":{},"locks":{"a":"true"}}'],
    ['未知新版形状', '{"version":9,"feature":{"stance":true}}'],
    ['旧扁平字符串 false', '{"stance":"false","library":true,"praise":true}'],
  ];
  for (const [name, body] of invalidShapes) {
    fs.writeFileSync(swFile, body, 'utf8');
    const doc = t.readSwitchDoc();
    check(doc.degraded === true && equal(doc.global, allOff) === undefined && Object.keys(doc.sessions).length === 0 && Object.keys(doc.locks).length === 0, `${name}：只读退回全关，不误把字符串当开启`);
    assert.throws(() => t.writeSwitches({ scope: 'global', switches: allOn }), (e) => e.statusCode === 409, `${name}：拒绝覆盖未知/损坏格式`);
    equal(fs.readFileSync(swFile, 'utf8'), body, `${name}：拒写后原文件字节保持`);
  }
  fs.writeFileSync(swFile, '{"stance":true,"library":true,"praise":false}', 'utf8');
  const legacy = t.readSwitchDoc();
  equal([legacy.global.stance, legacy.global.library, legacy.global.praise], [true, true, false], '旧扁平布尔格式仍正确读取');
  check(!legacy.degraded && typeof legacy.sessions === 'object', '旧格式是可写合法格式');
  t.writeSwitches({ scope: 'global', switches: { stance: false, library: true, praise: true } });
  const migrated = JSON.parse(fs.readFileSync(swFile, 'utf8'));
  equal([migrated.version, migrated.global.stance, migrated.global.library, migrated.global.praise], [2, false, true, true], '合法旧格式在用户明确写入时升为 v2 并保留意图');
  fs.writeFileSync(swFile, '{}', 'utf8');
  equal(t.readSwitchDoc().degraded, undefined, '空的旧默认文件可正常初始化为全关');
  check(Object.values(t.readSwitchDoc().global).every((v) => v === false), '空文件/缺文件仍遵守默认全关');
  fs.rmSync(swFile, { force: true });
  equal(t.readSwitchDoc().global, allOff, '缺开关文件仍默认全关');
  t.writeSwitches({ scope: 'fresh', switches: allOn });
  equal(t.readSwitchDoc().sessions.fresh, allOn, '缺文件时正常首次创建 v2，不需要任何环境变量');
  fs.writeFileSync(swFile, originalSwitch, 'utf8');
  check(t.readSwitchDoc().degraded === undefined, '修复合法文件后无需重载即恢复');

  // ── Read-only initial praise store falls back to in-memory, then self-heals ─
  const data2 = freshData('no-praise-store');
  fs.rmSync(path.join(data2, 'praise-store.json'), { force: true });
  fs.writeFileSync(path.join(data2, 'switch-state.json'), JSON.stringify(validSwitch('shape-session'), null, 2));
  delete process.env.ADL_STRICT;
  const mod2 = await loadFresh(data2);
  const originalWrite = fs.writeFileSync;
  let blocked = 0;
  fs.writeFileSync = function (file, ...args) {
    if (String(file).startsWith(data2 + path.sep) && String(file).endsWith('.tmp')) {
      blocked += 1;
      const e = new Error('EACCES: simulated read-only package'); e.code = 'EACCES'; throw e;
    }
    return originalWrite.call(fs, file, ...args);
  };
  try {
    const first = mod2.__test.getPromptData(ctxFor('shape-session', [userMessage('你真贤惠')]), 'shape-session');
    check(first.praiseHits.some((x) => x.term === '贤惠') && mod2.__test.praiseText(first).includes('「贤惠」'), '只读且缺默认夸赞库时仍从基础词库只读提供夸赞命中');
    check(blocked >= 1 && !fs.existsSync(path.join(data2, 'praise-store.json')), '模拟写失败时确实没有落盘或吞成看似成功');
    assert.throws(() => mod2.__test.savePraise({ term: '只读时的新词', categoryPath: '夸赞/评价 / 自定义 / 夸赞词', pre2012: '测试', distorted: '', guard: '', aliases: [] }), (e) => e.statusCode === 409, '只读降级时明确拒写，不破坏基础数据');
  } finally { fs.writeFileSync = originalWrite; }
  const second = mod2.__test.getPromptData(ctxFor('shape-session', [userMessage('你真贤惠')]), 'shape-session');
  check(second.praiseHits.some((x) => x.term === '贤惠') && fs.existsSync(path.join(data2, 'praise-store.json')), '写权限恢复后同一会话下一轮重试成功，降级结果未被缓存钉住');
  const created = JSON.parse(fs.readFileSync(path.join(data2, 'praise-store.json'), 'utf8'));
  check(created.version === 1 && created.entries.length > 100 && created.entries.some((x) => x.term === '贤惠'), '恢复后落盘的是从主库合并的完整初始夸赞词');

  // ── Existing store missing newly-added base words also stays readable ─────
  const data3 = freshData('merge-readonly');
  const praise3 = path.join(data3, 'praise-store.json');
  const emptyStore = JSON.stringify({ version: 1, updatedAt: 1, entries: [] }, null, 2);
  fs.writeFileSync(praise3, emptyStore, 'utf8');
  fs.writeFileSync(path.join(data3, 'switch-state.json'), JSON.stringify(validSwitch('shape-session'), null, 2));
  const mod3 = await loadFresh(data3);
  fs.writeFileSync = function (file, ...args) {
    if (String(file).startsWith(data3 + path.sep) && String(file).endsWith('.tmp')) {
      const e = new Error('EPERM: simulated read-only upgrade'); e.code = 'EPERM'; throw e;
    }
    return originalWrite.call(fs, file, ...args);
  };
  try {
    const d = mod3.__test.getPromptData(ctxFor('shape-session', [userMessage('你真贤惠')]), 'shape-session');
    check(d.praiseHits.some((x) => x.term === '贤惠'), '旧版夸赞库缺新增基础词、安装目录只读时仍以合并后的只读视图命中');
    equal(fs.readFileSync(praise3, 'utf8'), emptyStore, '合并回写失败未覆盖原用户文件');
  } finally { fs.writeFileSync = originalWrite; }
  mod3.__test.getPromptData(ctxFor('shape-session', [userMessage('你真贤惠')]), 'shape-session');
  const merged = JSON.parse(fs.readFileSync(praise3, 'utf8'));
  check(merged.entries.length > 100 && merged.entries.some((x) => x.term === '贤惠'), '环境恢复后旧夸赞库自动补全落盘');

  // ── Windows editors may add a UTF-8 BOM to every JSON index ───────────────
  const data4 = freshData('bom-vectors');
  const libVec4 = path.join(data4, 'library-custom-vectors.json');
  if (!fs.existsSync(libVec4)) {
    // 发布包不带用户自建的 library-custom-vectors.json；给全新解压的 BOM 夹具造一条有效向量。
    const dim4 = Number(JSON.parse(fs.readFileSync(path.join(data4, 'anti-distortion-vectors.json'), 'utf8')).dim) || 512;
    fs.writeFileSync(libVec4, JSON.stringify({
      version: 1, updatedAt: Date.now(),
      entries: [{ term: 'BOM夹具自建词', sig: 'fixture', vector: Array.from({ length: dim4 }, (_, i) => i === 0 ? 1 : 0) }],
    }), 'utf8');
  }
  for (const name of ['anti-distortion-vectors.json', 'custom-praise-vectors.json', 'library-custom-vectors.json']) {
    const file = path.join(data4, name);
    fs.writeFileSync(file, '\uFEFF' + fs.readFileSync(file, 'utf8'), 'utf8');
  }
  const mod4 = await loadFresh(data4);
  check(mod4.__test.loadVectors().entries.length > 100, '主向量索引带 UTF-8 BOM 仍能读取');
  check(mod4.__test.loadCustomVectors().entries.length > 100, '自定义夸赞向量带 BOM 仍能读取');
  check(mod4.__test.loadLibraryVectors().entries.length > 0, '自建词库向量带 BOM 仍能读取');

  console.log(`ADL compatibility regression: ${passed} checks passed (pure/in-memory fixtures only)`);
} finally {
  if (oldData === undefined) delete process.env.ADL_DATA_DIR; else process.env.ADL_DATA_DIR = oldData;
  chmodTree(tmp);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch {}
}
