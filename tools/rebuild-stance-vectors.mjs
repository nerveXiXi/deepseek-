#!/usr/bin/env node
// 为 data/stance.md 重建向量索引（节级 + 块级）。
// 切块规则与 index.js 的 stanceChunks 保持一致：单块 ≤170 字、按句末标点切、尾块 <80 字并入上一块、
// 「九、」整节不切。向量维度由 embedding 服务决定，必须与 data/anti-distortion-vectors.json 一致（512）。
//
// 用法：
//   node tools/rebuild-stance-vectors.mjs
//   node tools/rebuild-stance-vectors.mjs --md data/stance.md --out data/stance-vectors.json
//   node tools/rebuild-stance-vectors.mjs --embed http://127.0.0.1:8765/embed
//
// 前置：本机 embedding 服务在跑，POST {texts:[...]} 返回 {ok:true, vectors:[[...], ...]}。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const MD = path.resolve(ROOT, arg('md', 'data/stance.md'));
const OUT = path.resolve(ROOT, arg('out', 'data/stance-vectors.json'));
const EMBED = arg('embed', process.env.ADL_EMBED_URL || 'http://127.0.0.1:8765/embed');

const CHUNK_MAX = 170;
const WHOLE_RE = /^九、/;
// 必须与 index.js 的 STANCE_LABELS 同序同义：向量里的 label 会直接进入 plan.chunks、STANCE_LINK 与多领域配额。
const LABELS = [
  [/研究校准/, '研究校准'], [/^〇·五、顺序/, '顺序'], [/方法论/, '方法论'], [/核心原则/, '核心原则'], [/历史与社会科学/, '历史断言'],
  [/审题/, '审题'], [/破二选一/, '破二选一'], [/群众路线|群众实践/, '群众实践'],
  [/阶级与利益/, '阶级利益'], [/判断顺序/, '判断顺序'], [/温柔/, '温柔'],
  [/女性困境/, '女性困境'], [/伪理中客/, '伪理中客'], [/亲密关系/, '亲密关系'],
  [/词条怎么用/, '词条用法'], [/举一反三/, '举一反三'], [/毛式四问/, '毛式四问'], [/底线/, '底线'],
  [/共同问题/, '共同问题'], [/核心价值观/, '核心价值观'], [/社会主义/, '人民坐标'], [/一题多轴/, '一题多轴'], [/扣帽子/, '扣帽子'],
];
const labelOf = (heading) => {
  const h = String(heading || '');
  for (const [re, label] of LABELS) if (re.test(h)) return label;
  return h.replace(/^[〇一二三四五六七八九十·]+、/, '').slice(0, 8);
};

function sectionsOf(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^##\s+/.test(line)) {
      if (cur && cur.text.trim()) out.push(cur);
      cur = { heading: line.replace(/^##\s+/, '').trim(), text: '' };
    } else if (cur) cur.text += line + '\n';
  }
  if (cur && cur.text.trim()) out.push(cur);
  return out
    .map((s) => ({ heading: s.heading, text: s.text.trim() }))
    .filter((s) => s.text.length >= 30 && !/^目录$/.test(s.heading));
}

function chunksOf(sections) {
  const out = [];
  for (const s of sections) {
    const label = labelOf(s.heading);
    if (WHOLE_RE.test(s.heading) || s.text.length <= CHUNK_MAX) {
      out.push({ heading: s.heading, label, text: s.text });
      continue;
    }
    const sentences = s.text.split(/(?<=[。；！？])/).map((x) => x.trim()).filter(Boolean);
    let buf = '';
    for (const sen of sentences) {
      if (buf && buf.length + sen.length > CHUNK_MAX) {
        out.push({ heading: s.heading, label, text: buf });
        buf = '';
      }
      buf += sen;
    }
    if (buf) {
      const prev = out[out.length - 1];
      if (buf.length < 80 && prev && prev.heading === s.heading) prev.text += buf;
      else out.push({ heading: s.heading, label, text: buf });
    }
  }
  return out;
}

async function embed(texts) {
  const res = await fetch(EMBED, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ texts }),
  });
  if (!res.ok) throw new Error('embedding 服务返回 HTTP ' + res.status);
  const body = await res.json().catch(() => null);
  const vectors = body && Array.isArray(body.vectors) ? body.vectors : null;
  if (!vectors || vectors.length !== texts.length) throw new Error('embedding 返回数量不匹配');
  return vectors;
}

const text = fs.readFileSync(MD, 'utf8');
const sig = crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
const sections = sectionsOf(text);
const chunks = chunksOf(sections);
if (!sections.length) throw new Error('stance.md 里没有找到 ## 小节：' + MD);

const vectors = [];
for (let i = 0; i < sections.length; i += 24) {
  const batch = sections.slice(i, i + 24);
  const got = await embed(batch.map((s) => s.heading + '\n' + s.text));
  if (got.length !== batch.length) throw new Error('embed mismatch (sections)');
  vectors.push(...got);
}
const chunkVectors = [];
for (let i = 0; i < chunks.length; i += 24) {
  const batch = chunks.slice(i, i + 24);
  const got = await embed(batch.map((c) => c.label + '\n' + c.text));
  if (got.length !== batch.length) throw new Error('embed mismatch (chunks)');
  chunkVectors.push(...got);
}

const dim = vectors[0]?.length || 0;
if (!dim) throw new Error('embedding 服务返回了空向量');
const index = {
  sig,
  model: process.env.ADL_EMBED_MODEL || 'bge-small-zh-v1.5',
  dim,
  updatedAt: Date.now(),
  sections: sections.map((s, i) => ({ ...s, vector: vectors[i] })),
  chunks: chunks.map((c, i) => ({ ...c, vector: chunkVectors[i] })),
};

try { if (fs.existsSync(OUT)) fs.chmodSync(OUT, 0o644); } catch {}
fs.writeFileSync(OUT, JSON.stringify(index), 'utf8');
try { fs.chmodSync(OUT, 0o444); } catch {}

const maxChunk = Math.max(...chunks.map((c) => c.text.length));
console.log('sig', sig, 'sections', sections.length, 'chunks', chunks.length, 'dim', dim, 'maxChunk', maxChunk);
console.log('labels', [...new Set(chunks.map((c) => c.label))].join(' / '));
console.log('写回', OUT);
if (dim !== 512) console.log('注意：维度是 ' + dim + '，插件与词条向量默认按 512 维对齐，两者必须一致才能做语义召回。');
