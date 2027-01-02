// 1.6.5 全主题立场路由正式回归（由1.6.5完整夹具迁移并新增系统装配期望）：真实canonical插件入口 + 可选真实bridge.stanceLine。
// 运行：node tools/adl-stance-moe-164-check.mjs
// 只在临时数据副本运行；不启动网关、不调用模型、不连QQ、不读写真实用户状态。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { positiveRows, boundaryRows, supportRows, candidateNeg } from './adl-stance-moe-165-cases.mjs';

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = path.dirname(LIB);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-moe-165-'));
const dataDir = path.join(tmp, 'data');
fs.cpSync(path.join(LIB, 'data'), dataDir, { recursive: true });
process.env.ADL_DATA_DIR = dataDir;
delete process.env.ADL_STANCE_ENGINE;

const mod = await import(pathToFileURL(path.join(LIB, 'index.js')).href + '?moe165=' + Date.now());
const core = await import(pathToFileURL(path.join(LIB, 'stance-v2.mjs')).href + '?moe165=' + Date.now());
const pkg = JSON.parse(fs.readFileSync(path.join(LIB, 'package.json'), 'utf8'));
let pass = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) pass += 1;
  else failures.push(name + (detail ? ' | ' + detail : ''));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function plugin(text, priorAssistant = '', extra = {}) {
  const d = {
    switches: { stance: true, library: true, praise: true },
    source: { text, priorAssistant }, matchText: text, question: false, critical: false,
    praiseHits: [], libraryHits: [], ...extra,
  };
  const plan = mod.stanceInjectPlan(d);
  const injected = mod.__test.stancePromptText(d) || '';
  return { text: injected, len: injected.length, units: plan.units || [], plan };
}
const expertHeader = (id) => {
  const m = String(core.STANCE_V2_UNITS[id]?.body || '').match(/^【([^】]+)】/);
  return m ? m[0] : '';
};
function rendered(result, units) {
  return units.every((id) => expertHeader(id) && result.text.includes(expertHeader(id)));
}

const NEW_EXPERTS = [
  'd.labor.rights', 'd.labor.dignity', 'd.labor.platform',
  'd.livelihood.health', 'd.livelihood.education', 'd.livelihood.elders', 'd.livelihood.housing', 'd.livelihood.care',
  'd.governance.accountability', 'd.public.information', 'd.public.privacy', 'd.economy.marketpower',
  'd.economy.financialfairness', 'd.tech.generative', 'd.public.innovation', 'd.public.science', 'd.culture.accountability',
  'd.gender.paygap', 'd.men.care', 'd.gender.norms', 'd.gender.autonomy', 'd.gender.essentialism', 'd.gender.sonpreference',
  'd.history.material', 'd.values.patriotism', 'd.values.dedication', 'd.values.integrity', 'd.values.friendship',
  'd.class.consciousness', 'd.marriage.property', 'd.economy.capital-logic',
];
const MAO_METHODS = [
  'm1.investigate', 'm2.main-contradiction', 'm3.main-aspect', 'm4.concrete-analysis', 'm5.mass-line',
  'm6.practice-test', 'm7.balance', 'm8.class-analysis',
];

ok('版本：内核/包/客户端为1.6.5且单元数为110', core.STANCE_V2_VERSION === '1.6.5' && pkg.version === '1.6.5'
  && fs.readFileSync(path.join(LIB, 'client.js'), 'utf8').includes("PLUGIN_VERSION = '1.6.5'")
  && Object.keys(core.STANCE_V2_UNITS).length === 110,
`${core.STANCE_V2_VERSION} / ${pkg.version} / ${Object.keys(core.STANCE_V2_UNITS).length}`);

// 一、91道相关正题：真实插件入口。精确锁定当前已审阅装配，既查召回也查不夹带无关打法/兜底。
const seenExperts = new Set();
const methodCounts = new Map();
let multiRows = 0;
for (const [q, expected, baselineLen] of positiveRows) {
  const r = plugin(q);
  const p = r.plan;
  const routingIds = (p.routing?.experts || []).map((h) => h.id);
  for (const id of routingIds) seenExperts.add(id);
  for (const id of r.units) if (/^(?:m[1-8]\.|r[1-4]\.)/.test(id)) methodCounts.set(id, (methodCounts.get(id) || 0) + 1);
  if (r.units.includes('d.multi')) multiRows += 1;
  ok('正题装配 · ' + q.slice(0, 24),
    same(r.units, expected) && r.len === baselineLen
    && p.engine === 'v2' && p.version === '1.6.5' && p.version === core.STANCE_V2_VERSION
    && p.chars === r.len && p.truncated === false && p.budget?.limit === null
    && p.budget?.used === r.len && p.budget?.mode === 'effect-first-no-truncation'
    && p.routing?.engine === 'moe-expert-router' && routingIds.length > 0 && p.routing.experts.every((h) => h.score >= 2 && h.axis && h.reason)
    && rendered(r, r.units) && !r.units.some((id) => /^(?:a\.|g\.)/.test(id)),
    `${r.units} / ${r.len}≠${baselineLen} routing=${routingIds}`);
}
ok('31个新专家全部被canonical实际召回，不是只有注册表条目', NEW_EXPERTS.length === 31 && NEW_EXPERTS.every((id) => seenExperts.has(id)),
  NEW_EXPERTS.filter((id) => !seenExperts.has(id)).join(','));
ok('八枚毛式/通用分析方法与举一反三/真取舍条件调用：正题全部实际出现', MAO_METHODS.every((id) => (methodCounts.get(id) || 0) > 0)
  && ['r3.1.subject', 'r3.2.conclusion', 'r3.3.level', 'r3.4.boundary', 'r4.tradeoff'].every((id) => (methodCounts.get(id) || 0) > 0),
  JSON.stringify(Object.fromEntries(methodCounts)));
ok('多轴不按卡片数量乱加：91题仅8个真实交叉实例挂d.multi（新增科学×医疗信任、阶层×金融公平两组真实交叉）', multiRows === 8, String(multiRows));

// 二、邻近边界：不是一律静默，确实相关的日常问法按证据给细专家，不抢成66字“自己人”或泛论。
for (const [q, expected, baselineLen] of boundaryRows) {
  const r = plugin(q);
  ok('近邻边界 · ' + q,
    same(r.units, expected) && r.len === baselineLen && r.plan.engine === 'v2' && r.plan.version === '1.6.5'
    && r.plan.routing?.engine === 'moe-expert-router' && r.plan.routing.experts.length > 0
    && r.plan.routing.experts.every((h) => h.id.startsWith('d.') && h.score >= 2)
    && rendered(r, r.units) && !r.units.includes('a.ally.head') && !r.units.includes('g.core'),
    `${r.units} / ${r.len}`);
}
const boundaryText = boundaryRows.map(([q]) => q);
ok('精度语义：重男轻女解释题不自动当即时暴力；同工、照顾者和兴趣边界拿对专家',
  boundaryRows.some(([q, u]) => q === '公司规定996合法吗' && u.includes('d.labor.dignity'))
  && supportRows.length === 5 && boundaryRows.length === 12 && boundaryText.includes('当好人吃亏怎么办')
  && !plugin('婆婆重男轻女怎么办').units.includes('d.safety'));

// 三、工作情绪宣泄只接住人：5个样本都不得灌立场、方法、行动剧本。
for (const q of supportRows) {
  const r = plugin(q);
  ok('情绪支持非教材 · ' + q,
    same(r.units, ['d.work.distress', 'c.warm']) && r.len === 273 && r.text.includes('先') && r.text.includes('回应')
    && !r.units.some((id) => /^(?:m[1-8]\.|r[1-4]\.|a\.|d\.(?!work\.distress))/.test(id)),
    `${r.units} / ${r.len}`);
}

// 四、不相关压力全集：业务办理、财会税、技术教程、生活偏好、名词同名、影视、普通亲情等必须零注入。
const activeSet = new Set([...boundaryRows.map((row) => row[0]), ...supportRows]);
const unrelated = candidateNeg.filter((q) => !activeSet.has(q));
ok('候选分类守恒：171候选=154不相关+12立场边界+5情绪支持', candidateNeg.length === 171 && unrelated.length === 154,
  `${candidateNeg.length}/${unrelated.length}`);
for (const q of unrelated) {
  const r = plugin(q);
  const direct = core.planStanceV2({ text: q });
  ok('无关零注入 · ' + q.slice(0, 22),
    r.len === 0 && r.units.length === 0 && r.text === '' && r.plan.engine === 'v2' && r.plan.version === '1.6.5'
    && r.plan.budget === undefined && direct.text === '' && direct.plan.units.length === 0,
    `canonical ${r.len}/${r.units} direct ${direct.text.length}/${direct.plan.units}`);
}

// 五、上下文边界：只给真正省略的拆句补最近本人窗口；自足短题不能拿旧彩礼；旧助手也不能污染自足长题。
function turnFromMessages(texts) {
  const messages = texts.map((text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }));
  const ctx = { get(name) { return name === 'sessions' ? { get(id) { return id === 'moe165-fixture' ? { id, deriveMessages: () => messages } : undefined; } } : undefined; } };
  return mod.__test.computeSessionPromptSource(ctx, 'moe165-fixture');
}
{
  const src = turnFromMessages(['那个', '你说的彩礼', '到底给多少']);
  const d = { switches: { stance: true, library: true, praise: true }, source: src, matchText: src.text, question: false, critical: false, praiseHits: [], libraryHits: [] };
  const plan = mod.stanceInjectPlan(d);
  ok('拆句追问canonical：到底给多少接回最近本人“彩礼”，不再零字/泛泛兜底',
    src.text === '到底给多少' && src.recent.includes('彩礼') && same(plan.units, ['d.marriage', 'm4.concrete-analysis', 'm7.balance', 'c.analyze.expert'])
    && plan.routing?.contextUsed === true, `${src.text} → ${plan.units}`);
}
{
  const src = turnFromMessages(['刚才谈彩礼到底给多少', '今晚吃什么']);
  const d = { switches: { stance: true, library: true, praise: true }, source: src, matchText: src.text, question: false, critical: false, praiseHits: [], libraryHits: [] };
  const plan = mod.stanceInjectPlan(d);
  ok('自足短题不吸旧题：紧邻上文是彩礼，今晚吃什么仍零注入', plan.units.length === 0 && (plan.chars || 0) === 0 && mod.__test.stancePromptText(d) === '', String(plan.units));
}
{
  const r = plugin('女方要房产加名过分吗', '刚才在谈官僚垄断资本和统计口径，劳动者收益被占有。');
  ok('旧助手重话题不污染自足新题：房产加名只走婚房财产专家，不沾阶级/统计',
    same(r.units, positiveRows.find(([q]) => q === '女方要房产加名过分吗')?.[1] || [])
    && r.units.includes('d.marriage.property') && !r.units.includes('d.class') && !r.units.includes('d.people.distribution'),
    String(r.units));
}
{
  const r = plugin('到底给多少', '', { source: { text: '到底给多少', recent: '刚才谈彩礼到底给多少', priorAssistant: '' } });
  const bad = core.planStanceV2({ text: '今晚吃什么', userContext: '刚才谈彩礼到底给多少' });
  ok('userContext由入口筛选且内核二次校验：入口路径可召回省略追问，绕过入口也不能把旧题灌给自足短题',
    bad.text === '' && bad.plan.units.length === 0 && r.units.includes('d.marriage') && r.plan.routing?.contextUsed === true,
    `bad=${bad.plan.units} good=${r.units}`);
}

// 六、相关宽题不截断：501字问题实际选32专家、15关系轴、8806字仍完整交付；旧2400预算只属于legacy/自定义。
const broad = '请做一份综合政策评估：一是孕期女职工被降薪后遭外包公司辞退，生育津贴和托育费、医药费让人喘不过气；二是孩子上学遇到学区房、中考分流和教育内卷，农村留守老人看病难、养老金差距大，公立养老院却不愿去。三是企业强制员工放弃社保、要求996无偿加班，利润上涨但工资不涨；平台用算法和抽成把骑手商家困住，还搞二选一垄断。四是App偷收个人信息、大数据杀熟，反转新闻、流量造谣和网暴不断，官员形象工程、捐款账目不清，政府该怎样监管推荐算法？五是污染企业把成本转嫁居民，极端天气谁负责，战争平民伤亡为何不能正当化，强国欺负小国算不算霸权？六是AI抢工作和深度伪造色情图如何追责，技术封锁能否逼自主创新，为什么有人信偏方不信医生？七是劣迹艺人能否复出，穷人被催收和富人欠巨款公平吗，资本家宁倒牛奶不给穷人怎么看，为什么有人骂资本又追首富？八是彩礼和房产加名、同工同酬、男性育儿、丧偶式育儿、生育自主与重男轻女，规矩和机会怎样才公平？九是为什么要依法治国、追求共同富裕，爱国和批评国家矛盾吗，自由和纪律、效率和公平什么关系，诚信、敬业、友善的边界在哪里？请按主要矛盾、具体调查、实践后果和分层方法回答，给能执行的下一步。';
{
  const r = plugin(broad);
  const p = r.plan;
  const expectedAxes = ['technology', 'labor', 'governance', 'ecology', 'international', 'gender', 'political-economy', 'livelihood', 'information', 'data', 'market', 'finance', 'science', 'culture', 'values'];
  const lateExperts = ['d.labor.dignity', 'd.values.dedication', 'd.values.friendship', 'd.values.tension', 'd.economy.capital-logic'];
  ok('相关宽题不截断：canonical完整8806字 > 旧2400预算且无省略',
    r.len === 8806 && r.len > 2400 && p.chars === r.len && p.truncated === false && p.routing?.truncated === false
    && p.budget?.limit === null && p.budget?.mode === 'effect-first-no-truncation' && p.budget?.used === r.len
    && r.units.includes('c.analyze.structural') && r.text.endsWith(core.STANCE_V2_UNITS['c.analyze.structural'].body) && rendered(r, r.units),
    `${r.len} chars=${p.chars} truncated=${p.truncated}/${p.routing?.truncated} budget=${JSON.stringify(p.budget)}`);
  ok('宽题广度有证据：45专家（细粒度与旧结构协同接管）覆盖15关系轴，新增/旧专家与边界方法都真正装配',
    p.routing?.experts?.length === 45 && expectedAxes.every((x) => p.routing.axes.includes(x))
    && lateExperts.every((id) => p.routing.experts.some((h) => h.id === id) && r.units.includes(id))
    && r.units.includes('d.multi') && ['r3.1.subject', 'r3.3.level', 'r3.4.boundary', 'r4.tradeoff'].every((id) => r.units.includes(id))
    && p.engine === 'v2' && p.version === '1.6.5',
    `${p.routing?.experts?.length} experts / axes ${p.routing?.axes}`);
  const compact = plugin(broad, '', { compact: true });
  ok('compact只记请求不裁宽题：任意长宽相关上下文仍完整交付同一正文', compact.len === r.len && compact.text === r.text
    && compact.plan.budget.compactRequested === true && compact.plan.budget.limit === null && compact.plan.truncated === false,
    `${compact.len}/${r.len}`);
}

// 七、真实桥接入口（SurfCore bridge.stanceLine 的现源码提取；独立运行没有该夹具时只跳过此段）。
const bridgeLib = path.join(WORK, 'lib-bridge-stance-v2.mjs');
if (fs.existsSync(bridgeLib)) {
  process.chdir(WORK);
  const { bridgeV2 } = await import(pathToFileURL(bridgeLib).href + '?moe165=' + Date.now());
  const originalPlan = globalThis.planStanceV2;
  let captured = null;
  globalThis.planStanceV2 = (input) => { const result = originalPlan(input); captured = { input, result }; return result; };
  const bridge = (messages) => {
    captured = null;
    globalThis.__v2Msgs = messages.slice();
    const text = bridgeV2.stanceLine('private:moe165-fixture') || '';
    return { text, len: text.length, units: captured?.result?.plan?.units || [], plan: captured?.result?.plan, input: captured?.input };
  };
  {
    const b = bridge([{ isSelf: false, text: '那个' }, { isSelf: false, text: '你说的彩礼' }, { isSelf: false, text: '到底给多少' }]);
    ok('QQ桥接真实入口拆句追问：紧邻本人“彩礼”接回婚姻成本专家',
      same(b.units, ['d.marriage', 'm4.concrete-analysis', 'm7.balance', 'c.analyze.expert']) && b.len === 421
      && b.input?.userContext === '那个 你说的彩礼' && b.text.includes('量力而行、双向付出'), `${b.len}/${b.units}/${b.input?.userContext}`);
  }
  {
    const b = bridge([{ isSelf: true, text: '刚才在谈官僚垄断资本，企业利润高还能转移矛盾。' }, { isSelf: false, text: '今晚吃什么？' }]);
    ok('QQ桥接静默：紧邻旧助手谈资本，晚餐问题仍零注入', b.text === '' && b.len === 0 && b.units.length === 0 && b.input?.userContext === '', `${b.len}/${b.units}`);
  }
  {
    const b = bridge([{ isSelf: false, text: '工作委屈憋屈' }]);
    ok('QQ桥接情绪：不再被ally_lite截成66字，完整给支持卡和温度', same(b.units, ['d.work.distress', 'c.warm']) && b.len === 273
      && !b.text.includes('【回应·自己人】'), `${b.len}/${b.units}`);
  }
  {
    const b = bridge([{ isSelf: false, text: '女方要房产加名过分吗' }]);
    ok('QQ桥接窄题：盟友轻量标签不吞婚房财产专家', same(b.units, ['d.marriage.property', 'm1.investigate', 'm4.concrete-analysis', 'm7.balance', 'c.analyze.expert'])
      && b.len === 599 && !b.text.includes('【回应·自己人】'), `${b.len}/${b.units}`);
  }
  {
    const b = bridge([{ isSelf: false, text: broad }]);
    const p = plugin(broad);
    ok('QQ桥接宽题：真实入口同样完整输出8806字，45专家/15轴/不截断',
      b.len === p.len && b.len === 8806 && b.text === p.text && same(b.units, p.units) && b.plan?.truncated === false
      && b.plan?.routing?.experts?.length === 45 && b.plan?.routing?.truncated === false,
      `${b.len}/${p.len}/${b.units.length}`);
  }
  for (const name of ['tmp-bridge-stance.mjs', 'tmp-bridge-stance-v2.mjs']) { try { fs.rmSync(path.join(WORK, name), { force: true }); } catch {} }
} else {
  console.log('桥接段跳过：独立发布包内不含工作区实时提取夹具；核心/canonical 275项（含宽题与预算）仍已完整验证。');
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(`ADL MoE stance 1.6.5: ${pass} checks passed, ${failures.length} failed; relevant=${positiveRows.length + boundaryRows.length}, support=${supportRows.length}, unrelated-zero=${unrelated.length}`);
for (const f of failures) console.log('FAIL ' + f);
if (failures.length) process.exitCode = 1;
