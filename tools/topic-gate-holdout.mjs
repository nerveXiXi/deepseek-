// 留出验证：这批句子没有参与词表调参，用来检查泛化（防止过拟合评测集）。
import { stanceTopicGate } from '../index.js';

const HOLDOUT = [
  ['他不愿意分担育儿，这样对吗', 2],
  ['体制内女性晋升难在哪', 2],
  ['相亲被问收入该怎么回', 2],
  ['老公天天加班不带孩子', 2],
  ['彩礼给了婚没结成能要回吗', 2],
  ['处女膜修复手术怎么看', 2],
  ['男生被说娘怎么破', 2],
  ['家庭主妇离婚能分多少', 2],
  ['为什么相亲角都是父母', 2],
  ['她说不想生孩子，我该怎么沟通', 1],
  ['这个 API 返回 403', 0],
  ['帮我订张去上海的票', 0],
  ['我胃疼吃什么药', 0],
  ['这游戏太难了', 0],
  ['笔记本电池不耐用', 0],
  ['论文查重率太高', 0],
  ['明天面试要注意什么', 0],
  ['这道菜怎么做', 0],
  ['帮我起个标题', 0],
  ['硬盘快满了', 0],
];

let hit = 0;
for (const [text, expect] of HOLDOUT) {
  const g = stanceTopicGate(text);
  const okk = expect === 0 ? g.level === 0 : expect === 1 ? g.level <= 1 : g.level >= 2;
  if (okk) hit += 1;
  else console.log(`  ✗ expect ${expect} got ${g.level} (${g.reason}) — ${text}`);
}
console.log(`留出命中 ${hit}/${HOLDOUT.length} = ${Math.round(100 * hit / HOLDOUT.length)}%`);
