// 立场注入 token 对照：新实现（分档 + chunk + CORE 分级 + context 通道）vs 旧实现（整节灌 system prompt）
// 口径：每轮 = 立场段 + 拟人段（humanText）合计，这才是用户真正付的钱。
// 用法：node tools/stance-token-report.mjs
import { stanceInjectPlan, stanceWarmup, stancePrefetch, humanText } from '../index.js';

const CASES = [
  ['无关·写代码', '帮我把这段 Python 的报错修一下，IndexError 在第 12 行'],
  ['无关·闲聊', '今天吃了碗牛肉面，有点咸'],
  ['无关·工作', '明天上午十点的会改到下午三点'],
  ['沾边·彩礼习俗', '彩礼 20 万，我们那边都这样'],
  ['沾边·双标', '他说话太双标'],
  ['一般·彩礼', '彩礼该不该给'],
  ['一般·家务', '家务活怎么分才公平'],
  ['一般·双标', '这算不算双标'],
  ['一般·职场', '女同事升职被说靠关系，这合理吗'],
  ['强议题·家暴', '家暴为什么总被和稀泥'],
  ['强议题·诬告', '被诬告性骚扰该怎么办'],
  ['强议题·生育', '生育对职业发展的影响该怎么看'],
  ['阶级·资本', '资本怎么把男女矛盾推上前台'],
  ['阶级·转移', '谁在靠性别对立赚钱'],
  ['门控·拆话术', '帮我拆一下这套女拳话术'],
  ['词库·词义', '「捞女」什么意思', { question: true }],
];

const data = (q, extra = {}) => ({
  switches: { stance: true, library: true, praise: true },
  source: { text: q },
  matchText: q,
  compact: false,
  praiseHits: [],
  libraryHits: [],
  question: false,
  critical: false,
  ...extra,
});

// 旧实现估算：CORE 296 + 命中的整节（每节截断 700），topic 模式选 1~2 节；
// 拟人段旧版只要有立场命中就给 PROMPT_HUMAN(203) + PROMPT_HUMAN_STANCE(206) + 语气/mode 行(~80)。
const OLD_CORE = 296;
const OLD_SECTION_CAP = 700;
const OLD_HUMAN = 489;

const idx = await stanceWarmup();
const secLen = new Map((idx?.sections || []).map((s) => [s.heading, s.text.length]));

let sumNew = 0;
let sumOld = 0;
console.log('样本'.padEnd(16), '立场'.padStart(5), '拟人'.padStart(5), '合计'.padStart(6), '旧估算'.padStart(7), '省', '档/计划');
console.log('-'.repeat(92));
for (const [name, q, extra] of CASES) {
  await stancePrefetch('report', q);
  const d = data(q, extra);
  const plan = stanceInjectPlan(d);
  const human = humanText(d).length;
  const total = plan.chars + human;
  const secs = plan.sections || [];
  const oldStance = plan.gate
    ? OLD_CORE + secs.reduce((n, h) => n + Math.min(OLD_SECTION_CAP, secLen.get(h) || OLD_SECTION_CAP), 0)
    : 0;
  const oldChars = oldStance ? oldStance + OLD_HUMAN : 0;
  sumNew += total;
  sumOld += oldChars;
  const save = oldChars ? `${Math.round((100 * (oldChars - total)) / oldChars)}%` : '—';
  const planStr = plan.gate
    ? `L${plan.level} ${plan.core} ${plan.chunks.join('+') || secs.length + '节'}`
    : '不注入';
  console.log(name.padEnd(16), String(plan.chars).padStart(5), String(human).padStart(5), String(total).padStart(6),
    String(oldChars).padStart(7), save.padStart(4), planStr);
}
console.log('-'.repeat(92));
console.log('合计'.padEnd(16), ''.padStart(5), ''.padStart(5), String(sumNew).padStart(6), String(sumOld).padStart(7),
  (sumOld ? Math.round((100 * (sumOld - sumNew)) / sumOld) + '%' : '—').padStart(4),
  `平均 ${Math.round(sumNew / CASES.length)} 字/轮`);

const relevant = [];
for (const [name, q, extra] of CASES) {
  await stancePrefetch('report', q);
  const d = data(q, extra);
  const plan = stanceInjectPlan(d);
  if (plan.gate) relevant.push({ name, level: plan.level, total: plan.chars + humanText(d).length });
}
const byLevel = {};
for (const r of relevant) { byLevel[r.level] ||= []; byLevel[r.level].push(r.total); }
for (const lv of Object.keys(byLevel).sort()) {
  const arr = byLevel[lv];
  console.log(`  档位 L${lv}: ${arr.length} 条，平均 ${Math.round(arr.reduce((a, b) => a + b, 0) / arr.length)} 字`);
}
console.log('\n口径说明：拟人段（humanText）此前未计入对照，本次一并算入；旧版只要有立场命中就固定 489 字。');
console.log('另外：旧实现这段进 system prompt 且每轮变化 → 击穿前缀缓存；新实现进 runtime context，system prompt 恒定。');
