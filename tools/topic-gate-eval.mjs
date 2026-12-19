// 话题判定评测：跑 stanceTopicGate，输出混淆矩阵 / 漏召回 / 过火 / 错例清单。
// 用法：node tools/topic-gate-eval.mjs [--verbose]
import { CASES } from './topic-gate-cases.mjs';
import { stanceTopicGate } from '../index.js';

const verbose = process.argv.includes('--verbose');
const rows = CASES.map(([text, expect, tag]) => {
  const g = stanceTopicGate(text);
  const level = g.level;
  // expect 1 = 沾边档：给 0 或 1 都算合适，给到 2 以上才叫过火
  const verdict = expect === 1 ? (level <= 1 ? 'hit' : 'over') : level === expect ? 'hit' : level < expect ? 'miss' : 'over';
  return { text, expect, tag, level, verdict, reason: g.reason };
});

const byTag = {};
for (const r of rows) {
  byTag[r.tag] ||= { hit: 0, miss: 0, over: 0, n: 0 };
  byTag[r.tag][r.verdict] += 1;
  byTag[r.tag].n += 1;
}

const pad = (s, n) => String(s).padEnd(n, ' ');
console.log(pad('类目', 12), pad('样本', 6), pad('命中', 6), pad('漏', 6), pad('过火', 6), '命中率');
console.log('-'.repeat(56));
for (const [tag, v] of Object.entries(byTag)) {
  console.log(pad(tag, 12), pad(v.n, 6), pad(v.hit, 6), pad(v.miss, 6), pad(v.over, 6), Math.round(100 * v.hit / v.n) + '%');
}
const total = rows.length;
const hit = rows.filter((r) => r.verdict === 'hit').length;
const miss = rows.filter((r) => r.verdict === 'miss');
const over = rows.filter((r) => r.verdict === 'over');
console.log('-'.repeat(56));
console.log(pad('合计', 12), pad(total, 6), pad(hit, 6), pad(miss.length, 6), pad(over.length, 6), Math.round(100 * hit / total) + '%');

const positives = rows.filter((r) => r.expect >= 2);
const negs = rows.filter((r) => r.expect === 0);
const recall = Math.round(100 * positives.filter((r) => r.level >= 2).length / positives.length);
const clean = Math.round(100 * negs.filter((r) => r.level === 0).length / negs.length);
console.log(`\n正例召回（≥2 档）: ${recall}%   负例干净（0 档）: ${clean}%`);

if (miss.length) {
  console.log('\n漏召回：');
  for (const r of miss) console.log(`  [${r.tag}] expect ${r.expect} got ${r.level} — ${r.text}`);
}
if (over.length) {
  console.log('\n过火（注入比预期多，白烧 token）：');
  for (const r of over) console.log(`  [${r.tag}] expect ${r.expect} got ${r.level} — ${r.text}`);
}
if (verbose) {
  console.log('\n全量：');
  for (const r of rows) console.log(`  ${r.level} (exp ${r.expect}) ${r.reason.padEnd(9)} ${r.text}`);
}
process.exit(miss.length + over.length === 0 ? 0 : 0);
