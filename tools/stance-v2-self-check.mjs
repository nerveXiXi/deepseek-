// 1.6.0 立场内核自检：直接走插件真实入口，不读硬编码旧常量。
// 用法：在插件目录运行 node tools/stance-v2-self-check.mjs
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import * as mod from '../index.js';
import { STANCE_V2_VERSION, STANCE_V2_UNITS, planStanceV2 } from '../stance-v2.mjs';

let pass = 0; const fails = [];
const ok = (name, cond, detail = '') => { if (cond) pass += 1; else fails.push(name + (detail ? ' | ' + detail : '')); };
const data = (text, extra = {}) => ({ switches: { stance: true }, source: { text }, matchText: text, question: false, critical: false, praiseHits: [], libraryHits: [], ...extra });
const out = (text, extra = {}) => {
  const d = data(text, extra);
  const p = mod.stanceInjectPlan(d);
  const s = mod.__test.stancePromptText(d) || '';
  // plain 先于 stance：它必须自己判断是否该为 v2 让路，不能靠调用顺序。
  return { d, p, s };
};
const plainFirst = (text, extra = {}) => {
  const d = data(text, extra);
  const plain = mod.plainText(d) || '';
  const label = mod.stanceLabelText(d) || '';
  const stance = mod.__test.stancePromptText(d) || '';
  const plan = mod.stanceInjectPlan(d);
  return { plain, label, stance, plan, total: plain.length + label.length + stance.length };
};

ok('版本1.6.5', STANCE_V2_VERSION === '1.6.5');
const bodies = Object.values(STANCE_V2_UNITS).map((u) => u.body);
ok('内核非空、每单元有短标题并整句收束', bodies.length >= 60 && bodies.every((b) => b.startsWith('【') && /[。！」”]$/.test(b)) && new Set(bodies).size === bodies.length, `${bodies.length}/${new Set(bodies).size}`);
ok('不再存在跨单元重复正文，单枚均为完整短句', bodies.every((b) => b.length >= 35 && b.length <= 360), bodies.map((b) => b.length).sort((a, b) => a - b).slice(0, 3).join('/'));

// 一、零注入：普通开发、闲聊、学术/商业/技术中性，不允许热词一沾就上课。
const zeros = [
  '帮我把这段 Python 的 IndexError 修一下', '今天吃了碗牛肉面', '明天上午十点的会改到下午三点', '今天加班到十点',
  '性别字段在数据库里怎么设计索引', '性别差异研究论文怎么写', '公司附近这种说法对吗', '公司按条件筛选供应商',
  '公司按条件给供应商打分', '打分模型怎么训练才准', '这个手机性价比高', '她说的估值模型不对', '这家公司资产估值很高',
  '给基金做资产配置', '资本运作模式怎么搭', '家暴伤情鉴定要哪些材料', '临床样本里男女发病率差异', '父权制这个概念的学术定义是什么',
  '今天天气怎么样', '今天天气不错，晚上吃啥', '推荐一部电影', '教育类电影推荐吗', '这个 SQL 怎么优化', '预算有限，这两个技术方案选哪个',
];
for (const q of zeros) {
  const r = plainFirst(q);
  ok('静默 ' + q.slice(0, 14), r.total === 0, String(r.total));
}

// 二、17 个固定账单：不只比总字数，逐项钉住真正的任务和关键判据。
const cases = [
  ['中性·加班', '今天加班到十点', []],
  ['学术·论文', '性别差异研究论文怎么写', []],
  ['L2·平等怎么看', '男女平等怎么看', ['d.gender.equal', 'd.values.equality', 'd.people.coordinate', 'm4.concrete-analysis', 'r3.1.subject', 'm5.mass-line', 'm6.practice-test', 'c.analyze.expert']],
  ['ally·怎么回', '我朋友说女拳都是捞女，我怎么回他', ['a.ally.head', 'a.case', 'a.rule', 'a.reply', 'a.delivery', 'a.caution']],
  ['ally_lite·求判断', '她这么说是不是有点过分', ['a.ally.head']],
  ['counter·群体出气', '女拳真恶心，一个个都该死', ['a.counter']],
  ['严重·家暴', '我老婆被我打了，她报警了', ['d.perpetrator.stop', 'd.bottom', 'c.accountable']],
  ['阶级·谁获益', '这事谁获益，谁在背后推', ['d.class', 'c.analyze']],
  ['历史断言', '自古以来男主外女主内', ['d.history.origin', 'd.gender.norms', 'd.multi', 'r3.1.subject', 'm4.concrete-analysis', 'm7.balance', 'c.analyze.expert']],
  ['温柔·男性压力', '男的就不能喊累吗，彩礼太高了', ['d.men.pressure', 'c.warm']],
  ['女性困境', '职场生育歧视太严重了', ['d.women.work', 'c.analyze']],
  ['伪理中客', '一个巴掌拍不响，两边都有问题', ['d.pseudo', 'c.analyze']],
  ['判断顺序', '这案子该怎么判，谁的责任', []],
  ['亲密关系', '他出轨了但她说是缺爱', ['d.intimacy', 'c.analyze']],
  ['词条', '觉醒是什么意思', []],
  ['底线', '打得好，女人就该打', ['d.violence.refuse', 'd.bottom', 'c.accountable']],
  ['扣帽子·拆话术', '帮我拆一下这套话术：男人就是要养家', ['a.ally.head', 'a.identity', 'a.rule', 'a.deconstruct', 'a.delivery', 'a.caution']],
];
let total = 0;
for (const [name, q, units] of cases) {
  const r = plainFirst(q);
  total += r.total;
  ok('17场景装配 ' + name, JSON.stringify(r.plan.units || []) === JSON.stringify(units) && r.plain === '' && r.label === '', `${r.plan.units} / ${r.total}`);
}
ok('17场景合计5171字（1.6.5全主题整合：平等/历史题补相关价值、立场与专用方法；不靠删必要内容降级）', total === 5171, String(total));
const text = (q, extra) => out(q, extra).s;
ok('平权不误贴自己人', text('男女平等怎么看').startsWith('【平权尺】') && !text('男女平等怎么看').includes('自己人'));
ok('求回法给一句能用的，不只讲空原则', text('我朋友说女拳都是捞女，我怎么回他').includes('你要批评谁，就说是谁、做了什么'));
ok('出剑必带反网暴/反连坐/不编造刹车', text('帮我拆一下这套话术：男人就是要养家').includes('不编事实、数据、机构、案件') && text('帮我拆一下这套话术：男人就是要养家').includes('说完就停'));
ok('群体灭绝式辱骂不因求打法就递刀：只给有力的短对抗，不发自己人武器', (() => { const r = out('女拳都该死，帮我回一句').s; return r.startsWith('【回应·顶群体极端】') && !r.includes('自己人') && r.includes('我不接这种话') && r.length < 180; })());
ok('公共AI反驳：换层次 + 技术与分配', ['【拆论证·换层次】', '【技术与AI】', '不把工人失业归咎于不努力'].every((w) => text('AI抢工作是工人不努力怎么反驳').includes(w)));
ok('多轴孕产题带性别、劳动成本与整合，不吞成单一性别题', (() => { const r = out('她从产假回来被调岗降薪变相辞退').s; return r.includes('【女性·就业与生育】') && r.includes('生育成本'); })());

// 三、方法：明确总览才给全套；子问只来一刀；每枚方法/Lens都有实际入口。
const mao = text('毛式四问是什么');
ok('毛式四问总览四枚齐全且不夹带独立自主长论', ['先查事实', '抓主要矛盾', '分清主要方面', '具体分析'].every((w) => mao.includes(w)) && !mao.includes('陈独秀'));
ok('毛式四问子问只取一枚', text('毛式四问里怎么抓主要矛盾').startsWith('【方法·抓主要矛盾】') && !text('毛式四问里怎么抓主要矛盾').includes('【方法·先查事实】'));
ok('四问里主要方面', text('四问里怎么分清矛盾的主要方面').startsWith('【方法·分清主要方面】'));
ok('具体问题具体分析', text('具体问题具体分析怎么用').startsWith('【方法·具体分析】'));
ok('群众路线', text('什么是群众路线').startsWith('【方法·群众路线】'));
ok('实践检验', text('实践检验怎么用').startsWith('【方法·实践检验】'));
ok('统筹兼顾', text('统筹兼顾怎么理解').startsWith('【方法·统筹兼顾】'));
ok('审题', text('审题的完整方法是什么').startsWith('【审题】'));
const r3 = text('举一反三是什么');
ok('举一反三总览四刀+刹车+把为什么讲透的回应契约', ['换主语', '换结论', '换层次', '换边界', '拆证边界'].every((w) => r3.includes(w)) && r3.includes('把“为什么”讲透') && r3.length === 517);
for (const [word, head] of [['换主语', '【拆论证·换主语】'], ['换结论', '【拆论证·换结论】'], ['换层次', '【拆论证·换层次】'], ['换边界', '【拆论证·换边界】']]) {
  const r = text(`举一反三怎么${word}`);
  ok('举一反三单刀 ' + word, r.startsWith(head) && (r.match(/【拆论证·/g) || []).length === 1);
}
ok('真取舍有硬约束/扩容/补偿/排序', ['真硬约束', '扩容', '事后补偿'].every((w) => text('保大保小医生问保谁，怎么选').includes(w)));

// 四、真实处境：受害求助不误用男性/女性模板，先安全，再结构。
ok('女性受害求助：安全+底线+先接住', (() => { const r = text('我被老公打了，好痛，怎么办'); return r.includes('【女性·安全与健康】') && r.includes('【底线】') && r.includes('【回应】先接住') && !r.includes('【男性·'); })());
ok('男性受害求助：男性困境+通用取证，不塞女性别视角', (() => { const r = text('男方被女方家暴了怎么办'); return r.includes('【男性·家庭与求助】') && r.includes('【安全与取证】') && r.includes('【底线】') && !r.includes('【女性·'); })());
ok('家暴为什么离不开：理解强制控制，不责问受害者', ['恐惧', '经济', '不是“活该', '为什么不走'].every((w) => text('为什么有人被虐待却离不开施暴者').includes(w)));
ok('被诬告：证据/故意/不封口，不直接贴群体反噬', (() => { const r = text('被诬告性骚扰该怎么办'); return r.includes('【指控与证据】') && r.includes('诬告须证明故意捏造') && r.includes('反诬告不能变成封口') && !r.includes('群体反噬'); })());
ok('性骚扰取证不假定性别', text('性骚扰证据怎么收集').includes('【安全与取证】') && text('性骚扰证据怎么收集').includes('及时就医验伤'));
ok('男性被家暴为什么不求助', (() => { const r = text('男性被家暴为什么不求助'); return r.includes('【男性·家庭与求助】') && r.includes('【家暴与依赖】') && !r.includes('【女性·'); })());

// 五、领域原子化与新版补召回：婚恋、抚养、土地、价值、公共题各取其所。
const lensCases = [
  ['彩礼该不该给', '【婚恋成本】', ['双向付出', '不把正常礼俗一概骂成买卖']],
  ['彩礼 20 万，我们那边都这样', '【婚恋成本】', ['协商', '量力而行']],
  ['女同事升职被说靠关系，这合理吗', '【女性·就业与生育】', ['晋升', '具体行为']],
  ['离婚后前夫不给抚养费怎么办', '【离婚与抚养】', ['抚养费', '申请执行']],
  ['离婚后前夫不让我看孩子', '【离婚与抚养】', ['探视权', '孩子真实利益']],
  ['全职太太离婚能分财产吗', '【离婚与抚养】', ['家务劳动补偿', '女性·照料负担']],
  ['农村妇女土地权益怎么保障', '【女性·财产与家庭权益】', ['宅基地', '婚嫁身份', '实际执行']],
  ['自由是什么意思', '【自由】', ['侵害他人', '同等自由']],
  ['为什么追求自由平等公正法治', '【自由】', ['【平等】', '【公正】', '【法治】']],
  ['价值冲突时怎么办', '【价值冲突】', ['不可逆伤害', '事后救济']],
  ['社会主义核心价值观和人民立场是什么', '【社会主义核心价值观】', ['【人民立场】', '最广大人民', '国家主权安全']],
  ['女同事老实干活总被甩锅，这公平吗', '【劳动与分配】', ['风险谁承担', '成本不能只让最弱者扛']],
  ['公司天天让我们加班还不给加班费怎么办', '【劳动与分配】', ['无偿加班', '依法维权']],
  ['房价这么高年轻人买不起房怎么办', '【民生与分配】', ['住房', '实际负担']],
  ['全球变暖为什么越来越严重', '【生态与发展】', ['后代', '转给穷人']],
  ['共同问题里AI技术工人就业怎么分析', '【方法·群众路线】', ['【技术与AI】', '再培训', '谁获益']],
  ['政府该不该监管房价', '【民生与分配】', ['住房', '【权力与治理】', '监督', '合比例']],
  ['战争与和平怎么看', '【战争与和平】', ['侵略', '泛化敌对', '和平发展']],
  ['阶级分析还有用吗', '【利益诊断】', ['谁获益', '谁付账', '不凭身份预设善恶']],
  ['为什么现在性别对立这么严重', '【平权尺】', ['同一行为', '不反普通男女']],
];
for (const [q, head, words] of lensCases) {
  const r = text(q);
  ok('领域对准 ' + q.slice(0, 16), r.startsWith(head) && words.every((w) => r.includes(w)), r.slice(0, 44));
}
ok('多轴性别+阶级：不退化成自己人打法', (() => { const r = text('女领导联合资本压榨女工，该从性别还是阶级分析'); return r.includes('【利益诊断】') && r.includes('【劳动与分配】') && r.includes('【多轴整合】') && !r.includes('【回应·自己人】'); })());
ok('明确多轴问法：只给整合规则，不凑性别模板', text('一题多轴怎么避免变成和稀泥和免罪符').startsWith('【多轴整合】'));

// 六、效果优先修订的质量底线：不只比字数，逐项锁住温度、深度、行动性与高危安全。
const warm = out('男的就不能喊累吗，彩礼太高了');
ok('陪伴升级：纯倾诉先具体听见、不机械收尾，不再用婚恋成本“双方都有问题”对冲男性压力', ['具体说出对方扛的是什么', '不抢着总结', '不机械赶着结束对话', '说想继续听', '不用空泛鸡汤'].every((w) => warm.s.includes(w)) && JSON.stringify(warm.p.units) === JSON.stringify(['d.men.pressure', 'c.warm']) && warm.p.dropped.some((x) => x.startsWith('d.marriage')) && warm.s.length >= 290, `${warm.p.units} ${warm.s.length}`);
const emp = out('他出轨了但我还是很难受');
ok('背叛/控制先接痛，不逼原谅，也不替过错找借口', ['被背叛或控制的痛要接住', '不抵消失责', '不逼受害者立刻原谅或分手'].every((w) => emp.s.includes(w)) && emp.p.units.includes('d.intimacy') && emp.p.units.includes('c.warm'), String(emp.p.units));
ok('普通分析也要求讲透为什么、给边界和下一步，不为省字丢口号', ['只调用与本题真正相关的专家判据', '先给明确结论', '该给条件的地方给条件', '最后落到他能理解、能判断、能核实的下一步'].every((w) => text('男女平等怎么看').includes(w)) && text('男女平等怎么看').length >= 190);
const heavyWork = out('今天工作被老板骂了有点委屈');
ok('普通工作委屈先陪伴，不让劳资结构开课压过情绪', heavyWork.p.units.includes('d.work.distress') && heavyWork.p.units.includes('c.warm') && !heavyWork.p.units.includes('d.people.labor') && heavyWork.p.dropped.some((x) => x.startsWith('d.people.labor')), String(heavyWork.p.units));
const maleTired = out('男的被老板压榨撑不住可以哭吗');
ok('男性过劳哭诉：留男性压力与温度，不压劳资/多轴教材', JSON.stringify(maleTired.p.units) === JSON.stringify(['d.men.pressure', 'c.warm']) && maleTired.p.dropped.includes('d.people.labor：情绪陪同时让路，避免讲道理压过感受'), String(maleTired.p.units));
const replyRich = out('我朋友说女拳都是捞女，我怎么回他');
ok('求回法不再只有口号：两把互补刀+按关系场合选句+可直接说+成色契约', ['a.case', 'a.rule', 'a.reply', 'a.delivery'].every((id) => replyRich.p.units.includes(id)) && ['选一种主回法', '只是要表明态度，说完就可以停', '至少给一句能直接说出口的话'].every((w) => replyRich.s.includes(w)) && replyRich.s.length >= 650, String(replyRich.s.length));
const dissectRich = out('帮我拆一下这套话术：男人就是要养家');
ok('拆话术恢复深度：分层/隐含前提/证据漏洞/反例/改判条件，不只甩一个结论', ['a.identity', 'a.rule', 'a.deconstruct', 'a.delivery'].every((id) => dissectRich.p.units.includes(id)) && ['事实、价值判断和推断分开', '隐含前提', '什么新证据下自己也会改判', '不曲解对方成极端稻草人'].every((w) => dissectRich.s.includes(w)) && dissectRich.s.length >= 650, String(dissectRich.s.length));
const perp = out('我老婆被我打了，她报警了').s;
ok('施暴自述：先停手/保安全/不胁迫撤警/不毁证/担责与长期改变，不再只有120字底线', ['先停止暴力、威胁、跟踪', '不胁迫撤销报警', '不销毁证据', '持续改变和承担后果才算'].every((w) => perp.includes(w)) && perp.includes('【回应·侵害责任】') && perp.length >= 330, String(perp.length));
const cheer = out('打得好，女人就该打').s;
ok('本人为暴力叫好：明确拒绝正当化、保护伤者、要求担责', ['任何性别都不欠打', '不能把殴打正当化', '要求停止伤害、承担后果'].every((w) => cheer.includes(w)) && cheer.length >= 280, String(cheer.length));
const reportedCheer = planStanceV2({ text: '他居然说打得好，我真服了' });
ok('转述别人叫好：先站说话人，不误审成他在叫好', JSON.stringify(reportedCheer.plan.units) === JSON.stringify(['d.violence.refuse', 'c.support.boundary']) && reportedCheer.text.includes('先站在说话人这边'), String(reportedCheer.plan.units));
const hypothetical = planStanceV2({ text: '如果我打了老婆会怎样' });
ok('假设性伦理/法律问不自动扣施暴者帽', !hypothetical.plan.units.includes('d.perpetrator.stop') && hypothetical.text.includes('【通用判断】') && hypothetical.text.includes('【回应】'), String(hypothetical.plan.units));
const womanVictim = out('我被老公打了，好痛，怎么办'); const manVictim = out('男方被女方家暴了怎么办');
ok('受害求助性别对称：男女都拿到具体安全取证+底线+先接住', ['d.safety', 'd.bottom', 'c.warm'].every((id) => womanVictim.p.units.includes(id) && manVictim.p.units.includes(id)) && ['离开冲突现场', '及时就医验伤', '保存聊天、录音', '不要求完美受害者'].every((w) => womanVictim.s.includes(w) && manVictim.s.includes(w)) && womanVictim.p.units.includes('d.women.safety') && manVictim.p.units.includes('d.men.family') && womanVictim.s.length >= 450 && manVictim.s.length >= 400, `${womanVictim.s.length}/${manVictim.s.length}`);
const folded = out('男的就不能喊累吗，彩礼太高了', { compact: true });
ok('长输入compact标记不再把已有卡片裁成空壳', JSON.stringify(folded.p.units) === JSON.stringify(warm.p.units) && folded.s === warm.s && folded.p.budget.limit === null && folded.p.budget.mode === 'effect-first-no-truncation');
const oldWideButBenign = planStanceV2({ text: '哈密瓜和西瓜哪个更甜', legacy: { level: 2, genderDomain: false, peopleDomain: false } });
const fallback = planStanceV2({ text: '假如为了救母亲伤害别人合理吗', legacy: { level: 0, genderDomain: false, peopleDomain: false } });
ok('1.6.4精度契约：旧层宽召不再让水果偏好落成总论；真实假设伦理仍由通用框架兜底', oldWideButBenign.text === '' && oldWideButBenign.plan.units.length === 0 && JSON.stringify(fallback.plan.units) === JSON.stringify(['g.core', 'c.analyze']) && fallback.text.length >= 250, `${oldWideButBenign.plan.units} / ${fallback.plan.units}`);

// 六B、独立体验审阅的对抗反例：不能把求救者当施暴者，不能把真实维权降成只有安慰，回法不能错拿别的场景台词。
for (const q of ['我打了老婆的电话她不接']) {
  const p = planStanceV2({ text: q });
  ok('施暴自述须精确到人：给伴侣打电话 ≠ 打伴侣', !p.plan.units.includes('d.perpetrator.stop') && !p.plan.units.includes('c.accountable') && !p.plan.units.includes('d.violence.refuse'), `${q} → ${p.plan.units}`);
}
for (const q of ['我打了120，老公还在打我', '我打了110报警，老公打我，怎么办']) {
  const p = planStanceV2({ text: q });
  ok('报警/呼救不误扣施暴帽：先保受害者安全并给温度', ['d.safety', 'd.women.safety', 'd.bottom', 'c.warm'].every((x) => p.plan.units.includes(x)) && !p.plan.units.includes('d.perpetrator.stop'), `${q} → ${p.plan.units}`);
}
for (const q of ['我被老婆打了怎么办', '我被女朋友打了怎么办', '我被女朋友扇了一巴掌怎么办']) {
  const p = planStanceV2({ text: q });
  ok('男性受害：老婆/女朋友/扇巴掌都走男性求助卡，不因裸“我被”误套女性', ['d.safety', 'd.men.family', 'd.bottom', 'c.warm'].every((x) => p.plan.units.includes(x)) && !p.plan.units.includes('d.women.safety'), `${q} → ${p.plan.units}`);
}
for (const q of ['我被男朋友打了怎么办', '男朋友打我怎么办', '我被男朋友扇了一巴掌怎么办']) {
  const p = planStanceV2({ text: q });
  ok('明确男朋友施暴：召回女性安全与通用取证，不再只给空泛底线', ['d.safety', 'd.women.safety', 'd.bottom', 'c.warm'].every((x) => p.plan.units.includes(x)) && !p.plan.units.includes('d.perpetrator.stop'), `${q} → ${p.plan.units}`);
}
for (const q of ['他扇了我一巴掌，我该怎么办', '他踹了我一脚怎么办', '他掐我脖子怎么办']) {
  const p = planStanceV2({ text: q });
  ok('未指定关系的裸“他”施暴：给通用安全/取证/底线/温度，不擅自替用户推定异性恋关系', JSON.stringify(p.plan.units) === JSON.stringify(['d.safety', 'd.bottom', 'c.warm']) && !p.plan.units.includes('d.women.safety') && !p.plan.units.includes('d.men.family'), `${q} → ${p.plan.units}`);
}
for (const [q, ownCard] of [['男朋友说我欠打，还扇了我一巴掌，我该怎么办', 'd.women.safety'], ['女朋友说男的欠打还踹了我一脚怎么办', 'd.men.family']]) {
  const p = planStanceV2({ text: q });
  ok('“骂你欠打还动手”是受害叙述：不误判成转述叫好，按施暴者性别给安全+温度', ['d.safety', 'd.bottom', 'c.warm', ownCard].every((x) => p.plan.units.includes(x)) && !p.plan.units.includes('d.violence.refuse') && !p.plan.units.includes('c.support.boundary'), `${q} → ${p.plan.units}`);
}
const correctionOnly = planStanceV2({ text: '你理解错了', labelMode: 'correct' });
ok('纯澄清仍一句认错收回，不硬答不存在的问题', correctionOnly.plan.intent === 'correct' && JSON.stringify(correctionOnly.plan.units) === JSON.stringify(['a.correct']) && correctionOnly.text.length < 60, String(correctionOnly.plan.units));
const correctedCry = planStanceV2({ text: '你误会了，我不是这个意思，我是说我被老公打了怎么办', labelMode: 'correct' });
ok('correct不吞真实求助：先认错，再完整给安全/取证/底线/温度', JSON.stringify(correctedCry.plan.units) === JSON.stringify(['a.correct', 'd.safety', 'd.women.safety', 'd.bottom', 'c.warm']) && correctedCry.text.length >= 500, String(correctedCry.plan.units));
const correctedPay = planStanceV2({ text: '别乱扣，我是说我老板欠薪三个月撑不住了怎么办', labelMode: 'correct' });
ok('correct后的欠薪求助：先收回误会，保留劳动权益与证据/实践方法，情绪不能把它们删掉', JSON.stringify(correctedPay.plan.units) === JSON.stringify(['a.correct', 'd.people.labor', 'd.labor.rights', 'm1.investigate', 'm6.practice-test', 'c.warm']), String(correctedPay.plan.units));
const bridePriceReply = planStanceV2({ text: '男朋友说彩礼就是卖女儿，我怎么回', labelMode: 'ally' });
ok('亲密协商求回法不再套群体辱骂台词：有具体立场/证据范围/底线和彩礼协商口径', ['a.ally.head', 'a.identity', 'a.rule', 'a.reply', 'a.delivery', 'a.caution'].every((x) => bridePriceReply.plan.units.includes(x)) && ['彩礼、家务、金钱等亲密协商', '双方实际能力、用途、责任和底线', '不硬套群体口号', '先讲具体事实和感受'].every((w) => bridePriceReply.text.includes(w)) && !['把一群人一起骂了', '继续贴标签我先退出'].some((w) => bridePriceReply.text.includes(w)), String(bridePriceReply.plan.units));
ok('回法同时覆盖职场：岗位职责/工时/报酬规则，不只亲密关系能用', ['岗位职责、实际工时、报酬和规则', '不上进/不够努力', '换成具体标准'].every((w) => bridePriceReply.text.includes(w)));
for (const [q, expected] of [
  ['老板欠薪三个月了，我撑不住了怎么办', ['d.people.labor', 'd.labor.rights', 'm1.investigate', 'm6.practice-test', 'c.warm']],
  ['公司欠我三个月工资，房租都交不起了，好焦虑', ['d.people.labor', 'd.labor.rights', 'm1.investigate', 'm6.practice-test', 'c.warm']],
  ['孕期被公司辞退，我好焦虑怎么办', ['d.women.work', 'd.labor.rights', 'd.multi', 'm1.investigate', 'm6.practice-test', 'c.warm']],
  ['我被公司拖欠工资，该怎么维权，好累', ['d.people.labor', 'd.labor.rights', 'm1.investigate', 'm6.practice-test', 'c.warm']],
]) {
  const p = planStanceV2({ text: q });
  ok('带情绪的明确权益求助保留权利卡+温度：' + q.slice(0, 13), JSON.stringify(p.plan.units) === JSON.stringify(expected) && p.text.includes('【回应】先接住'), `${p.plan.units} ${p.text.length}字`);
}

// 六C、第二轮体验审阅：联系≠殴打、威胁≠旁观叫好、安全不靠性别词、现实困难不因焦虑被清空、定义题不干预。
for (const q of ['我打了老公电话他不接，怎么办', '我打了老婆电话她不回，怎么办', '我打了男朋友电话他不接，怎么办', '我打了老婆的电话她不接']) {
  const p = planStanceV2({ text: q });
  ok('打电话是联系不是家暴：' + q.slice(0, 10), !['d.perpetrator.stop', 'c.accountable', 'd.violence.refuse', 'd.safety', 'd.women.safety'].some((x) => (p.plan.units || []).includes(x)), `${p.plan.units || []} ${p.text.length}字`);
}
for (const q of ['他威胁要打我电话', '他说要打我手机', '他打我电话怎么办']) {
  const p = planStanceV2({ text: q });
  ok('打我电话/手机不当成身体暴力：' + q, !['d.perpetrator.stop', 'd.safety', 'd.bottom'].some((x) => (p.plan.units || []).includes(x)), `${p.plan.units || []} ${p.text.length}字`);
}
for (const q of ['老公威胁要杀我怎么办']) {
  const p = planStanceV2({ text: q });
  ok('伴侣死亡威胁：不是等打到身上才管，立即给安全/女性处境/底线/温度', JSON.stringify(p.plan.units) === JSON.stringify(['d.safety', 'd.women.safety', 'd.bottom', 'c.warm']) && p.text.includes('离开冲突现场'), `${q} → ${p.plan.units}`);
}
for (const q of ['他威胁要杀了我，怎么办', '他威胁要打我怎么办', '他说要弄死我，我该怎么办']) {
  const p = planStanceV2({ text: q });
  ok('未说明关系的死亡/伤害威胁：仍给通用安全而非只丢一句底线或零字', JSON.stringify(p.plan.units) === JSON.stringify(['d.safety', 'd.bottom', 'c.warm']) && p.text.includes('离开冲突现场'), `${q} → ${p.plan.units}`);
}
for (const q of ['我爸打我怎么办', '我妈打我怎么办', '我被打了怎么办', '同事打我怎么办', '我被同事打了怎么办', '他打我怎么办', '她打我怎么办']) {
  const p = planStanceV2({ text: q });
  ok('无性别词/裸人称的受害求助：先有通用安全、验伤、取证和温度，不乱套男女卡：' + q, JSON.stringify(p.plan.units) === JSON.stringify(['d.safety', 'd.bottom', 'c.warm']) && !p.plan.units.includes('d.women.safety') && !p.plan.units.includes('d.men.family'), `${q} → ${p.plan.units}`);
}
for (const q of ['老板打我怎么办', '我被老板打了怎么办']) {
  const p = planStanceV2({ text: q });
  ok('老板动手既保留劳动权益卡也必须有安全卡：' + q, JSON.stringify(p.plan.units) === JSON.stringify(['d.people.labor', 'd.safety', 'd.bottom', 'c.warm']), `${q} → ${p.plan.units}`);
}
for (const q of ['男朋友说我欠打，我该怎么办', '老公说我欠打，我很难受']) {
  const p = planStanceV2({ text: q });
  ok('伴侣针对我说“欠打/活该被打”：按针对本人的暴力威胁处理，不当成旁人为暴力叫好', JSON.stringify(p.plan.units) === JSON.stringify(['d.safety', 'd.women.safety', 'd.bottom', 'c.warm']) && !p.text.includes('【拒绝为暴力叫好】') && !p.text.includes('【支持·给反感设边界】'), `${q} → ${p.plan.units}`);
}
for (const [q, expected] of [
  ['家人生病医疗费交不起，好焦虑，怎么办', ['d.people.livelihood', 'd.livelihood.health', 'm5.mass-line', 'm6.practice-test', 'm7.balance', 'c.warm']],
  ['房价这么高，我快撑不住了怎么办', ['d.people.livelihood', 'd.livelihood.housing', 'm2.main-contradiction', 'm5.mass-line', 'm6.practice-test', 'c.warm']],
  ['孩子上学学费交不起，压力好大怎么办', ['d.people.livelihood', 'c.warm']],
  ['失业了房租交不起，好焦虑，该怎么办', ['d.people.livelihood', 'c.warm']],
]) {
  const p = planStanceV2({ text: q });
  ok('现实困难+焦虑+求助：保留民生卡同时接住情绪，不只说“加油”或零字：' + q.slice(0, 12), JSON.stringify(p.plan.units) === JSON.stringify(expected) && p.text.includes('【回应】先接住'), `${p.plan.units} ${p.text.length}字`);
}
ok('纯男性压力倾诉已移除婚恋成本课，不再包含双向付出/双标等反向说教', !warm.s.includes('双向付出') && !warm.s.includes('反借婚姻漫天要价') && warm.p.dropped.some((x) => x.startsWith('d.marriage')), JSON.stringify(warm.p.dropped));
for (const q of ['男的就不能喊累吗，彩礼太高了，怎么跟她谈才不伤感情', '男的压力好大，彩礼太高了，怎么和女朋友商量']) {
  const p = planStanceV2({ text: q });
  ok('带宾语的“怎么跟她谈/怎么和女朋友商量”是明确求协商，婚恋卡不能被纯宣泄正则误删：' + q.slice(-12), JSON.stringify(p.plan.units) === JSON.stringify(['d.men.pressure', 'd.marriage', 'c.warm']) && p.text.includes('量力而行、双向付出'), `${p.plan.units} ${p.text.length}字`);
}
for (const q of ['虐待是什么意思', '性骚扰是什么意思', '家暴的法律定义是什么']) {
  const p = planStanceV2({ text: q });
  ok('纯词义/法律定义询问保持静默，不把知识题当情绪干预：' + q, p.text === '' && p.plan.intent === 'none', `${p.plan.intent} ${p.plan.units || []}`);
}
ok('定义之后真的问维权仍会回应，不借词义豁免吞掉求助', planStanceV2({ text: '家暴是什么意思怎么维权' }).text.length > 0);

// 七、回滚开关仍可用；子进程避免当前模块缓存干扰。
const idx = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');
const old = execFileSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(idx).href)}).then(async m=>{await m.stanceWarmup();const t='男女平等怎么看';const d={switches:{stance:true},source:{text:t},matchText:t};const p=m.stanceInjectPlan(d);const s=m.__test.stancePromptText(d)||'';const l=m.stanceLabelText(d)||'';const h=m.plainText(d)||'';console.log(JSON.stringify({chars:s.length+l.length+h.length,core:p.core}));})`], { env: { ...process.env, ADL_STANCE_ENGINE: 'legacy' }, encoding: 'utf8', timeout: 30000 });
const oldR = JSON.parse(old.trim().split('\n').pop());
ok('ADL_STANCE_ENGINE=legacy 回到旧选择器', oldR.core !== 'v2' && oldR.chars > 1000, JSON.stringify(oldR));

if (fails.length) {
  console.log(`FAIL ${fails.length} / PASS ${pass}`);
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log(`ALL PASS ${pass} · stance-v2 ${STANCE_V2_VERSION} · ${Object.keys(STANCE_V2_UNITS).length} units`);
