/**
 * Host half of the anti-distortion library settings page.
 *
 * Read-only for the main library; the praise catalogue is a separate,
 * writable overlay so adding/editing/removing praise words never touches the
 * protected library or the bridge. No model tool is registered.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const name = 'anti-distortion-library';
export const inject = ['webServer', 'systemPrompt', 'connection'];

// [data-dir] data/ 位置参数化：默认插件内 data/，测试或便携部署可用 ADL_DATA_DIR 指到别处。
// 参数化之后 self-check 能在临时目录里注入损坏文件，不会碰真实用户数据。
const DATA_DIR = (() => {
  const fromEnv = String(process.env.ADL_DATA_DIR || '').trim();
  return fromEnv ? path.resolve(fromEnv) : fileURLToPath(new URL('./data/', import.meta.url));
})();
const dataFile = (fileName) => path.join(DATA_DIR, fileName);
const DATA_FILE = dataFile('anti-distortion.json');
const PRAISE_FILE = dataFile('praise-store.json');
// [portable] 开关与自定义立场是「这台机器上的个人状态」，不属于插件内容。
// 默认仍放在 data/ 便于已有安装平滑升级；设 ADL_STATE_DIR 可挪到任何地方。
const STATE_DIR_ENV = String(process.env.ADL_STATE_DIR || '').trim();
const pickState = (file) => (STATE_DIR_ENV ? path.join(STATE_DIR_ENV, file) : dataFile(file));
// [portable] 版本号只从 package.json 读一处，避免 index/client/package 三处各写一个数字对不上。
const PLUGIN_VERSION_INDEX = (() => { try { return JSON.parse(fs.readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; } })();
const BUNDLED_STANCE = dataFile('stance.md');
// [portable] 外部镜像的位置不再写死。别人装这个插件时机器上没有那个目录，
// 探测不到就是 null，插件只用自己的 data/stance.md —— 行为完全自洽。
// 想指定别处，设 ADL_SHARED_STANCE。
const SHARED_STANCE = (() => {
  const fromEnv = String(process.env.ADL_SHARED_STANCE || '').trim();
  if (fromEnv) return fromEnv;
  try {
    // 插件通常放在 <根>/<某目录>/dsh-anti-distortion-library，镜像在 <根>/黑话库查看/抗女拳曲解库/立场.md
    const guess = path.resolve(path.dirname(path.dirname(BUNDLED_STANCE)), '..', '..', '黑话库查看', '抗女拳曲解库', '立场.md');
    return fs.existsSync(guess) ? guess : '';
  } catch { return ''; }
})();
// [unify] 真相源固定在插件内。外部那份（黑话库查看/抗女拳曲解库/立场.md）降为镜像：
// 它被别人改动时仍然生效，但会回写插件内，不再出现「改了一边另一边是旧的」。
const STANCE_FILE = BUNDLED_STANCE;
const STANCE_VECTOR_FILE = dataFile('stance-vectors.json');
// [hardening] 向量服务地址支持环境变量覆盖；默认值与原硬编码完全一致。
const EMBED_URL = String(process.env.ADL_EMBED_URL || 'http://127.0.0.1:8765/embed');
// [embed-timeout] 超时原来写死在 Promise.race 里，fetch 本身没有被取消，向量服务卡住时
// 每次查询都会留下一个挂着不动的连接；现在用 AbortSignal 真取消，超时可配。
const EMBED_TIMEOUT_MS = Math.max(300, Number(process.env.ADL_EMBED_TIMEOUT) || 5000);
const STANCES_FILE = pickState('stances.json');
const DEFAULT_STANCE_ID = 'default';
const DEFAULT_STANCE_NAME = '平权';
const VECTOR_FILE = dataFile('anti-distortion-vectors.json');
const CUSTOM_VECTOR_FILE = dataFile('custom-praise-vectors.json');
const LIBRARY_STORE_FILE = dataFile('library-store.json');
const LIBRARY_VECTOR_FILE = dataFile('library-custom-vectors.json');
const LOCAL_SWITCH = pickState('switch-state.json');
// [local-switch] 启停开关始终放在插件 data 内，避免 DSH 宿主读不到外部 state 目录。
const SWITCH_FILE = LOCAL_SWITCH;
let cache = null;
let baseCache = null;
let praiseCache = null;
let libraryCache = null;
// [vec-cache] 向量缓存统一提前声明：clearQueryCaches() 要能置空它们，
// 原来声明在 1600 行之后，任何提前调用都会 TDZ。
let vectorCache = null;
let customVectorCache = null;
let libraryVectorCache = null;
// [store-state] 最近一次读取是否成功。写路径必须先看这里：
// 读失败时内存里是 fallback，拿它当基线整体覆盖会把用户数据写没。
// praise / library / switch 三条链路都能实际走到这个坑。
const storeState = {
  base: { ok: true, error: '' },
  praise: { ok: true, error: '' },
  library: { ok: true, error: '' },
  switch: { ok: true, error: '' },
  stance: { ok: true, error: '' },
};
function setStoreState(key, ok, error) {
  const row = storeState[key];
  if (!row) return;
  row.ok = ok;
  row.error = ok ? '' : String(error || '未知错误');
}
function storeFailure(key) {
  const row = storeState[key];
  return row && row.ok === false ? (row.error || '读取失败') : '';
}
function refuseWriteOnDegraded(key, label) {
  const why = storeFailure(key);
  if (!why) return;
  const err = new Error(`${label}读取失败（${why}），为避免覆盖已停止写入；请修复文件后重试`);
  err.statusCode = 409;
  throw err;
}
// [bom] PowerShell 5.1 的 Out-File -Encoding utf8 会带 BOM，JSON.parse 直接抛。
// 主词库 785KB 一旦带 BOM 就静默空库，所以所有读取统一先剥。
function stripBom(text) {
  const s = String(text ?? '');
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}
// [store-io] 统一读取约定：{ok,data,error,code,bytes}。
// 失败不交给调用方猜，也不在内部缓存任何东西。
function readJsonStore(file, options = {}) {
  const allowMissing = options.allowMissing !== false;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (allowMissing && e?.code === 'ENOENT') return { ok: true, missing: true, data: null, error: '', code: 'ENOENT', bytes: 0 };
    return { ok: false, missing: false, data: null, error: '读取失败：' + (e?.message || e), code: e?.code || 'EREAD', bytes: 0 };
  }
  try {
    return { ok: true, missing: false, data: JSON.parse(stripBom(text)), error: '', code: '', bytes: Buffer.byteLength(text) };
  } catch (e) {
    return { ok: false, missing: false, data: null, error: 'JSON 解析失败：' + (e?.message || e), code: 'EPARSE', bytes: Buffer.byteLength(text) };
  }
}

// [noisy] 同一个失败点只报一次：不限流会被每轮消息刷屏，不限流之外还是空 catch 就永远查不出因。
const warnedOnce = new Set();
// [strict] 这些降级 catch 是为了不让一次读取失败毁掉整轮对话，代价是错误被吞掉。
// 「raw is not defined」就是这么藏了不知多少天的：loadBase() 每次都在同一行抛，
// 被 promptEntries 的 catch 降级成空库，词库整体失效、日志只有一行、测试还全绿。
// 设 ADL_STRICT=1 时改成直接抛出，让测试能把它抓出来；平时保持降级。
const ADL_STRICT = process.env.ADL_STRICT === '1';
function warnOnce(key, msg, err) {
  if (ADL_STRICT) {
    try { console.error('[anti-distortion][strict] ' + msg + '：' + (err?.message || err || '')); } catch {}
    throw (err instanceof Error ? err : new Error(msg + '：' + (err?.message || err || '')));
  }
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  try { console.warn('[anti-distortion] ' + msg + '：' + (err?.message || err || '')); } catch {}
}

function normalize(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[「『“"'（(【[]+|[」』”"'）)】\]。.!！?？~～\s]+$/g, '')
    .trim();
}

function clip(value, n = 260) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  // [enc] slice 按 UTF-16 切，正好切在代理对中间会产生孤立半个字符，写进 JSON 就是乱码。
  const cut = n > 0 && /[\uD800-\uDBFF]/.test(s[n - 1]) ? n - 1 : n;
  return `${s.slice(0, cut)}…`;
}

function cleanPath(value) {
  let raw;
  if (Array.isArray(value)) raw = value;
  else {
    const s = String(value || '').trim();
    if (s.startsWith('[')) {
      try { raw = JSON.parse(s); } catch { raw = s.split(/\s+\/\s+/); }
    } else {
      raw = s.split(/\s+\/\s+/);
      if (raw.length === 1 && s.includes('/')) raw = s.split('/');
    }
  }
  const parts = raw.map((x) => String(x || '').trim()).filter(Boolean);
  while (parts.length < 3) parts.push(parts.length === 0 ? '夸赞/评价' : parts.length === 1 ? '自定义' : '夸赞词');
  return parts.slice(0, 3);
}

function loadBase() {
  if (baseCache) return baseCache;
  // [robust] 词库文件缺失/损坏时降级为空库，而不是把异常抛给每一个调用方。
  // 失败不写缓存，文件补回来以后下一次调用就能自动恢复。
  const read = readJsonStore(DATA_FILE, { allowMissing: false });
  if (!read.ok) {
    setStoreState('base', false, read.error);
    // [strict] 词库文件真的坏了才该走到这里。严格模式下直接抛，别让空库悄悄跑满全场。
    if (ADL_STRICT) throw new Error('词库读取失败：' + read.error);
    // 只报一次：文件坏掉时每轮刷一条日志，真正的其他故障会被淹没。
    warnOnce('base-read', '词库读取失败，本次按空库处理（不缓存）', new Error(read.error));
    return { version: 0, meta: {}, entries: [] };
  }
  const parsed = read.data;
  if (!Array.isArray(parsed?.entries)) {
    const why = '词库格式异常：entries 不是数组';
    setStoreState('base', false, why);
    if (ADL_STRICT) throw new Error(why);
    warnOnce('base-shape', why, new Error(why));
    return { version: 0, meta: {}, entries: [] };
  }
  setStoreState('base', true);
  const entries = parsed.entries
    .filter((e) => e && e.term && e.pre2012)
    .map((e) => ({
      term: String(e.term),
      categoryPath: Array.isArray(e.categoryPath) && e.categoryPath.length ? e.categoryPath.map(String) : ['其他'],
      pre2012: String(e.pre2012),
      distorted: String(e.distorted || ''),
      guard: String(e.guard || ''),
      praise: e.praise === true,
      bulk: e.bulk === true,
      vector: e.vector !== false,
      aliases: Array.isArray(e.aliases) ? e.aliases.map(String).filter(Boolean) : [],
    }));
  const exact = new Map();
  const grams = new Map();
  for (const entry of entries) {
    for (const raw of [entry.term, ...entry.aliases]) {
      const key = normalize(raw);
      if (!key) continue;
      if (!exact.has(key)) exact.set(key, entry);
      const g = key.slice(0, 2);
      if (g.length === 2) {
        if (!grams.has(g)) grams.set(g, []);
        grams.get(g).push(entry);
      }
    }
  }
  const categories = new Map();
  const unclassified = [];
  for (const entry of entries) {
    const p = entry.categoryPath;
    if (!p[2] || p[2] === '未分类') unclassified.push(entry.term);
    const a = p[0];
    if (!categories.has(a)) categories.set(a, new Map());
    const sub = categories.get(a);
    const b = p[1] || '未分类二级';
    if (!sub.has(b)) sub.set(b, new Map());
    const leaf = sub.get(b);
    const c = p[2] || '综合';
    leaf.set(c, (leaf.get(c) || 0) + 1);
  }
  // [raw-fix] 这里原来写的是 Buffer.byteLength(raw)，但 raw 在重构时已经不存在了——
  // readFileSync 的结果当时被改名成 parsed，raw 没跟着改。
  // 后果不是报错那么轻：loadBase() 每次调用都在这一行抛，而 promptEntries 外层有 try/catch，
  // 于是异常被静默降级成"空库"，词库功能整体失效、日志里只有一句"词库读取失败"，测试还全绿。
  // 现在文件大小直接由 readJsonStore 返回，stat 失败也不会再拖垮整次加载。
  let bytes = read.bytes;
  let mtime = 0;
  try { const stat = fs.statSync(DATA_FILE); bytes = stat.size; mtime = stat.mtimeMs; } catch {}
  baseCache = {
    entries,
    exact,
    grams,
    categories,
    meta: {
      total: entries.length,
      praise: entries.filter((e) => e.praise).length,
      bulk: entries.filter((e) => e.bulk).length,
      unclassified3: unclassified.length,
      bytes,
      mtime,
    },
  };
  return baseCache;
}

function initialPraiseEntries() {
  return loadBase().entries
    .filter((e) => e.praise)
    .map((e) => ({
      term: e.term,
      categoryPath: e.categoryPath,
      pre2012: e.pre2012,
      distorted: e.distorted,
      guard: e.guard,
      aliases: e.aliases,
      custom: false,
    }));
}

function sealDataFiles() {
  // [seal-sync] 主词库与主向量一直是只读的，但以前不在这个名单里：
  // 结果是「有的数据文件被 seal、有的没有」全凭历史状态，工具想写主库就得先手工 chmod。
  // 现在把两处显式列出，seal 状态只由这份名单决定。注意：写主库的工具必须先 unsealFile。
  for (const file of [PRAISE_FILE, LIBRARY_STORE_FILE, CUSTOM_VECTOR_FILE, LIBRARY_VECTOR_FILE, STANCE_VECTOR_FILE, DATA_FILE, VECTOR_FILE]) sealFile(file);
}

function sealFile(file) {
  try { if (fs.existsSync(file)) fs.chmodSync(file, 0o444); }
  catch (e) { try { console.warn('[anti-distortion] seal 失败', file, e?.message || e); } catch {} }
}

function unsealFile(file) {
  try { if (fs.existsSync(file)) fs.chmodSync(file, 0o644); } catch {}
}

// [backup] 用户内容库在覆盖前留一份快照，只保留最近 5 份。
// 原子写能防半截文件，防不了"逻辑写错把整份内容覆盖成 fallback"——那类事故只能靠备份兜。
const BACKUP_DIR = path.join(DATA_DIR, '_backup');
function backupStore(file) {
  try {
    if (!fs.existsSync(file)) return;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 3) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const name = path.basename(file).replace(/\.json$/i, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = path.join(BACKUP_DIR, `${name}-${stamp}-${process.pid}.json`);
    if (!fs.existsSync(dest)) fs.copyFileSync(file, dest);
    const rows = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith(name + '-')).sort();
    while (rows.length > 5) {
      const old = rows.shift();
      try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch {}
    }
  } catch (e) {
    warnOnce('backup-' + path.basename(file), '写前备份失败（继续写入）', e);
  }
}

// [atomic] 原子写收口。原来每个写入点都自己写一遍
//     writeFileSync(tmp) → unseal → rename → seal
// 中间任何一步失败（文件被占用、磁盘满、权限不足），tmp 文件就永久堆在 data/ 里，
// 而且文件权限会停在 644 —— 本该是 444 的只读状态，等于悄悄失效。
// 这里统一保证：tmp 名不撞、落盘后 fsync、失败必清 tmp、权限必还原。
// [fsync] 少了 fsync 的 rename，断电后可能留下 0 字节文件——data/ 里那个
// stance-vectors.json.corrupt-*（1 字节）就是这类事故的现场。
function atomicWrite(file, body, options = {}) {
  const seal = options.seal === true;
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.' + crypto.randomBytes(3).toString('hex') + '.tmp';
  let renamed = false;
  let prevMode = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, body, 'utf8');
    try {
      const fd = fs.openSync(tmp, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch {}
    try { prevMode = fs.statSync(file).mode & 0o777; } catch {}
    // Windows 上目标文件带只读属性时 rename 会 EPERM，改名之前必须先解锁。
    if (prevMode !== null && prevMode !== 0o644) { try { fs.chmodSync(file, 0o644); } catch {} }
    fs.renameSync(tmp, file);
    renamed = true;
    try {
      const fd = fs.openSync(file, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch {}
  } finally {
    if (!renamed) { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {} }
    const restore = seal ? 0o444 : (prevMode ?? 0o644);
    try { fs.chmodSync(file, restore); } catch {}
  }
}

function writePraise(entries) {
  refuseWriteOnDegraded('praise', '夸赞词库');
  const body = JSON.stringify({ version: 1, updatedAt: Date.now(), entries }, null, 2);
  backupStore(PRAISE_FILE);
  atomicWrite(PRAISE_FILE, body, { seal: true });
  praiseCache = { entries, meta: { bytes: Buffer.byteLength(body), mtime: Date.now() } };
  setStoreState('praise', true);
  return praiseCache;
}

function loadPraise() {
  if (praiseCache) return praiseCache;
  const read = readJsonStore(PRAISE_FILE);
  // [praise-guard] 读失败绝不能把"初始名单"落盘覆盖用户数据。
  // 原来只在内存里降级、注释也写了"不落盘"，但 savePraise 第一行就是 loadPraise().entries，
  // 于是用户一保存，初始名单就把 283 条自建词覆盖掉了。现在降级状态会一路带到写路径。
  // [missing-fix] 缺文件时 readJsonStore 返回 ok:true + missing:true，
  // 只判 !read.ok 会让全新安装走进「格式异常」分支，把空库标成 degraded，第一次加词就被 409 拒掉。
  const missing = read.missing || read.code === 'ENOENT';
  if (!read.ok || missing) {
    if (!missing) {
      setStoreState('praise', false, read.error);
      warnOnce('praise-read', '夸赞词读取失败，本次按空名单处理（不覆盖原文件）', new Error(read.error));
      return { entries: [], meta: { bytes: 0, mtime: 0 }, degraded: true };
    }
    // 从来没写过：初始化落盘是正确的，但前提是主词库能读到基础夸赞词。
    if (storeFailure('base')) {
      setStoreState('praise', false, storeFailure('base'));
      return { entries: [], meta: { bytes: 0, mtime: 0 }, degraded: true };
    }
    return writePraise(initialPraiseEntries());
  }
  const parsed = read.data;
  if (!Array.isArray(parsed?.entries)) {
    const why = '夸赞词格式异常：entries 不是数组';
    setStoreState('praise', false, why);
    if (ADL_STRICT) throw new Error(why);
    warnOnce('praise-shape', why, new Error(why));
    return { entries: [], meta: { bytes: read.bytes, mtime: 0 }, degraded: true };
  }
  setStoreState('praise', true);
  const entries = parsed.entries
    .filter((e) => e && e.term && (e.deleted === true || e.pre2012))
    .map((e) => ({
      term: String(e.term),
      categoryPath: cleanPath(e.categoryPath),
      pre2012: String(e.pre2012 || ''),
      distorted: String(e.distorted || ''),
      guard: String(e.guard || ''),
      aliases: Array.isArray(e.aliases) ? e.aliases.map(String).filter(Boolean) : [],
      custom: e.custom === true,
      deleted: e.deleted === true,
    }));
  const have = new Set(entries.map((e) => e.term));
  let changed = false;
  const baseFail = storeFailure('base');
  if (baseFail) {
    // 主词库读不到时无法确认基础夸赞词是否齐全，合并结果不能落盘，否则会把缺的条目写死。
    setStoreState('praise', false, '主词库读取失败，无法合并基础夸赞词');
    return { entries, meta: { bytes: read.bytes, mtime: 0 }, degraded: true };
  }
  try {
    for (const base of loadBase().entries) {
      if (!base.praise || have.has(base.term)) continue;
      entries.push({
        term: base.term, categoryPath: base.categoryPath, pre2012: base.pre2012,
        distorted: base.distorted, guard: base.guard, aliases: base.aliases,
        custom: false, deleted: false,
      });
      have.add(base.term);
      changed = true;
    }
  } catch (e) { warnOnce('praise-merge', '夸赞词合并失败', e); }
  if (changed) return writePraise(entries);
  let mtime = 0;
  try { mtime = fs.statSync(PRAISE_FILE).mtimeMs; } catch {}
  praiseCache = { entries, meta: { bytes: read.bytes, mtime } };
  return praiseCache;
}

function customPath(e) {
  const cp = Array.isArray(e.categoryPath) && e.categoryPath.length ? e.categoryPath.map(String) : ['夸赞/评价', '人品性格', '品性夸赞'];
  return cp[1] === '自定义' ? classifyPraise(String(e.term), String(e.pre2012), String(e.distorted || '')) : cp;
}

function loadLibraryStore() {
  if (libraryCache) return libraryCache;
  const read = readJsonStore(LIBRARY_STORE_FILE);
  // [missing-store] library-store.json 存的是用户自己加的词条。从没加过就不存在，
  // 这是全新安装的正常状态，不是故障。ENOENT 静默按空库处理并缓存。
  // [missing-fix] readJsonStore 默认 allowMissing=true，缺文件返回的是 ok:true + missing:true，
  // 只判 !read.ok 永远进不来这条分支：全新安装每次启动都会报「自建词库格式异常」，
  // 还把空库标成 degraded（于是第一次加词直接被 409 拒掉）。
  if (read.missing || read.code === 'ENOENT') {
    setStoreState('library', true);
    libraryCache = { entries: [], meta: { bytes: 0, mtime: 0 } };
    return libraryCache;
  }
  // [degraded] 其他错误（JSON 损坏、权限、占用）绝不能缓存空库：
  // 缓存之后 load()/saveLibrary() 都以空库为基线，用户随手加一个词就会把自建词库覆盖成一条。
  if (!read.ok) {
    setStoreState('library', false, read.error);
    warnOnce('library-read', '自建词库读取失败，本轮按空库处理（不缓存、不允许写）', new Error(read.error));
    return { entries: [], meta: { bytes: 0, mtime: 0 }, degraded: true };
  }
  const parsed = read.data;
  if (!Array.isArray(parsed?.entries)) {
    const why = '自建词库格式异常：entries 不是数组';
    setStoreState('library', false, why);
    if (ADL_STRICT) throw new Error(why);
    warnOnce('library-shape', why, new Error(why));
    return { entries: [], meta: { bytes: read.bytes, mtime: 0 }, degraded: true };
  }
  setStoreState('library', true);
  const entries = parsed.entries
    .filter((e) => e && e.term)
    .map((e) => ({
      term: String(e.term),
      categoryPath: Array.isArray(e.categoryPath) ? e.categoryPath.map(String) : ['其他', '自定义', '新增'],
      pre2012: String(e.pre2012 || ''),
      distorted: String(e.distorted || ''),
      guard: String(e.guard || ''),
      aliases: Array.isArray(e.aliases) ? e.aliases.map(String).filter(Boolean) : [],
      deleted: e.deleted === true,
      custom: true,
    }));
  let mtime = 0;
  try { mtime = fs.statSync(LIBRARY_STORE_FILE).mtimeMs; } catch {}
  libraryCache = { entries, meta: { bytes: read.bytes, mtime } };
  return libraryCache;
}

function writeLibraryStore(entries) {
  refuseWriteOnDegraded('library', '自建词库');
  const body = JSON.stringify({ version: 1, updatedAt: Date.now(), entries }, null, 2);
  backupStore(LIBRARY_STORE_FILE);
  atomicWrite(LIBRARY_STORE_FILE, body, { seal: true });
  libraryCache = { entries, meta: { bytes: Buffer.byteLength(body), mtime: Date.now() } };
  setStoreState('library', true);
  return libraryCache;
}

function clearQueryCaches() {
  cache = null;
  searchCache.clear();
  promptDataCache.clear();
  semanticCache.clear();
  // [vec-fix] 基础向量缓存持有的是 load() 快照里的词条对象，删词后不清就会一直召回幽灵词条。
  vectorCache = null;
  customVectorCache = null;
  libraryVectorCache = null;
}

function load() {
  if (cache) return cache;
  const base = loadBase();
  const libEntries = loadLibraryStore().entries;
  const libDeleted = new Set(libEntries.filter((e) => e.deleted === true).map((e) => e.term));
  const libCustom = libEntries
    .filter((e) => !e.deleted && e.pre2012)
    .map((e) => ({
      term: String(e.term),
      categoryPath: Array.isArray(e.categoryPath) && e.categoryPath.length ? e.categoryPath.map(String) : ['其他', '自定义', '新增'],
      pre2012: String(e.pre2012),
      distorted: String(e.distorted || ''),
      guard: String(e.guard || ''),
      praise: false,
      bulk: false,
      vector: false,
      custom: true,
      libraryCustom: true,
      aliases: Array.isArray(e.aliases) ? e.aliases.map(String).filter(Boolean) : [],
    }));
  const byTerm = new Map(base.entries.filter((e) => !libDeleted.has(e.term)).map((e) => [e.term, e]));
  for (const e of libCustom) byTerm.set(e.term, e);

  const store = loadPraise().entries;
  const deletedTerms = new Set(store.filter((e) => e.deleted === true).map((e) => e.term));
  const custom = store
    .filter((e) => e.custom === true && e.deleted !== true)
    .map((e) => ({
      term: String(e.term),
      categoryPath: customPath(e),
      pre2012: String(e.pre2012),
      distorted: String(e.distorted || ''),
      guard: String(e.guard || ''),
      praise: true,
      bulk: false,
      vector: false,
      custom: true,
      aliases: Array.isArray(e.aliases) ? e.aliases.map(String).filter(Boolean) : [],
    }));
  for (const term of deletedTerms) byTerm.delete(term);
  for (const e of custom) byTerm.set(e.term, e);
  const entries = [...byTerm.values()];
  const exact = new Map();
  const grams = new Map();
  for (const entry of entries) {
    for (const raw of [entry.term, ...entry.aliases]) {
      const key = normalize(raw);
      if (!key) continue;
      if (!exact.has(key)) exact.set(key, entry);
      const g = key.slice(0, 2);
      if (g.length === 2) {
        if (!grams.has(g)) grams.set(g, []);
        grams.get(g).push(entry);
      }
    }
  }
  const categories = new Map();
  const unclassified = [];
  for (const entry of entries) {
    const cp = entry.categoryPath;
    if (!cp[2] || cp[2] === '未分类') unclassified.push(entry.term);
    const a = cp[0];
    if (!categories.has(a)) categories.set(a, new Map());
    const sub = categories.get(a);
    const b = cp[1] || '未分类二级';
    if (!sub.has(b)) sub.set(b, new Map());
    const leaf = sub.get(b);
    const c = cp[2] || '综合';
    leaf.set(c, (leaf.get(c) || 0) + 1);
  }
  const merged = {
    entries,
    exact,
    grams,
    categories,
    meta: {
      total: entries.length,
      praise: entries.filter((e) => e.praise).length,
      bulk: entries.filter((e) => e.bulk).length,
      unclassified3: unclassified.length,
      bytes: base.meta.bytes,
      mtime: Math.max(base.meta.mtime, loadPraise().meta.mtime || 0),
    },
  };
  // [degraded-cache] 任何一个子库读失败时，合并视图都是不完整的。
  // 缓存它会让"文件修好后界面仍旧空着"，直到重启进程——这跟 loadBase 的注释承诺正好相反。
  if (storeFailure('base') || storeFailure('praise') || storeFailure('library')) {
    return { ...merged, degraded: true };
  }
  cache = merged;
  return cache;
}

function classifyPraise(term, pre2012, distorted) {
  const text = term + ' ' + pre2012 + ' ' + distorted;
  if (/(漂亮|好看|美丽|帅|可爱|气质|身材|脸|皮肤|清秀|俊|颜值|外表|高挑|苗条|白净|有型)/.test(text)) return ['夸赞/评价', '外貌气质', '外形夸赞'];
  if (/(做饭|持家|过日子|照顾|干净|家务|生活|勤快|节俭|会照顾)/.test(text)) return ['夸赞/评价', '生活持家', '生活夸赞'];
  if (/(能干|聪明|才华|手艺|能力|本事|工作|学习|专业|巧)/.test(text)) return ['夸赞/评价', '能力才华', '能力夸赞'];
  return ['夸赞/评价', '人品性格', '品性夸赞'];
}

function readStanceOne(file) {
  if (!file) return null;
  try {
    const text = fs.readFileSync(file, 'utf8');
    const st = fs.statSync(file);
    return { text, path: file, bytes: Buffer.byteLength(text), mtime: st.mtimeMs };
  } catch { return null; }
}

// [unify] 插件内优先；外部镜像比它新时采用外部内容并回写插件内。
// 这样只改一边也不会分叉，而插件内始终是唯一真相源。
function readStanceFile() {
  const bundled = readStanceOne(BUNDLED_STANCE);
  const shared = readStanceOne(SHARED_STANCE);
  if (shared && shared.text.trim() && (!bundled || shared.mtime > bundled.mtime + 1000)) {
    let mirrored = false;
    try {
      // [mirror-fix] 原来强依赖 statSync 成功（文件不存在就直接放弃回写），
      // 而且没给 444 的目标解封：Windows 上 rename 到只读文件会 EPERM，
      // 失败被 catch 吞掉后仍然返回 mirrored:true —— 面板显示「已同步」，磁盘其实没动。
      let prev = null;
      try { prev = fs.statSync(BUNDLED_STANCE).mode & 0o777; } catch {}
      // [atomic] 先写同目录临时文件再 rename：中途断电/崩溃不会留下半截立场文件。
      const tmpStance = BUNDLED_STANCE + '.tmp-' + process.pid;
      try {
        fs.writeFileSync(tmpStance, shared.text, 'utf8');
        fs.chmodSync(tmpStance, 0o644);
        if (prev !== null) { try { fs.chmodSync(BUNDLED_STANCE, 0o644); } catch {} }
        fs.renameSync(tmpStance, BUNDLED_STANCE);
        mirrored = true;
        if (prev !== null) { try { fs.chmodSync(BUNDLED_STANCE, prev); } catch {} }
      } finally {
        // [atomic] rename 成功时 tmpStance 已不存在，这里只在失败时兜底清理；
        // 否则回写被占用会留下 .tmp-PID 文件，越积越多。
        try { if (fs.existsSync(tmpStance)) fs.unlinkSync(tmpStance); } catch {}
      }
    } catch (e) { warnOnce('stance-mirror', '外部立场回写插件内失败（本次仍按外部内容注入）', e); }
    return { ...shared, path: BUNDLED_STANCE, mirrored };
  }
  return bundled || shared || { text: '', path: '', bytes: 0, mtime: 0 };
}

function readStanceStore() {
  const read = readJsonStore(STANCES_FILE);
  if (!read.ok && read.code !== 'ENOENT') {
    // [stance-guard] 读失败退化成空 store，下一次切换模式/新建立场就会把 stances.json 覆盖成空。
    setStoreState('stance', false, read.error);
    warnOnce('stance-store', '自定义立场读取失败，本次按空处理（不允许写）', new Error(read.error));
    return { version: 1, mode: 'topic', selectedId: DEFAULT_STANCE_ID, stances: [], degraded: true };
  }
  setStoreState('stance', true);
  const j = read.ok ? read.data : null;
  const stances = Array.isArray(j?.stances) ? j.stances.filter((x) => x && x.id && x.id !== DEFAULT_STANCE_ID).map((x) => ({
    id: String(x.id), name: String(x.name || '未命名立场').slice(0, 80), text: String(x.text || ''),
    builtin: false, updatedAt: Number(x.updatedAt) || 0,
  })) : [];
  return {
    version: 1,
    mode: j?.mode === 'global' ? 'global' : 'topic',
    selectedId: String(j?.selectedId || DEFAULT_STANCE_ID),
    stances,
  };
}

function writeStanceStore(store) {
  refuseWriteOnDegraded('stance', '自定义立场');
  const body = { version: 1, mode: store.mode === 'global' ? 'global' : 'topic', selectedId: String(store.selectedId || DEFAULT_STANCE_ID), stances: (store.stances || []).slice(0, 60) };
  backupStore(STANCES_FILE);
  atomicWrite(STANCES_FILE, JSON.stringify(body, null, 2));
  setStoreState('stance', true);
  invalidateStanceReadCache();   // [io-cache] 写完立刻失效，避免 200ms 内读到旧立场
}

function stanceList(store = readStanceStore()) {
  const def = readStanceFile();
  const list = [{ id: DEFAULT_STANCE_ID, name: DEFAULT_STANCE_NAME, text: def.text, path: def.path, builtin: true, selected: store.selectedId === DEFAULT_STANCE_ID }];
  for (const s of store.stances) list.push({ ...s, path: 'custom:' + s.id, selected: store.selectedId === s.id });
  return list;
}

function selectedStance(store = readStanceStore()) {
  if (store.selectedId === DEFAULT_STANCE_ID) return stanceList(store)[0];
  return stanceList(store).find((s) => s.id === store.selectedId) || stanceList({ ...store, selectedId: DEFAULT_STANCE_ID })[0];
}

// [io-cache] readStance() 一轮里会被调用好几次（computeStance / stanceSig / stanceLabelText /
// 环境自检…），每次都重新读 stances.json 再读一遍立场正文，等于一个请求读盘六七次。
// 立场正文 6.6 KB 不算大，但这是每轮都在发生的固定开销。
// 给它一个 200ms 的短缓存：同一轮里的重复读取直接命中；文件改动最多晚 200ms 被发现，
// 而所有写入口（保存/切换/删除/回写）都会主动失效，所以不会读到旧内容。
let stanceReadCache = null;
let stanceReadCacheAt = 0;

function invalidateStanceReadCache() {
  stanceReadCache = null;
  stanceReadCacheAt = 0;
}

function readStance() {
  const now = Date.now();
  if (stanceReadCache && now - stanceReadCacheAt < 200) return stanceReadCache;
  const store = readStanceStore();
  const item = selectedStance(store);
  const text = String(item?.text || '');
  stanceReadCache = { text, path: item?.path || '', bytes: Buffer.byteLength(text), mtime: item?.builtin ? readStanceFile().mtime : Number(item?.updatedAt) || Date.now(), id: item?.id || DEFAULT_STANCE_ID, name: item?.name || DEFAULT_STANCE_NAME, mode: store.mode, selectedId: store.selectedId };
  stanceReadCacheAt = now;
  return stanceReadCache;
}

// [stance-vector] 立场只注入核心 + 当前话题最相关的 1~2 段，避免整篇 3k 字每轮全塞。
const STANCE_CORE = '【一级·立场·最高优先】平权＝同一行为同一责任同一语气；反极端/特权/双标/伪理中客；被剥削、被压迫、老实人、正常人先接住，不分男女；女性困境先分外部制度还是群体反噬，反噬不兜底、不洗白、不连坐无辜；看事实行为不按性别预设；对调只在真涉及性别争议时做（责任归谁、谁吃亏、该不该），纯业务/技术/术语/生活问题按事实直接答，别一上来就性别转换回怼。历史断言分四层（事实/规范/制度/时代阶层），别把“规范成形晚”说成“事实不存在”，也别反向本质化。伪理中客不是各打五十大板：先定行为/证据/同意/权力，有侵害先指出，无证据不造对称。实事求是：从现实出发，不拿应然当实然；抓主要矛盾，具体问题具体分析；对调只查双标与归因。社会主义坐标：人民整体与劳动者优先，国家/人民利益高于群体话语套利；六问（谁获益/谁付账/谁替谁说话/转移矛盾/消耗团结/配合外部叙事）；只识别被资本流量外部力量劫持的那一层。价值观当尺不当口号：平等＝权利义务对称，公正法治落回法条与执法实践、看证据不按性别预设，诚信对治数据裁剪断章取义，友善对普通男女、和谐不升级为群体战争。举一反三挑一处掐，不整套走：换主语还站得住吗／这理由能不能替任何结论服务（传统、人性、大家都这样）／说的是具体行为还是给一群人定性／推到极端还成立吗。只讲经历情绪就别套，破不了别硬找——硬找变抬杠。举一反三不是找对称，「他也这样」是比烂。毛式四问：先分事实还是结论（没调查不说话，只有结论先问哪次什么事）／抓主要矛盾（最压人那条拎出来，其余带过，别顺着清单一条条答）／分主次不五五开（谁起因、谁扩大、谁有退路，抹平主次等于让该追问的那方上岸）／具体问题具体分析（不把具体人往群体上挂）。';
let stanceVectorIndex = null;
let stanceVecBuilding = null;
// [hardening] 向量服务失败后 60s 内不再重试，避免服务半死时每轮 36s 空转。
let stanceEmbedDownUntil = 0;
const STANCE_EMBED_COOLDOWN_MS = 60000;
const stanceQueryVectors = new Map();

function stanceSections(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let cur = null;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (cur && cur.text.trim()) out.push(cur);
      cur = { heading: line.replace(/^##\s+/, '').trim(), text: '' };
    } else if (cur) {
      cur.text += line + '\n';
    }
  }
  if (cur && cur.text.trim()) out.push(cur);
  return out
    .map((s) => ({ heading: s.heading, text: s.text.trim() }))
    .filter((s) => s.text.length >= 30 && !/^目录$/.test(s.heading));
}

function stanceSig() {
  const text = readStance().text;
  // [empty] sha1('') 也是一个合法签名：立场为空时照样能建出空索引并落盘，
  // 之后每次启动都被当成「已是最新」。空内容直接给空签名，让 ensureStanceVectors 早退。
  if (!String(text || '').trim()) return '';
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function stanceVec(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i += 1) { const p = Number(a[i]) || 0; const q = Number(b[i]) || 0; d += p * q; x += p * p; y += q * q; }
  return d && x && y ? d / Math.sqrt(x * y) : 0;
}

// [breaker] embedding 服务挂掉时，每条消息都会撞一次 12 秒超时，异步也照样堆请求。
// 连续失败 3 次就熔断 2 分钟，期间直接返回空，语义召回暂时缺席、关键词照常命中。
let stanceEmbedFails = 0;
async function stanceEmbed(texts) {
  if (Date.now() < stanceEmbedDownUntil) return [];
  try {
    const r = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texts: texts.slice(0, 24) }),
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json();
    const ok = j && j.ok && Array.isArray(j.vectors);
    if (ok) stanceEmbedFails = 0;
    return ok ? j.vectors : [];
  } catch {
    stanceEmbedFails += 1;
    if (stanceEmbedFails >= 3) { stanceEmbedDownUntil = Date.now() + 120000; stanceEmbedFails = 0; }
    return [];
  }
}

async function ensureStanceVectors() {
  const sig = stanceSig();
  if (!sig) return null;
  if (stanceVectorIndex?.sig === sig) return stanceVectorIndex;
  if (stanceVecBuilding) return stanceVecBuilding;
  if (Date.now() < stanceEmbedDownUntil) return null;
  try {
    const old = JSON.parse(fs.readFileSync(STANCE_VECTOR_FILE, 'utf8'));
    const dimOk = !old?.dim || (Array.isArray(old.sections) && old.sections.every((s) => Array.isArray(s.vector) && s.vector.length === old.dim));
    if (old?.sig === sig && Array.isArray(old.sections) && old.sections.length && dimOk) {
      stanceVectorIndex = old;
      return old;
    }
    if (old?.sig === sig && !dimOk) warnOnce('stance-vec-dim', '立场向量维度与索引声明不一致，重建索引');
  } catch (e) {
    // [corrupt] 只有「文件内容真的坏了」（JSON 解析失败）才改名留证。
    // 原来任何异常都改名：权限被拒 / 被杀软锁住也会把好文件搬走，
    // 现场那个 1 字节的 stance-vectors.json.corrupt-* 就是这么产生的。
    if (e instanceof SyntaxError) {
      try {
        if (fs.existsSync(STANCE_VECTOR_FILE)) {
          unsealFile(STANCE_VECTOR_FILE);
          fs.renameSync(STANCE_VECTOR_FILE, STANCE_VECTOR_FILE + '.corrupt-' + Date.now());
        }
      } catch (e2) { warnOnce('stance-vec-corrupt', '立场向量损坏，已备份并准备重建', e2); }
    } else if (e?.code !== 'ENOENT') {
      // 新装 / 换数据目录时这个文件本来就不存在，不该刷一条「读取失败」。
      warnOnce('stance-vec-read', '立场向量索引读取失败，准备重建（未改动原文件）', e);
    }
  }
  stanceVecBuilding = (async () => {
    try {
      const sections = stanceSections(readStance().text);
      const chunkList = stanceChunks(readStance().text);
      const vectors = [];
      for (let i = 0; i < sections.length; i += 12) {
        const chunk = sections.slice(i, i + 12);
        const got = await stanceEmbed(chunk.map((s) => s.heading + '\n' + s.text));
        if (got.length !== chunk.length) throw new Error('stance embedding mismatch');
        vectors.push(...got);
      }
      const chunkVectors = [];
      for (let i = 0; i < chunkList.length; i += 24) {
        const chunk = chunkList.slice(i, i + 24);
        const got = await stanceEmbed(chunk.map((c) => c.label + '\n' + c.text));
        if (got.length !== chunk.length) throw new Error('stance chunk embedding mismatch');
        chunkVectors.push(...got);
      }
      const index = { sig, model: 'bge-small-zh-v1.5', dim: vectors[0]?.length || 0, updatedAt: Date.now(), sections: sections.map((s, i) => ({ ...s, vector: vectors[i] })), chunks: chunkList.map((c, i) => ({ ...c, vector: chunkVectors[i] })) };
      // [hardening] 原子写：temp → rename，写入中断不会留下半截索引
      // [retry] 落盘失败原来直接吞掉：内存里明明有索引，重启后又得重建一次（还要再撞 12 秒超时）。
      // 现在重试一次并明确告警。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let tmpVec = '';
        try {
          unsealFile(STANCE_VECTOR_FILE);
          tmpVec = STANCE_VECTOR_FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
          fs.writeFileSync(tmpVec, JSON.stringify(index), 'utf8');
          fs.renameSync(tmpVec, STANCE_VECTOR_FILE);
          stanceEmbedDownUntil = 0;
          break;
        } catch (e) {
          try { if (tmpVec) fs.unlinkSync(tmpVec); } catch {}
          if (attempt === 1) warnOnce('stance-vec-save', '立场向量索引落盘失败（内存索引仍可用）', e);
        } finally {
          try { sealFile(STANCE_VECTOR_FILE); } catch {}
        }
      }
      stanceVectorIndex = index;
      return index;
    } catch { stanceEmbedDownUntil = Date.now() + STANCE_EMBED_COOLDOWN_MS; return null; }
    finally { stanceVecBuilding = null; }
  })();
  return stanceVecBuilding;
}

// [topic-map] 话题 → 节的静态映射。选块原本主要靠 embedding 余弦，但 embedding 是外部服务：
// 服务不在、超时、熔断期间 cos 全是 null，「婚后家务怎么分」这种最常见的问法会一块都选不上，
// 只剩一句空底线。这份表不依赖任何网络，先保证「问什么给什么」，向量只用来做同义扩展。
// 第一位是该话题的主节（+12），第二位是可以补的配对节（+6）。
const STANCE_TOPIC_MAP = [
  [/(家务|谁洗碗|谁做饭|谁带娃|谁收拾|分担|照料|情绪劳动|丧偶式|全职太太|家庭主妇)/, ['亲密关系', '女性困境']],
  [/(彩礼|婚房|嫁妆|婚前协议|AA制|钱谁管|买房|房产证)/, ['判断顺序', '亲密关系']],
  // 亲属称谓要单独收：人不会说「我婆婆和我有婆媳矛盾」，只会说「婆婆天天挑我毛病」。
  [/(婆媳|婆婆|公公|岳母|丈母娘|小姑子|大姑姐|嫂子|催婚|催生|催育|逼婚|月子|产后|带娃|育儿|鸡娃|陪读)/, ['亲密关系', '女性困境']],
  [/(出轨|外遇|小三|婚外情|背叛|劈腿)/, ['亲密关系', '底线']],
  [/(家暴|打|暴力|性侵|骚扰|拐卖|伤情|取证)/, ['底线', '女性困境']],
  [/(职场|招聘|晋升|升职|同工同酬|工资差|35|求职|面试|女同事)/, ['女性困境', '温柔']],
  // [gentle] 温柔不分性别：被剥削/被压迫/老实人/正常人先接住；男性压力与女性困境互为配节。
  [/(被剥削|被压迫|老实人|正常人|受欺负|被欺负|被占便宜|被甩锅|受委屈|撑不住|喘不过气|喊累|扛不住|压力大)/, ['温柔', '女性困境']],
  [/(历史|古代|传统|自古|三从四德|贞操|裹脚|缠足|纳妾|休妻|守节|女子无才)/, ['历史断言', '判断顺序']],
  [/(阶级|资本|剥削|上层|压榨|劳动者|打工人|贫富|转移矛盾)/, ['阶级利益', '人民坐标']],
  [/(境外|舆论|颜色革命|历史虚无|带节奏|外部势力)/, ['人民坐标', '核心价值观']],
  [/(中立|双标|理中客|各打五十大板|都有问题|客观说)/, ['伪理中客', '底线']],
  [/(物化|打分|估值|提款机|性价比|按条件|明码标价|价值几何)/, ['物化与对冲', '判断顺序']],
  [/(父权|结构性|制度性|系统性|根子上)/, ['判断顺序', '历史断言']],
  // 生育选择与情感操控是两个高频独立话题，之前只靠大词表沾边，选不出对的节。
  [/(二胎|生二胎|生孩子|要孩子|丁克|不婚|独身|催二胎)/, ['亲密关系', '女性困境']],
  // normalize 会 toLowerCase，这里必须写小写，否则 PUA 永远匹配不上。
  [/(pua|情感操控|冷暴力|经济控制|煤气灯|精神控制|贬低打压)/, ['底线', '亲密关系']],
  [/(论文|研究|数据|统计|样本|问卷|方法论)/, ['研究校准', '方法论']],
  // [juyifansan] 「这套话哪里不对」「怎么反驳」这类求拆解的问法，最需要的正是举一反三。
  // 以前这类只能选到「判断顺序」，给的是流程（谁做了什么→证据→归因），
  // 给不出「从哪下手」；判断顺序反而让回答更像在背步骤。
  [/(怎么反驳|怎么拆|拆一下|哪里有问题|站不住|说不通|诡辩|偷换概念|以偏概全|稻草人|凭什么|这套话|这套说法|逻辑上)/, ['举一反三', '判断顺序']],
  // [mao] 求判断、求分析、问「谁的责任」这类，最需要的是先看透再开口。
  // 以前只落到「判断顺序」，那是流程（谁做了什么→证据→归因），缺「怎么抓主次」。
  [/(该不该|谁的责任|怎么判断|怎么分析|帮我分析|怎么看这件事|到底谁|公平吗|讲不讲理|有道理吗)/, ['毛式四问', '判断顺序']],
  [/(词|叫法|说法|定义|梗|什么意思)/, ['词条用法', '核心原则']],
];
// 话题表命中时给的分值：要高于大词表的默认加分（2~5），低于 mustPick 的定向加分（1000）。
const STANCE_TOPIC_HIT = 12;

function lexicalStanceScore(section, text) {
  const t = normalize(text);
  let score = 0;
  const add = (re, n) => { if (re.test(t)) score += n; };
  add(/男|彩礼|婚房|养家|35|工伤|抚养|探视|家暴|性侵/, 3);
  add(/女|生育|孕产|土地|拐卖|照料|托育|职场|骚扰/, 3);
  add(/中立|双标|理中客|各打五十大板|都有问题|责任|证据|法律|权力/, 2);
  add(/阶级|上层|资本|剥削|压迫|利益|获利|转移矛盾|劳动者|打工人|贫富|阶级斗争/, 5);
  add(/国家|人民|集体|劳动者|共同富裕|境外|舆论|民族|团结|治理|霸权/, 4);
  if (/社会主义/.test(section.heading)) score += /国家|人民|集体|劳动者|资本|境外|舆论|共同富裕|阶级|团结/.test(t) ? 10 : -3;
  if (/扣帽子/.test(section.heading)) score -= 50; // [label-gate] 手册不参与话题选节，只由门控块注入
  add(/词|库|夸赞|意思|定义/, 1);
  if (/研究校准/.test(section.heading) && !/论文|研究|GAMA|数据|统计|样本/.test(t)) score -= 20;
  if (/温柔/.test(section.heading)) score += /男|被剥削|剥削|压迫|老实|正常|普通人|委屈|撑不住|扛不住|喘不过气|受欺负|被欺负|被占便宜|被甩锅|彩礼|养家|抚养|探视|工伤|求职|求助|情绪/.test(t) ? 8 : -2;
  if (/女性困境/.test(section.heading)) score += /女|生育|孕产|土地|拐卖|照料|托育|骚扰|家暴/.test(t) ? 8 : -2;
  if (/阶级与利益/.test(section.heading)) score += /阶级|上层|资本|剥削|压迫|利益|获利|转移矛盾|劳动者|打工人|贫富|阶级斗争/.test(t) ? 10 : -3;
  if (/伪理中客/.test(section.heading)) score += /中立|双标|理中客|各打五十大板|都有问题/.test(t) ? 8 : -2;
  if (/词条怎么用/.test(section.heading)) score += /词|库|夸赞|意思|定义|梗/.test(t) ? 6 : -2;
  for (const m of section.heading.matchAll(/[\u4e00-\u9fa5]{2,6}/g)) if (t.includes(m[0])) score += 1;
  // [topic-map] 话题映射：embedding 不可用时这是唯一能分清「问的是什么」的信号。
  const secLabel = stanceLabel(section.heading);
  for (const [re, wants] of STANCE_TOPIC_MAP) {
    if (!re.test(t)) continue;
    const k = wants.indexOf(secLabel);
    if (k === 0) score += STANCE_TOPIC_HIT;
    else if (k === 1) score += Math.round(STANCE_TOPIC_HIT / 2);
  }
  return score;
}

async function prefetchStanceVector(sessionId, text) {
  const t = String(text || '').trim().slice(0, 1000);
  if (!t || stanceQueryVectors.has(t)) return;
  const idx = await ensureStanceVectors();
  if (!idx) return;
  const v = await stanceEmbed([t]);
  if (Array.isArray(v?.[0])) {
    stanceQueryVectors.set(t, v[0]);
    if (stanceQueryVectors.size > 200) stanceQueryVectors.delete(stanceQueryVectors.keys().next().value);
  }
}

// [topic-gate] 话题判定：强议题、弱词 + 议题、严重侵害；临床/学术/数据语境降误触发。
const STANCE_STRONG_RE = /(性别|平权|女权|女拳|男权|男拳|田园女权|女利|女本位|男本位|性别对立|性别双标|性别红利|性别特权|父权|男凝|女凝|物化|规训|雌竞|媚男|厌女|厌男|普信|小仙女|捞女|渣男|妈宝|扶弟魔|凤凰男|婚驴|娇妻|婚女|单女|宝妈|爹味|国男|郭楠|下头男|汉子茶|鉴擦|擦边|彩礼|嫁妆|冠姓|继承权|家暴|性侵|性骚扰|诬告|强奸|拐卖|生育|产假|孕产|哺乳|重男轻女|重女轻男|冠姓权|阶级|上层|资本|剥削|压迫|劳动者|打工人|贫富|阶级斗争|娘炮|阳刚之气|男子汉|剩女|光棍|女司机|处女情结|婚后财产|处女)/;
const STANCE_WEAK_RE = /(婚姻|离婚|家务|男女|男性|女性|贞洁|贞操|主妇|全职太太|全职妈妈|家庭主妇|贤惠|温柔|体贴|勤俭|持家|懂事|乖巧|顾家|相夫教子|贤妻良母|男主外女主内|婚房|相亲|育儿|情绪劳动|家务劳动|(女|男)(同事|员工|领导|上司|下属|朋友|同学|室友|邻居|司机|医生|老师|乘客)|老公|老婆|男友|女友|结婚|婚礼|买房|房子|婆婆|丈母娘|婆媳|公婆|催生|带娃|出轨|小三|二婚|男的|女的|女生|男生|婚育|产后|怀孕|生孩子|不想生|要孩子|育儿分工)/;
// [token-opt] 中档词：本身就是议题的话术/双标类，命中即按立场话题处理（旧版漏召回的正是这一类）。
const STANCE_MID_RE = /(双标|双重标准|理中客|各打五十大板|一个巴掌拍不响|中立|话术|洗白|开脱|连坐|性别红利|完美受害者|受害者有罪|情绪化|仇男|厌女|媚男|雌竞|普信|捞女|小仙女|渣男|妈宝|扶弟魔|凤凰男|婚驴|娇妻|打拳|拳师|PUA|情感操控|煤气灯|道德绑架|卖惨|打压式|矫情|AA制|AA 制)/;
const STANCE_ISSUE_RE = /(公平|平等|双标|应该|合理|过分|正常吗|轻松吗|辛苦吗|累吗|公平吗|合理吗|过分吗|怎么看|怎么评价|如何看|为什么|是什么|什么意思|凭什么|算不算|算得上|是不是|问题|矛盾|压力|困境|剥削|压迫|权利|义务|责任|标准|对错|争议|歧视|偏见|要求|期待|评价|讨论|觉得|怎么分|如何分|该不该|值不值|有没有|是否|吗|嘛|怎么办|咋办|谁出钱|谁买单|话术|道理|影响|维权|投诉|举报|怎么回|难在哪|怎么破|咋整|怎么处理|如何处理|能分|分多少|怎么沟通|怎么谈|不带)/;
const STANCE_SEVERE_RE = /(家暴|性侵|性骚扰|强奸|拐卖|诬告|重男轻女|重女轻男|性别暴力|婚内强奸|荡妇羞辱|完美受害者|受害者有罪论|贞操绑架|贞洁牌坊|母职惩罚|职场歧视|同工同酬|生育权|堕胎权|性同意|男性被家暴|男性被性侵|(被|挨|遭)(我|你|他|她|人)?(打|揍|踢|扇|掐|踹)(?!断|破|开|扰|乱|败|倒)|该打|欠打|打女人|打男人|动手打|扇(了|过)?(耳光|巴掌)|暴力相向|往死里打)/;
// [objectify] 借商业术语包装的物化：把人拆成收益项核算。
// 判据必须是「性别/关系词」和「资产化词」同时出现——单独一个「估值泡沫」「财务造假」
// 是正经财经话题，不能当物化处理（第一版就是这么误伤的）。
// [history-rewrite] 岁月史书：把某性别做过的事改说成另一性别做的。
// 「谈历史」不算，「改归属」才算——所以要行为/贡献词和改写动词同现。
const STANCE_HISTORY_RE = /((说成|讲成|写成|改成|算成|归给|赖给|推给|扣给).{0,10}(男|女)|(男|女).{0,12}(成就|功劳|贡献|发明|创造|坏事|罪行|压迫).{0,12}(说成|讲成|其实是|全都是|都是|抢|偷|篡改|伪造)|(说成|其实是).{0,8}(男|女).{0,6}(干|做|造|发明)|岁月史书|篡改历史|伪造历史|历史被改写)/;
const STANCE_OBJ_ASSET_RE = /(核心资产|不良资产|资产归零|资产减值|估值泡沫|估值分歧|财务造假|净值|估值|折旧|减值|收益率)/;
// [obj-person] 原来只有关系名词（女友/老婆…），「我算你的性价比」「给她打个分」这类人称代词版本全部漏判。
// 单个 ASCII「B」也去掉了：A/B 测试、B 站会把纯技术句带进物化判定。
const STANCE_OBJ_PERSON_RE = /(她的|女友|女朋友|老婆|老婆子|女生|女人|女方|妹子|对象|伴侣|恋爱|感情|婚恋|相亲|对方|你|您|他|她|咱|人家|逼|屄)/;
// 这个组合本身就是物化，不管有没有资产词。
const STANCE_OBJ_STRONG_RE = /(把.{0,4}[B逼屄].{0,8}(剔除|去掉|抠掉|扣掉|排除)|恋爱资产|女人的价值|她的实际价值|性体验.{0,10}(假装|撑起来|造假))/;
// [obj-trade] 「你把我当提款机，我算你的性价比」这类互相估值的话，之前只有「物化/工具」单边词，
// 反手估回去的说法一个都没收，结果最典型的对冲场景零注入。
// [obj-fp] 但「性价比 / 打分 / 估值」同时是财经和技术语境的高频词：
// 「这家公司估值太高了」「这个手机性价比高」都被这条单独命中判成 L2 全量注入。
// 现在拆成强/弱两档：强词单独成立；弱词必须同时出现人称关系词，而且句子里没有商业主体。
const STANCE_OBJ_TRADE_STRONG_RE = /(提款机|取款机|明码标价|按条件(?:打(?:个|一下)?分|估值|筛选|挑)|条件表|筛选条件|资产化|门当户对|算她|算他|算一下她|算一下他)/;
const STANCE_OBJ_TRADE_WEAK_RE = /(性价比|打(?:了)?(?:个|一下)?分|评分|估值|折旧|值不值|值多少|挂牌)/;
// 出现这些词说明在谈生意/产品/技术，不是在给人估值。
const STANCE_OBJ_BUSINESS_RE = /(公司|企业|股票|基金|股价|房价|项目|产品|方案|设备|手机|车型|代码|函数|接口|系统|业务|市场|行业|财报|营收|利润|成本|报价|预算|投标|采购|性能|内存|测试|上线|部署|接口|算法|模型)/;
function stanceObjectify(t) {
  const x = String(t || '');
  if (STANCE_OBJ_STRONG_RE.test(x)) return true;
  const business = STANCE_OBJ_BUSINESS_RE.test(x);
  if (!business && STANCE_OBJ_TRADE_STRONG_RE.test(x)) return true;
  const person = STANCE_OBJ_PERSON_RE.test(x);
  if (!person) return false;
  // [obj-business] 句子里有明确商业/技术主体时，「估值/打分/性价比」是在说那个东西，
  // 「她说的估值模型不对」不该因为有个「她」就判成物化。
  if (business) return false;
  if (STANCE_OBJ_TRADE_WEAK_RE.test(x)) return true;
  return STANCE_OBJ_ASSET_RE.test(x);
}
const STANCE_NEUTRAL_RE = /(性别比|性别比例|性别鉴定|性别检测|性别分化|性别决定|性别发育|性别字段|性别选项|性别统计|性别研究|性别教育|性别预算|性别数据|性别分析|性别差异研究|生物学性别|染色体|激素|生殖系统|产检|产科|哺乳期护理|哺乳姿势|家暴伤情鉴定|性侵取证|法律援助|法律条文|论文|研究|统计|数据|报告|文献|病例|医学|诊断|治疗|康复|保险|报销|产假|陪产假|生育津贴|产检假|产假天数|产假政策|劳动法|民法典|司法解释|资本运作|资本市场|融资|估值|股价|上层建筑|经济基础|压迫感|处女作|婚姻法|婚姻登记|离婚冷静期)/;
// [pseudo-neutral] 聊天平台（QQ / B站 / 贴吧 / 小黑盒）最常见的开场结构：
// 「纯路人」「说句公道话」「就事论事」「理性讨论」——先把位置摆到中立，再往里塞立场。
// 这类句式本身就是伪理中客的引子，比「各打五十大板」出现得更早、更隐蔽。
// 必须配性别/婚恋词才算数：「说句公道话，这代码写得不行」不该被它扫到。
const STANCE_PSEUDO_NEUTRAL_RE = /(纯路人|说句公道话|说句实话|说句心里话|客观说|客观讲|就事论事|理性讨论|理性分析|不站队|两边都有问题|各退一步|都不容易|都不是好东西|我谁也不帮|无利益相关)/;
const STANCE_ARGUMENT_RE = /(应该|不该|双标|公平|平等|权利|义务|责任|歧视|压迫|剥削|物化|规训|洗白|开脱|连坐|特权|红利|谁对|谁错|合理吗|过分吗|怎么看|怎么评价|如何看)/;
const STANCE_GENERIC_HIT = new Set(['家庭','婚姻','女性','男性','男女','家务','生育','孩子','父母','夫妻','结婚','离婚','工作','职场','法律','责任','权利','义务','性别','爱情','感情']);
// [token-opt] CORE 分级：一般相关轮给 lite，强议题 / 阶级 / 门控命中才给 full。
const STANCE_CORE_LITE = '【一级·立场】平权＝同一行为同一责任同一语气。不各打五十大板、不连坐、不伪理中客——先定行为证据同意权力，有侵害先指出，没证据不造对称。对调只在性别争议时做，查双标与归因，不要求对称处罚；业务技术按事实答，别动辄性转回怼；不拿应然当实然。被剥削、被压迫、老实人、正常人先接住，不分男女；女性困境先分外部还是反噬，反噬不兜底不洗白。谁获益、谁付账、谁替谁说话。人民与劳动者优先。平等＝权利义务对称；公正法治落回法条与证据；诚信对治断章取义；友善不扫普通男女；和谐不升级对立。举一反三掐一处不整套走，破不了别硬找；不是找对称。毛式四问：事实还是结论／抓主要矛盾／分主次不五五开／具体问题具体分析。';
const STANCE_SECTION_MODE = String(process.env.ADL_STANCE_SECTION || '').toLowerCase() === 'on';  // 回退：留在 system prompt
const STANCE_CHUNK_MODE = String(process.env.ADL_STANCE_CHUNK || '').toLowerCase() !== 'off';      // off：回退整节注入
const STANCE_CORE_MODE = String(process.env.ADL_STANCE_CORE || 'auto').toLowerCase();              // auto|lite|full
const STANCE_SIM_FLOOR = (() => { const n = Number(process.env.ADL_STANCE_SIM); return Number.isFinite(n) && n > 0 ? n : 0.3; })();
const LEVEL_OFF = String(process.env.ADL_TOPIC_LEVEL || '').toLowerCase() === 'off';
const STANCE_CHUNK_MAX = 170;    // 单块上限（字）：200→170，块更贴句子，也省字
const STANCE_INJECT_MAX = 340;   // 380→340：L2 两块各 170 刚好够，多出的字挤掉的是判据   // chunk 注入总量上限（字）：480→380
// [budget] 最后一道闸：不管走整节、核心还是块，单轮立场段总长不超过这个数。
// 整节注入最长曾到 870+ 字，一轮就要吃掉半屏预算，而且越长越容易被模型当台词念。
const PROMPT_MAX = Math.max(600, Number(process.env.ADL_PROMPT_MAX) || 2400);
// [limit] 自定义立场单条正文上限：它在 prompt 里是整段注入，没有上限等于把上下文交给粘贴板。
const STANCE_TEXT_MAX = 20000;
const STANCE_WHOLE_RE = /^九、/;  // 坐标节整节注入：六问与九项判据必须完整
// [topic-level] 分档用的辅助正则（只新增，不改上面任何一条判定正则）。
const STANCE_COORD_RE = /(国家利益|人民利益|集体利益|共同富裕|劳动者利益|境外舆论|舆论战|颜色革命|历史虚无|六问|谁获益|谁付账|替谁说话|转移矛盾|消耗团结|外部叙事|谁在靠|谁靠|谁在赚|谁赚|核心价值观|社会主义核心价值观|权利义务对称|公正法治|平等公正)/;
const STANCE_CLASS_RE = /(阶级|上层|资本|剥削|压迫|劳动者|打工人|贫富|阶级斗争)/;
const STANCE_ACTIVE_RE = /(不做|从没|从不|老是|总是|天天|非得|非要|就不|还得|凭什么|难道|催|说三道四|指指点点|也能|也可以|也能当|凭什么不能|难道不能|就不行|怎么会|哪有|哪里比)/;
// [transmit-assert] 转述句里带「都这样/全这样」是群体断言，不是单纯复述，不能因为转述就压到 0。
const STANCE_TRANSMIT_ASSERT_RE = /(都这样|都一个样|全这样|都这样吧|都这么|没一个|就没见过|个个都|个个都是)/;
// [topic-word] 强议题词：本身就是性别议题的核心场景（出轨/男主外女主内/彩礼/婆媳…），
// 命中即够抬到 L1。以前这类词混在 WEAK 里，而 weak 必须配 active 副词或问句才抬档，
// 结果「自古以来男主外女主内」这种最典型的断言句反而零注入。
const STANCE_TOPIC_RE = /(出轨|外遇|小三|婚外情|男主外女主内|三从四德|贤妻良母|相夫教子|婆媳|催生|催婚|催育|逼婚|彩礼|婚房|家务分工|情绪劳动|全职太太|家庭主妇|贞操|荡妇|扶弟魔|凤凰男|妈宝|丧偶式育儿|丧偶式婚姻|生育惩罚|职场妈妈|鸡娃|陪读|月子|产后抑郁|身材焦虑|容貌焦虑|年龄焦虑|剩女|光棍|婚前协议|AA制|谁洗碗|谁做饭|谁带娃|家务谁做|钱谁管|女子无才|不读书|不许读书|不让读书|不给读书|读书识字|识字|裹脚|缠足|妾|纳妾|休妻|从一而终|守节|贞节牌坊|女子学堂|女学|小姑子|大姑姐|公公|岳母|丈母娘|二胎|生二胎|生孩子|丁克|不婚|独身|光棍|剩男|家庭暴力|PUA|情感操控|冷暴力|经济控制)|(?:男人|男的|男生|爷们|大老爷们|男人家|女人|女的|女生|媳妇|老婆|丈夫|妻子|娘们)(?:就|都|天生|本来|一辈子)?(?:该|就得|必须|只能|理应|不许|不准|不能|别|活该)(?:养家|买房|出钱|买单|扛|在家|带娃|做饭|让着|伺候|哭|示弱|喊累|怕|矫情|生|让|听男人的)/;
// [meta-query] 词义/来历查询：要的是定义，不是立场校准。以前只能靠 NEUTRAL 里零散词拦，
// 「觉醒是什么意思」靠 GENERAL_HIT 兜，换成生词就漏。这里显式判 query 形态。
const STANCE_META_RE = /(是什么意思|啥意思|什么意思|怎么读|念什么|什么梗|什么来历|为什么叫|出自哪|怎么来的|词源|本义是什么|这个词什么意思|学术定义|的定义是什么|定义是什么|概念是|概念定义|怎么界定|如何界定|理论来源|谁提出的)/;
const STANCE_TRANSMIT_RE = /(他说|她说|有人说|网上说|别人说|朋友说|同学说|同事说|群里说|老师说|教授说|看到.*说|微博上)/;
// [joke] 带「开玩笑/说笑/别当真」的，是调侃不是煽动。之前「哈哈男人没一个好东西（开玩笑的）」
// 被判成 counter 直接顶用户，属于最难受的误判——他明明在逗乐。
const STANCE_JOKE_RE = /(开玩笑|说笑|玩梗|别当真|逗你|随口说|皮一下|划掉|狗头|doge|笑死|哈哈哈|哈哈哈)/;
const STANCE_DEBUG = String(process.env.ADL_STANCE_DEBUG || '').toLowerCase() === 'on';

const STANCE_LABELS = [
  [/研究校准/, '研究校准'], [/方法论/, '方法论'], [/核心原则/, '核心原则'], [/历史与社会科学/, '历史断言'],
  [/阶级与利益/, '阶级利益'], [/判断顺序/, '判断顺序'], [/温柔/, '温柔'],
  [/女性困境/, '女性困境'], [/伪理中客/, '伪理中客'], [/亲密关系/, '亲密关系'],
  [/词条怎么用/, '词条用法'], [/举一反三/, '举一反三'], [/毛式四问/, '毛式四问'], [/底线/, '底线'], [/核心价值观/, '核心价值观'], [/社会主义/, '人民坐标'], [/扣帽子/, '扣帽子'],
];
function stanceLabel(heading) {
  const h = String(heading || '');
  for (const [re, label] of STANCE_LABELS) if (re.test(h)) return label;
  return h.replace(/^[〇一二三四五六七八九十·]+、/, '').slice(0, 8);
}
// [chain] 节间连锁：这几节是同一套判据的不同层，只给一层等于给了一半。
// 人民坐标（谁获益谁付账）与核心价值观（平等/公正/法治）本来就是同一件事的两种说法；
// 底线是价值观落到行为上的边界。只在 L3 联动，且连锁块限 90 字——省字优先，点睛即可。
// [chain] 相关话题配对：一个话题往往得配另一半才能闭环——只接一方的苦会像单边，
// 只讲底线不给判断顺序就落不到行为。原来只有 3 条，20 个话题里大多数配不上。
const STANCE_LINK = {
  温柔: '女性困境', 女性困境: '温柔',      // 两边都要接，不然像站一边
  伪理中客: '底线', 底线: '判断顺序',              // 识假中立要有底线；底线要能落到行为
  判断顺序: '底线',
  阶级利益: '人民坐标', 人民坐标: '阶级利益',      // 阶级分析要有坐标，坐标要落到阶级
  历史断言: '判断顺序',                            // 断旧账最终要回到行为与证据
  亲密关系: '判断顺序',
  词条用法: '核心原则',
  核心原则: '底线',
  扣帽子: '伪理中客',                              // 有打法还得能辨真假中立
  研究校准: '核心原则',
  // [link-key-fix] 键写成「价值观」，实际 label 是「核心价值观」，这条从加上就没生效过。
  核心价值观: '人民坐标', 人民坐标: '核心价值观',
  // [link-obj] 物化对冲最需要配的就是判断顺序：先认现实条件，再看代价，最后才谈应然。
  物化与对冲: '判断顺序',
  // [link-method] 方法论给的是怎么判，核心原则给的是凭什么判，缺一条会像只有招式没有依据。
  方法论: '核心原则',
  // 顺序节没有专属 label，走 fallback 会拿到「顺序：先现实，后」这种半截名，显式配上。
  顺序: '核心原则',
};
// 90 字只够半句判据，配对等于没配。给到 140，能带上一整条可用的话。
const STANCE_LINK_MAX = 140;

// 节内按句末标点切块：块不跨句，尾块太短并入上一块，保证语义单元完整。
function stanceChunks(text) {
  const out = [];
  for (const s of stanceSections(text)) {
    const label = stanceLabel(s.heading);
    if (STANCE_WHOLE_RE.test(s.heading) || s.text.length <= STANCE_CHUNK_MAX) {
      out.push({ heading: s.heading, label, text: s.text });
      continue;
    }
    const sentences = s.text.split(/(?<=[。；！？])/).map((x) => x.trim()).filter(Boolean);
    let buf = '';
    for (const sen of sentences) {
      if (buf && buf.length + sen.length > STANCE_CHUNK_MAX) { out.push({ heading: s.heading, label, text: buf }); buf = ''; }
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

const stanceResolveCache = new WeakMap();
function stanceResolve(data) {
  if (!data || typeof data !== 'object') return { text: '', plan: { gate: false, core: '', sections: [], chunks: [], chars: 0 } };
  const hit = stanceResolveCache.get(data);
  if (hit) return hit;
  const res = computeStance(data);
  // [budget] 全局上限兜底：整节/核心走的是另一条分支，不经过 chunk 预算，
  // 这里统一裁一次，保证单轮立场段最长不超过 PROMPT_MAX。
  if (res.text && res.text.length > PROMPT_MAX) {
    res.text = clip(res.text, PROMPT_MAX);
    res.plan = { ...res.plan, chars: res.text.length, truncated: true };
  }
  stanceResolveCache.set(data, res);
  try { if (data) data.__stancePlan = res.plan; } catch {}
  return res;
}
function stancePromptText(data) { return stanceResolve(data).text; }
export function stanceInjectPlan(data) { return stanceResolve(data).plan; }
export function stanceWarmup() { return ensureStanceVectors(); }
export function stancePrefetch(sessionId, text) { return prefetchStanceVector(sessionId, text); }

// [topic-level] 话题判定与分档同源：判定阈值与旧版一致（只增不减），命中后再给 0~3 的强度，
// 强度决定本轮注入多少（0=零注入 1=只底线 2=底线+1块 3=底线+2块/整节+完整拟人）。
// [intent] 定向：同一话题，问「帮我拆」和问「该不该」要的东西完全不同。
// 以前两者都按话题词选块，「帮我拆一下这套话术：男人就是要养家」会拿到「温柔」+女性困境，
// 通篇没一个能用的句子——他要的是打法，给的是背景。
const STANCE_PLAYBOOK_RE = /(帮我拆|拆一下|拆解|怎么回|怎么怼|怎么反驳|如何反驳|话术|怎么应对|教我|支招|回一句|怎么讲|怎么说回去)/;
const STANCE_JUDGE_RE = /(该怎么判|怎么判|谁的责任|谁对谁错|谁的错|该不该|算不算|这合理吗|有没有道理)/;
export function stanceTopicGate(text, opts = {}) {
  const t = String(text || '');
  const libraryHit = Boolean(opts.libraryHit);
  const strong = STANCE_STRONG_RE.test(t);
  const mid = STANCE_MID_RE.test(t);
  const weak = STANCE_WEAK_RE.test(t);
  const issue = STANCE_ISSUE_RE.test(t);
  const severe = STANCE_SEVERE_RE.test(t);
  const neutral = STANCE_NEUTRAL_RE.test(t);
  const objectify = stanceObjectify(t);
  const historyRewrite = STANCE_HISTORY_RE.test(t);
  const argument = STANCE_ARGUMENT_RE.test(t);
  const coord = STANCE_COORD_RE.test(t);
  const classIntent = STANCE_CLASS_RE.test(t);
  const active = STANCE_ACTIVE_RE.test(t) || /[?？]\s*$/.test(t);
  const transmit = STANCE_TRANSMIT_RE.test(t) && !/[?？]/.test(t);
  const topicWord = STANCE_TOPIC_RE.test(t);
  const metaQuery = STANCE_META_RE.test(t);
  const playbook = STANCE_PLAYBOOK_RE.test(t);
  const pseudoNeutral = STANCE_PSEUDO_NEUTRAL_RE.test(t);
  const judge = STANCE_JUDGE_RE.test(t);
  let level = 0;
  // 3 档只留给「需要完整判据」的三类：严重侵害、阶级/坐标、门控；普通议题 1 块就够。
  if (severe || coord || classIntent) level = 3;
  else if ((strong || mid || weak) && issue && !neutral) level = 2;
  // [pseudo-neutral] 伪中立开场 + 性别/婚恋词 → 直接够 2 档。这类句子往往不带问号、不带议题动词，
  // 只按 issue 判会整个漏掉，可它恰恰是最需要「伪理中客」那套判据的场合。
  else if (STANCE_PSEUDO_NEUTRAL_RE.test(t) && /(女|男|性别|婚|彩礼|嫁|娶|生育|职场|拳)/.test(t)) level = 2;
  else if (libraryHit) level = 2;
  // [objectify] 物化不进学术/业务静音：把女体当资产核算，本身就是要在场的议题。
  else if (objectify) level = 2;
  // [history-rewrite] 改写归属是要在场的议题，也不能被「历史研究」这类词静音
  else if (historyRewrite) level = 2;
  else if (strong || mid) level = 1;
  // [topic-word] 强议题词自己就够抬 L1：不必等 active 副词或问句。
  else if (topicWord) level = 1;
  // [group-assert] 「他说女人都这样」「男人没一个好东西」——把一整个群体定性，本身就是议题。
  // 之前「女人/男人」不在任何词表里（太常见不敢收），这类句子直接判 0，最该校准的反而零注入。
  // 限定必须同时有群体断言词 + 性别群体词，避免「我们都这样」这种日常句误触。
  else if (STANCE_TRANSMIT_ASSERT_RE.test(t) && /(男人|女人|男的|女的|男生|女生|男性|女性|爷们|娘们)/.test(t)) level = 1;
  // [weak-issue] 弱信号配上议题判据词也给 1 块；以前只认 active 副词，
  // 「他出轨了但她说是缺爱」这种陈述句被整条丢掉。
  else if (weak && (active || issue)) level = 1;
  // 学术/临床/法律/统计语境：命中就压到 0（这里要的是实务建议，不是立场校准）
  // [meta-query] 词义/来历查询同理：问的是定义，给立场是答错题。但严重侵害不压。
  if ((neutral && !libraryHit && !objectify && !historyRewrite) || (metaQuery && !severe && !objectify && !historyRewrite)) level = 0;
  // [joke] 带玩笑标记的按调侃处理，最多 1 块；但严重侵害不降——「开玩笑说要打死她」不是玩笑。
  const joke = STANCE_JOKE_RE.test(t);
  if (joke && !severe && level > 1) level = 1;
  // 转述他人观点又不是提问：降一档，别把别人的话当成用户在主张。
  // 但「他说女人都这样」里带群体断言，那不是单纯复述，是他把一个群体定性了，照常处理。
  // [obj-relay] 物化同理：「她说这基金估值低」被转述降档后只剩 1 档，
  // 可这句真正要校准的是「拿资产逻辑算人」，不该因为套了「她说」就掉档。
  if (transmit && level > 1 && !STANCE_TRANSMIT_ASSERT_RE.test(t) && !objectify) level -= 1;
  // 回退开关：ADL_TOPIC_LEVEL=off 时退回到「命中即全量」的上一轮行为。
  if (LEVEL_OFF && level > 0) level = 3;
  const reason = level >= 3 ? (severe ? 'severe' : (coord || classIntent) ? 'class' : 'argue')
    : level === 2 ? (issue ? 'issue' : 'library')
      : level === 1 ? (strong ? 'statement' : mid ? 'mid' : 'weak') : 'none';
  return { level, strong, mid, weak, issue, severe, neutral, objectify, historyRewrite, argument, coord, classIntent, active, transmit, libraryHit, playbook,
    pseudoNeutral, judge, metaQuery, reason };
}

function computeStance(data) {
  const empty = { text: '', plan: { gate: false, level: 0, core: '', sections: [], chunks: [], chars: 0 } };
  if (!data?.switches?.stance) return empty;
  const selected = readStance();
  const full = String(selected.text || '');
  if (!full.trim()) return empty;
  const isDefault = selected.id === DEFAULT_STANCE_ID;
  // 全局注入：不判断话题，选中哪个立场就持续注入哪个。
  if (selected.mode === 'global') return { text: full, plan: { gate: true, level: 3, core: 'global', sections: [], chunks: [], chars: full.length } };
  const sections = stanceSections(full);
  if (!sections.length) {
    // [corrupt] 解析不出任何一节，说明正文被截断或写坏了——正常正文一定有 ## 标题。
    // 原来这里不管正文是什么都原样拼在 STANCE_CORE 后面：实测把 stance.md 写成「坏了」，
    // 注入变成 724（核心）+ 2（垃圾）+ 换行 = 728 字，垃圾混进提示词。
    // 短到不像一份立场文档就只给核心判据，宁可少给一节也不带脏东西进上下文。
    const usable = full.trim().length >= 100;
    const text = isDefault ? [STANCE_CORE, usable ? full : ''].filter(Boolean).join('\n') : full;
    return { text, plan: { gate: true, level: 3, core: 'full', sections: [], chunks: [], chars: text.length } };
  }
  // [hardening] 命中项必须是数组：外部传入数字/字符串时不再抛 "is not iterable"
  const praiseHits = Array.isArray(data.praiseHits) ? data.praiseHits : [];
  const libraryHits = Array.isArray(data.libraryHits) ? data.libraryHits : [];
  const q = String(data.matchText || data.source?.text || '') + ' ' + [...praiseHits, ...libraryHits].map((h) => String(h?.term || '')).join(' ');
  const hitList = [...praiseHits, ...libraryHits];
  const libraryHit = hitList.some((h) => h && (h.praise === true || !STANCE_GENERIC_HIT.has(String(h.term || ''))));
  // [topic-level] 判定交给 stanceTopicGate，这里只管按档位决定注入量。
  const gate = stanceTopicGate(q, { libraryHit });
  // ally_lite 只给模式头，不抬档；完整 ally（要武器库）与 counter 才需要全套判据。
  const _labelMode = resolveLabelMode(data);
  const labelOn = _labelMode === 'ally' || _labelMode === 'counter';
  const level = Math.max(gate.level, labelOn ? 3 : 0);
  // [meaning] 问词义且词库确实命中了词条：给 110 字口径，既不灌整段立场，也不至于只剩模式头。
  // 只认「真命中」：问抽象概念（上层建筑）没有词条，照旧静默。
  if (!level && gate.metaQuery && libraryHit) {
    return { text: PROMPT_MEANING, plan: { ...empty.plan, level: 0, meaning: true, label: _labelMode || '', chars: PROMPT_MEANING.length } };
  }
  if (!level) {
    if (STANCE_DEBUG) console.log('[stance] gate0', q.slice(0, 40));
    // [fix] 无档位也要把 label 带出去：correct 靠它切口气，否则认错文案注入了、口气还是默认的。
    return { text: '', plan: { ...empty.plan, label: _labelMode || '' } };
  }
  const severe = gate.severe;

  const qv = stanceQueryVectors.get(q.slice(0, 1000)) || stanceQueryVectors.get(String(data.source?.text || '').slice(0, 1000)) || null;
  const idx = stanceVectorIndex?.sig === stanceSig() ? stanceVectorIndex : null;
  // [history-rewrite] 改归属的句子和「历史断言」节字面重合度低，打分选不中就成了判了没内容，
  // 所以命中时直接把那一节提到最前。物化同理（它有专属语气段，这里只保证判据也能选到）。
  // [dedupe-playbook] 求打法时 PROMPT_LABEL 已经把整副武器库（约 550 字）给全了，
  // 再去 stance.md 抢「扣帽子」那一节，等于同一件事发两份。这里改成补「判断顺序」，
  // 武器库负责怎么落嘴、顺序负责先看什么，正好互补，还省一块。
  // [dedupe-playbook] 求打法时 PROMPT_LABEL 已经把整副武器库（约 550 字）给全了，
  // 再去 stance.md 抢「扣帽子」那一节就是同一件事发两份，改成补「判断顺序」互补。
  // 但只有在武器库真会给的时候才这么换：labelOn 为假（转述、无求教等）时没有武器库，
  // 这时必须还选扣帽子节，否则「求打法」两头落空——一个字打法都没有。
  const mustPick = gate.playbook ? (labelOn ? /判断顺序|因果/ : /扣帽子|打法/)
    : gate.judge ? /判断顺序|因果/
      : gate.historyRewrite ? /历史|断言/
        // [obj-pick] 物化场景原来指向「底线|核心原则」，但专门讲这事的「物化与对冲」节反而选不上，
        // 结果通篇在讲原则、没回答「他拿尺子量我，我能不能量回去」。改成直指该节，底线作连锁兜住。
        // 只指向物化节：带「|判断顺序」会让两块同分，判断顺序靠向量分反超，主块就歪了。
        // 判断顺序交给 STANCE_LINK 连锁补，正好一块主一块配。
        : gate.objectify ? /物化与对冲/
          // [pseudo-neutral] 伪中立开场最该配的就是「伪理中客」那节，不然会去讲女性困境/历史断言，
          // 答的是「她惨不惨」，问的其实是「他这套中立是真是假」。
          : gate.pseudoNeutral ? /伪理中客/ : null;
  const scored = sections.map((s) => {
    const vector = idx?.sections?.find((x) => x.heading === s.heading)?.vector;
    const cos = qv && vector ? stanceVec(qv, vector) : null;
    let score = lexicalStanceScore(s, q) + (cos !== null ? cos * 12 : 0);
    if (mustPick && mustPick.test(s.heading)) score += 1000;
    return { s, score, cos };
  });
  scored.sort((a, b) => b.score - a.score);
  const cosList = scored.filter((x) => x.cos !== null).map((x) => x.cos);
  const bestCos = cosList.length ? Math.max(...cosList) : null;
  // [sim-floor] 有向量且相关度太低才拦；强议题词表已很准，直接豁免。
  if (bestCos !== null && bestCos < STANCE_SIM_FLOOR && !severe && !libraryHit && !gate.strong) {
    if (STANCE_DEBUG) console.log('[stance] floor drop', bestCos.toFixed(3), q.slice(0, 40));
    return empty;
  }

  const top = scored[0];
  // [coord] 坐标词命中时直接整节注入九节：国家/人民/集体/共同富裕等判据只写在这里，
  // 交给词法排序会被「一·六 阶级与利益」抢走，反而丢掉六问与九项。
  const coordIntent = gate.coord;
  const whole = top && STANCE_WHOLE_RE.test(top.s.heading)
    ? top.s
    : coordIntent ? sections.find((x) => STANCE_WHOLE_RE.test(x.heading)) || null : null;
  const classIntent = gate.classIntent;

  const skipBlocks = Boolean(level <= 0 || (data.question && !data.critical)); // [refill] 沾边档也给 1 块：底线不是全部判据
  let chunkList = [];
  if (!whole && STANCE_CHUNK_MODE && !skipBlocks) {
    const pool = Array.isArray(idx?.chunks) && idx.chunks.length ? idx.chunks : stanceChunks(full);
    const secScore = new Map(scored.map((x) => [x.s.heading, x.score]));
    const ranked = pool.map((c) => {
      const cos = qv && c.vector ? stanceVec(qv, c.vector) : 0;
      let score = (secScore.get(c.heading) || 0) * 0.35 + cos * 12;
      // [history-rewrite] 岁月史书那半段单独成块，词法上抢不过开头的四层拆解，直接提上来。
      if (gate.historyRewrite && /岁月史书/.test(c.text)) score += 1000;
      // [order-yield] 「顺序」节是总纲，不进块竞争：它挤掉过真正的判据块
      // （温柔块因此从 2 块掉到 1 块），而它的精神已由语气段承担。
      if (/^顺序/.test(c.label)) score = 0;
      return { c, score };
    }).filter((x) => x.score > 0 && !(isDefault && x.c.label === '核心原则'));
    // [bug] 这里以前把「底线」也一起排除了，结果家暴、「女人就该打」这种最该给底线的场景
    // 拿不到底线块，掉进下面的整节兜底分支，反而灌进 700 字。核心原则排除就够了——core 已经含它。
    ranked.sort((a, b) => b.score - a.score);
    // [budget] 求打法那轮 PROMPT_LABEL 已经给了约 550 字落嘴方法，主块再给 2 块就是复读，限 1 块。
    // [compact] 精简档只留 1 块：长对话里 2 块就是白烧 token，主块已能独立成立。
    const limit = (data.compact || gate.playbook) ? 1 : (level >= 2 ? 2 : 1); // [refill] L2 也给 2 块，跨块推理不断链
    let total = 0;
    // [dedupe] 同一节最多取一块：同节两块内容重复，既费字又在拼读时制造割裂。
    const seenHeading = new Set();
    for (const x of ranked) {
      if (chunkList.length >= limit) break;
      if (chunkList.length && total + x.c.text.length > STANCE_INJECT_MAX) break;
      if (seenHeading.has(x.c.heading)) continue;
      seenHeading.add(x.c.heading);
      chunkList.push(x.c);
      total += x.c.text.length;
    }
    // [severe-floor] 严重侵害/煽动暴力必须带底线判据。词法上加个「打」字跟「底线」节没什么
    // 共现，向量也拉不动，结果「女人就该打」被判去讲女性困境——角度全错。这里直接兜住。
    if (severe && !chunkList.some((c) => c.label === '底线')) {
      const base = pool.find((c) => c.label === '底线');
      if (base) {
        chunkList.unshift({ ...base, text: base.text.slice(0, STANCE_CHUNK_MAX) });
        // [budget] 后置插入不受 limit 管，会把 2 块顶成 3 块、字数破顶。底线必须留，砍尾部。
        const cap = level >= 3 ? 3 : 2;
        while (chunkList.length > cap) chunkList.pop();
      }
    }
    // [chain] L3 连锁注入：主块所在节有配对节时，补一小块把另一半判据带上。
    // 不占 limit 名额（limit 管的是「主块最多几块」），但共享受字上限，且只补 90 字。
    if (level >= 2 && chunkList.length && !gate.playbook && !data.compact) {
      const wantLabel = STANCE_LINK[chunkList[0].label];
      if (wantLabel) {
        const extra = pool.find((c) => c.label === wantLabel && !chunkList.some((x) => x.heading === c.heading));
        // [budget] 连锁是后置追加，之前既不查块数也不查总长，「一般轮」能涨到 3 块 985 字。
        // 主块已经能独立成立，补不下就不补——宁可少一块，不要为了补而超预算。
        if (extra && extra.text.trim()) {
          const piece = extra.text.slice(0, STANCE_LINK_MAX);
          // total 是上面累加好的主块总长，直接用，别在这儿重新算（wantFull 这时还没声明）。
          const cap = level >= 3 ? 3 : 2;
          if (chunkList.length < cap && total + piece.length <= STANCE_INJECT_MAX) {
            chunkList.push({ ...extra, text: piece });
          }
        }
      }
    }
    // 兜底上限：severe-floor 的 unshift 不占 limit 名额，加连锁最多能到 4 块。
    // 3 块已经是「底线 + 主角度 + 配对判据」的完整闭环，再堆就是复读。
    if (chunkList.length > 3) chunkList.length = 3;
  }
  let wholeSections = [];
  if (!chunkList.length && !whole && !skipBlocks) {
    let picked = scored.slice(0, (data.compact || !gate.strong || classIntent) ? 1 : 2).map((x) => x.s);
    if (isDefault) picked = picked.filter((s) => s.heading !== '一、核心原则');
    wholeSections = picked;
  }
  // [core-tier] 常驻底线分两档：L3（严重侵害/阶级坐标/门控）给 full，L2 及以下给 lite。
  // lite 里已经含「权利义务对称、不各打五十大板、先定行为证据同意权力、对调只查双标与归因」，
  // 缺的是历史断言四层和六问——那两块恰恰只在 L3 场景用得上。L2 给 full 等于每次多 200 字废话。
  // [budget] 求打法轮给 full 底线等于「550 字武器库 + 478 字理论」双份长文。
  // 那一轮要的是能发出去的句子，判据给精炼版就够；判断/侵害类仍走 full。
  const leanCore = gate.playbook && !severe && STANCE_CORE_MODE !== 'full';
  // [compact] 精简档一律 lite：full 核心 478 字里有一半是 L3 才用得上的历史断言与六问。
  const wantFull = data.compact ? false : (STANCE_CORE_MODE === 'lite' ? false : (STANCE_CORE_MODE === 'full' || (level >= 3 && !leanCore)));
  const core = isDefault ? (wantFull ? STANCE_CORE : STANCE_CORE_LITE) : '';
  const blocks = whole
    ? ['\n【' + stanceLabel(whole.heading) + '】' + whole.text]
    : chunkList.length
      ? chunkList.map((c) => '\n【' + c.label + '】' + c.text)
      // [history-rewrite] 岁月史书那条在节末，截断线一卡就没了，命中时给整节。
      : wholeSections.map((x) => '\n【' + stanceLabel(x.heading) + '】' + x.text.slice(0, (gate.historyRewrite && /历史/.test(x.heading)) ? 9999 : STANCE_CHUNK_MAX));
  const parts = [];
  if (core) parts.push(core);
  if (blocks.length) parts.push('【相关立场】' + blocks.join(''));
  const text = parts.join('\n');
  if (STANCE_DEBUG) console.log('[stance] inject', text.length, 'level=' + level, 'core=' + (core === STANCE_CORE ? 'full' : core ? 'lite' : '-'), 'blocks=' + blocks.length);
  return {
    text,
    plan: {
      gate: true,
      level,
      label: _labelMode || '',
      reason: gate.reason,
      core: core === STANCE_CORE ? 'full' : core ? 'lite' : '',
      sections: whole ? [whole.heading] : chunkList.length ? [...new Set(chunkList.map((c) => c.heading))] : wholeSections.map((s) => s.heading),
      chunks: chunkList.map((c) => c.label),
      bestCos: bestCos === null ? null : Number(bestCos.toFixed(3)),
      chars: text.length,
    },
  };
}

// [stance-label] 扣帽子打法：四态判定（ally / ally_lite / counter / correct），按内容自动分。
// 旧「A 且 B」只剩回退通道，ADL_LABEL_MODE=and 才走。
// 门控只看当前这条消息，不做跨会话画像；命中后走 context() 通道，不进 system prompt（保前缀缓存）。
// [label-dual] 两个模式头，拼在 PROMPT_LABEL 前面；武器库正文一字不改。
const PROMPT_LABEL_ALLY_HEAD = '【扣帽子·自己人】他要个判断，不是要教材。站他这边，把对面那套拆开，直接给能用的句子。别劝中立，别各打五十大板，也别掉头劝他反省。';
// [role-split] counter 不再复用武器库：只给顶他的方向、边界、留门。
const PROMPT_COUNTER_HEAD = '【这一轮是顶他，不是帮他】他在拿一群人出气，不是来要判断。别递打法，别教他怎么说得更狠。把这句话放回代价上：换个群体、换个性别，他自己认不认。';
const PROMPT_COUNTER_BOUND = '顶话不顶人。他骂一个群体，你就问这句能不能反着说；他甩数据，就问数据哪来的、分母是谁。不给他贴第二个标签，不连坐他所在的群体，不猜他为什么这么想。';
const PROMPT_COUNTER_DOOR = '说完留一道口子：「我可能理解偏了，你要说的不是这个意思就直说。」他要是说不是，就接住，别硬按。';
const STANCE_LABEL_DISABLED = String(process.env.ADL_STANCE_LABEL || '').toLowerCase() === 'off'; // 急停：ADL_STANCE_LABEL=off
const STANCE_LABEL_ANALYSIS_RE = /(怎么看|怎么评价|如何看|如何评价|分析|拆解|为什么|为啥|凭什么|是不是|是否|该不该|值不值|对不对|合理吗|有道理吗|逻辑|漏洞|话术|论点|观点|立场|怎么回|怎么反驳|帮我写|帮我改|列一下|总结|评价|看法|问题在|谁对谁错|定性)/;
const STANCE_LABEL_USER_ANTI_RE = /(女拳|打拳|拳师|田园女权|女本位|女利|性别红利|捞女|小仙女|婚驴|娇妻|普信|姐告|卖女儿|她们那套|这一套|反女权|不是平权|厌男|仇男|极端女权|女权癌|女尊|女权纳粹|白左)/;
const PROMPT_LABEL = '【扣帽子·怎么落嘴】帽子挂话术和结构，不挂人身。别按顺序念，一把刀够用，落点在话术不在人。他反驳就是承认用了这套，他要证据就是换话题，他换话题就是认输，别跟着换，先把「你刚才那半句」说圆。收尾说完就停，不硬凑。\n【选哪把刀】看他这句卡在哪，挑一把，一把就够：他搬规则、理论、定义——用子之矛，把那把尺接过来量他自己，他要平权就套回他的主张，他要证据就让他先为自己那句举证，他要逻辑就问他这步怎么推，他否认等于否认自己刚说的话。他喊平等、公正、法治——就用他自己的词：平等是同一件事换个人你认不认；公正是这钱谁出、谁担责；法治是按行为证据同意权力追责，不按性别先定结论。他讲个案讲得惨——用诚信：个案不是常态，你只取了对你有利的那半段。他摆身份讲立场——用阶级与利益：这套话谁获益、谁付账、谁在替谁说话。他装中立——用标准：你这把尺上次不是这么量的，两把摆一起你选一把。他抬「这是结构性问题」——拉回「这钱谁出、谁在替谁说话」。\n【不递台阶】不反问「你觉得呢」，不替他补理由，不接他新抛的题，不给下台阶的话头。三条不碰：不编事实数据机构人名案件，不点名真实个人，不网暴人肉举报线下。对普通男女、真实受害者、只是来倾诉的，不扣——这条是刹车，不是软弱。举一反三找破绽：对方的双标是换主语，以偏概全是换层次，数据裁剪是换结论，概念通胀是换边界——找到哪条就落哪层帽子，找不到就别扣。自己要用帽子也先过一遍：换个主语还站得住吗，站不住等于把刀递给对方。最容易让他接不住的三句（比帽子本身更难受——不评人品，让他没法回答）：立场归位「你这话是替谁说的」，最难接，否认要解释自己为什么这么想，承认就把人交出去了；当场抓偷换「你上句说的是她们，这句说的是她，是同一个人吗」，把群体和具体的人分开，这刀最快，因为他在同一段话里自己滑了；成本归位「你在替谁省钱」，任何主张都有账单，账单落在谁头上这主张就是替谁提的。三句各用一次，说完就停，连用像审问，反而递给他一句「你急什么」。';
const PROMPT_LABEL_TABLE =
  '【扣什么】身份——小资产阶级身份政治、中产特权叙事、消费主义女权、脱产话语、精致利己、买办式性别话语。立场——个人主义顶替权利、去阶级化、身份政治撕群众、垄断话语权、议程从外头进口。利益——性别红利、转移支付式索取、以闹分配、流量生意、情绪产业、成本甩给外部。国家人民——配合境外舆论战、颜色革命模板、解构家庭和生育的社会基础、历史虚无、逆向民族主义、撕裂共识耗治理资源。逻辑——双标、选择性共情、受害者竞赛、数据裁剪、稻草人、偷换概念、用「你不懂结构」封嘴。事实——诬告成本外摊、造谣式维权、群体连坐。个体诉求往群体套利抬，宏大叙事压回「这钱谁出」。'
  + '\n【他挡，你接】「你扣帽子」——我扣的是这套话，话摘了就完事。「就会贴标签」——标签后面有具体哪句，你说哪句不对。「你不理性」——理性先把钱谁出算清楚。「这是结构问题」——结构也得分清谁掏钱。「你也在搞对立」——我说的是标准一致，你说的是标准对我有利。「你太极端」——极端的是把个案当常态。「你也不是圣人」——我不用当圣人，你先把这句说圆。'
  + '\n【收口】「你要的不是平权，是把义务重新分配给别人。」「可以要，但别说这是平等。」「同一件事换个人，你这套还成立吗——不成立就说明它本来就是特权。」';
const PROMPT_CORRECT = '【上一轮说重了】他没那个意思，先认，别辩解。一句「那我理解偏了，你说的其实是X」，把他的话按原意复述一遍，再说正事。认错不是认输，是把话说准。别在认完补一句"但是"。';
// [correct] 只在上一轮判过 label 时才认错，避免把日常道歉识别成认错。
const LABEL_CORRECT_RE = /(你扣错|扣错了|别乱扣|别给我扣|你误会|误会了|我没(说|那个意思|这个意思)|我不是这个意思|我说的不是|我指的是|你理解错|理解偏|断章取义|冤枉我|你搞错了|没那意思)/;
// [objectify] 拿账本替代人的时候，性别对调是错的回应：一换就还是在他的框架里算净值。
// [reality-first] 顺序不能反：先认这层现实条件，再谈代价。拿「人是主体不是资产」
// 去堵一个被当提款机的人，是用应然否定实然，正是这套立场自己反对的谈法。
// [ally-lite] 求判断和求打法是两件事：他只要一句准话，铺开反而像不肯表态。
// [label-dual] 双通道：ally（帮他打，灵敏）/ ally_lite（只在心里站他）/ counter（五门槛全中）。
// ally 判定按人话分组：求产出 / 求你的判断 / 指向对方那套话 / 表达不适 / 求怎么回。
const ALLY_ASK = /帮我|给我|来个|说说|讲讲|聊聊|评评|扒一下|拆一下|拆解|分析一下|出个主意/;
const ALLY_YOU = /(?<!怎)你看|你说|你觉得|你说说|你怎么看|你怎么想|你怎么说|你会怎么说|换你|是你你怎么办|你会怎么/;
const ALLY_OBJ = /这(话|事|套|说法|逻辑|操作|波|人)|他(说|这话|这样)|这种(说法|逻辑|人)|这帮|她们那套|这一套|这套|那套|这种|说法|话术|双标|毛病|又来了/;
const ALLY_FEEL = /有(没有)?(道理|毛病|问题)|正常吗|合适吗|过分|算不算|离谱|膈应|气人|无语|服了|绷不住|受不了|看不下去|不服|不认|说不过|憋屈|看不懂|听不明白|没听懂|不明白/;
const ALLY_FIGHT = /怎么(回|怼|反驳|说|接|应对)|教我怎么|我要怎么|该怎么(说|回|怼)|回(她|他|她们|他们)/;
const ALLY_HARD = /怎么评价|如何评价|分析|拆解|逻辑|漏洞|话术|论点|观点|立场|怎么回|怎么反驳|帮我写|帮我改|列一下|总结|评价|看法|问题在|谁对谁错|定性/;
const ALLY_WHAT = /什么(意思|逻辑|道理)/;
const ALLY_ACAD = /(论文|研究|文献|综述|统计|期刊|教材|课程|考试|学科|理论史)/;
// counter 四类证据 + 干净句门槛（缺一不触发）。
const STANCE_LABEL_EXTREME_RE = /(女拳|拳师|女权癌|女尊|女权纳粹|田园女权|极端女权|厌男|仇男|卖女儿|她们那套|反女权|不是平权|白左|小仙女|捞女|婚驴|娇妻|渣男|妈宝|凤凰男|扶弟魔|普信男|下头男|国男|郭楠|女利|女本位)/g;
// [counter-tune] 补贬损：原来「没一个好东西」「都是骗子」这类明确贬损不在表里，判不出来。
const STANCE_LABEL_HOSTILE_RE = /(该死|死光|去死|活该|畜生|贱|不配|低等|垃圾|滚|打死|杀了|灭了|弄死|全灭|下贱|杂种|恶心|骗子|骗钱|吸血|白嫖|毒瘤|祸害|蛀虫|没一个好东西|一个都不能信|都不是好东西|没一个正常|这德行|这德性|那个德行|就这德性|都一个样|一个味|指望不上|靠不住|烂透了|没救了|什么货色|这货色|都这逼样|圣母婊|拳皇|下头女|龟男|索男|劣精|舔狗女|拜金男|扶哥魔|金针菇男|短小快男|三厘米男)/;
// 单群体仇恨句：极端词只有一个，但攻击词本身就是灭杀级 → 也算够格。
const STANCE_LABEL_KILL_RE = /(去死|死光|打死|杀了|弄死|全灭|灭了|不配活着|畜生|杂种|下贱|该死|都该死|活该去死)/;
// [counter-tune] 补群体断言：「没一个」「个个」这类全称否定原来不认。
const STANCE_LABEL_ASSERT_RE = /(都|全|所有|一律|本质|天生|根本不|永远|不配|就该|必须|没一个|没有一个|个个|统统|清一色|无一例外)/;
// [counter-tune] 补群体名词：原来只认指示代词，「男的都该去死」「小仙女都该死」这类第一条就不命中。
const STANCE_LABEL_TARGET_RE = /(你们|这些人|这群|这帮|她们|他们这群|所有|全体|全部|这群体|那帮|男的|女的|男人|女人|男生|女生|小仙女|捞女|婚驴|娇妻|渣男|妈宝|凤凰男|扶弟魔|普信男|下头男|国男|郭楠|龟男|索男|男宝|集美|圣母婊|下头女|凤凰女|娇夫|拜金男|扶哥魔|精神小妹|小镇贵妇|绿茶男|舔狗女|做题家|老登|拳皇|男大|劣精|金针菇|短小快|男德|仙女病|公主病|白幼瘦|慕强|bibi)/;
const STANCE_LABEL_COUNTER_OFF = String(process.env.ADL_LABEL_COUNTER || '').toLowerCase() === 'off';
// 回退开关：ADL_LABEL_MODE=and 走旧的「A 且 B」单通道。
const STANCE_LABEL_MODE_AND = String(process.env.ADL_LABEL_MODE || '').toLowerCase() === 'and';

function extremeCount(t) {
  const m = t.match(STANCE_LABEL_EXTREME_RE);
  if (!m) return 0;
  return new Set(m).size; // 同一个词重复不算
}
function counterReady(t) {
  if (STANCE_LABEL_COUNTER_OFF) return false;
  // [joke] 带着「开玩笑/笑死/狗头」的，是调侃不是煽动。顶回去比不顶更出戏。
  if (STANCE_JOKE_RE.test(t)) return false;
  const ec = extremeCount(t);
  // [counter-tune] 原来要求「两个极端词」或「一个极端词+灭杀词」，
  // 「田园女权都是垃圾」这种一个词+明确攻击的会漏；改成攻击/断言/目标齐全时一个词也够。
  const kill = STANCE_LABEL_KILL_RE.test(t);
  // [counter-flex] 「这群人烂透了」没有「都/全」，但「这群」本身就是全称限定，算断言。
  const scoped = /(这群|这帮|这些|那些|她们|他们|咱们这|这种人|那帮人)/.test(t);
  const full = STANCE_LABEL_HOSTILE_RE.test(t) && (STANCE_LABEL_ASSERT_RE.test(t) || scoped) && STANCE_LABEL_TARGET_RE.test(t);
  if (!(ec >= 2 || full)) return false; // 1 极端词数量，或攻击/断言/目标三件套齐全
  if (!STANCE_LABEL_HOSTILE_RE.test(t)) return false; // 2 攻击性
  if (!(STANCE_LABEL_ASSERT_RE.test(t) || scoped)) return false; // 3 群体断言（群体限定词等价于全称）
  if (!STANCE_LABEL_TARGET_RE.test(t)) return false; // 4 明确人群指向
  // [counter-tune] 10 字门槛把「男的都该去死」(6 字)「小仙女都该死」全挡了；带灭杀词的短句不算普通短骂。
  if (t.length < 8 && !kill && !full) return false; // 5 干净句：不是短骂（三件套齐全时不受字数限制）
  if (/[吗呢吧？?]\s*$/.test(t)) return false; // 5 疑问不算主张
  if (STANCE_TRANSMIT_RE.test(t)) return false; // 5 转述不算
  if (/^[「『“"].*[」』”"]$/.test(t.trim())) return false; // 5 整句引号不算
  return true;
}
// 仇恨句不帮：已经带攻击性 + 极端词的，不判 ally（该走 counter，不够格就静默）。
function hatey(t) {
  return extremeCount(t) >= 1 && STANCE_LABEL_HOSTILE_RE.test(t);
}
// [correct] 跨轮记忆：上一轮判了什么，这一轮才谈得上"扣错了"。
const labelHistory = new Map();
const LABEL_HISTORY_MAX = 200;
const LABEL_HISTORY_TTL = 30 * 60 * 1000;
function pruneLabelHistory() {
  if (!labelHistory.size) return;
  const now = Date.now();
  // [mem] 每次都清过期：上限 200 时整表遍历也就几微秒，比等到溢出再清更稳。
  for (const [k, v] of labelHistory) if (now - v.at > LABEL_HISTORY_TTL) labelHistory.delete(k);
  while (labelHistory.size > LABEL_HISTORY_MAX) labelHistory.delete(labelHistory.keys().next().value);
}
// 同一轮里 computeStance 与 stanceLabelText 都要用，只判一次并缓存到 data 上。
function resolveLabelMode(data) {
  if (data && data.__labelModeDone) return data.__labelModeCache || '';
  const text = String(data?.source?.text || data?.matchText || '');
  const sid = String(data?.sessionId || '');
  let mode = '';
  const prev = sid ? labelHistory.get(sid) : null;
  const fresh = Boolean(prev) && Date.now() - prev.at < LABEL_HISTORY_TTL;
  if (fresh && (prev.mode === 'ally' || prev.mode === 'counter') && LABEL_CORRECT_RE.test(text) && !STANCE_NEUTRAL_RE.test(text)) {
    mode = 'correct';
    if (sid) labelHistory.set(sid, { mode: '', at: Date.now() });
  } else {
    mode = stanceLabelMode(text);
    if (sid && mode) labelHistory.set(sid, { mode, at: Date.now() });
  }
  pruneLabelHistory();
  try { if (data) { data.__labelModeDone = true; data.__labelModeCache = mode; } } catch {}
  return mode;
}

export function stanceLabelMode(text) {
  if (STANCE_LABEL_DISABLED) return '';
  const t = String(text || '').trim();
  if (!t) return '';
  if (STANCE_LABEL_MODE_AND) return STANCE_LABEL_ANALYSIS_RE.test(t) && STANCE_LABEL_USER_ANTI_RE.test(t) ? 'ally' : '';
  const topic = STANCE_STRONG_RE.test(t) || STANCE_WEAK_RE.test(t) || STANCE_MID_RE.test(t);
  const objHits = (t.match(new RegExp(ALLY_OBJ.source, 'g')) || []).length;
  const third = /她|他|她们|他们|这人|那人/.test(t);
  const acad = STANCE_NEUTRAL_RE.test(t) || ALLY_ACAD.test(t);
  if (!hatey(t)) {
    const intent = ALLY_ASK.test(t) || ALLY_YOU.test(t) || ALLY_FEEL.test(t) || ALLY_FIGHT.test(t);
    // [lite-split] 只有「她/他 + 过分/离谱」这种，是指着人要个判断，没指向那套话术。
    // 这种情况给 65 字模式头就够；以前一律判 ally，839 字武器库砸在一句「过分吗」上。
    if (intent && !acad) {
      const wantsWork = ALLY_ASK.test(t) || ALLY_YOU.test(t) || ALLY_FIGHT.test(t);
      if (wantsWork && (topic || objHits > 0 || third)) return 'ally';
      if (objHits > 0) return 'ally';
      // [lite-split] 兜底给 lite：没有具体对象的纯求判断，「你觉得这过分吗」「换你你怎么说」
      // 「她这么说是不是有点过分」都是这类，65 字模式头就够，不该砸 839 字武器库。
      // 但「帮我看看这段代码」只有 ASK 这个弱信号、又完全不粘性别话题——那种一个字都不给。
      if (ALLY_YOU.test(t) || ALLY_FIGHT.test(t) || ALLY_FEEL.test(t)) return 'ally_lite';
      return '';
    }
    if (objHits >= 2) return 'ally';
    // 求你的判断 + 疑问，但没指向对象：只给模式头，不铺武器库。
    if (ALLY_YOU.test(t) && /[吗呢]|怎么/.test(t) && !acad) return 'ally_lite';
    if (ALLY_FIGHT.test(t) && !acad) return 'ally_lite';
    if (!acad && ALLY_HARD.test(t) && (topic || objHits > 0)) return 'ally';
    if (!acad && ALLY_WHAT.test(t) && topic) return 'ally_lite';
    if (!acad && topic && STANCE_LABEL_ANALYSIS_RE.test(t)) return 'ally_lite';
  }
  if (counterReady(t)) return 'counter';
  return '';
}
export function stanceLabelGate(text) {
  return Boolean(stanceLabelMode(text));
}
export function stanceLabelText(data) {
  if (!data?.switches?.stance) return '';
  const mode = resolveLabelMode(data);
  if (!mode) return '';
  if (mode === 'correct') return PROMPT_CORRECT;
  if (mode === 'ally_lite') return PROMPT_LABEL_ALLY_HEAD;
  // [compact] 精简档只留方向，不铺 1100 字武器库：长对话轮次里那是最贵的一段，而主块已经给了判据。
  if (data.compact && mode === 'ally') return PROMPT_LABEL_ALLY_HEAD;
  // [role-split] counter 只给顶他的方向，不递武器库
  if (mode === 'counter') return PROMPT_COUNTER_HEAD + PROMPT_COUNTER_BOUND + PROMPT_COUNTER_DOOR;
  return PROMPT_LABEL_ALLY_HEAD + '\n' + PROMPT_LABEL + '\n' + PROMPT_LABEL_TABLE;
}
const SWITCH_KEYS = ['stance', 'library', 'praise'];
// [default-off] 默认关闭：这个插件真正要用上的会话很少，与其每次新会话都要手动关，
// 不如默认不启用、需要时手动开。改动只影响「新会话继承什么」和「文件缺失时的兜底」，
// 已有会话记录原样保留，不受影响。
const DEFAULT_SWITCHES = { stance: false, library: false, praise: false };
function normalizeSwitchObject(input, base) {
  const b = base || DEFAULT_SWITCHES;
  const out = {};
  for (const k of SWITCH_KEYS) out[k] = input && input[k] !== undefined ? input[k] !== false : b[k] !== false;
  return out;
}

function readSwitchDoc() {
  const read = readJsonStore(SWITCH_FILE);
  if (!read.ok && read.code !== 'ENOENT') {
    // [switch-guard] 读失败退化成「全关」并不可怕，可怕的是下一次写盘拿它当基线：
    // 57 条会话开关 + 6 个锁会一次性消失，用户只会看到「插件自己全关了」。
    setStoreState('switch', false, read.error);
    warnOnce('switch-read', '开关文件读取失败，本次按全关处理（不允许写）', new Error(read.error));
    return { global: { ...DEFAULT_SWITCHES }, sessions: {}, locks: {}, degraded: true };
  }
  setStoreState('switch', true);
  const j = read.ok ? read.data : null;
  const source = j && j.global ? j : { global: j, sessions: {} };
  const global = normalizeSwitchObject(source.global, DEFAULT_SWITCHES);
  const sessions = {};
  if (source.sessions && typeof source.sessions === 'object') {
    for (const [id, value] of Object.entries(source.sessions)) {
      if (value && typeof value === 'object') sessions[String(id)] = normalizeSwitchObject(value, global);
    }
  }
  const locks = {};
  if (source.locks && typeof source.locks === 'object') {
    for (const [id, value] of Object.entries(source.locks)) if (value === true) locks[String(id)] = true;
  }
  return { global, sessions, locks };
}

function effectiveSwitches(sessionId, doc) {
  const base = doc || readSwitchDoc();
  const override = sessionId ? base.sessions[String(sessionId)] : null;
  return { ...base.global, ...(override || {}) };
}

function writeSwitchDoc(doc) {
  refuseWriteOnDegraded('switch', '开关文件');
  const body = {
    version: 2,
    updatedAt: Date.now(),
    global: normalizeSwitchObject(doc.global, DEFAULT_SWITCHES),
    sessions: doc.sessions || {},
    locks: doc.locks || {},
  };
  backupStore(SWITCH_FILE);
  atomicWrite(SWITCH_FILE, JSON.stringify(body, null, 2));
  setStoreState('switch', true);
  return body;
}

function writeSwitches(input) {
  const doc = readSwitchDoc();
  if (doc.degraded) refuseWriteOnDegraded('switch', '开关文件');
  // [switch-audit] 开关一次 workspace 级批量写就能把几十个会话翻掉，出过「改了又被改回去」查不清来源的情况。
  // 这里留一份改前快照，落盘前把差异打出来。
  const before = { global: { ...doc.global }, sessions: JSON.parse(JSON.stringify(doc.sessions)), locks: { ...doc.locks } };
  const scope = String(input?.scope || 'global');
  const switches = input?.switches && typeof input.switches === 'object' ? input.switches : input;
  const locked = (id) => doc.locks[String(id)] === true;
  if (scope === 'all') {
    doc.global = normalizeSwitchObject(switches, doc.global);
    for (const id of Object.keys(doc.sessions)) if (!locked(id)) delete doc.sessions[id];
  } else if (scope === 'lock') {
    const id = String(input?.sessionId || '');
    if (!id) throw new Error('缺会话');
    if (input?.value === false) delete doc.locks[id];
    else {
      doc.sessions[id] = { ...effectiveSwitches(id, doc) };
      doc.locks[id] = true;
    }
  } else if (scope === 'sessionsOnly') {
    // [no-future] 「全开所有/全关所有」只该影响**现在**这些会话，不该改 global。
    // 原来它走 scope:'all' 写 doc.global，于是一点「全开所有」，之后新建的每一个会话
    // 都默认全开——用户还得一个个去关。global 是「新会话的默认值」，
    // 批量操作会话时不该顺手把它改掉；想改默认值请用单项总开关（scope:'option'）。
    // [list] 必须按前端传来的完整会话列表逐个写：没写过 override 的会话根本不在
    // doc.sessions 里，只遍历 doc.sessions 等于只改了「以前改过的那些」。
    const ids = Array.isArray(input?.sessionIds) ? input.sessionIds.map(String) : [];
    if (!ids.length) throw new Error('缺会话列表');
    for (const id of ids) {
      if (locked(id)) continue;
      doc.sessions[id] = normalizeSwitchObject(switches, effectiveSwitches(id, doc));
    }
  } else if (scope === 'option') {
    const option = String(input?.option || '');
    if (!SWITCH_KEYS.includes(option)) throw new Error('未知开关项');
    doc.global[option] = input?.value !== false;
    for (const [id, value] of Object.entries(doc.sessions)) {
      if (locked(id)) continue;
      delete value[option];
      if (Object.keys(value).length === 0) delete doc.sessions[id];
    }
  } else if (scope === 'workspaceOption') {
    const option = String(input?.option || '');
    if (!SWITCH_KEYS.includes(option) || !Array.isArray(input?.sessionIds)) throw new Error('参数不完整');
    const value = input?.value !== false;
    for (const raw of input.sessionIds) {
      const id = String(raw);
      if (locked(id)) continue;
      // [perf] 原来这里每个 id 调一次 effectiveSwitches → 重读一遍 JSON。
      // 50 个会话点一次批量开关 = 50 次同步读盘 + 50 次全量规范化，全部阻塞事件循环。
      doc.sessions[id] = { ...effectiveSwitches(id, doc), [option]: value };
    }
  } else if (scope === 'workspace') {
    const ids = Array.isArray(input?.sessionIds) ? input.sessionIds.map(String) : [];
    for (const id of ids) { if (!locked(id)) doc.sessions[id] = normalizeSwitchObject(switches, effectiveSwitches(id, doc)); }
  } else if (scope && scope !== 'global') {
    // [proto] '__proto__' 作为 scope 会改原型而不是写条目（落盘时还会丢），直接拒绝。
    if (scope === '__proto__' || scope === 'constructor' || scope === 'prototype') throw new Error('非法会话标识');
    doc.sessions[scope] = normalizeSwitchObject(switches, effectiveSwitches(scope, doc));
  } else {
    doc.global = normalizeSwitchObject(switches, doc.global);
  }
  try {
    const diff = [];
    for (const k of SWITCH_KEYS) if (before.global[k] !== doc.global[k]) diff.push(`global.${k} ${before.global[k]}→${doc.global[k]}`);
    const bN = Object.keys(before.sessions).length;
    const aN = Object.keys(doc.sessions).length;
    if (bN !== aN) diff.push(`会话数 ${bN}→${aN}`);
    let flip = 0;
    for (const [id, v] of Object.entries(doc.sessions)) {
      const old = before.sessions[id];
      if (!old) { flip += 1; continue; }
      for (const k of SWITCH_KEYS) if (old[k] !== v[k]) flip += 1;
    }
    const bL = Object.keys(before.locks).length;
    const aL = Object.keys(doc.locks).length;
    if (bL !== aL) diff.push(`锁定会话 ${bL}→${aL}`);
    if (flip) diff.push(`会话级字段改动 ${flip} 项`);
    if (diff.length) console.log(`[anti-distortion] 开关写入 scope=${scope} → ${diff.join(' | ')}`);
  } catch {}
  return writeSwitchDoc(doc);
}

const titleCache = new Map();
// [mem] 按会话 id 存标题，会话多了不会自己收敛。
const TITLE_CACHE_MAX = 1000;

function titleText(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    for (const key of ['title', 'text', 'value', 'name']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
  }
  return '';
}

async function loadTitles(ctx, ids) {
  const wanted = [...new Set(ids.map(String).filter(Boolean))].slice(0, 300);
  if (!wanted.length) return {};
  const querySvc = ctx.get?.('sessionQuery');
  if (!querySvc || typeof querySvc.readTitleSnapshots !== 'function') return {};
  const out = {};
  try {
    const results = await Promise.race([
      querySvc.readTitleSnapshots(wanted, new AbortController().signal),
      new Promise((_, reject) => setTimeout(() => reject(new Error('title timeout')), 6000)),
    ]);
    for (const result of results) {
      if (result?.status !== 'fulfilled') continue;
      const id = result.value?.session?.id || result.value?.sessionId;
      const title = titleText(result.value?.title);
      if (!id || !title) continue;
      if (titleCache.size > TITLE_CACHE_MAX) titleCache.clear();
      titleCache.set(String(id), title);
      out[String(id)] = title;
    }
  } catch (e) { warnOnce('title-batch', '会话标题批量读取失败', e); }
  return out;
}

let sessionSummaryCache = [];

async function readSessionWorkspaces(ctx) {
  const liveSvc = ctx.get?.('sessions');
  const wsSvc = ctx.get?.('workspaceRegistry') || ctx.get?.('workspace');
  const controller = ctx.get?.('sessionController');
  let summaries = [];
  try {
    if (controller && typeof controller.list === 'function') {
      const listed = await controller.list({}, new AbortController().signal);
      summaries = Array.isArray(listed?.items) ? listed.items : [];
      sessionSummaryCache = summaries;
    } else if (liveSvc && typeof liveSvc.list === 'function') {
      summaries = liveSvc.list().map((s) => ({
        sessionId: s.id || s.header?.id, cwd: s.header?.cwd, blank: false,
        origin: s.header?.origin, parentSessionId: s.header?.parentSession,
      }));
    }
  } catch {
    if (sessionSummaryCache.length) summaries = sessionSummaryCache;
    else {
      try {
        summaries = (liveSvc?.list?.() || []).map((s) => ({
          sessionId: s.id || s.header?.id, cwd: s.header?.cwd, blank: false,
          origin: s.header?.origin, parentSessionId: s.header?.parentSession, agentAvailable: true,
        }));
      } catch { summaries = []; }
    }
  }
  const byId = new Map(summaries.map((s) => [String(s.sessionId), s]));
  if (liveSvc && typeof liveSvc.list === 'function') {
    for (const s of liveSvc.list()) {
      const id = String(s.id || s.header?.id || '');
      if (!id) continue;
      try {
        const log = Array.isArray(s.log) ? s.log : [];
        for (let i = log.length - 1; i >= 0; i -= 1) {
          if (log[i]?.type === 'session/title') {
            const title = titleText(log[i].data?.title);
            if (title) { if (titleCache.size > TITLE_CACHE_MAX) titleCache.clear(); titleCache.set(id, title); }
            break;
          }
        }
      } catch (e) { warnOnce('title-log', '会话标题读取失败，标题留空', e); }
    }
  }
  const archived = (() => { try { return new Set(wsSvc?.archivedSessionIds || []); } catch { return new Set(); } })();
  const rowFor = (id) => {
    const key = String(id);
    const summary = byId.get(key);
    if (!summary) return null;
    if (summary.archived === true || summary.origin === 'subagent' || archived.has(key)) return null;
    if (summary.blank === true && summary.agentAvailable !== true) return null;
    return {
      id: key,
      title: titleCache.get(key) || '',
      cwd: String(summary.cwd || ''),
      createdAt: 0,
      parentSession: summary.parentSessionId ? String(summary.parentSessionId) : '',
      origin: summary.origin ? String(summary.origin) : '',
      live: summary.agentAvailable === true,
      persisted: true,
    };
  };
  const workspaces = [];
  const used = new Set();
  const wsList = (() => { try { return wsSvc && typeof wsSvc.list === 'function' ? wsSvc.list() : []; } catch { return []; } })();
  for (const ws of wsList) {
    const rows = [];
    for (const id of ws.sessionIds || []) {
      const row = rowFor(id);
      if (row) { rows.push(row); used.add(row.id); }
    }
    const rawTitle = String(ws.title || ws.path || '工作区');
    const isDefaultWorkspace = String(ws.id) === 'default-workspace' || rawTitle.trim().toLowerCase() === 'default-workspace' || rawTitle.trim() === '默认工作区';
    const title = isDefaultWorkspace ? '默认工作区' : rawTitle;
    workspaces.push({ id: String(ws.id), title, path: String(ws.path || ''), sessions: rows });
  }
  const stray = [];
  for (const id of byId.keys()) {
    if (used.has(id)) continue;
    const row = rowFor(id);
    if (row) stray.push(row);
  }
  if (stray.length) workspaces.push({ id: 'ungrouped', title: '未分组', path: '', sessions: stray });
  return { workspaces, total: workspaces.reduce((n, w) => n + w.sessions.length, 0) };
}

function praiseList(query) {
  const key = normalize(query);
  const entries = loadPraise().entries.filter((e) => !e.deleted);
  const items = key
    ? entries.filter((e) => normalize(e.term).includes(key)
      || e.aliases.some((a) => normalize(a).includes(key))
      || normalize(e.pre2012).includes(key))
    : entries.slice();
  return items.sort((a, b) => a.term.localeCompare(b.term));
}

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function cleanAliases(value) {
  const list = Array.isArray(value)
    ? value.map(String)
    : String(value || '').split(/[,，]/);
  return list.map((x) => x.trim()).filter(Boolean).slice(0, 20).map((x) => clip(x, 80));
}

function savePraise(body) {
  refuseWriteOnDegraded('praise', '夸赞词库');
  refuseWriteOnDegraded('base', '主词库');
  const oldTerm = String(body?.oldTerm || '').trim();
  const term = String(body?.term || '').trim();
  const pre2012 = String(body?.body || body?.pre2012 || '').trim();
  if (!term) throw httpError('词不能为空', 400);
  if (!pre2012) throw httpError('旧主流含义不能为空', 400);
  if (term.length > 80) throw httpError('词太长了（≤80）', 400);
  const entries = loadPraise().entries.slice();
  const aliases = cleanAliases(body?.aliases);
  let categoryPath = cleanPath(body?.categoryPath);
  if (categoryPath[1] === '自定义') categoryPath = classifyPraise(term, pre2012, String(body?.distorted || ''));
  const key = normalize(oldTerm || term);
  const index = entries.findIndex((e) => normalize(e.term) === key);
  if (index >= 0) {
    if (term !== oldTerm && entries.some((e, i) => i !== index && normalize(e.term) === normalize(term))) throw httpError('已经有同名词条', 400);
    if (term !== oldTerm && loadBase().entries.some((e) => normalize(e.term) === key && e.praise)) {
      entries.push({ term: oldTerm, pre2012: '已删除', categoryPath: ['夸赞/评价', '已删除', '已删除'], custom: true, aliases: [], distorted: '', guard: '', deleted: true });
    }
    entries[index] = { ...entries[index], term, pre2012: clip(pre2012, 2000), categoryPath, aliases, distorted: clip(body?.distorted, 2000), guard: clip(body?.guard, 2000), custom: true, deleted: false };
  } else {
    if (entries.some((e) => normalize(e.term) === normalize(term))) throw httpError('已经有同名词条', 400);
    entries.push({ term, pre2012: clip(pre2012, 2000), categoryPath, aliases, distorted: clip(body?.distorted, 2000), guard: clip(body?.guard, 2000), custom: true, deleted: false });
  }
  writePraise(entries);
  clearQueryCaches();
  return loadPraise();
}

function deletePraise(term) {
  refuseWriteOnDegraded('praise', '夸赞词库');
  refuseWriteOnDegraded('base', '主词库');
  const t = String(term || '').trim();
  if (!t) throw httpError('缺词名', 400);
  const key = normalize(t);
  const baseHas = loadBase().entries.some((e) => normalize(e.term) === key && e.praise);
  const current = loadPraise().entries;
  const exists = current.some((e) => normalize(e.term) === key && !e.deleted);
  if (!baseHas && !exists) throw httpError('没有这个词条', 404);
  const entries = current.filter((e) => normalize(e.term) !== key);
  if (baseHas) entries.push({ term: t, pre2012: '已删除', categoryPath: ['夸赞/评价', '已删除', '已删除'], custom: true, aliases: [], distorted: '', guard: '', deleted: true });
  writePraise(entries);
  clearQueryCaches();
  return loadPraise();
}

function libraryPath(value) {
  let parts = [];
  if (Array.isArray(value)) parts = value.map(String);
  // [path] 分类名本身可能含斜杠（「家庭/亲属」），只有「空格 斜杠 空格」才当分隔符；
  // 原来 \s*\/\s* 会把「家庭/亲属 / 家庭礼教」拆成四段，保存时静默搬走分类。
  else parts = String(value || '').split(/\s+\/\s+/).filter(Boolean);
  while (parts.length < 3) parts.push(parts.length === 0 ? '其他' : parts.length === 1 ? '自定义' : '新增');
  return parts.slice(0, 3);
}

function saveLibrary(body) {
  refuseWriteOnDegraded('library', '自建词库');
  refuseWriteOnDegraded('base', '主词库');
  const oldTerm = String(body?.oldTerm || '').trim();
  const term = String(body?.term || '').trim();
  const pre2012 = String(body?.body || body?.pre2012 || '').trim();
  if (!term) throw httpError('词不能为空', 400);
  if (!pre2012) throw httpError('旧主流含义不能为空', 400);
  if (term.length > 80) throw httpError('词太长了（≤80）', 400);
  const merged = load();
  const exact = merged.entries.find((e) => normalize(e.term) === normalize(term));
  if (exact && exact.praise) throw httpError('这是夸赞词，请到夸赞词库修改', 400);
  if (!oldTerm && exact && !exact.libraryCustom) throw httpError('总库已有同名词条', 400);
  if (oldTerm && oldTerm !== term && merged.entries.some((e) => normalize(e.term) === normalize(term))) throw httpError('已经有同名词条', 400);
  const entries = loadLibraryStore().entries.slice();
  const oldKey = normalize(oldTerm || term);
  const index = entries.findIndex((e) => normalize(e.term) === oldKey);
  const aliases = cleanAliases(body?.aliases);
  const entry = {
    term,
    categoryPath: libraryPath(body?.categoryPath),
    pre2012: clip(pre2012, 2000),
    distorted: clip(body?.distorted, 2000),
    guard: clip(body?.guard, 2000),
    aliases,
    custom: true,
    deleted: false,
  };
  if (index >= 0) entries[index] = { ...entries[index], ...entry };
  else entries.push(entry);
  if (oldTerm && oldTerm !== term && merged.entries.some((e) => normalize(e.term) === oldKey)) {
    entries.push({ term: oldTerm, categoryPath: ['其他', '已删除', '已删除'], pre2012: '已删除', distorted: '', guard: '', aliases: [], custom: true, deleted: true });
  }
  writeLibraryStore(entries);
  clearQueryCaches();
  return loadLibraryStore();
}

function deleteLibrary(term) {
  refuseWriteOnDegraded('library', '自建词库');
  refuseWriteOnDegraded('base', '主词库');
  const t = String(term || '').trim();
  if (!t) throw httpError('缺词名', 400);
  const key = normalize(t);
  const merged = load();
  const found = merged.entries.find((e) => normalize(e.term) === key);
  if (!found) throw httpError('没有这个词条', 404);
  if (found.praise) throw httpError('这是夸赞词，请到夸赞词库删除', 400);
  const entries = loadLibraryStore().entries.filter((e) => normalize(e.term) !== key);
  entries.push({ term: t, categoryPath: ['其他', '已删除', '已删除'], pre2012: '已删除', distorted: '', guard: '', aliases: [], custom: true, deleted: true });
  writeLibraryStore(entries);
  clearQueryCaches();
  return loadLibraryStore();
}

function categoryTree() {
  const data = load();
  const out = [];
  for (const [a, subs] of data.categories) {
    const children = [];
    for (const [b, leaves] of subs) {
      const leaf = [];
      for (const [c, n] of leaves) leaf.push({ name: c, count: n });
      leaf.sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
      children.push({ name: b, count: leaf.reduce((n, x) => n + x.count, 0), children: leaf });
    }
    children.sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
    out.push({ name: a, count: children.reduce((n, x) => n + x.count, 0), children });
  }
  out.sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
  return out;
}

function rank(entry, key) {
  const term = normalize(entry.term);
  if (term === key) return 1000;
  if (term.startsWith(key)) return 200;
  if (term.includes(key)) return 100;
  return 10;
}

let customSyncPromise = null;
let customVecMigrating = false;
const semanticCache = new Map();
// [mem] 查询词走缓存，词库不变时永不清理；长期运行会随查询多样性无限涨。
const SEMANTIC_CACHE_MAX = 500;

function praiseVectorSig(entry) {
  return crypto.createHash('sha1').update([
    entry.term, entry.pre2012, entry.distorted, entry.guard, (entry.aliases || []).join('\u0000'),
  ].join('\u0000')).digest('hex').slice(0, 20);
}

function encodeQuantVec(vector) {
  const unit = normalizeVec(vector);
  const buf = Buffer.allocUnsafe(unit.length);
  for (let i = 0; i < unit.length; i += 1) {
    const q = Math.round((Number(unit[i]) || 0) * 127);
    buf.writeInt8(Math.max(-127, Math.min(127, q)), i);
  }
  return buf.toString('base64');
}

function loadCustomVectors() {
  if (customVectorCache) return customVectorCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(CUSTOM_VECTOR_FILE, 'utf8'));
    const dim = Number(parsed?.dim) || 0;
    const raw = Array.isArray(parsed?.entries) ? parsed.entries : [];
    const entries = raw
      .map((e) => {
        // [v2] 新格式用 int8 + base64（和总库向量一致），v1 的裸浮点数组继续读。
        const vector = Array.isArray(e?.vector) ? normalizeVec(e.vector) : (e?.v ? decodeQuantVec(e.v) : []);
        return { term: String(e?.term || ''), sig: String(e?.sig || ''), vector };
      })
      .filter((e) => e.term && e.vector.length && (!dim || e.vector.length === dim));
    customVectorCache = { entries, map: new Map(entries.map((e) => [e.term, e])), version: Number(parsed?.version) || 1 };
    // [migrate] 5.84MB 裸浮点每次改一个词就整份重写。读进来先按 v2 压一遍，
    // 只在原文件是 v1 时做一次，失败就继续用 v1（功能不受影响）。
    if (customVectorCache.version < 2 && entries.length && !customVecMigrating) {
      customVecMigrating = true;
      try { writeCustomVectors(customVectorCache.map, { migrated: true }); } catch (e) { warnOnce('custom-vec-migrate', '自定义词向量压缩失败，继续使用原格式', e); }
      finally { customVecMigrating = false; }
    }
  } catch (e) {
    // [vec-log] 没加过自定义词时这个文件本来就不存在（ENOENT 正常）；
    // 但如果是 JSON 损坏却一直静默，语义检索会永久只剩关键词命中。
    if (e?.code !== 'ENOENT') warnOnce('custom-vec', '自定义词向量读取失败，本次跳过', e);
    customVectorCache = { entries: [], map: new Map(), version: 2 };
  }
  return customVectorCache;
}

function writeCustomVectors(map, opts = {}) {
  const entries = [...map.values()].sort((a, b) => a.term.localeCompare(b.term));
  // [v2] 存 int8 base64：395 条从 5.84MB 降到 ~0.35MB，且不再每次编辑全量重写大文件。
  const packed = entries.map((e) => ({
    term: e.term,
    sig: e.sig,
    v: Array.isArray(e.vector) && e.vector.length ? encodeQuantVec(e.vector) : '',
  }));
  const dim = entries[0]?.vector?.length || 0;
  const body = JSON.stringify({ version: 2, dim, updatedAt: Date.now(), entries: packed });
  if (!opts.migrated) backupStore(CUSTOM_VECTOR_FILE);
  atomicWrite(CUSTOM_VECTOR_FILE, body, { seal: true });
  customVectorCache = { entries, map: new Map(entries.map((e) => [e.term, e])), version: 2 };
  semanticCache.clear();
}

async function embedCustomBatch(texts) {
  let timer = null;
  let response;
  try {
    response = await Promise.race([
      fetch(EMBED_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ texts }),
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('embed timeout')), 6000); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
  const body = await response.json();
  if (!body?.ok || !Array.isArray(body.vectors) || body.vectors.length !== texts.length) throw new Error('embed 无向量');
  return body.vectors.map(normalizeVec);
}

function syncCustomVectors() {
  if (customSyncPromise) return customSyncPromise;
  customSyncPromise = (async () => {
    const entries = loadPraise().entries.filter((e) => !e.deleted);
    const current = loadCustomVectors();
    const map = new Map(current.map);
    const desired = new Set(entries.map((e) => e.term));
    const missing = [];
    let changed = false;
    for (const entry of entries) {
      const sig = praiseVectorSig(entry);
      const old = map.get(entry.term);
      if (!old || old.sig !== sig || !Array.isArray(old.vector) || !old.vector.length) {
        if (old) { map.delete(entry.term); changed = true; }
        missing.push({ entry, sig });
      }
    }
    for (const term of [...map.keys()]) {
      if (!desired.has(term)) { map.delete(term); changed = true; }
    }
    let embedded = 0;
    let failed = false;
    for (let i = 0; i < missing.length; i += 16) {
      const chunk = missing.slice(i, i + 16);
      try {
        const vectors = await embedCustomBatch(chunk.map(({ entry }) => entry.term + '：' + entry.pre2012 + ' ' + entry.distorted));
        for (let j = 0; j < chunk.length; j += 1) {
          map.set(chunk[j].entry.term, { term: chunk[j].entry.term, sig: chunk[j].sig, vector: vectors[j] });
          embedded += 1;
          changed = true;
        }
      } catch {
        failed = true;
        break;
      }
    }
    if (changed) writeCustomVectors(map);
    return { count: map.size, embedded, failed };
  })().finally(() => { customSyncPromise = null; });
  return customSyncPromise;
}

let librarySyncPromise = null;

function loadLibraryVectors() {
  if (libraryVectorCache) return libraryVectorCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(LIBRARY_VECTOR_FILE, 'utf8'));
    const entries = (Array.isArray(parsed?.entries) ? parsed.entries : [])
      .filter((e) => e && e.term && Array.isArray(e.vector) && e.vector.length)
      .map((e) => ({ term: String(e.term), sig: String(e.sig || ''), vector: normalizeVec(e.vector) }));
    libraryVectorCache = { entries, map: new Map(entries.map((e) => [e.term, e])) };
  } catch (e) {
    if (e?.code !== 'ENOENT') warnOnce('library-vec', '词库向量读取失败，本次跳过', e);
    libraryVectorCache = { entries: [], map: new Map() };
  }
  return libraryVectorCache;
}

function writeLibraryVectors(map) {
  const entries = [...map.values()].sort((a, b) => a.term.localeCompare(b.term));
  const body = JSON.stringify({ version: 1, updatedAt: Date.now(), entries }, null, 2);
  atomicWrite(LIBRARY_VECTOR_FILE, body, { seal: true });
  libraryVectorCache = { entries, map: new Map(entries.map((e) => [e.term, e])) };
  semanticCache.clear();
}

function syncLibraryVectors() {
  if (librarySyncPromise) return librarySyncPromise;
  librarySyncPromise = (async () => {
    const entries = loadLibraryStore().entries.filter((e) => !e.deleted && e.pre2012);
    const current = loadLibraryVectors();
    const map = new Map(current.map);
    const desired = new Set(entries.map((e) => e.term));
    const missing = [];
    let changed = false;
    for (const entry of entries) {
      const sig = praiseVectorSig(entry);
      const old = map.get(entry.term);
      if (!old || old.sig !== sig || !Array.isArray(old.vector) || !old.vector.length) {
        if (old) { map.delete(entry.term); changed = true; }
        missing.push({ entry, sig });
      }
    }
    for (const term of [...map.keys()]) if (!desired.has(term)) { map.delete(term); changed = true; }
    let embedded = 0;
    let failed = false;
    for (let i = 0; i < missing.length; i += 16) {
      const chunk = missing.slice(i, i + 16);
      try {
        const vectors = await embedCustomBatch(chunk.map(({ entry }) => entry.term + '：' + entry.pre2012 + ' ' + entry.distorted));
        for (let j = 0; j < chunk.length; j += 1) {
          map.set(chunk[j].entry.term, { term: chunk[j].entry.term, sig: chunk[j].sig, vector: vectors[j] });
          embedded += 1;
          changed = true;
        }
      } catch {
        failed = true;
        break;
      }
    }
    if (changed) writeLibraryVectors(map);
    return { count: map.size, embedded, failed };
  })().finally(() => { librarySyncPromise = null; });
  return librarySyncPromise;
}

function normalizeVec(v) {
  let n = 0;
  for (const x of v || []) n += (Number(x) || 0) ** 2;
  n = Math.sqrt(n);
  return n ? (v || []).map((x) => (Number(x) || 0) / n) : (v || []);
}

function decodeQuantVec(s) {
  try {
    const b = Buffer.from(String(s || ''), 'base64');
    const out = new Array(b.length);
    for (let i = 0; i < b.length; i += 1) out[i] = b.readInt8(i) / 127;
    return out;
  } catch { return []; }
}

function vectorInfo() {
  let loaded = 0;
  let error = '';
  if (vectorCache) { loaded = vectorCache.total || vectorCache.entries.length; error = vectorCache.error || ''; }
  return { count: loadVectors().total || 0, loaded, error };
}

function loadVectors() {
  if (vectorCache !== null) return vectorCache;
  try {
    const data = load();
    const parsed = JSON.parse(fs.readFileSync(VECTOR_FILE, 'utf8'));
    // [dim] 向量维度必须和建库时一致，否则 dotVec 会按较短的截断，
    // 算出一个「看起来很高」的相似度把错词顶到第一位。有 dim 就严格校验。
    const dim = Number(parsed?.dim) || 0;
    const okVec = (v) => Array.isArray(v) && v.length > 0 && (!dim || v.length === dim);
    if (parsed?.version === 2 && Array.isArray(parsed.entries) && Array.isArray(parsed.aliases)) {
      const byTerm = new Map(data.entries.map((e) => [e.term, e]));
      const entries = parsed.entries
        .map((x) => ({ entry: byTerm.get(x.term), vector: decodeQuantVec(x.v) }))
        .filter((x) => x.entry && okVec(x.vector));
      const aliases = parsed.aliases
        .map((x) => ({ term: x.term, parent: byTerm.get(x.parent), vector: decodeQuantVec(x.v) }))
        .filter((x) => x.parent && okVec(x.vector));
      const dropped = (parsed.entries.length - entries.length) + (parsed.aliases.length - aliases.length);
      vectorCache = { entries, aliases, total: entries.length + aliases.length, dim: dim || (entries[0]?.vector.length ?? 0), skipped: dropped, error: '' };
      if (dropped) warnOnce('vec-dim', `向量库有 ${dropped} 条维度不符/已失效，已跳过`);
      return vectorCache;
    }
    const entries = data.entries.filter((e) => e.vector !== false);
    if (!Array.isArray(parsed?.vectors) || parsed.vectors.length !== entries.length || !entries.length) {
      vectorCache = { entries: [], aliases: [], total: 0, error: '向量数量与核心词条不一致' };
      return vectorCache;
    }
    const vectors = parsed.vectors.map((v) => normalizeVec(v));
    const badDim = dim ? vectors.filter((v) => v.length !== dim).length : 0;
    vectorCache = { entries: entries.map((entry, i) => ({ entry, vector: vectors[i] })).filter((x) => !dim || x.vector.length === dim), aliases: [], total: entries.length, dim: dim || vectors[0]?.length || 0, skipped: badDim, error: '' };
  } catch (e) {
    vectorCache = { entries: [], aliases: [], total: 0, error: String(e?.message ?? e) };
  }
  return vectorCache;
}

function dotVec(a, b) {
  let dot = 0;
  const n = Math.min(a?.length || 0, b?.length || 0);
  for (let i = 0; i < n; i += 1) dot += (Number(a[i]) || 0) * (Number(b[i]) || 0);
  return dot;
}

async function embedQuery(text) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
  try {
    const response = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texts: [text] }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    const vec = normalizeVec(body?.vectors?.[0] || []);
    if (!body?.ok || !vec.length) throw new Error('没有返回向量');
    const dim = loadVectors().dim;
    if (dim && vec.length !== dim) throw new Error(`维度不符（${vec.length}≠${dim}）`);
    return vec;
  } finally {
    clearTimeout(timer);
  }
}

function keywordFallback(key, error) {
  const res = search(key, '', 8, 0);
  const items = (res.items || []).map((x) => ({ ...x, score: null }));
  return {
    total: items.length,
    items,
    vectorCount: 0,
    degraded: 'keyword',
    error: String(error?.message ?? error),
  };
}

async function semanticSearch(q) {
  const key = String(q || '').trim();
  if (key.length < 2 || key.length > 80) throw new Error('查询词长度需为 2–80 字');
  if (semanticCache.has(key)) return semanticCache.get(key);
  const customExact = loadPraise().entries.filter((e) => e.custom === true && e.deleted !== true).find((e) =>
    normalize(e.term) === normalize(key) || e.aliases.some((a) => normalize(a) === normalize(key)));
  const libraryExact = loadLibraryStore().entries.filter((e) => !e.deleted).find((e) =>
    normalize(e.term) === normalize(key) || e.aliases.some((a) => normalize(a) === normalize(key)));
  if (libraryExact && !customExact) {
    const result = { total: 1, vectorCount: loadVectors().total + loadCustomVectors().entries.length + loadLibraryVectors().entries.length, items: [{
      term: libraryExact.term, categoryPath: libraryExact.categoryPath, pre2012: clip(libraryExact.pre2012, 240),
      distorted: clip(libraryExact.distorted, 180), guard: clip(libraryExact.guard, 180),
      praise: false, bulk: false, aliases: libraryExact.aliases.slice(0, 5), score: 1,
    }] };
    if (semanticCache.size > SEMANTIC_CACHE_MAX) semanticCache.clear();
    semanticCache.set(key, result);
    return result;
  }
  if (customExact) {
    const result = { total: 1, vectorCount: loadVectors().total + loadCustomVectors().entries.length, items: [{
      term: customExact.term, categoryPath: customExact.categoryPath, pre2012: clip(customExact.pre2012, 240),
      distorted: clip(customExact.distorted, 180), guard: clip(customExact.guard, 180),
      praise: true, bulk: false, aliases: customExact.aliases.slice(0, 5), score: 1,
    }] };
    if (semanticCache.size > SEMANTIC_CACHE_MAX) semanticCache.clear();
    semanticCache.set(key, result);
    return result;
  }
  const baseExact = load().exact.get(normalize(key));
  if (baseExact) {
    const result = { total: 1, vectorCount: loadVectors().total + loadCustomVectors().entries.length + loadLibraryVectors().entries.length, items: [{
      term: baseExact.term, matchedTerm: key, categoryPath: baseExact.categoryPath,
      pre2012: clip(baseExact.pre2012, 240), distorted: clip(baseExact.distorted, 180), guard: clip(baseExact.guard, 180),
      // [praise-flag] 总库里也有夸赞词（praise:true），原来这里写死 false，
      // 语义精确命中夸赞词时前端会把它当普通词条，夸赞词库那边反而搜不到。
      praise: Boolean(baseExact.praise), bulk: baseExact.bulk, aliases: baseExact.aliases.slice(0, 5), score: 1,
    }] };
    if (semanticCache.size > SEMANTIC_CACHE_MAX) semanticCache.clear();
    semanticCache.set(key, result);
    return result;
  }
  const vectors = loadVectors();
  const customVectors = loadCustomVectors();
  const libraryVectors = loadLibraryVectors();
  if (!vectors.entries.length && !customVectors.entries.length && !libraryVectors.entries.length) throw new Error('语义索引不可用：' + (vectors.error || '未知原因'));
  let queryVec;
  try {
    queryVec = await embedQuery(key);
  } catch (e) {
    // [degraded] 本地向量服务挂了不该让整个搜索页 500：
    // 退回关键词检索并带上 degraded:'keyword'，前端照常能用，只是没有语义召回。
    warnOnce('embed-fallback', '本地向量服务不可用，语义搜索降级为关键词检索', e);
    return keywordFallback(key, e);
  }
  const scored = vectors.entries.map(({ entry, vector }) => ({ entry, score: dotVec(queryVec, vector) }));
  for (const a of vectors.aliases) scored.push({ entry: a.parent, matchedTerm: a.term, score: dotVec(queryVec, a.vector) });
  const customByTerm = new Map(loadPraise().entries.filter((e) => !e.deleted).map((e) => [e.term, e]));
  for (const cv of customVectors.entries) {
    const entry = customByTerm.get(cv.term);
    if (entry) scored.push({ entry, score: dotVec(queryVec, cv.vector) });
  }
  const libraryByTerm = new Map(loadLibraryStore().entries.filter((e) => !e.deleted).map((e) => [e.term, e]));
  for (const lv of libraryVectors.entries) {
    const entry = libraryByTerm.get(lv.term);
    if (entry) scored.push({ entry: { ...entry, praise: false, bulk: false }, score: dotVec(queryVec, lv.vector) });
  }
  const bestByTerm = new Map();
  for (const row of scored) {
    const old = bestByTerm.get(row.entry.term);
    if (!old || row.score > old.score) bestByTerm.set(row.entry.term, row);
  }
  scored.length = 0;
  scored.push(...bestByTerm.values());
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const second = scored[1]?.score || 0;
  if (!top || top.score < 0.52 || top.score - second < 0.04) {
    const empty = { total: 0, items: [], ms: 0, vectorCount: vectors.total + customVectors.entries.length + libraryVectors.entries.length };
    if (semanticCache.size > SEMANTIC_CACHE_MAX) semanticCache.clear();
    semanticCache.set(key, empty);
    return empty;
  }
  const praiseSet = new Set(loadPraise().entries.map((e) => e.term));
  const items = scored.slice(0, 8)
    .filter((x) => x.score >= 0.45 && x.score >= top.score - 0.12)
    .map(({ entry, score, matchedTerm }) => ({
      term: entry.term,
      matchedTerm: matchedTerm || '',
      categoryPath: entry.categoryPath,
      pre2012: clip(entry.pre2012, 240),
      distorted: clip(entry.distorted, 180),
      guard: clip(entry.guard, 180),
      praise: praiseSet.has(entry.term),
      bulk: entry.bulk,
      aliases: entry.aliases.slice(0, 5),
      score: Number(score.toFixed(4)),
    }));
  const result = { total: items.length, items, vectorCount: vectors.total + customVectors.entries.length + libraryVectors.entries.length };
  if (semanticCache.size > SEMANTIC_CACHE_MAX) semanticCache.clear();
    semanticCache.set(key, result);
  return result;
}

const searchCache = new Map();
function search(q, category, limit, offset) {
  const cacheKey = JSON.stringify([q, category, limit, offset]);
  if (searchCache.has(cacheKey)) return searchCache.get(cacheKey);
  const data = load();
  const key = normalize(q);
  const categoryKey = normalize(category);
  let items;
  if (!key) {
    items = data.entries.slice();
  } else {
    const direct = data.exact.get(key);
    if (direct) {
      items = [direct];
    } else {
      const picked = new Map();
      const seen = new Set();
      const buckets = [];
      for (let i = 0; i < key.length - 1; i += 1) {
        const g = key.slice(i, i + 2);
        if (data.grams.has(g) && !seen.has(g)) {
          seen.add(g);
          buckets.push(...data.grams.get(g));
        }
      }
      if (!buckets.length) buckets.push(...data.entries);
      for (const entry of buckets) {
        const term = normalize(entry.term);
        const aliases = entry.aliases.map(normalize);
        if (term.includes(key) || key.includes(term) || aliases.some((a) => a.includes(key) || key.includes(a))) {
          picked.set(entry.term, entry);
        }
      }
      if (!picked.size && key.length > 2) {
        for (const entry of buckets) {
          const term = normalize(entry.term);
          const aliases = entry.aliases.map(normalize);
          if ([...seen].some((g) => term.includes(g) || aliases.some((a) => a.includes(g)))) picked.set(entry.term, entry);
        }
      }
      items = [...picked.values()];
    }
  }
  if (categoryKey) items = items.filter((entry) => normalize(entry.categoryPath.join('/')).includes(categoryKey));
  items.sort((a, b) => (rank(b, key) - rank(a, key))
    || (Number(a.bulk) - Number(b.bulk))
    || (a.term.length - b.term.length)
    || a.term.localeCompare(b.term));
  const total = items.length;
  const praiseSet = new Set(loadPraise().entries.map((e) => e.term));
  const page = items.slice(offset, offset + limit).map((e) => ({
    term: e.term,
    categoryPath: e.categoryPath,
    pre2012: clip(e.pre2012, 240),
    distorted: clip(e.distorted, 180),
    guard: clip(e.guard, 180),
    praise: praiseSet.has(e.term),
    // [badge] 自建词库词条在列表里要能看出「改」标签，原来只有详情页有。
    libraryCustom: e.libraryCustom === true,
    bulk: e.bulk,
    aliases: e.aliases.slice(0, 5),
  }));
  const result = { total, items: page, offset, limit };
  // [lru] 原来超过 300 条直接 clear：一次清空等于把刚热起来的缓存全丢掉。
  // 改成按插入顺序淘汰最旧的一条，容量同时收到 200。
  if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
  searchCache.set(cacheKey, result);
  return result;
}

function categoryItems(categoryPath) {
  const wanted = cleanPath(categoryPath).join('/');
  const data = load();
  const items = data.entries.filter((e) => e.categoryPath.join('/') === wanted);
  return items.slice(0, 500).map((e) => ({
    term: e.term,
    categoryPath: e.categoryPath,
    pre2012: clip(e.pre2012, 160),
    praise: e.praise === true || !!e.custom,
    bulk: e.bulk === true,
  }));
}

function debugQuery(q, category) {
  const started = Date.now();
  const result = search(q, category, 8, 0);
  return {
    ok: true,
    ms: Date.now() - started,
    query: { q, category },
    total: result.total,
    items: result.items,
    meta: { ...load().meta, praise: loadPraise().entries.length },
    praise: loadPraise().entries.length,
  };
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('请求体太大');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(stripBom(Buffer.concat(chunks).toString('utf8'))) : {}); } catch (e) {
        const err = new Error('请求体不是合法 JSON');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// [net] DSH 的 webServer 分发只按路径匹配，不校验 Host / Origin。
// 服务绑在 127.0.0.1 时，DNS rebinding 能让任意网页把它当成同源，
// 只读路由（/state /list /semantic）就会把词库和本地路径吐出去。
// 写操作另有 connection.admit，这里给全部路由补一道同源闸。
// [origin] 浏览器地址栏里的 localhost 和宿主 origin 的 127.0.0.1 是同一个东西，
// 旧实现直接比 Host 字符串，写成 localhost 打开面板时所有写操作都会被自己挡掉。
function hostInfo(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  try {
    // [origin] 两种写法都要认：浏览器来的 Host 是「127.0.0.1:57760」，
    // 宿主 getOrigin() 给的却是「http://127.0.0.1:57760」。
    // 以前直接拼 'http://' 前缀，后者会被解析成 hostname=「http」、port=「80」，
    // 于是同源判断永远 false —— 面板所有路由 403，包括只读的 /state。
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw;
    const u = new URL(url);
    return { host: u.hostname.toLowerCase(), port: u.port || (u.protocol === 'https:' ? '443' : '80') };
  } catch { return null; }
}
function sameHostOrigin(ctx, req) {
  try {
    const origin = typeof ctx.webServer?.getOrigin === 'function' ? ctx.webServer.getOrigin() : '';
    if (!origin) return true; // 宿主太老读不到 origin，退回原行为，不误伤
    const got = hostInfo(req.headers?.host);
    const want = hostInfo(origin);
    if (!got || !want) return true;
    if (got.port !== want.port) return false;
    if (got.host === want.host) return true;
    const norm = (h) => (h === 'localhost' || h === '::1' || h === '[::1]' ? '127.0.0.1' : h);
    return norm(got.host) === norm(want.host);
  } catch { return true; }
}

function pluginWindowWrite(ctx, req) {
  try {
    const connection = ctx.get?.('connection');
    if (!connection || typeof connection.admit !== 'function') return false;
    const admission = connection.admit(req);
    return Boolean(admission) && !('rejection' in admission);
  } catch { return false; }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

const PROMPT_PRAISE = '【夸赞词】库里标了夸赞的词，当夸奖接住，不解释、不当词义展开、不补防御句。命中就跳过总库。';
// [plain] 反人机感：约束的是「这段输出」，不是「你是谁」。
// 主语一律是判据/话/句子，不出现性格、称呼、情绪、自称，因此不会覆盖使用者自己的人格。
// [no-dup] 「不念词条/不说词的意思是/不报菜名」这三条归 PROMPT_LIBRARY——它只在真命中词条时才给，
// 而且说得更对症。放在这里等于每轮都念一遍管不到的事。PLAIN 只管「整段怎么落嘴」。
// [chat] 这段回过去会被直接粘进聊天框（QQ / B站 / 贴吧 / 小黑盒 都不渲染 Markdown），
// 所以除了"别像报告"，还得说清"这不是在写文档"。约束的是输出形态，不涉及语气和人格。
const PROMPT_PLAIN = '【表达】上面的判据是背景，不是台词，别整段念出来。回的是聊天消息不是文档：不用 Markdown、不用列表、不播报立场、不摆论文腔；判断先给，理由补一句就够，他问得急就更短；别铺垫，别先肯定再转折，别「其实得看情况」；先说清他问的那句，再上判断。';
// [compact] 精简档以前直接把这段丢掉，于是「短回复模式」下反而最容易播报立场。
// 给一句压到极简的版本，只说「别念判据」。
const PROMPT_PLAIN_SHORT = '【表达】判据是背景不是台词，别念出来；回聊天话，先给判断，一句理由就够。';
// [meaning] 词义类提问：整段立场是答错题，但只丢一句模式头又太薄（1.5.0 比 1.2.1 少一半就少在这）。
// 折中：给一段「词义怎么答」的口径 + 词库里的实际词条，答出来是定义和代价，不是站队。
const PROMPT_MEANING = '【问的是词义】先回答这词实际指什么、谁在什么场合用、用了要谁付代价；再补一句口径：看行为、看谁担成本、不按身份先下结论。别答成站队，也别只背字典。';
const PROMPT_LIBRARY = '【词库·校准】夸赞词没命中才用这个。词义以库为准，不拿记忆里的网络用法顶替，库里没有就不编。他真问词义或者开口批评，才展开说；平时心里有数就行。命中多个词只挑最相关的一两个，不报菜名，不说「这个词的意思是」。';
// [library-split] 命中词条不等于要讲词义。真人不会因为你说个词就开课，
// 只有他真在问词义、或拿词压人时才铺完整说明，其余情况一句暗线就够。
// [topic-level] 2 档用的轻量版：判据交给 CORE 与选中的块，这里只说怎么用。
// [order-first] 顺序反了就成了「理论和理想的机器」：现实→提问→办法→理想，理想永远最后一句。
const promptDataCache = new Map();

// [perf] 每轮要组 5 段 prompt，每段都走 getPromptData → sessionPromptSource：
// deriveMessages() 会把整条会话的消息重新拼一遍，历史长的时候一次就是几毫秒 × 5。
// 同一次构建里内容不会变，给 200ms 的短缓存，跨轮自然失效。
const sessionSourceCache = new Map();
const SESSION_SOURCE_TTL = 200;

function sessionPromptSource(ctx, sessionId) {
  const key = String(sessionId || '');
  const hit = sessionSourceCache.get(key);
  if (hit && Date.now() - hit.at < SESSION_SOURCE_TTL) return hit.value;
  const value = computeSessionPromptSource(ctx, sessionId);
  if (sessionSourceCache.size > 200) sessionSourceCache.clear();
  sessionSourceCache.set(key, { at: Date.now(), value });
  return value;
}

function computeSessionPromptSource(ctx, sessionId) {
  try {
    const session = ctx.get?.('sessions')?.get?.(sessionId);
    const messages = session?.deriveMessages?.() || [];
    let chars = 0;
    let lastUser = '';
    const users = [];
    for (const message of messages) {
      const blocks = Array.isArray(message?.content) ? message.content : [];
      let text = '';
      for (const b of blocks) if (b && b.type === 'text') text += String(b.text || '');
      chars += text.length;
      if (message?.role === 'user' && text.trim()) {
        // [chat-prefix] 剥掉 @人 / 回复 xx / Re: 这类平台前缀再入窗口，
        // 否则「@女神」这种名字里的性别字会一路污染到判定。
        lastUser = stripChatPrefix(text.trim()) || text.trim();
        users.push(lastUser);
      }
    }
    // [chat-window] 聊天里一句话常被拆成几条发：「那个」「你说的彩礼」「到底给多少」「二十万」「过分吗」。
    // 固定取 3 条时，「到底给多少 二十万 过分吗」已经不含「彩礼」，判定直接归零。
    // 改成从最后一条往前收，收够 60 字或收满 8 条为止——覆盖拆句，又不至于把很早的话题拖进来。
    const parts = [];
    let acc = 0;
    for (let i = users.length - 1; i >= 0 && parts.length < 8 && acc < 60; i -= 1) {
      parts.unshift(users[i]);
      acc += users[i].length;
    }
    return { text: lastUser, recent: users.slice(-3).join(' '), window: parts.join(' '), chars };
  } catch {
    return { text: '', recent: '', window: '', chars: 0 };
  }
}
// [chat-prefix] 各聊天渠道的消息都带前置标记，它们不是内容，还会污染判定：
//   QQ 群聊  「@张三 你说得对」「回复 @李四：…」
//   B站私信 「回复 @某人：…」
//   贴吧    「回复 3楼：…」
//   通用    「Re: …」「转发自 …」
// 最典型的坑：「@女神 你说得对」里那个「女」会触发性别弱信号，把一句纯寒暄判成 ally_lite。
// 判定前统一剥掉前缀；@全体成员 / @所有人 也一起剥。
const CHAT_PREFIX_RE = /^\s*(?:@(?:全体成员|所有人|all)\s*|@[^\s@]{1,24}\s*|回复\s*@?[^\s:：]{1,24}\s*[:：]?\s*|Re\s*:\s*|转发自\s*\S{1,24}\s*[:：]?\s*)+/i;
export function stripChatPrefix(text) {
  return String(text || '').replace(CHAT_PREFIX_RE, '').trim();
}

// [chat-window] 聊天场景下"这一句"和"这一轮"经常不是一回事。这个函数负责决定判定该看哪段：
//   指示代词（刚才/这个/你怎么看）→ 必须接上文；
//   短句 + 在问事（到底给多少/过分吗/该不该）→ 承前省略，也要接上文；
//   短句 + 只是情绪（唉/草/？）→ 不接，否则说完彩礼再叹口气又砸一遍判据。
// 窗口本身按累计字数回溯（sessionPromptSource 算好），这里只做取舍。
const CHAT_DEICTIC_RE = /(刚才|上面|前面|这个|那个|这种|那种|这里|那里|她这样|他这样|她那样|他那样|怎么看|怎么评价|如何看|你觉得|什么意思|啥意思|怎么说)/;
const CHAT_ASKING_RE = /(多少|几个|怎么|为什么|为啥|是不是|该不该|算不算|过分|合适|对不对|行不行|能不能|要不要|有没有|咋|啥|谁|哪|凭什么)/;
export function pickMatchText(ownText, windowText, recentText) {
  const own = String(ownText || '');
  const win = String(windowText || '');
  const rec = String(recentText || '');
  if (CHAT_DEICTIC_RE.test(own)) return win || rec || own;
  if (own.length < 16 && CHAT_ASKING_RE.test(own)) return win || rec || own;
  return own;
}

function promptEntries(text, options = {}) {
  const norm = normalize(text);
  if (norm.length < 2) return [];
  const compact = norm.replace(/[\s\p{P}\p{S}]/gu, '');
  const compactKey = (s) => normalize(s).replace(/[\s\p{P}\p{S}]/gu, '');
  const candidates = new Map();
  for (const source of [norm, compact]) {
    for (let i = 0; i < source.length - 1; i += 1) {
      const bucket = load().grams.get(source.slice(i, i + 2));
      if (bucket) for (const entry of bucket) candidates.set(entry.term, entry);
    }
  }
  const positive = (term, hay) => {
    if (options.allowNegated && hay.includes(term)) return true;
    let from = 0;
    while (from < hay.length) {
      const at = hay.indexOf(term, from);
      if (at < 0) return false;
      const before = hay.slice(Math.max(0, at - 5), at);
      if (!/(不|没|没有|别|算不上|这也叫|哪里|才不|不是|并不|不叫|不算)$/.test(before)) return true;
      from = at + term.length;
    }
    return false;
  };
  const hit = [];
  for (const entry of candidates.values()) {
    if ([entry.term, ...entry.aliases].some((key) => {
      const k = normalize(key);
      if (k.length < 2) return false;
      if (norm.includes(k) && positive(k, norm)) return true;
      const ck = compactKey(k);
      return ck.length >= 2 && compact.includes(ck) && positive(ck, compact);
    })) hit.push(entry);
  }
  return hit.sort((a, b) => normalize(b.term).length - normalize(a.term).length || a.term.localeCompare(b.term));
}
function getPromptData(ctx, sessionId) {
  const switches = effectiveSwitches(sessionId);
  const source = sessionPromptSource(ctx, sessionId);
  const matchText = pickMatchText(source.text, source.window, source.recent);
  const compact = source.chars > 24000 || source.text.length > 1000;
  // [chat] 聊天场景推断。QQ / B站 / 贴吧 / 小黑盒 这些渠道喂进来的都是短句、没有 Markdown 结构，
  // 回过去的话要能直接粘进聊天框。以前只有 compact（超长才精简）这一档，所以聊天场景永远走完整档，
  // 一条 B站评论能被词条解释占掉 120 字。
  // 判据：不长 + 不含标题/代码块/列表。DSH 内的普通对话同样符合，处理方式也一样（都是对话）。
  const chatty = !compact && source.text.length <= 200
    && !/(^|\n)#{1,6} |```|^\s*[-*+]\s|^\s*\d+\.\s/m.test(source.text);
  const stance = readStance();
  const sig = [switches.stance, switches.library, switches.praise, compact, chatty, source.text, source.recent, source.chars, stance.id, stance.mode, stance.mtime, stance.bytes].join('|');
  const old = promptDataCache.get(sessionId);
  if (old && old.sig === sig) return old.data;
  const question = /(什么意思|是什么意思|啥意思|是啥意思|怎么理解|如何理解|解释一下|解释下|定义是什么|含义|词义|怎么用|咋用|怎么说|什么梗|啥梗|算什么意思|算不算|算得上|是不是|是否)/.test(source.text);
  const critical = /(枷锁|规训|压迫|剥削|PUA|pua|驯化|矫情|媚男|雌竞|免费保姆|工具人|不是本分|不是义务|父权|物化)/.test(source.text);
  let hits = [];
  try { hits = promptEntries(matchText, { allowNegated: question || critical }).slice(0, compact ? 4 : 8); } catch (e) { warnOnce('prompt-entries', '词库命中计算失败，本轮不给词条', e); }
  const praiseHits = [];
  const libraryHits = [];
  for (const hit of hits) {
    if (hit.praise && switches.praise && !question && !critical) praiseHits.push(hit);
    else libraryHits.push(hit);
  }
  const data = { switches, source, matchText, compact, chatty, question, critical, praiseHits, libraryHits, sessionId };
  try { delete data.__labelModeDone; delete data.__labelModeCache; } catch {}
  if (promptDataCache.size > 200) promptDataCache.clear();
  promptDataCache.set(sessionId, { sig, data });
  return data;
}
function praiseText(data) {
  if (!data.switches.praise || !data.praiseHits.length) return '';
  const terms = data.praiseHits.slice(0, data.compact ? 1 : 2).map((h) => '「' + h.term + '」').join('、');
  return PROMPT_PRAISE + '\n他刚夸的是' + terms + '，接着这个劲儿就行，别急着自贬。';
}

function libraryText(data) {
  if (!data.switches.library) return '';
  // [four-level] 二级一旦命中，直接跳过三级
  if (data.praiseHits && data.praiseHits.length) return '';
  if (!data.libraryHits.length) return '';
  // [generic] 普通闲聊里的通用词不单独注入释义；问词义/批评/明确议题时保留。
  const meaningful = data.libraryHits.filter((h) => data.question || data.critical
    || h.praise === true || !STANCE_GENERIC_HIT.has(String(h.term || '')));
  if (!meaningful.length) return '';
  const explain = data.question || data.critical;
  const terms = meaningful.slice(0, data.compact ? 1 : 2)
    .map((h) => {
      const oldDef = String(h.pre2012 || '').trim();
      // [chat] 聊天窗口里 120 字的词条解释一发就把整条占满，按精简档给。
    const cut = (data.compact || data.chatty) ? 70 : 120;
    const body = oldDef && oldDef !== '无'
        ? oldDef.slice(0, cut)
        : ('近年网络标签：' + String(h.distorted || '').trim()).slice(0, cut);
      if (!explain) return h.term + ' 这词按老说法是：' + body + '。';
      const dis = (oldDef && oldDef !== '无') ? String(h.distorted || '').replace(/\s+/g, ' ').trim().slice(0, 100) : '';
      const guard = String(h.guard || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      // [dup-dot] pre2012/distorted/guard 自带句号，直接拼会出现「。。」，统一去掉尾标点再补。
      const tail = (t) => String(t).replace(/[。；;，,．.\s]+$/, '');
      return '「' + h.term + '」本义是' + tail(body) + (dis ? '。后来被用成：' + tail(dis) : '') + (guard ? '。有人这么用我不接：' + tail(guard) : '') + '。';
    })
    .join('');
  return PROMPT_LIBRARY + '\n' + terms;
}

export function humanText(data) {
  // [no-persona] 插件只负责「怎么判断」，不负责「怎么说话」。
  // 拟人/口气/腔调属于使用者自己的人格设定，插件不得覆盖，因此这里固定返回空。
  // 保留导出是因为外部脚本仍在调用，删掉会连带崩。
  void data;
  return '';
}

// [plain] 只在这轮真有注入时才要求「说得像人」，没注入就别多嘴。
export function plainText(data) {
  if (!data || typeof data !== 'object') return '';
  let hasStance = false;
  try { hasStance = Boolean(stancePromptText(data)); } catch (e) { warnOnce('stance-text', '立场段落生成失败', e); }
  const hasHits = Boolean(data.praiseHits?.length || data.libraryHits?.length);
  if (!hasStance && !hasHits) return '';
  return data.compact ? PROMPT_PLAIN_SHORT : PROMPT_PLAIN;
}

function installPromptSections(ctx, agent, sections) {
  if (!agent || !agent.id || sections.has(agent.id)) return;
  const sp = agent.ctx?.systemPrompt || agent.ctx?.get?.('systemPrompt');
  if (!sp || typeof sp.section !== 'function') return;
  const id = String(agent.id);
  const disposers = [];
  // 动态段落优先走 context()（进 runtime context，不破坏系统提示前缀缓存）；
  // 宿主若没有 context()（老版本 systemPrompt 服务），退回 section() 保持原行为。
  // [interpolate] context() 默认也走变量插值：词条内容里只要出现 {{...}}（用户自己录的词、
  // 夸赞词备注都可能带），运行时就会在 prompt 组装阶段抛错，整轮注入直接失效。
  // 这些段落全是插件自己拼的纯文本，必须显式关闭插值。
  const addDynamic = (spec) => {
    const safe = { ...spec, interpolate: false };
    if (typeof sp.context === 'function') return sp.context(safe);
    const { required: _required, ...rest } = safe;
    return sp.section({ ...rest, interpolate: false });
  };
  // [token-opt] 主立场段默认走 context()：topic 模式下它随消息变化，留在 system prompt
  // 会每轮改变系统提示、击穿 DeepSeek 前缀缓存（同 2026-12-04 cache-fix 记录的机制，历史全量重算）。
  // ADL_STANCE_SECTION=on 可回退到 system prompt；老宿主没有 context() 时 addDynamic 也会自动退化。
  const stanceSectionText = () => { try { return stancePromptText(getPromptData(ctx, id)); } catch { return ''; } };
  disposers.push(STANCE_SECTION_MODE
    ? sp.section({ name: 'anti-distortion:stance', order: -1000000, interpolate: false, text: stanceSectionText })
    : addDynamic({ name: 'anti-distortion:stance', order: -999900, required: true, text: stanceSectionText }));
  // [cache-fix 2026-12-04] 这三段是「按当前这条消息」算出来的（夸赞命中/库命中/拟人提示），
  // 原来注册成 system-prompt section 且 order 为负（排在系统提示最前面）→ 每换一个词就改一次
  // 系统提示，DeepSeek 的前缀缓存从改动点之后全部失效，连 80 万 token 的历史一起按 1 元/M 重算。
  // 实测：小鲸鱼 270 次系统提示构建产生 95 种不同内容，当天 cacheMiss 11.79M ≈ 13.5 元里的 87%。
  // 改成 systemPrompt.context()：内容一字不改，只是挪到「本轮消息之后的 runtime context」里，
  // 系统提示从此稳定，缓存不再被击穿；上下文变化时由 agent-loop 的 supersession 自动替换旧快照。
  // [stance-label] 条件武器：随消息变化，必须走 context()，不能进 system prompt（否则击穿前缀缓存）。
  disposers.push(addDynamic({
    name: 'anti-distortion:stance-label',
    order: -999800,
    required: true,
    text: () => { try { return stanceLabelText(getPromptData(ctx, id)); } catch { return ''; } },
  }));
  disposers.push(addDynamic({
    name: 'anti-distortion:praise',
    order: -999500,
    required: true,
    text: () => { try { return praiseText(getPromptData(ctx, id)); } catch { return ''; } },
  }));
  disposers.push(addDynamic({
    name: 'anti-distortion:library',
    order: -999000,
    required: true,
    text: () => { try { return libraryText(getPromptData(ctx, id)); } catch { return ''; } },
  }));
  // [plain] 反人机感：约束这段输出怎么落嘴，不涉及使用者的人格设定。
  disposers.push(addDynamic({
    name: 'anti-distortion:plain',
    order: -998000,
    required: true,
    text: () => { try { return plainText(getPromptData(ctx, id)); } catch { return ''; } },
  }));
  sections.set(agent.id, () => { for (const d of disposers) { try { d(); } catch {} } });
}

export function apply(ctx) {
  const promptSections = new Map();
  try {
    ctx.effect(() => () => { for (const dispose of promptSections.values()) { try { dispose(); } catch {} } promptSections.clear(); }, 'anti-distortion prompt sections');
    ctx.on('agent/created', (event) => { try { installPromptSections(ctx, event?.agent, promptSections); } catch {} });
    // [lifecycle] agent 被回收后如果不摘掉注册，sections 里会留一条永久失效的引用：
    // 同一个 id 重建新 agent 时 installPromptSections 看到 sections.has(id) 直接返回，
    // 新 agent 于是永远拿不到注入，只有重启 DSH 才能恢复。
    ctx.on('agent/disposed', (event) => {
      try {
        const id = String(event?.agent?.id || '');
        if (!id) return;
        const dispose = promptSections.get(id);
        promptSections.delete(id);
        if (dispose) dispose();
      } catch {}
    });
    ctx.on('session/event', (session, event) => {
      try {
        if (event?.type !== 'user/message' || !session?.id) return;
        const blocks = Array.isArray(event.data?.content) ? event.data.content : [];
        const text = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ').trim();
        if (text) void prefetchStanceVector(session.id, text);
      } catch {}
    });
    const agents = ctx.get?.('agents');
    for (const agent of agents?.list?.() || []) { try { installPromptSections(ctx, agent, promptSections); } catch {} }
    void ensureStanceVectors().catch(() => {});
    // [warm] 语义搜索第一次点开时才读 3.2MB 向量 + 反量化，会有明显卡顿；
    // 启动后异步预热一次，把这段开销挪到空闲时间。
    setImmediate(() => {
      try { loadVectors(); loadCustomVectors(); loadLibraryVectors(); } catch (e) { warnOnce('vec-warm', '向量索引预热失败（点击时再试）', e); }
    });
  } catch {}
  sealDataFiles();
  // [switch-visible] 开关是数据文件里的状态，改完不重启也生效；启动时报一次，避免「以为开了其实没开」。
  try {
    const _sw = effectiveSwitches('');
    console.log(`[anti-distortion] 开关：立场${_sw.stance ? '开' : '关'} / 词库${_sw.library ? '开' : '关'} / 夸赞${_sw.praise ? '开' : '关'}（改 data/switch-state.json 立即生效）`);
  } catch {}
  void syncCustomVectors().catch(() => {});
  void syncLibraryVectors().catch(() => {});
  return ctx.webServer.register({
    kind: 'prefix',
    path: '/api/anti-distortion',
    async handler(req, res) {
      if (!sameHostOrigin(ctx, req)) return sendJson(res, 403, { ok: false, error: '只允许本机同源访问' });
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname.replace(/^\/api\/anti-distortion/, '') || '/';
      if (req.method !== 'GET' && req.method !== 'HEAD' && !pluginWindowWrite(ctx, req)) {
        return sendJson(res, 403, { ok: false, error: '只允许插件窗口写入：外部 API、脚本和其它插件均为只读' });
      }
      try {
        if (route === '/state' && req.method === 'GET') {
          const data = load();
          const praise = loadPraise();
          return sendJson(res, 200, {
            ok: true,
            meta: { ...data.meta, praise: data.entries.filter((e) => e.praise).length },
            version: 2,
            categories: categoryTree(),
            dataPath: DATA_FILE,
            praisePath: PRAISE_FILE,
            switches: effectiveSwitches(),
            locks: readSwitchDoc().locks,
            vector: vectorInfo(),
            globalSwitches: readSwitchDoc().global,
            sessionSwitches: readSwitchDoc().sessions,
            readOnly: true,
          });
        }
        // [portable] 环境自检：新装的人一眼看出「现在能用到什么程度、缺什么、怎么补」。
        if (route === '/env' && req.method === 'GET') {
          const cnt = (file, key) => {
            try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); const v = j && j[key]; return Array.isArray(v) ? v.length : null; } catch { return null; }
          };
          const size = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
          const st = readStanceFile();
          // [silent-catch] 这两行原来各自 try/catch 吞掉异常，读失败就静默显示"0 条"，
          // 界面上看不出来和"真的没词条"有什么区别——「raw is not defined」就是这么藏的。
          // 现在失败既进日志、也直接写在 value 里，一眼能看出是读取失败而不是空库。
          let libraryCount = 0;
          let libraryError = '';
          try { libraryCount = load().entries.length; } catch (e) { libraryError = String(e?.message || e); warnOnce('state-library', '词库条数读取失败', e); }
          let praiseCount = 0;
          let praiseError = '';
          try { praiseCount = loadPraise().entries.length; } catch (e) { praiseError = String(e?.message || e); warnOnce('state-praise', '夸赞词条读取失败', e); }
          const sw = effectiveSwitches();
          const items = [
            { k: '立场正文', ok: st.text.trim().length > 1000, v: st.text.trim().length + ' 字' },
            { k: '词条库', ok: libraryCount > 500, v: libraryError ? ('读取失败：' + libraryError) : (libraryCount + ' 条') },
            { k: '夸赞词', ok: praiseCount > 100, v: praiseError ? ('读取失败：' + praiseError) : (praiseCount + ' 条') },
            { k: '立场向量', ok: size(STANCE_VECTOR_FILE) > 100000, v: Math.round(size(STANCE_VECTOR_FILE) / 1024) + ' KB' },
            { k: '词库向量', ok: size(VECTOR_FILE) > 500000, v: Math.round(size(VECTOR_FILE) / 1024) + ' KB' },
          ];
          const ready = items.filter((x) => x.ok).length;
          return sendJson(res, 200, {
            ok: true,
            ready, total: items.length,
            items,
            switches: sw,
            switchesOn: [sw.stance && '立场', sw.library && '词库', sw.praise && '夸赞'].filter(Boolean).join(' / ') || '全关',
            stanceSource: st.path === BUNDLED_STANCE ? '插件内（自带）' : ('外部镜像：' + st.path),
            stateDir: STATE_DIR_ENV || '插件内 data/',
            embedUrl: EMBED_URL,
            version: PLUGIN_VERSION_INDEX,
          });
        }
                if (route === '/semantic' && req.method === 'GET') {
          try {
            const result = await semanticSearch(url.searchParams.get('q') || '');
            return sendJson(res, 200, { ok: true, ...result });
          } catch (e) {
            return sendJson(res, 503, { ok: false, error: String(e?.message ?? e) });
          }
        }
        if (route === '/list' && req.method === 'GET') {
          const q = url.searchParams.get('q') || '';
          const category = url.searchParams.get('category') || '';
          // [param-guard] Number('abc') 是 NaN，Math.max(1, NaN) 还是 NaN，
          // 一路传进 search() 的 slice 就变成空数组，返回 { items: [], limit: null }。
          // 前端只要拼错一个参数就白屏，且看不出是参数问题。统一兜到默认值。
          const intParam = (raw, def, min, max) => {
            // 注意 Number(null) 和 Number('') 都是 0（有限值），
            // 不先挡掉的话「没传 limit」会被当成 0 → 夹到最小值 1，前端只剩一条。
            if (raw === null || raw === undefined || raw === '') return def;
            const n = Number(raw);
            if (!Number.isFinite(n)) return def;
            return Math.min(max, Math.max(min, Math.trunc(n)));
          };
          const limit = intParam(url.searchParams.get('limit'), 30, 1, 60);
          const offset = intParam(url.searchParams.get('offset'), 0, 0, 1000000);
          return sendJson(res, 200, { ok: true, ...search(q, category, limit, offset) });
        }
        if (route === '/library/save' && req.method === 'POST') {
          const body = await readBody(req);
          const result = saveLibrary(body);
          // [perf] 原来连续调两次 syncLibraryVectors：第一次已经嵌完并落盘，
          // 第二次除了重读一遍向量文件什么都不做；若两次拿到同一个 in-flight promise，
          // embedded 还会被算成两倍。同步一次就够。
          const vector = await syncLibraryVectors();
          return sendJson(res, 200, { ok: true, total: result.entries.filter((e) => !e.deleted).length, vector });
        }
        if (route === '/library/delete' && req.method === 'POST') {
          const body = await readBody(req);
          const result = deleteLibrary(body?.term);
          const vector = await syncLibraryVectors();
          return sendJson(res, 200, { ok: true, total: result.entries.filter((e) => !e.deleted).length, vector });
        }
        if (route === '/get' && req.method === 'GET') {
          const term = url.searchParams.get('term') || '';
          const data = load();
          const found = data.exact.get(normalize(term));
          const custom = loadPraise().entries.find((e) => e.term === term);
          if (!found && !custom) return sendJson(res, 404, { ok: false, error: '没有这个词条' });
          const entry = found || custom;
          return sendJson(res, 200, {
            ok: true,
            item: {
              term: entry.term,
              categoryPath: entry.categoryPath,
              pre2012: entry.pre2012,
              distorted: entry.distorted,
              guard: entry.guard,
              praise: found ? loadPraise().entries.some((e) => e.term === entry.term) : true,
              bulk: found?.bulk === true,
              libraryCustom: entry.libraryCustom === true,
              aliases: entry.aliases,
            },
          });
        }
        if (route === '/stance' && req.method === 'GET') {
          const store = readStanceStore();
          const list = stanceList(store);
          const selected = selectedStance(store);
          return sendJson(res, 200, {
            ok: true,
            mode: store.mode,
            selectedId: store.selectedId,
            defaultId: DEFAULT_STANCE_ID,
            stances: list,
            text: selected?.text || '',
            path: selected?.path || '',
            id: selected?.id || DEFAULT_STANCE_ID,
            name: selected?.name || DEFAULT_STANCE_NAME,
          });
        }
        if (route === '/stance/mode' && req.method === 'POST') {
          const body = await readBody(req);
          const store = readStanceStore();
          store.mode = body?.mode === 'global' ? 'global' : 'topic';
          writeStanceStore(store);
          promptDataCache.clear();
          return sendJson(res, 200, { ok: true, mode: store.mode });
        }
        if (route === '/stance/select' && req.method === 'POST') {
          const body = await readBody(req);
          const store = readStanceStore();
          const id = String(body?.id || '');
          if (!stanceList(store).some((s) => s.id === id)) {
            return sendJson(res, 404, { ok: false, error: '立场不存在' });
          }
          store.selectedId = id;
          writeStanceStore(store);
          promptDataCache.clear();
          return sendJson(res, 200, { ok: true, selectedId: id });
        }
        if (route === '/stance/create' && req.method === 'POST') {
          const body = await readBody(req);
          const store = readStanceStore();
          if (store.stances.length >= 60) return sendJson(res, 400, { ok: false, error: '自定义立场最多 60 个' });
          // [limit] 立场会整段进 prompt，20 万字的一条能把上下文直接吃满。
          const text = String(body?.text || '');
          if (text.length > STANCE_TEXT_MAX) return sendJson(res, 400, { ok: false, error: `立场正文太长了（≤${STANCE_TEXT_MAX} 字）` });
          const id = 'stance-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
          const item = {
            id,
            name: String(body?.name || '请输入文本').slice(0, 80) || '请输入文本',
            text,
            builtin: false,
            updatedAt: Date.now(),
          };
          store.stances.push(item);
          store.selectedId = id;
          writeStanceStore(store);
          promptDataCache.clear();
          return sendJson(res, 200, { ok: true, id, name: item.name, text: item.text, selectedId: id, stances: stanceList(store) });
        }
        if (route === '/stance/save' && req.method === 'POST') {
          const body = await readBody(req);
          const store = readStanceStore();
          const id = String(body?.id || '');
          const text = String(body?.text ?? '');
          if (text.length > STANCE_TEXT_MAX) return sendJson(res, 400, { ok: false, error: `立场正文太长了（≤${STANCE_TEXT_MAX} 字）` });
          if (id === DEFAULT_STANCE_ID) {
            return sendJson(res, 403, { ok: false, error: '默认平权立场只读，不能编辑；可以复制内容到自定义立场' });
          } else {
            const item = store.stances.find((s) => s.id === id);
            if (!item) return sendJson(res, 404, { ok: false, error: '立场不存在' });
            item.text = text;
            if (body?.name !== undefined) item.name = String(body.name || '').slice(0, 80) || '未命名立场';
            item.updatedAt = Date.now();
            writeStanceStore(store);
          }
          promptDataCache.clear();
          return sendJson(res, 200, { ok: true, id, selectedId: store.selectedId, stances: stanceList(store) });
        }
        if (route === '/stance/delete' && req.method === 'POST') {
          const body = await readBody(req);
          const store = readStanceStore();
          const id = String(body?.id || '');
          if (id === DEFAULT_STANCE_ID) return sendJson(res, 403, { ok: false, error: '平权立场是默认立场，不能删除' });
          const before = store.stances.length;
          store.stances = store.stances.filter((s) => s.id !== id);
          if (store.stances.length === before) return sendJson(res, 404, { ok: false, error: '立场不存在' });
          if (store.selectedId === id) store.selectedId = DEFAULT_STANCE_ID;
          writeStanceStore(store);
          promptDataCache.clear();
          return sendJson(res, 200, { ok: true, selectedId: store.selectedId, stances: stanceList(store) });
        }
        if (route === '/sessions' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, ...(await readSessionWorkspaces(ctx)) });
        }
        if (route === '/titles' && req.method === 'GET') {
          const ids = String(url.searchParams.get('ids') || '').split(',').map(String).filter(Boolean);
          return sendJson(res, 200, { ok: true, titles: await loadTitles(ctx, ids) });
        }
        if (route === '/switches' && req.method === 'GET') {
          const doc = readSwitchDoc();
          return sendJson(res, 200, { ok: true, global: doc.global, sessions: doc.sessions, locks: doc.locks, effective: effectiveSwitches(url.searchParams.get('sessionId') || ''), path: SWITCH_FILE });
        }
        if (route === '/switches' && req.method === 'POST') {
          const body = await readBody(req);
          const doc = writeSwitches(body);
          return sendJson(res, 200, { ok: true, global: doc.global, sessions: doc.sessions, locks: doc.locks, effective: effectiveSwitches(body?.sessionId || ''), path: SWITCH_FILE });
        }
        if (route === '/categories' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, categories: categoryTree() });
        }
        if (route === '/category' && req.method === 'GET') {
          const categoryPath = url.searchParams.get('path') || '';
          const items = categoryItems(categoryPath);
          return sendJson(res, 200, { ok: true, path: cleanPath(categoryPath), items, total: items.length });
        }
        if (route === '/praise' && req.method === 'GET') {
          const items = praiseList(url.searchParams.get('q') || '');
          return sendJson(res, 200, { ok: true, total: items.length, items });
        }
        if (route === '/praise/save' && req.method === 'POST') {
          const body = await readBody(req);
          const result = savePraise(body);
          // [perf] 同 library/save：一次同步足够，第二次纯属重读。
          const vector = await syncCustomVectors();
          return sendJson(res, 200, { ok: true, total: result.entries.filter((e) => !e.deleted).length, vector });
        }
        if (route === '/praise/delete' && req.method === 'POST') {
          const body = await readBody(req);
          const result = deletePraise(body?.term);
          const vector = await syncCustomVectors();
          return sendJson(res, 200, { ok: true, total: result.entries.filter((e) => !e.deleted).length, vector });
        }
        if (route === '/debug' && req.method === 'GET') {
          return sendJson(res, 200, debugQuery(url.searchParams.get('q') || '', url.searchParams.get('category') || ''));
        }
        if (route === '/health' && req.method === 'GET') {
          const data = load();
          const praise = loadPraise();
          return sendJson(res, 200, {
            ok: true,
            meta: { ...data.meta, praise: praise.entries.length },
            categoryCount: data.categories.size,
            dataPath: DATA_FILE,
            praisePath: PRAISE_FILE,
            stancePath: STANCE_FILE,
            switches: effectiveSwitches(),
            vector: vectorInfo(),
            globalSwitches: readSwitchDoc().global,
            sessionSwitches: readSwitchDoc().sessions,
            checks: {
              hasData: fs.existsSync(DATA_FILE),
              thirdUnclassified: data.meta.unclassified3,
              praiseMarked: data.entries.filter((e) => e.praise).length,
              readOnlyMain: true,
            },
          });
        }
        return sendJson(res, 404, { ok: false, error: `未知接口: ${route}` });
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        return sendJson(res, status, { ok: false, error: String(error?.message ?? error) });
      }
    },
  });
}

// [test-hook] 只给 tools/self-check.mjs 用：这些路径（降级拒写、分类保留、量化往返）
// 只能在临时数据目录里跑，走 HTTP 太重。导出不改变任何运行时行为。
export const __test = {
  savePraise,
  deletePraise,
  saveLibrary,
  deleteLibrary,
  writeSwitches,
  readSwitchDoc,
  libraryPath,
  encodeQuantVec,
  decodeQuantVec,
  stanceObjectify,
  stanceTopicGate,
  sameHostOrigin,
  hostInfo,
  stancePromptText,
  praiseText,
  libraryText,
  promptEntries,
};
