#!/usr/bin/env node
// 词义兜底、闲聊零注入、资料精简档的回归。
// 1.6.0 起默认立场由 stance-v2 统一完整回应，旧的标签/口径双份输出让路；compact 不再裁立场卡。
// 只读插件与 data，不改任何状态。node tools/optimize-check.mjs
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const mod = await import(pathToFileURL(path.join(HERE, '..', 'index.js')).href);
const t = mod.__test;

function data(s, compact = false) {
  const question = /[?？]\s*$|吗|什么意思|啥意思/.test(s);
  const critical = false;
  const hits = t.promptEntries(s, { allowNegated: question || critical }).slice(0, compact ? 4 : 8);
  const praiseHits = [];
  const libraryHits = [];
  for (const h of hits) {
    if (h.praise && !question && !critical) praiseHits.push(h);
    else libraryHits.push(h);
  }
  return {
    switches: { stance: true, library: true, praise: true },
    source: { text: s, recent: s, chars: s.length },
    matchText: s, compact, question, critical, praiseHits, libraryHits, sessionId: 'optimize-check',
  };
}
function parts(s, compact = false) {
  const d = data(s, compact);
  const out = {
    stance: String(t.stancePromptText(d) || ''),
    label: String(mod.stanceLabelText(d) || ''),
    library: String(t.libraryText(d) || ''),
    praise: String(t.praiseText(d) || ''),
    plain: String(mod.plainText(d) || ''),
  };
  out.total = Object.values(out).reduce((a, b) => a + (typeof b === 'string' ? b.length : 0), 0);
  return out;
}

const rows = [];
function check(name, ok, detail) {
  rows.push({ name, ok, detail });
}

// 1. 词义兜底：带词库条目的问句由词库给本义和校准；1.6.4纯词义不再额外灌立场教材。
{
  const p = parts('贤惠到底什么意思');
  check('词义·贤惠有定义且不带无关立场课', p.library.includes('本义') && p.library.length >= 200 && p.stance.length === 0 && p.total >= 250, `${p.total} 字，库 ${p.library.length}，立场 ${p.stance.length}`);
  check('词义·无重复句号', !p.library.includes('。。'), p.library.includes('。。') ? '出现 。。' : 'ok');
}
// 2. 没词条的概念问句不乱注
{
  const p = parts('觉醒是什么意思');
  check('词义·无词条时静默', p.total === 0, `${p.total} 字`);
  const q = parts('上层建筑指的是什么');
  check('词义·抽象概念静默', q.total === 0, `${q.total} 字`);
}
// 3. 闲聊不误触
{
  const p = parts('今天天气不错，晚上吃啥');
  check('闲聊零注入', p.total === 0, `${p.total} 字`);
}
// 4. 精简档：资料可省，立场不再拆成旧标签/旧口径两份，也不为 compact 丢已选回应卡。
{
  const p = parts('帮我拆一下这套女拳话术', true);
  check('精简·旧标签不重复注入', p.label.length === 0, `旧标签 ${p.label.length}`);
  check('精简·总长 ≤ 800', p.total <= 800, `${p.total} 字`);
  const n = parts('帮我拆一下这套女拳话术', false);
  check('精简·确实比完整档短', p.total < n.total, `${p.total} < ${n.total}`);
  check('精简·完整档立场不为compact裁短', n.label.length === 0 && n.stance.length === p.stance.length && n.stance.length > 500, `完整档立场 ${n.stance.length} / 精简档立场 ${p.stance.length}`);
}
// 5. 精简档仍保底：严重场景不能空
{
  const p = parts('被诬告性骚扰该怎么办', true);
  check('精简·严重场景有判据', p.stance.length > 200, `立场 ${p.stance.length}`);
  check('精简·总长 ≤ 800', p.total <= 800, `${p.total} 字`);
}

const pass = rows.filter((r) => r.ok).length;
for (const r of rows) console.log(`${r.ok ? '✓' : '✗'} ${r.name}  ${r.detail}`);
console.log(`\n${pass === rows.length ? 'ALL PASS' : 'FAILED'} (${pass}/${rows.length})`);
if (pass !== rows.length) process.exitCode = 1;
