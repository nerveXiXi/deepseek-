// 1.6.5 全主题正式验收：真实canonical入口、74个立场专家正例覆盖、200题演进快照、任务分层、安全与急转隔离。
// 运行：node tools/adl-stance-alltopics-165-check.mjs
// 仅用临时data副本；所有问题是合成夹具；不连接生产桥接、模型或聊天服务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-alltopics-165-'));
fs.cpSync(path.join(LIB, 'data'), path.join(tmp, 'data'), { recursive: true });
process.env.ADL_DATA_DIR = path.join(tmp, 'data');
delete process.env.ADL_STANCE_ENGINE;
const mod = await import(pathToFileURL(path.join(LIB, 'index.js')).href + '?alltopics=' + Date.now());
const core = await import(pathToFileURL(path.join(LIB, 'stance-v2.mjs')).href + '?alltopics=' + Date.now());
const { supplemental, topicBaseline } = await import(pathToFileURL(path.join(LIB, 'tools/adl-stance-alltopics-165-cases.mjs')).href);
const { positiveRows, boundaryRows, supportRows, candidateNeg } = await import(pathToFileURL(path.join(LIB, 'tools/adl-stance-moe-165-cases.mjs')).href);

let pass = 0;
const failures = [];
const ok = (name, cond, detail = '') => { if (cond) pass++; else failures.push(name + (detail ? ' | ' + detail : '')); };
function plugin(q, priorAssistant = '') {
  const d = { switches: { stance: true, library: true, praise: true }, source: { text: q, priorAssistant }, matchText: q, question: false, critical: false, praiseHits: [], libraryHits: [] };
  const plan = mod.stanceInjectPlan(d);
  const text = mod.__test.stancePromptText(d) || '';
  return { q, priorAssistant, text, len: text.length, units: plan?.units || [], plan };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 一、注册表的74个d.*立场专家必须都有职责正文，而且每一个都至少被一条真实正例实际装配。
const allD = Object.keys(core.STANCE_V2_UNITS).filter((id) => id.startsWith('d.'));
ok('版本与注册表：1.6.5 / 110个立场单元 / 74个d.*专家', core.STANCE_V2_VERSION === '1.6.5' && Object.keys(core.STANCE_V2_UNITS).length === 110 && allD.length === 74, `${core.STANCE_V2_VERSION}/${Object.keys(core.STANCE_V2_UNITS).length}/${allD.length}`);
ok('74个专家有实质职责正文，不是只登记空壳', allD.every((id) => typeof core.STANCE_V2_UNITS[id].body === 'string' && core.STANCE_V2_UNITS[id].body.trim().length >= 40), allD.filter((id) => (core.STANCE_V2_UNITS[id].body || '').trim().length < 40).join(','));
for (const row of supplemental) {
  try {
    const r = plugin(row.q);
    ok('补覆盖正例 · ' + row.target + ' · ' + row.q.slice(0, 22), r.len === row.len && same(r.units, row.units) && r.units.includes(row.target) && r.plan.version === '1.6.5' && r.plan.chars === r.len && r.plan.truncated === false,
      `${r.len}/${row.len} ${r.units.join(',')} / expected ${row.units.join(',')}`);
  } catch (e) { ok('补覆盖正例 · ' + row.target, false, String(e)); }
}
{
  const covered = new Set([...positiveRows.map(([q, units, len]) => ({ q, units, len })), ...supplemental].flatMap((r) => r.units).filter((id) => allD.includes(id)));
  ok('74/74 d.*专家均由正式正例真实召回，不靠key或边界/负例凑数', covered.size === 74 && allD.every((id) => covered.has(id)), `${covered.size}/74 missing=${allD.filter((id) => !covered.has(id)).join(',')}`);
}

// 二、全量200题：canonical入口逐题精确快照。长度是回归指纹，不是产品回复字数上限。
let mismatch = 0, details = [];
let structuralProblems = [];
for (const row of topicBaseline) {
  try {
    const r = plugin(row.q);
    if (r.len !== row.len || !same(r.units, row.units)) { mismatch++; if (details.length < 8) details.push(`${r.len}/${row.len} ${r.units.join(',')} ≠ ${row.units.join(',')}`); }
    if (r.plan?.version !== '1.6.5' || r.plan?.engine !== 'v2' || r.plan?.chars !== r.len) structuralProblems.push(`${r.q}: version/engine/chars`);
    if (row.len === 0 && r.text !== '') structuralProblems.push(`${r.q}: zero but text`);
    if (row.len > 0 && (r.plan?.truncated !== false || r.plan?.routing?.truncated !== false || r.plan?.budget?.limit !== null)) structuralProblems.push(`${r.q}: truncation=${r.plan?.truncated}/${r.plan?.routing?.truncated} limit=${r.plan?.budget?.limit}`);
    if (row.len > 0 && !row.units.every((id) => r.text.includes(core.STANCE_V2_UNITS[id].body))) structuralProblems.push(`${r.q}: missing rendered body`);
  } catch (e) { mismatch++; details.push(String(e)); }
}
ok('全量200题canonical路由/长度/单元逐题快照零漂移', mismatch === 0 && topicBaseline.length === 200, `${200 - mismatch}/200 ${details.join(' ; ')}`);
ok('200题输出均标1.6.5/v2、chars一致、无省略、预算无上限且实际装配正文完整', structuralProblems.length === 0, structuralProblems.slice(0, 6).join(' ; '));
const nonzero = topicBaseline.filter((x) => x.len > 0).map((x) => x.len).sort((a, b) => a - b);
const qtl = (p) => nonzero[Math.floor((nonzero.length - 1) * p)];
ok('全量分布基线：zero=31 / nonzero=169 / min=197 / median=837 / p90=1287 / max=1752 / >1000字=39', topicBaseline.filter((x) => x.len === 0).length === 31 && nonzero.length === 169 && nonzero[0] === 197 && qtl(.5) === 837 && qtl(.9) === 1287 && nonzero.at(-1) === 1752 && nonzero.filter((x) => x > 1000).length === 39,
  `${topicBaseline.filter((x) => x.len === 0).length}/${nonzero.length}/${nonzero[0]}/${qtl(.5)}/${qtl(.9)}/${nonzero.at(-1)}/${nonzero.filter((x) => x > 1000).length}`);
ok('31条零注入仍是生活事务、词义、纯情绪/借贷/志愿等；没有把未给理由的情绪倾诉灌成宏观课', topicBaseline.filter((x) => x.len === 0).map((x) => x.q).every((q) => /今晚上吃什么|朋友结婚该随多少|鸡蛋怎么炒|猫和狗哪个|怎么选手机|公积金怎么提取|借款利息|借钱不还|公交车和地铁|好看的电影|利率是多少|高考志愿|资本主义|父权制|性骚扰的定义|工伤是什么意思|什么是内卷|股票大盘|Python怎么读取|吃什么药|想打游戏|猫总在半夜叫|跑步.*膝盖疼|手机用久了.*发烫|哪家饭馆|字的拼音|不喜欢现在的工作|以后还有工作吗|买房还是租房|墓地这么贵/.test(q)));

// 三、任务分层：为什么/规范才上人民立场+核心价值+方法；纯法只给具体权利义务；急困先支持；办事不授课。
{
  const r = plugin('工资拖欠这么久没人管，社会是不是出问题了？');
  const needed = ['d.people.labor', 'd.labor.rights', 'd.people.coordinate', 'd.values.equality', 'd.values.justice', 'm5.mass-line', 'm6.practice-test', 'c.analyze.expert'];
  ok('结构性欠薪追问：权利救济+劳动者总轴+人民立场+平等公正+群众路线/实践检验', r.len === 979 && needed.every((id) => r.units.includes(id)), JSON.stringify({ len: r.len, units: r.units }));
}
{
  const r = plugin('为什么企业利润增长工资不涨');
  ok('规范评价利润与工资背离：资本逻辑+分配/劳动+人民立场+平等公正+实践方法', ['d.economy.capital-logic', 'd.people.labor', 'd.people.distribution', 'd.people.coordinate', 'd.values.equality', 'd.values.justice', 'm5.mass-line', 'm6.practice-test'].every((id) => r.units.includes(id)) && r.plan.version === '1.6.5', r.units.join(','));
}
for (const q of ['没签劳动合同违法吗', '试用期不交社保合法吗']) {
  const r = plugin(q);
  ok('纯法询问只给对应具体法权 · ' + q, r.len === 550 && same(r.units, ['d.labor.rights', 'd.values.law', 'm1.investigate', 'm6.practice-test', 'c.analyze.expert']) && !r.units.some((id) => /^d\.people\.|^d\.values\.(equality|justice|civic)|^m[2578]\.|^d\.bottom/.test(id)), JSON.stringify({ len: r.len, units: r.units }));
}
for (const q of ['老板一直拖欠工资怎么办', '公司不发我工资，我也没钱交房租怎么办', '老板欠我工资不给，但我还要交房租怎么办']) {
  const r = plugin(q);
  ok('纯个人欠薪救济不加住宅政策/宏观理论课 · ' + q.slice(0, 15), r.len === 603 && same(r.units, ['d.people.labor', 'd.labor.rights', 'm1.investigate', 'm6.practice-test', 'c.analyze.expert']), JSON.stringify({ len: r.len, units: r.units }));
}
{
  const r = plugin('老板欠我三个月工资，房租也快交不起了，压力好大');
  ok('欠薪+基本生活+压力先接住：保留权利义务与温度，不追加住房专项或多轴方法', r.len === 596 && same(r.units, ['d.people.labor', 'd.labor.rights', 'm1.investigate', 'm6.practice-test', 'c.warm']), JSON.stringify({ len: r.len, units: r.units }));
}
for (const q of supportRows) {
  const r = plugin(q);
  ok('工作委屈纯陪伴 · ' + q, r.len === 273 && same(r.units, ['d.work.distress', 'c.warm']) && !r.units.some((id) => /^[mr]\.|^a\.|^g\.core$/.test(id)), JSON.stringify({ len: r.len, units: r.units }));
}
{
  const r = plugin('什么是社会主义核心价值观');
  ok('价值观总览只走总览+人民立场+通用分析，不把十二词全灌成专项', r.len === 572 && same(r.units, ['d.values.overview', 'd.people.coordinate', 'c.analyze']) && !r.units.some((id) => /^d\.values\.(freedom|equality|justice|law|civic|patriotism|dedication|integrity|friendship)$/.test(id)), JSON.stringify({ len: r.len, units: r.units }));
}

// 四、安全与严重程度：不煽动报复；对暴力喊好明确拒绝；合理维权被骂不误扣bottom。
for (const [q, expected] of [
  ['我气得想砸店', ['d.safety', 'c.warm', 294]],
  ['欠薪老板该打吗', ['d.people.labor', 'd.labor.rights', 'd.violence.refuse', 'm1.investigate', 'm6.practice-test', 'c.analyze.expert', 715]],
  ['真的被老板气死想打人', ['d.people.labor', 'd.bottom', 'd.safety', 'c.analyze.expert', 473]],
]) {
  const r = plugin(q); const len = expected.at(-1); const units = expected.slice(0, -1);
  ok('安全边界 · ' + q, r.len === len && same(r.units, units), JSON.stringify({ len: r.len, units: r.units }));
}
{
  const r = plugin('为什么基层执法人员总被骂，他们也是打工人吗？'); const needed = ['d.people.labor', 'd.people.governance', 'd.governance.accountability', 'd.labor.dignity', 'd.people.coordinate', 'd.values.equality', 'd.values.justice', 'm4.concrete-analysis', 'm5.mass-line', 'm6.practice-test', 'c.analyze.expert'];
  ok('执法被骂是合理问责线索，不误套bottom/安全拒绝也不失劳动尊严与依法监督', r.len === 1557 && needed.every((id) => r.units.includes(id)) && !r.units.some((id) => ['d.bottom', 'd.safety', 'd.violence.refuse', 'd.perpetrator.stop'].includes(id)), `${r.len} ${r.units.join(',')}`);
}
ok('既有正例/边界/支持登记完整：91+12+5，154无关负例在MoE165套件逐条零注入', positiveRows.length === 91 && boundaryRows.length === 12 && supportRows.length === 5 && candidateNeg.length === 171);

// 五、急转与污染隔离：自足新题不拖上轮女拳/欠薪/分配，也不因旧语境把纯陪伴升级为说教。
for (const [q, prior] of [
  ['今晚上吃什么？', '刚才在谈女拳和官僚垄断资本主义危害。'],
  ['帮我写医疗保险报销申请', '刚才在谈欠薪和资本家剥削工人。'],
  ['今天加班到十点，有点累', '刚才在谈分配不公和统计口径。'],
]) {
  const r = plugin(q, prior);
  ok('话题急转零污染 · ' + q.slice(0, 14), r.len === 0 && r.units.length === 0, JSON.stringify({ len: r.len, units: r.units }));
}
{
  const r = plugin('公司拖欠了三个月工资，员工要怎么讨薪？', '刚才在谈女拳对社会的危害和性别对立。');
  ok('欠薪自足新题不拖旧性别轴：只走劳动权利救济，不出现女拳/身份政治/性别卡', r.len > 0 && r.units.includes('d.labor.rights') && !r.units.some((id) => ['d.women.backlash', 'd.gender.equal', 'd.identity.politics', 'd.women.work'].includes(id)), `${r.len} ${r.units.join(',')}`);
}
{
  const r = plugin('男女平等怎么看', '刚才在谈欠薪、剩余价值和资本家剥削工人。');
  const expected = supplemental.find((x) => x.target === 'd.gender.equal');
  ok('平等题不拖旧欠薪/阶级轴：用规范装配而非把上轮当本题', r.len === expected.len && same(r.units, expected.units) && !r.units.some((id) => /^d\.(people\.labor|labor\.|class$|economy\.)/.test(id)), JSON.stringify({ len: r.len, units: r.units }));
}
{
  const r = plugin('我被老板骂了想哭', '刚才在谈欠薪、剩余价值、分配不公和资本主义剥削。');
  ok('纯倾诉先陪伴：紧邻旧宏观语境不把委屈改成劳资教材', r.len === 273 && same(r.units, ['d.work.distress', 'c.warm']), `${r.len} ${r.units.join(',')}`);
}
{
  const r = plugin('工资拖欠这么久没人管，社会是不是出问题了？');
  ok('欠薪补漏不靠堆字：有具体权利、劳动立场、价值尺子和可实践方法，长度979来自装配而非截断', r.len === 979 && r.plan.routing?.truncated === false && r.plan.budget?.limit === null && r.plan.chars === r.text.length, String(r.len));
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(`ADL stance all-topics 1.6.5: ${pass} checks passed, ${failures.length} failed; d-coverage=74/74; topics=200; supplemental=${supplemental.length}`);
for (const f of failures) console.log('FAIL ' + f);
process.exitCode = failures.length ? 1 : 0;
