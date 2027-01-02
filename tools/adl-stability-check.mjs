#!/usr/bin/env node
// 1.6.3 stability regression. All writes are confined to fresh copies under os.tmpdir().
// Embedding/HTTP dependencies are in-process fakes; no model or external service is contacted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-stability-check-'));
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
  const dir = path.join(tmp, name, 'data');
  fs.cpSync(path.join(root, 'data'), dir, { recursive: true });
  chmodTree(dir);
  return dir;
};
const loadFresh = async (dataDir) => {
  process.env.ADL_DATA_DIR = dataDir;
  return import(pathToFileURL(path.join(root, 'index.js')).href + '?stability=' + (++nonce));
};
const jsonResponse = (status, value) => ({ ok: status >= 200 && status < 300, status, json: async () => value });
const allOn = { stance: true, library: true, praise: true };

try {
  oldData = process.env.ADL_DATA_DIR;
  process.env.ADL_STRICT = '0';
  process.env.ADL_SHARED_STANCE = path.join(tmp, 'no-external-stance.md');
  const realFetch = globalThis.fetch;

  // ── 跨实例读改写不丢更新 ────────────────────────────────────────────────
  {
    const dir = freshData('shared-text');
    const A = await loadFresh(dir);
    const B = await loadFresh(dir);
    const a = A.__test, b = B.__test;
    const list0 = b.praiseList();
    a.savePraise({ term: '跨实例甲词163', body: '甲正文163', aliases: '' });
    check(b.praiseList().some((e) => e.term === '跨实例甲词163'), 'B 已缓存旧夸赞库，A 保存后 B 自动重读');
    b.savePraise({ term: '跨实例乙词163', body: '乙正文163', aliases: '' });
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'praise-store.json'), 'utf8'));
    const terms = disk.entries.filter((e) => e.custom && !e.deleted).map((e) => e.term);
    check(terms.includes('跨实例甲词163') && terms.includes('跨实例乙词163'), '两个独立实例先后保存的夸赞词都在磁盘');
    check(disk.entries.length >= list0.length, '旧实例写入没有以空缓存覆盖已有名单');

    const preSearch = b.search('跨实例自建甲163', '', 10, 0);
    check(!preSearch.items.some((e) => e.term === '跨实例自建甲163'), 'B 预热未命中的自建搜索缓存');
    a.saveLibrary({ term: '跨实例自建甲163', pre2012: '甲词的自建解释', distorted: '甲曲解', guard: '看行为', aliases: '' });
    check(b.search('跨实例自建甲163', '', 10, 0).items.some((e) => e.term === '跨实例自建甲163'), 'A 自建保存后 B 的旧搜索缓存自动失效');
    b.saveLibrary({ term: '跨实例自建乙163', pre2012: '乙词的自建解释', distorted: '', guard: '看事实', aliases: '' });
    const libDisk = JSON.parse(fs.readFileSync(path.join(dir, 'library-store.json'), 'utf8'));
    const libTerms = libDisk.entries.filter((e) => !e.deleted).map((e) => e.term);
    check(libTerms.includes('跨实例自建甲163') && libTerms.includes('跨实例自建乙163'), '两个实例的自建词都保留');

    a.writeSwitches({ scope: 'global', switches: allOn });
    const pc = (text) => ({ get(name) {
      if (name !== 'sessions') return undefined;
      return { get: (id) => id === 's' ? { deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }] } : undefined };
    } });
    check(!b.getPromptData(pc('跨实例丙词163'), 's').praiseHits.some((e) => e.term === '跨实例丙词163'), 'B 先缓存未命中提示快照');
    a.savePraise({ term: '跨实例丙词163', body: '丙正文163', aliases: '' });
    check(b.getPromptData(pc('跨实例丙词163'), 's').praiseHits.some((e) => e.term === '跨实例丙词163'), 'A 保存后 B 的同一句话提示缓存失效并重算');
    const before = b.activePraiseCount();
    b.savePraise({ term: '跨实例计数词163', body: '计数正文', aliases: '' });
    check(b.activePraiseCount() === before + 1, '新增自定义夸赞词使可见计数 +1');
    b.deletePraise('跨实例计数词163');
    check(b.activePraiseCount() === before, '删除后可见计数回退且不把墓碑算进去');
  }

  // ── 慢 embedding 期间的新保存不漏词，坏响应不写坏缓存 ───────────────────
  {
    const dir = freshData('vector-drain-custom');
    const mod = await loadFresh(dir);
    const t = mod.__test;
    const dim = t.loadVectors().dim;
    check(dim > 0, '隔离副本的基础向量维度可读');
    let firstResolve = null;
    const sent = [];
    const vectorsFor = (texts, salt) => texts.map((_, j) => Array.from({ length: dim }, (_, i) => i === (salt + j) % dim ? 1 : 0));
    globalThis.fetch = (url, opts) => {
      const body = JSON.parse(opts.body);
      sent.push(body.texts);
      if (sent.length === 1) return new Promise((resolve) => { firstResolve = () => resolve(jsonResponse(200, { ok: true, vectors: vectorsFor(body.texts, 0) })); });
      return Promise.resolve(jsonResponse(200, { ok: true, vectors: vectorsFor(body.texts, sent.length + 3) }));
    };
    try {
      t.savePraise({ term: '并发向量甲163', body: '甲向量正文', aliases: '' });
      const pending = t.syncCustomVectors();
      check(sent.length === 1 && sent[0].length === 1, '首轮回填在第一个 embedding 请求处暂停');
      t.savePraise({ term: '并发向量乙163', body: '乙向量正文', aliases: '' });
      firstResolve();
      const result = await pending;
      check(result.failed === false && result.embedded === 2, '排空结果包含暂停期间新增的词，不是旧单飞答复');
      const names = t.loadCustomVectors().entries.map((e) => e.term);
      check(names.includes('并发向量甲163') && names.includes('并发向量乙163'), '自定义向量落盘同时含甲、乙');
      check(sent.length === 2, '旧快照未写盘，第二轮按最新主库一次补齐');
      // 坏响应拒绝落盘；恢复服务后下一次调用能自愈，而不是沿用错误的空缓存。
      const vecPath = path.join(dir, 'custom-praise-vectors.json');
      const goodRaw = fs.readFileSync(vecPath);
      t.savePraise({ term: '并发向量坏响应163', body: '坏响应正文', aliases: '' });
      globalThis.fetch = async () => jsonResponse(200, { ok: true, vectors: [Array.from({ length: dim }, () => 0)] });
      const failed = await t.syncCustomVectors();
      check(failed.failed === true && failed.pending === true, '全零向量被判失败并标明仍待回填');
      check(Buffer.compare(fs.readFileSync(vecPath), goodRaw) === 0, '失败回填不覆盖此前健康的向量文件');
      globalThis.fetch = async (url, opts) => {
        const body = JSON.parse(opts.body);
        return jsonResponse(200, { ok: true, vectors: vectorsFor(body.texts, 7) });
      };
      const healed = await t.syncCustomVectors();
      check(healed.failed === false && t.loadCustomVectors().entries.some((e) => e.term === '并发向量坏响应163'), '下一次同步重试并补齐先前失败的新词');

      // 旧语义响应不得在保存清缓存后重新占据 semanticCache。
      let releaseQuery;
      let queryCalls = 0;
      globalThis.fetch = (url, opts) => {
        queryCalls += 1;
        if (queryCalls === 1) return new Promise((resolve) => { releaseQuery = () => resolve(jsonResponse(200, { ok: true, vectors: [vectorsFor(['q'], 9)[0]] })); });
        return Promise.resolve(jsonResponse(200, { ok: true, vectors: [vectorsFor(['q'], 9)[0]] }));
      };
      const query = t.semanticSearch('跨实例旧查询探针163');
      check(queryCalls === 1, '语义查询开始并暂停在 embedding 上');
      t.savePraise({ term: '并发查询新增词163', body: '查询期间保存', aliases: '' });
      releaseQuery();
      const semanticResult = await query;
      check(queryCalls === 2, '数据代次改变后旧响应作废并重新真实检索');
      check(semanticResult.vectorCount > 0 && !semanticResult.degraded, '重试结果来自当前索引而非关键词降级');
      await t.semanticSearch('跨实例旧查询探针163');
      check(queryCalls === 2, '只有最新代次结果进入缓存，下一次查询命中它');
    } finally { globalThis.fetch = realFetch; }
  }
  {
    const dir = freshData('vector-drain-library');
    const mod = await loadFresh(dir);
    const t = mod.__test;
    const dim = t.loadVectors().dim;
    let releaseFirst = null;
    const sent = [];
    globalThis.fetch = (url, opts) => {
      const body = JSON.parse(opts.body);
      sent.push(body.texts);
      const vectors = body.texts.map((_, j) => Array.from({ length: dim }, (_, i) => i === (j + sent.length + 1) % dim ? 1 : 0));
      if (sent.length === 1) return new Promise((resolve) => { releaseFirst = () => resolve(jsonResponse(200, { ok: true, vectors })); });
      return Promise.resolve(jsonResponse(200, { ok: true, vectors }));
    };
    try {
      t.saveLibrary({ term: '并发自建甲163', pre2012: '甲自建说明163', distorted: '', guard: '', aliases: '' });
      const pending = t.syncLibraryVectors();
      t.saveLibrary({ term: '并发自建乙163', pre2012: '乙自建说明163', distorted: '', guard: '', aliases: '' });
      releaseFirst();
      const result = await pending;
      check(result.failed === false && result.embedded === 2, '自建词库回填同样排空两轮并保留两条');
      const names = t.loadLibraryVectors().entries.map((e) => e.term);
      check(names.includes('并发自建甲163') && names.includes('并发自建乙163'), '自建向量最终含甲乙');
    } finally { globalThis.fetch = realFetch; }
  }
  {
    const dir = freshData('vector-recover');
    const mod = await loadFresh(dir);
    const t = mod.__test;
    const dim = t.loadVectors().dim;
    for (const [file, load] of [
      ['anti-distortion-vectors.json', t.loadVectors],
      ['custom-praise-vectors.json', t.loadCustomVectors],
      ['library-custom-vectors.json', t.loadLibraryVectors],
    ]) {
      const p = path.join(dir, file);
      let raw;
      if (fs.existsSync(p)) raw = fs.readFileSync(p);
      else {
        // 发布包有意不带用户自建向量，给恢复测试造一份独立有效文件。
        raw = Buffer.from(JSON.stringify({
          version: 1, updatedAt: Date.now(),
          entries: [{ term: '恢复夹具自建词', sig: 'fixture', vector: Array.from({ length: dim }, (_, i) => i === 0 ? 1 : 0) }],
        }));
      }
      fs.writeFileSync(p, raw);
      fs.unlinkSync(p);
      const absent = load();
      check(absent.entries.length === 0 && (file === 'anti-distortion-vectors.json' ? Boolean(absent.error) : !absent.error && !absent.degraded),
        file + '：缺文件按既定语义处理（基础索引降级、可再生的自定义索引为空）');
      fs.writeFileSync(p, raw);
      fs.writeFileSync(p, '{broken-json');
      const bad = load();
      check(bad.entries.length === 0 && Boolean(bad.error), file + '：损坏时仅本次降级');
      fs.writeFileSync(p, raw);
      const fixed = load();
      check(fixed.entries.length > 0 && !fixed.error, file + '：修好后同模块下一次调用自愈');
    }
    check(t.validEmbedding([1, 2], 2) && !t.validEmbedding([0, 0]) && !t.validEmbedding([NaN, 1]) && !t.validEmbedding([1, 2], 3), '向量校验要求有限、非空、非零且维度一致');
  }

  // ── 备份、输入校验与损坏立场自愈 ───────────────────────────────────────
  {
    const dir = freshData('switch-stability');
    // 发布包不带真实开关；给备份夹具一份合法的初始文档，使“三次覆盖”可重复。
    fs.writeFileSync(path.join(dir, 'switch-state.json'), JSON.stringify({
      version: 2, updatedAt: 1700000000000, global: allOn, sessions: {}, locks: {},
    }, null, 2));
    const mod = await loadFresh(dir);
    const t = mod.__test;
    const bk = path.join(dir, '_backup');
    fs.mkdirSync(bk, { recursive: true }); // 新解压包不带历史备份目录，夹具自建空目录
    const oldNames = new Set(fs.readdirSync(bk).filter((n) => n.startsWith('switch-state-')));
    const prior = [];
    for (const value of [true, false, true]) {
      prior.push(JSON.stringify(t.readSwitchDoc().global));
      t.writeSwitches({ scope: 'global', switches: { stance: value } });
    }
    const freshNames = fs.readdirSync(bk).filter((n) => n.startsWith('switch-state-') && !oldNames.has(n));
    check(freshNames.length === 3, '同秒连续三次写入生成三份独立备份，不因同名跳过');
    const savedStates = freshNames.map((n) => JSON.stringify(JSON.parse(fs.readFileSync(path.join(bk, n), 'utf8')).global)).sort();
    equal(savedStates, prior.slice().sort(), '三份备份分别保留每次覆盖前的真实状态');
    const swFile = path.join(dir, 'switch-state.json');
    const beforeInvalid = fs.readFileSync(swFile);
    const invalid = [
      null, [], 'x', { scope: 'global', switches: null }, { scope: 'global', switches: [] },
      { scope: 'global', switches: { stance: 'false' } }, { scope: 'option', option: 'stance', value: 'false' },
      { scope: 'option', option: 'toString', value: true }, { scope: 'lock', sessionId: 's', value: 'false' },
      { scope: 'lock', value: true }, { scope: 'workspaceOption', option: 'praise', sessionIds: ['__proto__'], value: true },
      { scope: 'sessionsOnly', sessionIds: ['constructor'] }, { scope: '__proto__', switches: allOn },
    ];
    for (const payload of invalid) check((() => { try { t.writeSwitches(payload); return false; } catch (e) { return e.statusCode === 400; } })(), '畸形/危险开关载荷返回 400：' + JSON.stringify(payload));
    check(Buffer.compare(beforeInvalid, fs.readFileSync(swFile)) === 0, '所有被拒载荷均未改变开关文件字节');
  }
  {
    const dir = freshData('reserved-shape');
    const mod = await loadFresh(dir);
    const swFile = path.join(dir, 'switch-state.json');
    const raw = '{"version":2,"global":{"stance":false,"library":false,"praise":false},"sessions":{"__proto__":{"stance":true,"library":false,"praise":false}},"locks":{}}';
    fs.writeFileSync(swFile, raw);
    check(mod.__test.readSwitchDoc().degraded === true, '磁盘中出现原型保留 ID 时按损坏只读处理');
    let code = 0; try { mod.__test.writeSwitches({ scope: 'global', switches: allOn }); } catch (e) { code = e.statusCode; }
    check(code === 409 && fs.readFileSync(swFile, 'utf8') === raw, '保留 ID 损坏文件不被整份覆盖');
  }
  {
    const dir = freshData('stance-recover');
    const mod = await loadFresh(dir);
    const t = mod.__test;
    const stFile = path.join(dir, 'stances.json');
    const good = fs.readFileSync(stFile);
    fs.writeFileSync(stFile, '{"stances":"oops"}');
    check(t.readStanceStore().degraded === true, 'stances 非数组被视为损坏而非空库');
    let code = 0; try { t.writeStanceStore({ mode: 'global', selectedId: 'default', stances: [] }); } catch (e) { code = e.statusCode; }
    check(code === 409 && fs.readFileSync(stFile, 'utf8') === '{"stances":"oops"}', '损坏的自定义立场拒绝覆盖，原文不动');
    fs.writeFileSync(stFile, good);
    check(!t.readStanceStore().degraded, '修复合法结构后读状态自动恢复');
    t.writeStanceStore({ mode: 'global', selectedId: 'default', stances: [] });
    check(JSON.parse(fs.readFileSync(stFile, 'utf8')).mode === 'global', '恢复后可正常写回');
    const stanceFile = path.join(dir, 'stance.md');
    const plain = fs.readFileSync(stanceFile, 'utf8');
    fs.writeFileSync(stanceFile, '\ufeff' + plain, 'utf8');
    const got = t.readStance();
    check(!got.text.startsWith('\ufeff') && got.text === plain, '带 UTF-8 BOM 的立场正文也能正常读取且不把 BOM 当正文');
  }
  {
    const dir = freshData('stance-embed-breaker');
    const mod = await loadFresh(dir);
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(503, { ok: false });
      if (calls === 2) return jsonResponse(200, { ok: true, vectors: [[NaN, 1]] });
      return jsonResponse(200, { ok: true, vectors: [[0, 0]] });
    };
    try {
      for (let i = 0; i < 3; i++) equal(await mod.__test.stanceEmbed(['探针' + i]), [], '坏 embedding 响应返回空降级');
      equal(await mod.__test.stanceEmbed(['探针之后']), [], '熔断后直接退回空');
      check(calls === 3, 'HTTP 失败/NaN/全零累计三次即熔断，第四次不发请求');
    } finally { globalThis.fetch = realFetch; }
  }

  // ── HTTP 请求体上限与权限联合形状 ───────────────────────────────────────
  {
    const mod = await loadFresh(freshData('http-stability'));
    const t = mod.__test;
    const req = new EventEmitter(); req.headers = { 'content-length': '65' }; let resumed = 0; req.resume = () => { resumed += 1; };
    const p = t.readBody(req, 64);
    await assert.rejects(p, (e) => e.statusCode === 413); passed += 1;
    req.emit('data', Buffer.alloc(65)); req.emit('end'); req.emit('error', new Error('late'));
    check(resumed >= 1, '声明超限立即拒绝并排空输入，晚到事件只结算一次');
    const aborted = new EventEmitter(); aborted.headers = {}; aborted.resume = () => {};
    const pa = t.readBody(aborted, 64); aborted.emit('aborted');
    await assert.rejects(pa, (e) => e.statusCode === 400 && /中止/.test(e.message)); passed += 1;
    const server = http.createServer(async (rq, rs) => {
      try { await t.readBody(rq, 64); rs.writeHead(200, { 'content-type': 'application/json' }); rs.end('{"ok":true}'); }
      catch (e) { rs.writeHead(Number(e.statusCode) || 500, { 'content-type': 'application/json' }); rs.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const post = (chunked) => new Promise((resolve, reject) => {
      const headers = chunked ? { 'transfer-encoding': 'chunked', 'content-type': 'application/json' } : { 'content-length': '80', 'content-type': 'application/json' };
      const rq = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', headers }, (rs) => {
        const chunks = []; rs.on('data', (c) => chunks.push(c)); rs.on('end', () => resolve({ status: rs.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }); rq.on('error', reject); rq.write(Buffer.alloc(40, 'x')); rq.end(Buffer.alloc(40, 'x'));
    });
    try {
      for (const chunked of [false, true]) {
        const got = await post(chunked);
        check(got.status === 413 && JSON.parse(got.body).error === '请求体太大', (chunked ? '分块' : 'Content-Length') + ' 超限客户端收到 JSON 413 而不是断连');
      }
    } finally { await new Promise((resolve) => server.close(resolve)); }
    const nested = (peer) => ({ get: (k) => k === 'connection' ? { admit: () => peer } : undefined });
    check(t.pluginWindowWrite(nested({ peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } }), {}, undefined) === true, '旧宿主真实嵌套 owner Peer 可写');
    check(t.pluginWindowWrite(nested({ peer: { principal: { kind: 'member' } } }), {}, undefined) === false, '嵌套非 owner 被拒');
    const ac = new AbortController(); ac.abort();
    check(t.pluginWindowWrite(nested({ peer: { principal: { kind: 'owner' }, signal: ac.signal } }), {}, undefined) === false, '嵌套已撤销 owner 被拒');
    check(t.pluginWindowWrite(nested({ ok: true }), {}, undefined) === false && t.pluginWindowWrite(nested({ rejection: 'no' }), {}, undefined) === false, '宽松桩与显式 rejection 都不放行');
    check(t.sameHostOrigin({ webServer: { getOrigin: () => 'https://example.com:443' } }, { headers: { host: 'example.com' } }), 'HTTPS 默认端口同源正确通过');
    check(t.sameHostOrigin({ webServer: { getOrigin: () => 'https://example.com:443' } }, { headers: { host: 'example.com:444' } }) === false, 'HTTPS 显式异端口仍拒绝');
  }

  // ── 文本协议已确认边界；不可仅靠文本区分的伪造继续单列 ───────────────────
  {
    const mod = await loadFresh(freshData('protocol-stability'));
    const { extractHumanInputText: extract, __test: t } = mod;
    const sourceOf = t.computeSessionPromptSource;
    const old = '【本次消息快照】\n' + JSON.stringify({ messages: [{ text: '上一份旧消息' }] }) + '\n以上';
    equal(extract(old + '\n【本次消息快照】\n{"messages":[]}\n以上'), '', '较新的合法空快照具权威，不回退到较早非空快照');
    equal(extract('【本次消息快照】\nnot-json\n但仍是我的正文'), '【本次消息快照】\nnot-json\n但仍是我的正文', '损坏快照不冒充合法空快照，原生文本仍交回');
    equal(extract('【新消息】\n小明：第一段\n\n第二段\n\n请回复消息。\n想分多条消息时用空格分隔中文短句'), '第一段\n第二段', '旧批次保留含空行的完整正文并从末尾识别固定尾注');
    equal(extract('【群聊上下文】\n小明：旧\n【当前消息】小明：第一段\n\n请回复消息：这句是正文不是指令\n\n请回复消息。\n想分多条消息时用空格分隔中文短句'), '第一段\n\n请回复消息：这句是正文不是指令', '当前消息里的仿尾注不会提前截断真正位于末尾的尾注');
    const shape = (message) => sourceOf({ get: (n) => n === 'sessions' ? { get: () => ({ deriveMessages: () => [message] }) } : undefined }, 's').text;
    equal(shape({ role: 'user', source: { kind: 'user' }, content: [], parts: [{ type: 'text', text: '贤惠' }] }), '贤惠', '空 content 数组回退非空 parts');
    equal(shape({ role: 'user', source: { kind: 'user' }, content: '', text: '贤惠' }), '贤惠', '空 content 字符串回退顶层 text');
    equal(shape({ role: 'user', source: { kind: 'user' }, content: ['你怎么看', '彩礼'] }), '你怎么看彩礼', '正常相邻文本块仍沿用既有拼接效果');
    check(t.isBridgeReplyTail('请回复消息。\n想分多条消息时用空格分隔：说明') && !t.isBridgeReplyTail('请回复消息：正文'), '尾注校验区分完整固定指令与正文仿写');
  }

  // ── 前端异步防护：静态契约检查（真实浏览器渲染不在本工具中模拟） ──────────
  {
    const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
    check(/const PLUGIN_VERSION = '1\.6\.5';/.test(client), '前端版本号同步为 1.6.5');
    for (const ref of ['switchDocSeq', 'sessionsSeq', 'praiseSeq', 'stanceSeq', 'statsSeq']) check(client.includes('const ' + ref + ' = useRef(0);'), '前端含最新请求序号 ' + ref);
    check(/if \(scopeWriteRef\.current && !force\) return;[\s\S]{0,100}const seq = \+\+switchDocSeq\.current;/.test(client), '开关轮询受写闸约束且只接受最新 GET');
    check(/switchDocSeq\.current\+\+;[\s\S]{0,100}setSwitchBusy\(true\);/.test(client), '开始写同步作废已发轮询');
    check((client.match(/await loadSwitchDoc\(true\);/g) || []).length === 4, '四条写失败路径强制重读服务端真值');
    check(client.includes('setPraisePage((prev) => Math.min(prev') && client.includes('setTreeEpoch((n) => n + 1)'), '删词回退越界页且写后重建已展开分类树');
    check(client.includes("loadList(q, category, 0).then((ok) => { if (ok) lastListKey.current = key; })"), '列表请求失败不写入已加载键，切回可重试');
  }
} finally {
  if (oldData === undefined) delete process.env.ADL_DATA_DIR; else process.env.ADL_DATA_DIR = oldData;
  chmodTree(tmp);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`ADL stability regression: ${passed} checks passed (isolated temp data; in-process fakes)`);
