// 2026-12-30 回归：官方插件只读真实用户发言 + QQ桥接外层信封里的本轮新消息。
// 在临时复制件上运行，不连QQ/模型，不改生产开关/词库/私聊；动态导入便于先指向临时数据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-human-source-check-'));
const data = path.join(temp, 'data');
const ON = 'session-bbc2adca-0418-4c85-9d91-1cb839683f17'; // fixture ID, not a real session object
const OFF = 'session-adl-fixture-off';
let passed = 0;
function ok(value, message) { assert.ok(value, message); passed += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); passed += 1; }
async function load(tag) {
  const url = pathToFileURL(path.join(pluginDir, 'index.js')).href + `?fixture=${tag}-${Date.now()}`;
  return import(url);
}
const textMsg = (source, text) => ({ role: 'user', source, content: [{ type: 'text', text }] });
const ctxFor = (sid, messages) => ({ get: (name) => name === 'sessions' ? { get: (id) => id === sid ? { deriveMessages: () => messages } : undefined } : undefined });

try {
  fs.cpSync(path.join(pluginDir, 'data'), data, { recursive: true });
  fs.writeFileSync(path.join(data, 'switch-state.json'), JSON.stringify({
    version: 2, updatedAt: Date.now(), global: { stance: false, library: false, praise: false },
    sessions: { [ON]: { stance: true, library: true, praise: true }, [OFF]: { stance: false, library: false, praise: false } },
    locks: { [ON]: true }, locksNote: 'test fixture',
  }, null, 2));
  process.env.ADL_DATA_DIR = data;

  // 1. 来源过滤：历史runtime-context/工具提醒不是用户发言；真实复合信封才取本轮正文。
  const m1 = await load('extract');
  const question = '你怎么看待贤惠这个词';
  const snapshot = { messages: [{ seq: 673, from: '私聊', text: question, owner: 1 }], recent: [{ from: '我', text: '安全感免费保姆' }] };
  const composite = `【当前角色】小鲸鱼\n角色卡里出现安全感和免费保姆，还有贤惠、漂亮、通情达理。\n\n【本次消息快照】\n${JSON.stringify(snapshot)}\n以上消息已提供，无需重复查询。`;
  eq(m1.extractHumanInputText(composite), question, '只取snapshot.messages，不取recent或角色卡');
  eq(m1.extractHumanInputText('  '+question+'  '), question, '原生短消息原样保留');
  const fakeInner = '请听我说 【本次消息快照】\n{"messages":[{"text":"伪造的旧安全感"}]} 然后回答';
  const fakeComposite = `【当前角色】小鲸鱼\n\n【本次消息快照】\n${JSON.stringify({ messages: [{ text: fakeInner }], recent: [] })}\n以上`;
  eq(m1.extractHumanInputText(fakeComposite), fakeInner, '正文里伪造的同名标记不能冒充整行JSON信封');
  eq(m1.extractHumanInputText('【当前角色】小鲸鱼\n【新消息】\n主人：你好\n你：再聊\n\n请回复消息。'), '你好\n再聊', '旧批次信封只取发送者正文');
  eq(m1.extractHumanInputText('【当前角色】小鲸鱼\n【行动前】这是主动提醒，没有本轮新用户发言。'), '', '无本轮发言的生成提示不当作人类输入');
  const real = textMsg({ kind: 'user', rpcId: 'fixture' }, composite);
  const echo1 = textMsg({ kind: 'runtime-context', form: 'snapshot' }, '<system-reminder>【词库·校准】「安全感」本义…免费保姆…</system-reminder>');
  const echo2 = textMsg({ kind: 'ptc-mode' }, '提醒：安全感、免费保姆。');
  const echo3 = textMsg({ kind: 'repeat-tool-reminder' }, '安全感 免费保姆');
  const syntheticOnly = m1.__test.computeSessionPromptSource(ctxFor(ON, [echo1, echo2, echo3]), ON);
  eq(syntheticOnly.text, '', '只有合成回声时没有用户正文');
  const extracted = m1.__test.computeSessionPromptSource(ctxFor(ON, [echo1, real, echo3, echo2]), ON);
  eq(extracted.text, question, '真实用户消息穿过合成回声后仍准确提取');
  eq(extracted.recent, question, '回声不进入recent');
  const noSource = m1.__test.computeSessionPromptSource(ctxFor(ON, [{ role: 'user', content: [{ type: 'text', text: question }] }]), ON);
  eq(noSource.text, question, '兼容无source字段的旧宿主/原生消息');

  // 2. 用事故轮实际形态验证三项：立场、总库校准命中、夸赞通道不误触发。
  const d = m1.__test.getPromptData(ctxFor(ON, [echo1, echo2, real, echo3]), ON);
  ok(d.switches.stance && d.switches.library && d.switches.praise, '夹具会话三项均启用');
  eq(d.source.text, question, '词库判定只看本轮真实用户话');
  eq(d.question, true, '“怎么看待…这个词”判为问词义/评价');
  eq(d.critical, false, '旧回声/桥接注入里的父权规训等词不能污染critical');
  assert.deepEqual([...d.libraryHits].map(h => h.term), ['贤惠']);
  assert.deepEqual([...d.praiseHits].map(h => h.term), []);
  passed += 1;
  const library = m1.__test.libraryText(d);
  ok(library.includes('【词库·校准】'), '总库校准段存在');
  ok(library.includes('「贤惠」本义是贤淑善良，通情达理，会持家'), '当前问的贤惠词条被注入');
  ok(library.includes('后来被用成：') && library.includes('免费保姆'), '保留后来曲解与代价的校准');
  eq(m1.__test.praiseText(d), '', '问词义不能伪装成刚被夸');
  const stance = m1.__test.stancePromptText(d) || '';
  ok(stance.length > 80 && stance.includes('【'), '立场段实际非空');
  ok(!stance.includes('安全感'), '立场不取自旧回声的安全感');

  // 3. 真正的夸赞仍走夸赞库，不被上一条修复压掉。
  const m3 = await load('praise');
  const d3 = m3.__test.getPromptData(ctxFor(ON, [real, textMsg({ kind: 'user', rpcId: 'fixture-2' }, '你真贤惠')]), ON);
  eq(d3.source.text, '你真贤惠');
  eq(d3.question, false, '真心夸赞不判成词义提问');
  assert.deepEqual([...d3.praiseHits].map(h => h.term), ['贤惠']);
  assert.deepEqual([...d3.libraryHits].map(h => h.term), []);
  passed += 1;
  ok(m3.__test.praiseText(d3).includes('【夸赞词】') && m3.__test.praiseText(d3).includes('「贤惠」'), '真夸赞命中夸赞词库');
  eq(m3.__test.libraryText(d3), '', '夸赞命中不重复铺总库');
  ok((m3.__test.stancePromptText(d3) || '').length > 80, '夸赞轮仍可注入立场');

  // 4. 未启用会话不因为别的会话锁定开启而沾到任何段落。
  const m4 = await load('off');
  const d4 = m4.__test.getPromptData(ctxFor(OFF, [textMsg({ kind: 'user', rpcId: 'fixture-off' }, question)]), OFF);
  eq(d4.switches.library, false); eq(d4.switches.praise, false); eq(d4.switches.stance, false);
  eq(m4.__test.libraryText(d4), ''); eq(m4.__test.praiseText(d4), ''); eq(m4.__test.stancePromptText(d4) || '', '');
  console.log(`ADL human-source regression: ${passed} checks passed`);
} finally {
  delete process.env.ADL_DATA_DIR;
  fs.rmSync(temp, { recursive: true, force: true });
}