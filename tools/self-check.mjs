#!/usr/bin/env node
// 自检：跑那些「跑过一遍就再也测不出来」的路径。
// 每个场景在临时数据目录 + 独立子进程里跑，避免模块级缓存互相污染。
//   node tools/self-check.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IDX = path.join(HERE, '..', 'index.js');
const SELF = fileURLToPath(import.meta.url);
const SCENARIO = process.env.ADL_SCENARIO;

const BASE_FIXTURE = {
  version: 1,
  entries: [
    { term: '彩礼', categoryPath: ['婚恋', '礼俗', '彩礼'], pre2012: '旧时婚嫁礼俗', distorted: '天价索取', guard: '按习俗说', praise: false, bulk: false, aliases: ['聘礼'] },
    { term: '贤惠', categoryPath: ['夸赞/评价', '人品性格', '品性夸赞'], pre2012: '持家善良', distorted: '贬为工具', guard: '', praise: true, bulk: false, aliases: [] },
  ],
};
const PRAISE_FIXTURE = {
  version: 1,
  entries: [
    { term: '贤惠', categoryPath: ['夸赞/评价', '人品性格', '品性夸赞'], pre2012: '持家善良、待人温和', distorted: '', guard: '', aliases: [], custom: false, deleted: false },
  ],
};

function seed(dir, { praise = 'ok', library = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'anti-distortion.json'), JSON.stringify(BASE_FIXTURE), 'utf8');
  if (praise === 'corrupt') fs.writeFileSync(path.join(dir, 'praise-store.json'), '{"entries": [ broken', 'utf8');
  else if (praise === 'ok') fs.writeFileSync(path.join(dir, 'praise-store.json'), JSON.stringify(PRAISE_FIXTURE), 'utf8');
  if (library) fs.writeFileSync(path.join(dir, 'library-store.json'), JSON.stringify({ version: 1, entries: [] }), 'utf8');
}

async function loadPlugin() {
  return import(pathToFileURL(IDX).href);
}

async function runScenario(name) {
  const dir = process.env.ADL_DATA_DIR;
  const m = await loadPlugin();
  const t = m.__test;
  const out = { scenario: name };
  const file = (n) => path.join(dir, n);
  const readOrNull = (n) => { try { return fs.readFileSync(file(n), 'utf8'); } catch { return null; } };

  if (name === 'praise-corrupt') {
    const before = readOrNull('praise-store.json');
    try {
      t.savePraise({ term: '贤惠', body: '试图覆盖' });
      out.ok = false;
      out.error = '保存没有被拒绝';
    } catch (e) {
      out.ok = e.statusCode === 409;
      out.status = e.statusCode;
      out.message = e.message;
    }
    out.unchanged = before === readOrNull('praise-store.json');
  } else if (name === 'switch-corrupt') {
    const before = readOrNull('switch-state.json');
    const doc = t.readSwitchDoc();
    out.degraded = doc.degraded === true;
    try {
      t.writeSwitches({ scope: 'global', switches: { stance: true } });
      out.ok = false;
      out.error = '写入没有被拒绝';
    } catch (e) {
      out.ok = e.statusCode === 409;
      out.status = e.statusCode;
    }
    out.unchanged = before === readOrNull('switch-state.json');
  } else if (name === 'library-missing-save') {
    try {
      t.saveLibrary({ term: '测试词', body: '旧主流含义', categoryPath: '其他 / 自定义 / 新增' });
      out.ok = true;
      const saved = JSON.parse(readOrNull('library-store.json') || '{}');
      out.count = Array.isArray(saved.entries) ? saved.entries.length : -1;
    } catch (e) {
      out.ok = false;
      out.status = e.statusCode;
      out.message = e.message;
    }
  } else if (name === 'path-preserve') {
    const want = ['家庭/亲属', '家庭礼教', '历史与礼教'];
    t.saveLibrary({ term: '门第', body: '旧义', categoryPath: want.join(' / ') });
    const saved = JSON.parse(readOrNull('library-store.json') || '{}');
    const row = (saved.entries || []).find((e) => e.term === '门第');
    out.got = row?.categoryPath || null;
    out.ok = Array.isArray(out.got) && out.got.join('|') === want.join('|');
  } else if (name === 'quant') {
    // encodeQuantVec 先做单位化再量化（库里存的就是单位向量），所以基准也要先单位化。
    const raw = Array.from({ length: 512 }, (_, i) => Math.sin(i * 0.37) + (i % 7) * 0.01);
    const norm = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    const vec = raw.map((x) => x / norm);
    const back = t.decodeQuantVec(t.encodeQuantVec(vec));
    let dot = 0; let a = 0; let b = 0;
    for (let i = 0; i < vec.length; i += 1) { dot += vec[i] * back[i]; a += vec[i] * vec[i]; b += back[i] * back[i]; }
    out.cos = dot / Math.sqrt(a * b);
    out.dim = back.length;
    // int8 的步长是 1/127，分量很小的维度会被量化成 0；0.995 是同格式下的实测水平。
    out.ok = out.dim === 512 && out.cos > 0.995;
  } else if (name === 'origin') {
    // 这条以前是「面板整个 403」的元凶：宿主给的是完整 origin，浏览器给的是 host:port。
    const cases = [
      [{ host: '127.0.0.1:57760' }, 'http://127.0.0.1:57760', true],
      [{ host: 'localhost:57760' }, 'http://127.0.0.1:57760', true],
      [{ host: '[::1]:57760' }, 'http://127.0.0.1:57760', true],
      [{ host: '127.0.0.1:57761' }, 'http://127.0.0.1:57760', false],
      [{ host: 'evil.example:57760' }, 'http://127.0.0.1:57760', false],
    ];
    const fails = [];
    for (const [headers, origin, want] of cases) {
      const got = t.sameHostOrigin({ webServer: { getOrigin: () => origin } }, { headers });
      if (got !== want) fails.push({ headers, origin, want, got });
    }
    out.ok = fails.length === 0;
    out.fails = fails;
  } else if (name === 'objectify') {
    const cases = [
      ['这家公司估值太高了', 0], ['这个手机性价比高', 0], ['A/B 测试完再估值', 0],
      ['她说的估值模型不对', 0], ['公司按条件筛选供应商', 0],
      ['给她打个分', 2], ['你把我当提款机', 2], ['我算你的性价比', 2], ['按条件筛选对象', 2],
    ];
    const fails = [];
    for (const [text, expect] of cases) {
      const lv = t.stanceTopicGate(text).level;
      const pass = expect === 0 ? lv === 0 : lv >= 2;
      if (!pass) fails.push({ text, expect, got: lv });
    }
    out.ok = fails.length === 0;
    out.fails = fails;
  } else {
    out.ok = false;
    out.error = '未知场景 ' + name;
  }
  console.log(JSON.stringify(out));
}

function runAll() {
  const scenarios = [
    ['praise-corrupt', { praise: 'corrupt' }],
    ['switch-corrupt', { praise: 'ok', switchCorrupt: true }],
    ['library-missing-save', { praise: 'ok', library: false }],
    ['path-preserve', { praise: 'ok', library: true }],
    ['quant', {}],
    ['origin', {}],
    ['objectify', {}],
  ];
  let pass = 0;
  const fails = [];
  for (const [name, opts] of scenarios) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adl-selfcheck-'));
    seed(dir, opts);
    if (opts.switchCorrupt) fs.writeFileSync(path.join(dir, 'switch-state.json'), '{"global": ', 'utf8');
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, ADL_SCENARIO: name, ADL_DATA_DIR: dir },
      encoding: 'utf8',
      timeout: 60000,
    });
    const line = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    let out = null;
    try { out = JSON.parse(line); } catch { out = { ok: false, error: line || String(res.stderr || '').slice(0, 400) }; }
    if (out.ok) pass += 1; else fails.push({ name, out });
    console.log((out.ok ? '  ✓ ' : '  ✗ ') + name + (out.ok ? '' : '：' + JSON.stringify(out)));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  if (fails.length) {
    console.log(`FAIL ${fails.length} / PASS ${pass}`);
    process.exitCode = 1;
  } else {
    console.log(`ALL PASS (${pass})`);
  }
}

if (SCENARIO) {
  runScenario(SCENARIO).catch((e) => {
    console.log(JSON.stringify({ ok: false, error: String(e?.stack || e) }));
    process.exitCode = 1;
  });
} else {
  runAll();
}
