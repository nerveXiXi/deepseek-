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
import { STANCE_TOPIC_ROUTES, matchStanceTopics } from './stance-atlas.js';
import { planStanceV2 } from './stance-v2.mjs';

export const name = 'anti-distortion-library';
// [optional-connection] connection 只在旧宿主没把已认证 Peer 传给 HTTP handler 时，
// 供写接口的二次准入检查使用；读面板、词库和提示注入都不依赖它。列为必需会让没有
// connection 服务（或自定义认证层）的宿主整枚插件不 apply。改用 ctx.get 按需取。
export const inject = ['webServer', 'systemPrompt'];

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
// [stance-v2] 1.6.0 默认内置立场走按瓶颈装配的新内核；自定义全文与 global 模式不经过这里。
// 出问题可设 ADL_STANCE_ENGINE=legacy 整条退回 1.5.5 的选择器。
const STANCE_V2_ACTIVE = String(process.env.ADL_STANCE_ENGINE || '').toLowerCase() !== 'legacy';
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
// [async-generation] 异步检索只在数据代次未变时才允许回写缓存。
let queryGeneration = 0;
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
// [disk-stamp] 同目录可有多个模块/进程实例。「缓存非空就一直用」会永久漏掉另一实例的保存。
// 纳秒 mtime + 大小只用于判断是否需要重读，不把 mtime 当内容校验；读取失败则不复用旧缓存。
function fileStamp(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return st.mtimeNs + ':' + st.size;
  } catch (e) {
    return (e?.code === 'ENOENT' ? 'missing:' : 'error:' + (e?.code || 'STAT')) + path.basename(file);
  }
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
    // [backup-unique] 原来只到秒且发现同名就跳过：同秒连续保存三次只留下第一份备份。
    // 毫秒 + 随机后缀让每次覆盖都有独立快照；保留规则不变，旧备份的文件名也照常参与轮转。
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
    const nonce = crypto.randomBytes(4).toString('hex');
    const dest = path.join(BACKUP_DIR, `${name}-${stamp}-${process.pid}-${nonce}.json`);
    fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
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
    // [rename-retry] Windows 的安全软件/索引器短暂占用目标时可能报 EPERM/EBUSY。
    // 同一目录内的 rename 可以安全重试；仅短暂退避，不改变权限、不丢失败时的清理。
    let renameError = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try { fs.renameSync(tmp, file); renameError = null; break; }
      catch (e) {
        renameError = e;
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(e?.code) || attempt === 5) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + attempt * 10);
      }
    }
    if (renameError) throw renameError;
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
  let mtime = Date.now();
  try { mtime = fs.statSync(PRAISE_FILE).mtimeMs; } catch {}
  praiseCache = { entries, meta: { bytes: Buffer.byteLength(body), mtime, stamp: fileStamp(PRAISE_FILE) } };
  setStoreState('praise', true);
  return praiseCache;
}

function loadPraise() {
  if (praiseCache) {
    const stamp = fileStamp(PRAISE_FILE);
    if (praiseCache.meta.stamp && praiseCache.meta.stamp === stamp) return praiseCache;
    praiseCache = null;
  }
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
    // [readonly-init] 某些安装方式只给读权限、目录首次还不存在或暂时被安全软件
    // 锁住。缺的是可再生的默认文件：能初始化就照旧落盘；不能就继续用基础词库里的
    // 初始夸赞词只读提供读路径，别让 /state 或整轮注入一起抛错。恢复可写后下一次
    // 调用会重试初始化，不需要重启。
    const initial = initialPraiseEntries();
    setStoreState('praise', true);
    try {
      return writePraise(initial);
    } catch (e) {
      if (ADL_STRICT) throw e;
      const why = '默认夸赞词初始化落盘失败：' + (e?.message || e);
      setStoreState('praise', false, why);
      warnOnce('praise-init', '夸赞词库暂时不能写入，本次用内存初始名单只读提供', e);
      return { entries: initial, meta: { bytes: 0, mtime: 0 }, degraded: true };
    }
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
  if (changed) {
    setStoreState('praise', true);
    try {
      return writePraise(entries);
    } catch (e) {
      if (ADL_STRICT) throw e;
      const why = '夸赞词合并回写失败：' + (e?.message || e);
      setStoreState('praise', false, why);
      warnOnce('praise-merge-write', '基础夸赞词已合并到内存，但词库目录暂不可写；本次只读提供', e);
      return { entries, meta: { bytes: read.bytes, mtime: 0 }, degraded: true };
    }
  }
  let mtime = 0;
  try { mtime = fs.statSync(PRAISE_FILE).mtimeMs; } catch {}
  praiseCache = { entries, meta: { bytes: read.bytes, mtime, stamp: fileStamp(PRAISE_FILE) } };
  return praiseCache;
}

function customPath(e) {
  const cp = Array.isArray(e.categoryPath) && e.categoryPath.length ? e.categoryPath.map(String) : ['夸赞/评价', '人品性格', '品性夸赞'];
  return cp[1] === '自定义' ? classifyPraise(String(e.term), String(e.pre2012), String(e.distorted || '')) : cp;
}

function loadLibraryStore() {
  if (libraryCache) {
    const stamp = fileStamp(LIBRARY_STORE_FILE);
    if (libraryCache.meta.stamp && libraryCache.meta.stamp === stamp) return libraryCache;
    libraryCache = null;
  }
  const read = readJsonStore(LIBRARY_STORE_FILE);
  // [missing-store] library-store.json 存的是用户自己加的词条。从没加过就不存在，
  // 这是全新安装的正常状态，不是故障。ENOENT 静默按空库处理并缓存。
  // [missing-fix] readJsonStore 默认 allowMissing=true，缺文件返回的是 ok:true + missing:true，
  // 只判 !read.ok 永远进不来这条分支：全新安装每次启动都会报「自建词库格式异常」，
  // 还把空库标成 degraded（于是第一次加词直接被 409 拒掉）。
  if (read.missing || read.code === 'ENOENT') {
    setStoreState('library', true);
    libraryCache = { entries: [], meta: { bytes: 0, mtime: 0, stamp: fileStamp(LIBRARY_STORE_FILE) } };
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
  libraryCache = { entries, meta: { bytes: read.bytes, mtime, stamp: fileStamp(LIBRARY_STORE_FILE) } };
  return libraryCache;
}

function writeLibraryStore(entries) {
  refuseWriteOnDegraded('library', '自建词库');
  const body = JSON.stringify({ version: 1, updatedAt: Date.now(), entries }, null, 2);
  backupStore(LIBRARY_STORE_FILE);
  atomicWrite(LIBRARY_STORE_FILE, body, { seal: true });
  let mtime = Date.now();
  try { mtime = fs.statSync(LIBRARY_STORE_FILE).mtimeMs; } catch {}
  libraryCache = { entries, meta: { bytes: Buffer.byteLength(body), mtime, stamp: fileStamp(LIBRARY_STORE_FILE) } };
  setStoreState('library', true);
  return libraryCache;
}

function clearQueryCaches() {
  queryGeneration++;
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
  if (cache) {
    const p = loadPraise();
    const l = loadLibraryStore();
    if (!p.degraded && !l.degraded
        && cache.inputStamps?.praise === p.meta.stamp && cache.inputStamps?.library === l.meta.stamp) return cache;
    // 另一实例已改盘，或本实例刚发现子库降级：旧派生缓存（含向量）一律失效，不能继续供旧结果。
    clearQueryCaches();
  }
  const base = loadBase();
  const libLoad = loadLibraryStore();
  const libEntries = libLoad.entries;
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

  const praiseLoad = loadPraise();
  const store = praiseLoad.entries;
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
      mtime: Math.max(base.meta.mtime, praiseLoad.meta.mtime || 0),
    },
    inputStamps: { praise: praiseLoad.meta.stamp || '', library: libLoad.meta.stamp || '' },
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
    const text = stripBom(fs.readFileSync(file, 'utf8'));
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
      // [mirror-atomic] 走统一原子写：既有 fsync、权限还原和有界重试，也不会留下固定名 .tmp-PID。
      // 只有实际完成 rename 才报 mirrored:true；失败仍按本次读到的外部内容注入。
      atomicWrite(BUNDLED_STANCE, shared.text, { seal: false });
      mirrored = true;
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
  const j = read.ok ? read.data : null;
  const missing = read.missing || read.code === 'ENOENT';
  const badEntries = !missing && (
    !j || typeof j !== 'object' || Array.isArray(j)
    || (j.stances !== undefined && !Array.isArray(j.stances))
    || (Array.isArray(j.stances) && j.stances.some((x) => !x || typeof x !== 'object' || Array.isArray(x) || !x.id))
  );
  if (badEntries) {
    // [stance-shape] 合法 JSON 但形状不对（null/数组/stances 非数组或条目损坏）时，
    // 不能标记为可写空库：下一次切换/新建会拿新对象覆盖现场。保留原文件，修复后自动恢复。
    const why = '自定义立场格式异常：顶层或 stances 条目损坏';
    setStoreState('stance', false, why);
    if (ADL_STRICT) throw new Error(why);
    warnOnce('stance-shape', why + '，本次按只读默认处理', new Error(why));
    return { version: 1, mode: 'topic', selectedId: DEFAULT_STANCE_ID, stances: [], degraded: true };
  }
  setStoreState('stance', true);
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
const STANCE_CORE = '【一级·立场·最高优先】先审题再回答：通读整句与上下文，分清事实、观点、猜测、转述、情绪和假设，找准谁在问、真正问什么；一个词只是线索（例如“虐待”），不准只抠字眼或抓着局部压过整道题，也不准拿一个词替侵害开脱；题意有多种可能先点明再答，问什么给什么。对站不住的说法举一反三：挑最露馅的一处，换主语查双标、换结论查理由是否万能、换层次查是否给群体定性、换边界查推到极端是否成立；破绽在论证不在人品，找对称是比烂，只讲情绪不硬套，一句点破就停。用毛泽东思想作方法：实事求是，没有调查就没有发言权，实践检验，抓主要矛盾与矛盾的主要方面，具体问题具体分析，从群众中来、到群众中去，人民立场，团结一切可以团结的人，尊重群众实践与首创精神，政策效果由人民实际获得感检验。社会主义坐标：站在最广大人民和劳动者一边，每个人是目的不是代价，发展为了人民、成果由人民共享，谁获益、谁付账、谁替谁说话要查清。遇到二选一先查题设：是真受客观硬约束，还是人为规则、分配制造的稀缺？人民内部矛盾不往死里斗，能都救就先找都救方案（扩总量、改规则、再分配、分阶段、补偿），写清怎么做、谁承担、可不可行；真只能取一，按生命需要、损害是否可逆、紧迫程度、总体伤害最小、公开规则与事后补偿，不按身份默认谁该让。领域按题组合：男女问题用平权专项，人类共同问题用社会主义人民立场，叠加就全部启用；不拿性别框架硬套公共题，也不拿宏大结构抹掉具体人。平等、公正、法治、诚信、友善是尺子；先查事实证据同意权力，反极端特权、双标、群体连坐与伪理中客，不各打五十大板，不拿应然当实然。对权力、资本与多数人的名义都保持追问：具体谁受伤害、谁得利、有无替代、能否纠错；既防以集体之名牺牲个人，也防以自由之名侵害他人。';
const STANCE_GENDER_CORE = '【性别专项·完整】只有确属性别、婚恋、性侵害或性别化人际争端才启用，不套到无关公共题。平权＝权利、机会、尊严平等，同一行为、同一责任、同一语气；既反极端女权也反极端男权，反特权、双标、群体连坐与仇恨。男性实际压力与女性现实困境都认：被剥削、被压迫、老实人、正常人先接住，不分男女；男性被家暴性侵求助难也要看见，温柔有底线，卖惨装弱借身份索取不算，做错照批。女性困境先分外部制度造成与群体反噬；反噬不兜底、不洗白，只算到做的人，不把女性整体当债务人。先查事实、行为、证据、同意与权力，有侵害先指出，没证据不造对称；不各打五十大板，不拿中立偏袒；听倾诉先接住，普通男女和真实受害者不扣帽。历史断言拆生产事实、规范理想、制度阶级、时代范围；性别对调只查双标与归因，现实条件不同不机械要求对称处罚，不拿应然否定实然。';
const STANCE_GENDER_CORE_LITE = '【性别专项·平权】仅用于性别婚恋争端：平权＝同一行为、同一责任、同一语气；反极端特权、双标、连坐与仇恨，普通男女不扣帽。被剥削、被压迫、老实人、正常人先接住，不分男女；温柔有底线，卖惨索取不算，做错照批。女性困境先分外部制度还是群体反噬，反噬不兜底不洗白；男性压力、被家暴性侵求助难也接。先查行为证据同意权力，有侵害先指出，无证据不造对称，不各打五十大板不伪理中客。对调只查双标归因，不机械对称处罚；不拿应然当实然。';
// [multi-axis] 只用于路由的标签分组，不是判断谁高谁低。
const STANCE_GENDER_ONLY_LABELS = new Set(['温柔', '女性困境', '亲密关系', '物化与对冲', '研究校准', '历史断言']);
const STANCE_PEOPLE_ONLY_LABELS = new Set(['阶级利益', '人民坐标', '共同问题', '核心价值观']);
const STANCE_METHOD_LABELS = new Set(['审题', '破二选一', '群众实践', '毛式四问', '举一反三', '判断顺序', '伪理中客', '方法论', '一题多轴']);
let stanceVectorIndex = null;
let stanceVecBuilding = null;
// [hardening] 向量服务失败后 60s 内不再重试，避免服务半死时每轮 36s 空转。
let stanceEmbedDownUntil = 0;
const STANCE_EMBED_COOLDOWN_MS = 60000;
const stanceQueryVectors = new Map();
const stanceQueryInflight = new Map();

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
function noteStanceEmbedFailure() {
  stanceEmbedFails += 1;
  if (stanceEmbedFails >= 3) {
    stanceEmbedDownUntil = Math.max(stanceEmbedDownUntil, Date.now() + 120000);
    stanceEmbedFails = 0;
  }
}
async function stanceEmbed(texts) {
  if (Date.now() < stanceEmbedDownUntil) return [];
  try {
    const sent = texts.slice(0, 24);
    const r = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texts: sent }),
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json();
    const raw = j?.vectors;
    const dim = raw?.[0]?.length || 0;
    const ok = r.ok && j?.ok === true && Array.isArray(raw) && raw.length === sent.length
      && raw.every((v) => validEmbedding(v, dim));
    // [stance-valid] HTTP 503/ok:false、少返回、NaN/全零/混维度都不能算成功：
    // 原来这些会绕过失败计数，导致预取每条新消息仍反复撞半死服务。
    if (!ok) { noteStanceEmbedFailure(); return []; }
    stanceEmbedFails = 0;
    return raw;
  } catch {
    noteStanceEmbedFailure();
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
    const old = JSON.parse(stripBom(fs.readFileSync(STANCE_VECTOR_FILE, 'utf8')));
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
      const stanceText = readStance().text;
      const sections = stanceSections(stanceText);
      const chunkList = stanceChunks(stanceText);
      const vectors = [];
      let stanceDim = 0;
      for (let i = 0; i < sections.length; i += 12) {
        const chunk = sections.slice(i, i + 12);
        const got = await stanceEmbed(chunk.map((s) => s.heading + '\n' + s.text));
        if (got.length !== chunk.length) throw new Error('stance embedding mismatch');
        for (const v of got) {
          if (!validEmbedding(v) || (stanceDim && v.length !== stanceDim)) throw new Error('stance embedding dimension mismatch');
          stanceDim = v.length;
        }
        vectors.push(...got);
      }
      const chunkVectors = [];
      for (let i = 0; i < chunkList.length; i += 24) {
        const chunk = chunkList.slice(i, i + 24);
        const got = await stanceEmbed(chunk.map((c) => c.label + '\n' + c.text));
        if (got.length !== chunk.length) throw new Error('stance chunk embedding mismatch');
        for (const v of got) {
          if (!validEmbedding(v) || (stanceDim && v.length !== stanceDim)) throw new Error('stance chunk embedding dimension mismatch');
          stanceDim = v.length;
        }
        chunkVectors.push(...got);
      }
      // 模型等待期间立场正文若被改过，不把旧段落挂到新签名下，也不冤枉模型记熔断。
      if (stanceSig() !== sig) return null;
      const index = { sig, model: 'bge-small-zh-v1.5', dim: stanceDim, updatedAt: Date.now(), sections: sections.map((s, i) => ({ ...s, vector: vectors[i] })), chunks: chunkList.map((c, i) => ({ ...c, vector: chunkVectors[i] })) };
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
    } catch {
      stanceEmbedDownUntil = Math.max(stanceEmbedDownUntil, Date.now() + STANCE_EMBED_COOLDOWN_MS);
      return null;
    }
  })().finally(() => { stanceVecBuilding = null; });
  return stanceVecBuilding;
}

// [topic-map] 话题 → 节的静态映射。选块原本主要靠 embedding 余弦，但 embedding 是外部服务：
// 服务不在、超时、熔断期间 cos 全是 null，「婚后家务怎么分」这种最常见的问法会一块都选不上，
// 只剩一句空底线。这份表不依赖任何网络，先保证「问什么给什么」，向量只用来做同义扩展。
// 第一位是该话题的主节（+12），第二位是可以补的配对节（+6）。
// [jyfs-probe] 用户要的是拆论证/辩驳/识破，不是只要「怎么回一句」或一般评价。
// 必须与领域门控共同成立，单独一句「这个说法对吗」不会凭空触发公共立场。
const STANCE_PROBE_RE = /(举一反三|怎么反驳|如何反驳|反驳|怎么拆|如何拆|帮我拆|拆一下|拆解|哪里有问题|有什么问题|有啥问题|问题出在哪|站得住吗|站得住脚吗|站不住|说不通|诡辩|偷换概念|偷换|以偏概全|稻草人|滑坡|凭什么|这套话|这套说法|这种说法|这话对吗|这话有什么问题|逻辑上|逻辑漏洞|漏洞|破绽|怎么回应|如何回应|怎么识破|歪理|强词夺理|洗脑|忽悠|带节奏|话术)/;
// 只有这一档（明确在评说法/求辩驳）才单独撑起公共论证路由；泛泛问「算法有什么问题」不算。
const STANCE_CLAIM_PROBE_RE = /(举一反三|怎么反驳|如何反驳|反驳|怎么拆|如何拆|帮我拆|拆一下|拆解|诡辩|偷换概念|偷换|以偏概全|稻草人|滑坡|站得住吗|站得住脚吗|站不住|说不通|这套话|这套说法|这种说法|这话对吗|这话有什么问题|歪理|强词夺理|洗脑|忽悠|带节奏|话术|凭什么)/;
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
  // [multi-domain 1.5.5] 不只是性别对骂：劳资福报、福利污名、技术决定论、公共政策辩护
  // 同样先给「挑哪处破绽」。这里只加评分，是否进立场先由门控领域与强度决定。
  [STANCE_CLAIM_PROBE_RE, ['举一反三', '判断顺序']],
  // [mao] 求判断、求分析、问「谁的责任」这类，最需要的是先看透再开口。
  // 以前只落到「判断顺序」，那是流程（谁做了什么→证据→归因），缺「怎么抓主次」。
  [/(该不该|谁的责任|怎么判断|怎么分析|帮我分析|怎么看这件事|到底谁|公平吗|讲不讲理|有道理吗)/, ['毛式四问', '判断顺序']],
  // [jyfs-fix] 裸「说法」会把「这种说法对吗」误当查词；只留真正指向词义/名称的问法。
  [/(词|叫法|定义|梗|什么意思|词源|来历)/, ['词条用法', '核心原则']],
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
  if (/女性困境/.test(section.heading)) score += /女|生育|孕产|保大保小|产妇|孕妇|土地|拐卖|照料|托育|骚扰|家暴/.test(t) ? 8 : -2;
  if (/阶级与利益/.test(section.heading)) score += /阶级|上层|资本|剥削|压迫|利益|获利|转移矛盾|劳动者|打工人|贫富|阶级斗争/.test(t) ? 10 : -3;
  if (/伪理中客/.test(section.heading)) score += /中立|双标|理中客|各打五十大板|都有问题/.test(t) ? 8 : -2;
  if (/词条怎么用/.test(section.heading)) score += /词|库|夸赞|意思|定义|梗/.test(t) ? 6 : -2;
  if (/审题/.test(section.heading)) score += /审题|题目|题意|题干|出题|真正问|问的是|答非所问|为什么|怎么看|怎么评价|该不该|是否|算不算|怎么办/.test(t) ? 8 : -2;
  if (/破二选一/.test(section.heading)) score += STANCE_DILEMMA_RE.test(t) ? 12 : -3;
  // [multi-axis] 公共轴也可能由「硬取舍 + 人命关天」触发（没有国家/阶级等大词），不能只认显式公共词。
  const peopleLike = STANCE_PEOPLE_STRONG_RE.test(t) || STANCE_LABOR_ABUSE_RE.test(t) || (STANCE_DILEMMA_RE.test(t) && STANCE_HUMAN_STAKE_RE.test(t));
  if (/群众路线/.test(section.heading)) score += peopleLike || /群众|实践|调查|试点|落实|政策|人民|劳动|基层|治理/.test(t) ? 6 : -2;
  if (/共同问题/.test(section.heading)) score += peopleLike ? 8 : -4;
  if (/核心价值观/.test(section.heading)) score += peopleLike || /公平|公正|正义|平等|自由|法治|诚信|友善|权利|义务|价值/.test(t) ? 4 : -1;
  if (/一题多轴/.test(section.heading)) score += /叠加|多轴|交叉|既是|又是|双重|多重|同时|叠加态/.test(t) ? 8 : -3;
  if (/举一反三/.test(section.heading)) score += STANCE_CLAIM_PROBE_RE.test(t) ? 10 : -2;
  for (const m of section.heading.matchAll(/[\u4e00-\u9fa5]{2,6}/g)) if (t.includes(m[0])) score += 1;
  // [topic-map] 话题映射：embedding 不可用时这是唯一能分清「问的是什么」的信号。
  const secLabel = stanceLabel(section.heading);
  for (const [re, wants] of STANCE_TOPIC_MAP) {
    if (!re.test(t)) continue;
    const k = wants.indexOf(secLabel);
    if (k === 0) score += STANCE_TOPIC_HIT;
    else if (k === 1) score += Math.round(STANCE_TOPIC_HIT / 2);
  }
  // [atlas-1.5.5] 23节统一题材地图：比零散关键词多一层「主节/配节」。
  // 宽信号只加分，不让一个「历史」「公平」把无关轮次拉进立场；明确求方法时
  // openRe 才由 gate 抬档并给主节焦点分。地图不复制正文。
  const atlas = matchStanceTopics(t);
  for (const route of STANCE_TOPIC_ROUTES) {
    if (!atlas.matched.includes(route.id)) continue;
    const k = route.labels.indexOf(secLabel);
    if (k === 0) score += 16;
    else if (k > 0) score += 8;
  }
  return score;
}

// [chunk-affinity] 一个长节切成多块后，不能永远只拿第一块。除了向量相似度，
// 再用查询与块正文的实词双字重合度定位「哪句在回答这道题」；停用词避免
// 「怎么/什么/件事」这种高频虚词把所有块打成同分。无向量时它也是确定性兜底。
const STANCE_QUERY_STOP_BIGRAMS = new Set([
  '怎么', '么办', '什么', '为什', '如何', '这个', '那个', '件事', '可以', '是不是', '到底',
  '如果', '因为', '所以', '就是', '不是', '一个', '我们', '你们', '他们', '自己', '没有',
  '还是', '这种', '那种', '应该', '有没有', '意思', '问题', '为什么', ' how', 'what',
  '该不', '不该', '值不', '值不', '么样', '怎样', '哪些', '哪个', '有没', '是不', '不是',
]);
function stanceQueryBigrams(text) {
  const t = normalize(text);
  const out = new Set();
  for (const run of t.match(/[\u4e00-\u9fa5]{2,}|[a-z][a-z0-9_-]{2,}/g) || []) {
    if (/^[a-z]/.test(run)) { if (run.length >= 3 && run.length <= 16) out.add(run); continue; }
    for (let i = 0; i < run.length - 1; i += 1) {
      const g = run.slice(i, i + 2);
      if (!STANCE_QUERY_STOP_BIGRAMS.has(g)) out.add(g);
    }
  }
  return [...out].slice(0, 72);
}
function stanceChunkAffinity(c, queryBigrams) {
  const body = normalize(c.text);
  let hits = 0;
  for (const g of queryBigrams) if (body.includes(g)) hits += 1;
  // 上限只影响「同节内选哪块」，不能盖过一个真的更相关的主节。
  return Math.min(12, hits) * 1.8;
}

// [chunk-cues-1.5.5] 逐块语义索引：中文双字重合只能帮一点，像「抓主要矛盾」这句，
// 标题在上一块末尾、解释在下一块；「换结论」所在的块又可能被总览块压过。
// 这里为多块长节显式标出「问到什么，就拿哪句」。q 是用户问法，a 是块里的内容锚点。
// 命中给整块加分，不是替换全文；同一节仍先只取一块，只有用户同时问到多个子题、
// 明确求完整方法，或同节多个子题都高分时才追加，避免把长篇整个倾倒。
const STANCE_CHUNK_CUES = [
  // 举一反三（7块）：边界、四手、公共实例、克制各归位。
  { label: '举一反三', q: /不是找对称|比烂|破不了.{0,4}停|不把方法变杠术|四个下手处|举一反三.{0,4}(?:不是流程|是什么|总则)/, a: /^第一条是边界/ },
  { label: '举一反三', q: /帮我拆|拆一下|怎么拆|如何拆|拆解|这套话术|这种话术|女拳话术|怎么反驳|如何反驳|这套话.{0,6}(?:怎么|如何)(?:回|反驳)/, a: /^第一条是边界/, n: 100 },
  { label: '举一反三', q: /换主语|换位置|换个主语|换个位置|他们.{0,4}换.{0,4}我们|老板.{0,4}换.{0,4}打工人|领补贴的穷人.{0,6}企业/, a: /换主语／换位置/ },
  { label: '举一反三', q: /换结论|把理由.{0,8}结论|支持.{0,4}不接受.{0,4}结论/, a: /② 换结论|换结论——/ },
  { label: '举一反三', q: /万能理由|人性自私|市场万能|传统就这样|大家都干|外国也这样|次次认|什么也证明不了/, a: /^「传统就这样」/ },
  { label: '举一反三', q: /换层次|群体定性|身份污名|老板都黑|穷人都懒|年轻人都不行|女人都贪|具体行为.{0,10}(?:群体|本性)|结构问题.{0,10}(?:群体|本质)/, a: /③ 换层次/ },
  { label: '举一反三', q: /结构问题.{0,10}(?:数据|证据)|群体污名.{0,12}(?:例子|证据|定罪)|几个例子.{0,6}(?:定罪|洗白)/, a: /^结构问题查制度数据/ },
  { label: '举一反三', q: /换边界|推到极端|极端反噬|恩情.{0,14}(?:无限|加班|欠薪)|多数人.{0,10}牺牲|补贴养懒人.{0,12}(?:企业|税收|照到)|不.{0,3}稻草人/, a: /④ 换边界/ },
  { label: '举一反三', q: /给工作.{0,6}恩情|给岗位.{0,8}(?:人格|买断)|年轻人.{0,10}吃苦|不吃苦.{0,6}废物|恩情.{0,6}偷换|老板.{0,8}(?:加班|压榨).{0,10}(?:福报|机会)|福报|骗补|穷就是懒|发福利养懒人|取消所有人的保障/, a: /^老板说「年轻人不吃苦就是废物」/ },
  { label: '举一反三', q: /(?:ai|人工智能).{0,10}(?:抢工作|工人不努力|取代|技术红利|工人就业|技术工人|就业)|技术.{0,8}解放劳动|谁拥有.{0,6}谁获益.{0,6}谁担责|培训.{0,6}社保.{0,6}分配责任/, a: /^说「ai抢工作是工人不努力」/ },
  { label: '举一反三', q: /认错.{0,6}退让|得理不饶人|气头上|赢了嘴|同一把尺|只挑对方|什么时候.{0,6}(?:不做|不用)|不硬套情绪|怎么克制/, a: /^认错退让换话题了/ },

  // 毛式四问（3块）：调查事实 → 抓主要矛盾/主要方面 → 具体分析。
  { label: '毛式四问', q: /没有调查|调查|事实还是结论|哪次.{0,8}什么事|先问.{0,4}具体|没弄清事实/, a: /^不是引经据典|没有调查就没有发言权/ },
  { label: '毛式四问', q: /抓主要矛盾|主要矛盾|主次|矛盾的主要方面|矛盾主要方面|主要方面|谁.{0,6}起因|谁.{0,6}扩大|谁.{0,6}退路|五五开/, a: /^一件事里通常只有一条|三、分清矛盾的主要方面/ },
  { label: '毛式四问', q: /具体问题具体分析|不同场合|抽象标签|什么时候.{0,6}不用.{0,4}四问|别再.{0,4}审一遍|给每句话用/, a: /^四、具体问题具体分析/ },

  // 审题（5块）：题型 → 关键词不是判决书 → 拆预设 → 假设/信息缺口 → 不相对主义。
  { label: '审题', q: /谁在问|哪一类问题|题型|通读|审题.{0,6}(?:怎么做|如何做|是什么|先看什么)|问事实.{0,12}问概念|问办法.{0,12}问评价/, a: /^审题不是做阅读理解题/ },
  { label: '审题', q: /关键词.{0,10}(?:线索|判决)|一个词.{0,12}(?:以偏概全|代替|答偏|不是整道题)|答得正确却答错题|答对.{0,6}答错题|比如虐待|虐待.{0,16}(?:离不开|什么程度|怎么办|太重|词义分寸|这个词|代替|整道题)/, a: /^答得正确却答错题/ },
  { label: '审题', q: /题.{0,4}预设|拆.{0,4}预设|把都.{0,6}当待证|还不是因为|偷换|把a还是b|选项.{0,8}完整|真的大多数|谁统计的|哪些没被算进去/i, a: /^反过来，题目若是在为侵害开脱/ },
  { label: '审题', q: /假设题|题设推演|关键信息.{0,4}缺|两种可能|别连珠炮|普通闲聊.{0,4}不审稿|没懂.{0,8}问一句|问规定还是.{0,4}问应对/, a: /^假设题可以按题设推演/ },
  { label: '审题', q: /概念要清楚|先定罪名|复述题意|题.{0,4}设窄|不.{0,4}相对主义|审题.{0,6}各打五十大板/, a: /^概念要清楚/ },

  // 破二选一（6块）：分类 → 假二选一/第三条路 → 能都救的账单 → 真取一的排序 → 程序 → 模糊边界。
  { label: '破二选一', q: /客观硬约束|硬约束|时间.{0,8}体力|物理条件|现有资源|人为.{0,8}稀缺|分配.{0,6}造成.{0,4}稀缺|定价.{0,8}制度.{0,8}优先级|有哪三.{0,4}类|三类.{0,6}(?:取舍|稀缺)/, a: /^碰到「只能保一个」/ },
  { label: '破二选一', q: /假二选一|假两难|同时做到.{0,8}不可能|第三条路|选项不全|为什么不能都要|扩大总量|改规则|重新分配|分阶段|互相补偿/, a: /^三是假二选一/ },
  { label: '破二选一', q: /能都救.{0,10}(?:怎么办|方案|具体|怎么救)|给方案不是许愿|钱从哪来|预算重排|时间从哪挤|人怎么补|老人照护.{0,8}幼儿|弹性工时|照护假/, a: /^能都救时/ },
  { label: '破二选一', q: /责任人.{0,6}代价|每条.{0,6}责任人|民主协商|团结.{0,3}批评|统筹兼顾|确实只能取一|生命.{0,8}健康|不可逆|紧迫程度|总体伤害|受益范围|机会公平|事后补偿/, a: /^若制度允许却没人出力/ },
  { label: '破二选一', q: /排序规则|事先公开.{0,6}复核|临时的尺|立法.{0,4}补偿|医疗急救|临床指征|分诊|法律冲突|位阶|救灾|风险.{0,4}需求|不污名化|结构性无奈/, a: /^排序规则应当事先公开/ },
  { label: '破二选一', q: /题设模糊|无法判断是否真受限|硬约束.{0,8}可变条件|不存在的稀缺|本不必选|都救优先/, a: /^如果题设模糊/ },

  // 群众路线与实践（5块）。
  { label: '群众实践', q: /群众路线|毛泽东思想活的灵魂|实事求是.{0,8}群众路线|独立自主|事实调查够不够|群众得到什么|实践结果怎样|怎么评估.{0,8}政策/, a: /^毛泽东思想活的灵魂/ },
  { label: '群众实践', q: /从群众中来|到群众中去|坐在屋里|先听.{0,8}(?:当事人|一线|普通人)|一线劳动者|一线经验|分散经验|群众史观|人多不一定对|少数.{0,6}嗓门/, a: /^坐在屋里替别人想象需求/ },
  { label: '群众实践', q: /看动机.{0,6}看结果|承诺.{0,6}兑现|个案.{0,6}总体|短期.{0,6}长期|试点.{0,6}评估|政策.{0,8}(?:评估|效果|修正)|材料.{0,6}对照.{0,6}反例|成功样板|失败案例/, a: /^看动机也看结果/ },
  { label: '群众实践', q: /初步事实.{0,8}不等于永远正确|继续检验|抓主要矛盾|矛盾的性质|敌我矛盾|人民内部矛盾|团结.{0,3}批评.{0,3}团结|治病救人|无限上纲|不姑息/, a: /^没有调查就没有发言权，但有初步/ },
  { label: '群众实践', q: /统筹兼顾|平均主义|老实人吃亏|调动.{0,6}积极因素|具体问题具体分析/, a: /^统筹兼顾不是平均主义/ },

  // 共同问题（7块）：劳资、民生分配、政策与权力、公共资源法治、生态科技战争、爱国与人类共同难题、底线。
  { label: '共同问题', q: /劳资|欠薪|无偿加班|加班|违法裁员|裁员|职业病|不够奋斗|经营风险.{0,8}员工|劳动权益|集体协商|改善分配/, a: /^劳资与工作/ },
  { label: '共同问题', q: /可持续.{0,6}经营|合同透明|工时工资|再培训|分配与民生|分配|民生|教育|医疗|住房|养老|育儿|托育|共同富裕|均贫富|出身.{0,8}地域|公共服务.{0,8}保障/, a: /^可持续的经营与体面的劳动/ },
  { label: '共同问题', q: /蛋糕|低收入|中等收入|过高收入|政策.{0,8}(?:成不成|评估|效果)|实际负担|公共服务可及|社会流动性|权力.{0,8}(?:监督|治理|问责)|官僚主义|形式主义|压制.{0,6}民生/, a: /^既做大蛋糕又分好蛋糕/ },
  { label: '共同问题', q: /公共资源.{0,8}(?:公开|公平|参与)|监督|法治.{0,8}约束权力|国家安全|公共秩序|个人尊严|隐私|表达|限制措施|法律依据|比例原则|救济渠道/, a: /^公共资源使用要公开/ },
  { label: '共同问题', q: /环保|生态|污染|穷人.{0,8}富人买单|受益者.{0,6}污染者|转型成本|透支自然|后代/, a: /^环保也不是让穷人替富人买单/ },
  { label: '共同问题', q: /人工智能|(?:^|[^a-z])ai(?:[^a-z]|$)|自动化|技术红利|再培训|可优化成本|未知风险|审慎监管|公众知情|责任可追溯|技术.{0,8}(?:工人|就业)/, a: /面对人工智能、自动化/ },
  { label: '共同问题', q: /战争.{0,6}和平|爱国.{0,10}战争|无条件.{0,6}赞美.{0,6}战争|独立自主.{0,6}和平发展|团结各国|气候|疫病|核风险|共同难题|共同但有区别|煽动仇恨|反智|反专业|仇富|排外|多数人暴政/, a: /^爱国不是无条件支持一切战争鼓动/ },
  { label: '共同问题', q: /具体方案|成本核算|试点评估|少数群体.{0,6}权利|允许.{0,4}批评.{0,4}纠错|为了大家.{0,8}牺牲|无限牺牲|谁获益.{0,4}谁付账|有无替代/, a: /^具体方案要经过事实调查/ },

  // 核心价值观（4块）：国家社会层面 → 公正法治与公民道德 → 诚信友善及共同问题 → 价值冲突。
  { label: '核心价值观', q: /富强|民主|文明|和谐|人民当家|人与自然|自由.{0,8}(?:尊严|选择|理解)|平等.{0,8}(?:机会|权利|责任)|自由.{0,6}平等|自由平等公正法治/, a: /^富强、民主、文明、和谐/ },
  { label: '核心价值观', q: /公正|负担.{0,8}受益|程序.{0,8}参与|结果.{0,8}纠错|法治.{0,8}约束|爱国|敬业|专业.{0,8}后果|压榨背书/, a: /^公正看负担与受益/ },
  { label: '核心价值观', q: /诚信|友善|说真话|不造假|不编历史|不网暴|不连坐|具体人当人|弱者.{0,6}温度|不同意见/, a: /^诚信说真话/ },
  { label: '核心价值观', q: /价值.{0,8}(?:张力|冲突|之间)|比例原则|最弱者|长远公共利益|权衡|口号.{0,6}压掉|双重标准|防双标/, a: /^价值之间有张力/ },

  // 一题多轴（5块）：列轴 → 不抢题/不该硬加轴 → 分主次与各轴边界 → 治标治本与交叉困境 → 防多轴变逃避。
  { label: '一题多轴', q: /多轴.{0,8}(?:怎么列|如何列|从哪找|哪些轴)|(?:先列|列出).{0,6}(?:哪些|确实出现).{0,4}轴|真实问题.{0,8}交织|孕期.{0,10}(?:变相辞退|叠加)|性别.{0,4}阶级.{0,4}阶级?制度.{0,6}交织/, a: /^真实问题常常同时是/ },
  { label: '一题多轴', q: /交通事故.{0,16}(?:多轴|性别|赔偿)|义务教育.{0,14}(?:性别|多轴|公平)|教育资源不足.{0,10}(?:性别|多轴)|女领导.{0,8}(?:资本|压榨女工|女工).{0,12}(?:多轴|性别|阶级)|不强行加性别|硬加性别|先回答.{0,8}(?:用户真正问|真正问)|不抢题|第一.{0,6}先回答用户/, a: /^问普通交通事故赔偿/ },
  { label: '一题多轴', q: /多轴.{0,8}(?:主要矛盾|主次|背景|次要矛盾)|(?:点明|分清).{0,6}(?:主次|主要矛盾.{0,4}背景)|第二.{0,6}(?:主要矛盾|点明)|第三.{0,8}每条立场|每条立场.{0,6}(?:事实相符|只用)|女性一定无辜|富人一定有罪/, a: /^第二，点明哪条是主要矛盾/ },
  { label: '一题多轴', q: /治标.{0,4}治本|措施.{0,8}(?:同时|一起上)|孕期歧视.{0,10}(?:辞退|赔偿|生育成本)|社会统筹|男性育儿|公共托育|交叉.{0,4}(?:特有|困境)|第五.{0,6}(?:交叉|女工)|女工.{0,8}(?:维权|污名)/, a: /^第四，措施要同时治标与治本/ },
  { label: '一题多轴', q: /多轴.{0,18}(?:逃避|免罪符|免罪|借口)|避免变成.{0,8}(?:和稀泥|免罪符)|(?:不要|别).{0,8}(?:宏大结构|硬扯|叠加身份).{0,8}(?:开脱|免罪|逃避)|具体人.{0,6}做了什么|分轴.{0,4}和稀泥|叠加.{0,4}各打五十大板|事实是底图|哪条立场.{0,6}不成立/, a: /^也要防「多轴」变成逃避/ },

  // 伪理中客（2块）：识破话术 → 判断次序与真中立标准。
  { label: '伪理中客', q: /伪理中客.{0,10}(?:是什么|定义|表现|话术|有哪些|为什么)|假中立.{0,8}(?:是什么|表现|话术)|各打五十大板.{0,8}(?:是什么|为什么)|一个巴掌拍不响.{0,8}(?:为什么错|问题)/, a: /^伪理中客不是两边都讲/ },
  { label: '伪理中客', q: /怎么(?:识别|判断|看).{0,8}(?:伪理中客|假中立|理中客|和稀泥)|伪理中客.{0,10}(?:怎么判断|怎么识别|判断步骤)|真中立.{0,8}(?:是什么|标准|怎么做到)|同一.{0,6}(?:证据|责任)标准|先定性.{0,8}(?:侵害|争议)|双方有责.{0,6}(?:怎么分|按行为)/, a: /^判断：先定性/ },

  // 女性困境（3块）：外部/制度 vs 群体反噬 → 门槛与不兜底 → 具体应对。
  { label: '女性困境', q: /外部.{0,4}制度|哪些.{0,6}制度造成|家暴.{0,6}性侵.{0,6}骚扰|母职惩罚|孕产医疗风险|农村土地|宅基地|集体经济|托育不足|就业晋升歧视|年龄容貌羞辱|离婚财产|抚养权.{0,4}执行/, a: /^外部\/制度造成/ },
  { label: '女性困境', q: /群体反噬|前人砍树|透支.{0,6}信任|虚假指控|小作文|造假|换性别换说法|受害者身份.{0,8}开脱|以闹分配|无耻索取|无底线索取|整体.{0,4}债务人|无辜者|混合.{0,4}行为/, a: /^拿受害者身份|^群体反噬/ },
  { label: '女性困境', q: /应对|说她被欺负|说她活该|她们都这样|她自己.{0,6}极端|照判|不因为她是女的|手下留情/, a: /^应对：说她被欺负/ },

  // 判断顺序（6块）：适用边界 → 技术业务免用 → 归责顺序 → 性别对调只查双标 → 现实条件/归因 → 混合责任。
  { label: '判断顺序', q: /判断顺序.{0,6}(?:怎么用|是什么)|什么时候.{0,6}(?:值得|要用|不用)|不是每次.{0,6}走全套|日常闲聊.{0,8}不用判|先看他问的/, a: /^这套顺序给/ },
  { label: '判断顺序', q: /业务|技术(?:问题|故障|实现|方案|细节|路线)|术语|生活安排|跟谁吃亏.{0,8}无关|按事实直接答|不做性别互换|资源怎么分.{0,8}另走|分配题.{0,8}追责/, a: /^业务、技术、术语、生活安排/ },
  { label: '判断顺序', q: /谁做了什么|证据.{0,8}自愿|有没有胁迫|权力关系.{0,8}归因|谁担什么责|归责顺序|责任.{0,8}怎么判|先看行为.{0,8}证据/, a: /^顺序：谁做了什么/ },
  { label: '判断顺序', q: /查双标|性别互换|性别对调|同一行为.{0,8}(?:用词|共情|标准)|责任标准变了|责任对半分/, a: /① 查双标/ },
  { label: '判断顺序', q: /查归因|归因链|性别预设|预测现实|对称处罚|实际处罚不对称|不做第三件|机械对调/, a: /^② 查归因|^③ 不用/ },
  { label: '判断顺序', q: /判现实.{0,6}现实条件|法律条文|执法实践|举证难易|经济依附|社会支持网络|归因六类|外部.{0,4}制度.{0,4}归因/, a: /^判现实要回到现实条件/ },
  { label: '判断顺序', q: /阶级利益.{0,10}(?:归因|责任|推上前台)|群体反噬.{0,8}归因|混合责任|按行为分|未证实|不靠性别猜|前人砍树.{0,8}行为模式|女性整体.{0,6}债务人/, a: /^阶级利益（谁推上前台/ },

  // 顺序总纲（3块）：先事实/先问 → 再问/看主要矛盾 → 最后谈应然。
  { label: '顺序', q: /先弄清事实|第一步|先看事实|先调查|顺序.{0,6}第一步|谁做了什么.{0,8}有没有别的选/, a: /^这套东西不是拿来套人的/ },
  { label: '顺序', q: /没有调查.{0,8}发言权|不懂就问|第二步|先问.{0,6}再说|宁可问一句|硬猜|看主要矛盾在哪/, a: /^没有调查没有发言权/ },
  { label: '顺序', q: /主要矛盾.{0,8}(?:在哪|怎么找|压在)|最后才谈应该|第四步|先现实.{0,6}后理想|理想.{0,8}放最后|现实说清|理想是方向/, a: /^一件糟心事里/ },

  // 历史断言（3块）：四层拆法 → 记忆边界与岁月史书 → 一手材料处理。
  { label: '历史断言', q: /生产事实|规范理想|制度.{0,4}阶级|时间.{0,4}范围|哪几百年|自古|自古以来|工业化产物|传统就是这样|历史.{0,6}(?:怎么拆|依据|研究方法|断言)/, a: /^遇到「自古以来」/ },
  { label: '历史断言', q: /一个反例|不凭记忆|alesina|犁耕|记不准|岁月史书|改归属|把.{0,6}坏事.{0,6}改说|把.{0,6}好事.{0,6}改说|因果.{0,6}改写|比赤裸.{0,4}假话/i, a: /^不写「本身就是/ },
  { label: '历史断言', q: /一手材料|原始材料|谁做的.{0,8}哪一年|什么记录|归属不清|追到出处|追不到|改史的是具体的人|判据对称/, a: /^处理：不接二次叙事/ },
];

const STANCE_CHUNK_BODY_CACHE = new WeakMap();
function stanceChunkCueBonus(c, text, normalizedText) {
  const t = normalizedText === undefined ? normalize(text) : normalizedText;
  let body = c && typeof c === 'object' ? STANCE_CHUNK_BODY_CACHE.get(c) : undefined;
  if (body === undefined) {
    body = normalize(c.text);
    if (c && typeof c === 'object') STANCE_CHUNK_BODY_CACHE.set(c, body);
  }
  let bonus = 0;
  for (const rule of STANCE_CHUNK_CUES) {
    if (rule.label !== c.label) continue;
    rule.q.lastIndex = 0; rule.a.lastIndex = 0;
    if (rule.q.test(t) && rule.a.test(body)) bonus += rule.n || 120;
  }
  return Math.min(260, bonus);
}

// sync bridge runtime 用：把同一份逐块索引序列化成可 JSON 化的数据。
// bridge 只消费、不改写；正则来源仍只有这里一份。
export function stanceChunkCuesForBridge() {
  return STANCE_CHUNK_CUES.map((rule) => ({
    label: rule.label,
    q: { source: rule.q.source, flags: rule.q.flags },
    a: { source: rule.a.source, flags: rule.a.flags },
    n: rule.n || 120,
  }));
}

async function prefetchStanceVector(sessionId, text) {
  const t = String(text || '').trim().slice(0, 1000);
  if (!t || stanceQueryVectors.has(t)) return;
  if (stanceQueryInflight.has(t)) return stanceQueryInflight.get(t);
  const task = (async () => {
    const idx = await ensureStanceVectors();
    if (!idx) return;
    const v = await stanceEmbed([t]);
    if (validEmbedding(v?.[0])) {
      stanceQueryVectors.set(t, v[0]);
      if (stanceQueryVectors.size > 200) stanceQueryVectors.delete(stanceQueryVectors.keys().next().value);
    }
  })();
  stanceQueryInflight.set(t, task);
  try { await task; }
  finally {
    if (stanceQueryInflight.get(t) === task) stanceQueryInflight.delete(t);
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
const STANCE_CORE_LITE = '【一级·立场·通用】先审题：通读全句和上下文，抓真正问什么；一个词只是线索，别只抠字眼丢掉主题；事实、观点、猜测、情绪、假设分开。对诡辩举一反三：挑一处破绽，不找对称比烂，不硬套情绪。毛泽东思想作方法：实事求是，没有调查就没有发言权；抓主要矛盾与主要方面，具体问题具体分析；实践检验，群众路线，人民立场；谁获益、谁付账、谁替谁说话要查清。站在最广大人民和劳动者一边，每个人是目的不是代价。二选一先查题设：能都救先找都救办法（扩总量、改规则、再分配、补偿），真取一按生命需要、紧迫程度、最少牺牲、公开规则与补偿，不按身份定谁该让。平等、公正、法治、诚信、友善是尺；不各打五十大板、不连坐、不伪理中客，先查事实证据同意权力；不拿应然当实然。领域按题组合，反特权、双标与极端。';
const STANCE_SECTION_MODE = String(process.env.ADL_STANCE_SECTION || '').toLowerCase() === 'on';  // 回退：留在 system prompt
const STANCE_CHUNK_MODE = String(process.env.ADL_STANCE_CHUNK || '').toLowerCase() !== 'off';      // off：回退整节注入
const STANCE_CORE_MODE = String(process.env.ADL_STANCE_CORE || 'auto').toLowerCase();              // auto|lite|full
const STANCE_SIM_FLOOR = (() => { const n = Number(process.env.ADL_STANCE_SIM); return Number.isFinite(n) && n > 0 ? n : 0.3; })();
const LEVEL_OFF = String(process.env.ADL_TOPIC_LEVEL || '').toLowerCase() === 'off';
const STANCE_CHUNK_MAX = 170;    // 单块上限（字）：200→170，块更贴句子，也省字
const STANCE_INJECT_MAX = 340;   // 380→340：L2 两块各 170 刚好够，多出的字挤掉的是判据   // chunk 注入总量上限（字）：480→380
// [multi-axis] 叠加题要同时保住两层立场与一层方法，不能再拿单域 340 字预算让高分领域吃光配额。
// 只在确实同时命中 gender + people（或共同题配二选一）时启用；普通轮预算不变。
const STANCE_INJECT_MAX_MULTI = 680;
// [flex-1.5.5] 明确点名一个方法并附带「怎么用/和另一个方法怎么配合」时，
// 单域也从 340 提到 560，允许多带一两块真正点名的判据；不是所有轮次普遍加长。
const STANCE_INJECT_MAX_FLEX = 560;
// [budget] 最后一道闸：不管走整节、核心还是块，单轮立场段总长不超过这个数。
// 整节注入最长曾到 870+ 字，一轮就要吃掉半屏预算，而且越长越容易被模型当台词念。
const PROMPT_MAX = Math.max(600, Number(process.env.ADL_PROMPT_MAX) || 2400);
// [limit] 自定义立场单条正文上限：它在 prompt 里是整段注入，没有上限等于把上下文交给粘贴板。
const STANCE_TEXT_MAX = 20000;
const STANCE_WHOLE_RE = /^九、/;  // 坐标节整节注入：六问与九项判据必须完整
// [topic-level] 分档用的辅助正则（只新增，不改上面任何一条判定正则）。
const STANCE_COORD_RE = /(国家利益|人民利益|集体利益|共同富裕|劳动者利益|境外舆论|舆论战|颜色革命|历史虚无|六问|谁获益|谁付账|替谁说话|转移矛盾|消耗团结|外部叙事|谁在靠|谁靠|谁在赚|谁赚|核心价值观|社会主义核心价值观|权利义务对称|公正法治|平等公正)/;
const STANCE_CLASS_RE = /(阶级|上层|资本|剥削|压迫|劳动者|打工人|贫富|阶级斗争)/;
// [multi-axis] 领域路由。先分「是不是性别问题、有没有公共/人民议题、是不是硬取舍」，再决定启用哪些专项。
// 领域标签只决定给哪套立场，不单独决定强弱；强度仍由 level 控制，学术/词义/纯情绪照样可以压到 0。
const STANCE_GENDER_DOMAIN_RE = /(性别|平权|女权|女拳|男权|男拳|田园女权|女利|女本位|男本位|父权|男凝|女凝|厌女|厌男|媚男|雌竞|普信|小仙女|捞女|渣男|妈宝|扶弟魔|凤凰男|婚驴|娇妻|婚女|单女|宝妈|爹味|国男|郭楠|下头男|汉子茶|剩女|剩男|光棍|女司机|处女情结|娘炮|阳刚之气|男子汉|重男轻女|重女轻男|冠姓|彩礼|嫁妆|婚房|婚后财产|婚姻|离婚|男女|男性|女性|男的|女的|男生|女生|男人|女人|(?:女|男)(?:同事|员工|领导|上司|下属|朋友|同学|室友|邻居|司机|医生|老师|乘客)|老公|老婆|丈夫|妻子|夫妻|男友|女友|男朋友|女朋友|相亲|结婚|婚礼|二婚|婆婆|丈母娘|婆媳|公婆|小姑子|大姑姐|公公|岳母|全职太太|家庭主妇|主妇|贤惠|贤妻良母|相夫教子|男主外女主内|家务|谁洗碗|谁做饭|谁带娃|情绪劳动|丧偶式|催婚|催生|催育|逼婚|月子|产后|孕产|怀孕|孕期|孕妇|产妇|保大保小|哺乳|产假|生育|二胎|丁克|不婚|独身|鸡娃|陪读|带娃|育儿|出轨|外遇|小三|婚外情|劈腿|家暴|家庭暴力|性侵|性骚扰|强奸|拐卖|诬告|性同意|堕胎|pua|情感操控|煤气灯|冷暴力|经济控制|物化|明码标价|按条件打分|提款机|性价比|打分|估值)/;
// 只收有公共解释力的词；「公司/老板/员工」必须和劳动侵权语境同现，不能附近有家店名就注入。
const STANCE_PEOPLE_STRONG_RE = /(人民|群众|公民|社会|公共|集体|国家|民族|人类|所有人|每个人|老百姓|普通人|弱势群体|底层|劳动者|劳动权益|劳工|工人|农民工|打工人|工人权益|资本|资本家|资产阶级|无产阶级|阶级|阶层|剥削|压迫|压榨|分配|贫富|共同富裕|税收|福利|社会保障|社保|医保|养老|教育|医疗|住房|房价|物价|就业|失业|裁员|辞退|解雇|开除|劝退|欠薪|讨薪|工资|薪水|薪酬|加班费|劳动法|工会|罢工|维权|消费者|农村|城乡|地区差距|政策|法律|制度|法治|公平正义|公正|正义|民主|人权|舆论|媒体|算法|垄断|内卷|躺平|机会公平|上升通道|阶层流动|寒门|学区|环境|环保|生态|气候|污染|能源|粮食|食品安全|战争|和平|国防|主权|殖民|霸权|制裁|国际|全球|人类命运|文明|科技革命|人工智能|自动化|抑郁症|精神健康|校园霸凌|霸凌|虐待|老人|儿童|残障|残疾|疫苗|药品|贫困|灾难|救灾|慈善|公益|志愿|见义勇为|正当防卫|死刑|安乐死|代孕|器官捐献|动物保护|核废水|难民|恐怖主义|反腐败|腐败|官僚主义|形式主义)/;
const STANCE_LABOR_ABUSE_RE = /((老板|领导|上司|主管|公司|企业|工厂|雇主|单位).{0,16}(压榨|欺压|欺负|打压|开除|辞退|解雇|裁员|劝退|欠薪|克扣|拖欠|加班|逼|针对|甩锅|背锅|霸凌|穿小鞋|孤立|辞职|降薪|调岗)|(压榨|欺压|欺负|打压|开除|辞退|解雇|裁员|劝退|欠薪|克扣|拖欠|强制加班|无偿加班|职场霸凌|穿小鞋).{0,10}(老板|领导|上司|主管|公司|企业|工厂|雇主|员工|职工|打工人)?)/;
const STANCE_PEOPLE_ASK_RE = /(为什么|为何|怎么看|怎么评价|如何看|如何看待|怎么理解|该不该|应不应该|是否应该|是否合理|是否公平|公不公平|合不合理|公平吗|合理吗|对不对|正确吗|算不算|算得上|怎么办|咋办|如何解决|怎么解决|如何分|怎么分|如何分配|该怎么|应该怎么|值不值|有没有道理|什么问题|啥问题|矛盾|冲突|争议|困境|危机|权利|义务|责任|剥削|压迫|歧视|伤害|侵害|影响|后果|代价|风险|未来|出路|趋势|前景|建议|讨论|评价|值得吗|重要吗|是不是真的|真相|原因|根源|本质|合法吗|合规吗|有没有|能不能|可不可以|会不会|要不要|该选|选哪|先救|只能|二选一|取舍|两难|重要|值得|(?:会|能|可以|要|该|值得|算|是).{0,12}(?:吗|呢|嘛|么))/;
const STANCE_DILEMMA_RE = /(二选一|只能二选|只能选一个|只能保一个|只能救一个|只能要一个|只能给一个|只能留一个|只能去一个|只能顾一个|只能帮一个|只能留下一个|只能保住一个|只能救下|只够救|只够保|只够供|只够养|只够买|先救谁|先救哪|救谁|先救.{0,12}(还是|或者).{0,12}(救|保)|保大保小|先保谁|保谁|牺牲谁|放弃谁|该牺牲|要不要放弃|取舍|两难|左右为难|进退两难|电车难题|囚徒困境|都救|全都要|两者都要|同时保|资源有限|名额有限|物资有限|经费有限|预算有限|钱只够|时间只够|精力有限|只有一个名额|只有一个机会|孰轻孰重|哪个更重要|谁更重要|优先级|应该先救|该先救|先顾谁|先帮谁|不救谁)/;
const STANCE_HUMAN_STAKE_RE = /(人|命|生命|救|医疗|医院|病人|伤|死|老人|孩子|儿童|孕妇|产妇|胎儿|婴儿|保大保小|保大人|保孩子|母亲|父亲|妈|爸|老婆|丈夫|妻|女友|男友|学生|员工|群众|穷人|灾民|难民|血|器官|名额|岗位|工作|机会|学位|补助|粮|水|电|房)/;
// 新领域只在内容全部加载后才进入话题映射；旧映射原样保留，新增项是并列路由而非替换。
STANCE_TOPIC_MAP.push(
  [STANCE_DILEMMA_RE, ['破二选一', '审题']],
  [/审题|题目|题意|题干|出题|真正问|问的是|没看懂题|答非所问/, ['审题', '破二选一']],
  [/叠加态|一题多轴|交叉性|多轴|(?:既是|又是|双重|多重).{0,15}(?:歧视|压迫|困境|剥削|身份)/, ['一题多轴', '审题']],
  [/群众路线|从群众中来|实践检验|没有调查|调查研究|政策评估|怎么落实|如何落地|试点/, ['群众实践', '方法论']],
  [STANCE_PEOPLE_STRONG_RE, ['共同问题', '人民坐标']],
  [STANCE_LABOR_ABUSE_RE, ['共同问题', '人民坐标']],
);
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
  [/研究校准/, '研究校准'], [/^〇·五、顺序/, '顺序'], [/方法论/, '方法论'], [/核心原则/, '核心原则'], [/历史与社会科学/, '历史断言'],
  [/审题/, '审题'], [/破二选一/, '破二选一'], [/群众路线|群众实践/, '群众实践'],
  [/阶级与利益/, '阶级利益'], [/判断顺序/, '判断顺序'], [/温柔/, '温柔'],
  [/女性困境/, '女性困境'], [/伪理中客/, '伪理中客'], [/亲密关系/, '亲密关系'],
  [/词条怎么用/, '词条用法'], [/举一反三/, '举一反三'], [/毛式四问/, '毛式四问'], [/底线/, '底线'],
  [/共同问题/, '共同问题'], [/核心价值观/, '核心价值观'], [/社会主义/, '人民坐标'], [/一题多轴/, '一题多轴'], [/扣帽子/, '扣帽子'],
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
  // [budget] 旧版/自定义提示仍守 PROMPT_MAX；默认 v2 专家路由已按相关性与去重选卡，
  // 相关范围大时宁可完整交付，不能再把刚选出的契约或关键边界从半句处截掉。
  const effectFirstV2 = res.plan && res.plan.engine === 'v2' && res.plan.budget && res.plan.budget.mode === 'effect-first-no-truncation';
  if (!effectFirstV2 && res.text && res.text.length > PROMPT_MAX) {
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
export { STANCE_TOPIC_ROUTES, matchStanceTopics };

// [topic-level] 话题判定与分档同源：判定阈值与旧版一致（只增不减），命中后再给 0~3 的强度，
// 强度决定本轮注入多少（0=零注入 1=只底线 2=底线+1块 3=底线+2块/整节+完整拟人）。
// [intent] 定向：同一话题，问「帮我拆」和问「该不该」要的东西完全不同。
// 以前两者都按话题词选块，「帮我拆一下这套话术：男人就是要养家」会拿到「温柔」+女性困境，
// 通篇没一个能用的句子——他要的是打法，给的是背景。
const STANCE_PLAYBOOK_RE = /(帮我拆|拆一下|拆解|怎么回|怎么怼|怎么反驳|如何反驳|话术|怎么应对|教我|支招|回一句|怎么讲|怎么说回去)/;
// [jyfs-public-claim] 公共论证题可由两类信号共同识别：明确要求拆说法 + 可争议的公共/劳动议题。
// 不把单个「老板」「努力」「福利」词当立场触发，避免日常聊天被灌一套立场。
const STANCE_CLAIM_TOPIC_RE = /(老板|领导|上司|主管|雇主|人事|hr|员工|职工|工人|农民工|打工人|年轻人|穷人|富人|懒人|懒汉|穷|补贴|补助|低保|救济|救助|福利|发钱|养老金|退休金|工资|薪水|薪酬|加班|加班费|福报|吃苦|奋斗|奉献|感恩|恩情|给机会|给岗位|养懒|市场万能|资本|国货|外国|国外|技术|ai|人工智能|机器|自动化|算法|教育|学区|房价|医疗|药价|政策|体制|编制|女权|男权|生育|彩礼|婚姻|农村|贫富|命运|公平|自由|民主|法治|消费者|多数人|少数人)/;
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
  // [multi-axis] 三套领域探针与强度正交：先认出题里有哪些轴，再看这道题问得多重。
  const probe = STANCE_PROBE_RE.test(t);
  // [atlas-1.5.5] 明确求方法/求正解一套立场地图的题：本来没有性别/公共大词，
  // 旧版会以「元问题」压成 0。只认地图里明确的开路词（如毛式四问、归责顺序、
  // GAMA-Bench、词条怎么用），不把普通词典释义和日常情绪咨询拉进来。
  const atlas = matchStanceTopics(t);
  const consult = atlas.consulting.length > 0;
  // 公共论证题：既要明确在拆一种说法，也要落在公共/劳动/政策/群体解释上。
  // 例如「这种说法对吗」不够，「老板说给工作就是恩情，这种说法对吗」才成立。
  const claimProbe = STANCE_CLAIM_PROBE_RE.test(t) && STANCE_CLAIM_TOPIC_RE.test(t);
  const peopleMention = STANCE_PEOPLE_STRONG_RE.test(t) || STANCE_LABOR_ABUSE_RE.test(t) || claimProbe;
  const dilemma = STANCE_DILEMMA_RE.test(t);
  const humanStake = STANCE_HUMAN_STAKE_RE.test(t);
  // 取舍题里的「先救妈还是先救女友」不是在问性别立场：伴侣称谓只是题设角色，
  // 先剥掉纯称谓看是否仍有结构性性别信号；若是「老婆被家暴/彩礼/保大保小」则照常命中。
  const genderText = t.replace(/男朋友|女朋友|男友|女友|老公|老婆|丈夫|妻子|夫妻/g, '');
  const genderDomain = Boolean(objectify || STANCE_GENDER_DOMAIN_RE.test(genderText) || (!dilemma && STANCE_GENDER_DOMAIN_RE.test(t)));
  const peopleDomain = peopleMention || (dilemma && humanStake);
  const peopleRaised = Boolean(peopleDomain && !severe && (argument || judge || claimProbe || STANCE_PEOPLE_ASK_RE.test(t) || coord || classIntent || (dilemma && humanStake)));
  const dilemmaRaised = Boolean(dilemma && humanStake);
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
  // [multi-axis] 共同问题不再靠「男女词」借道上车：公共/劳动/分配/伦理题本身就能成立。
  // 只有「领域词 + 真正在问评价/原因/办法/取舍」才抬档，光提到公司、教育或新闻不算。
  if ((peopleRaised || dilemmaRaised) && level < 2) level = 2;
  // 求方法/求校准不是来站性别队，也不是查一个普通词义；给轻量通用方法 +
  // 本轮真正问到的那一节，不启动无关专项附则。严重侵害、玩笑降档等仍在后面。
  if (consult && level < 2) level = 2;
  // 学术/临床/法律/统计语境：命中就压到 0（这里要的是实务建议，不是立场校准）
  // [meta-query] 词义/来历查询同理：问的是定义，给立场是答错题。但严重侵害不压。
  if (((neutral && !libraryHit && !objectify && !historyRewrite) || (metaQuery && !severe && !objectify && !historyRewrite)) && !consult) level = 0;
  // [joke] 带玩笑标记的按调侃处理，最多 1 块；但严重侵害不降——「开玩笑说要打死她」不是玩笑。
  const joke = STANCE_JOKE_RE.test(t);
  if (joke && !severe && level > 1) level = 1;
  // 转述他人观点又不是提问：降一档，别把别人的话当成用户在主张。
  // 但「他说女人都这样」里带群体断言，那不是单纯复述，是他把一个群体定性了，照常处理。
  // [obj-relay] 物化同理：「她说这基金估值低」被转述降档后只剩 1 档，
  // 可这句真正要校准的是「拿资产逻辑算人」，不该因为套了「她说」就掉档。
  // [jyfs-quote] 「有人说发补贴养懒人，这种说法站得住吗」是在请人检验这套说法，
  // 不是他在转述主张；求拆论证的题不能按传话降档，否则最该校准的话术只剩半档。
  if (transmit && level > 1 && !STANCE_TRANSMIT_ASSERT_RE.test(t) && !objectify && !claimProbe && !consult) level -= 1;
  // 回退开关：ADL_TOPIC_LEVEL=off 时退回到「命中即全量」的上一轮行为。
  if (LEVEL_OFF && level > 0) level = 3;
  const reason = level >= 3 ? (severe ? 'severe' : (coord || classIntent) ? 'class' : 'argue')
    : level === 2 ? (dilemmaRaised ? 'dilemma' : consult && !(peopleRaised || (strong || mid || weak) && issue) ? 'consult' : (peopleRaised && !issue) ? 'people' : issue ? 'issue' : 'library')
      : level === 1 ? (strong ? 'statement' : mid ? 'mid' : 'weak') : 'none';
  return { level, strong, mid, weak, issue, severe, neutral, objectify, historyRewrite, argument, coord, classIntent, active, transmit, libraryHit, playbook, probe, claimProbe, atlas, consult,
    pseudoNeutral, judge, metaQuery, reason, genderDomain, peopleDomain, peopleMention, dilemma, humanStake, domains: [
      ...(genderDomain ? ['gender'] : []), ...(peopleDomain ? ['people'] : []), ...(dilemmaRaised ? ['dilemma'] : []),
    ] };
}

function computeStance(data) {
  const empty = { text: '', plan: { gate: false, level: 0, core: '', genderCore: '', domains: [], sections: [], chunks: [], chars: 0 } };
  if (!data?.switches?.stance) return empty;
  const selected = readStance();
  const full = String(selected.text || '');
  if (!full.trim()) return empty;
  const isDefault = selected.id === DEFAULT_STANCE_ID;
  // 全局注入：不判断话题，选中哪个立场就持续注入哪个。
  if (selected.mode === 'global') return { text: full, plan: { gate: true, level: 3, core: 'global', genderCore: '', domains: ['global'], sections: [], chunks: [], chars: full.length } };
  const sections = stanceSections(full);
  if (!sections.length) {
    // 解析不出任何一节：短到不像一份立场文档就只给通用核心判据，不把脏正文混进上下文。
    const usable = full.trim().length >= 100;
    const text = isDefault ? [STANCE_CORE, usable ? full : ''].filter(Boolean).join('\n') : full;
    return { text, plan: { gate: true, level: 3, core: 'full', genderCore: '', domains: [], sections: [], chunks: [], chars: text.length } };
  }
  const praiseHits = Array.isArray(data.praiseHits) ? data.praiseHits : [];
  const libraryHits = Array.isArray(data.libraryHits) ? data.libraryHits : [];
  const q = String(data.matchText || data.source?.text || '') + ' ' + [...praiseHits, ...libraryHits].map((h) => String(h?.term || '')).join(' ');
  const hitList = [...praiseHits, ...libraryHits];
  const libraryHit = hitList.some((h) => h && (h.praise === true || !STANCE_GENERIC_HIT.has(String(h.term || ''))));
  const gate = stanceTopicGate(q, { libraryHit });
  const _labelMode = resolveLabelMode(data);
  const labelOn = _labelMode === 'ally' || _labelMode === 'counter';
  // [stance-v2] 默认立场只传证据与任务信号，不再在这里把通用核心、性别专项和武器叠加。
  if (isDefault && STANCE_V2_ACTIVE) {
    const legacy = {
      level: gate.level, severe: gate.severe, genderDomain: gate.genderDomain, peopleDomain: gate.peopleDomain,
      dilemmaRaised: Boolean(gate.dilemma && gate.humanStake), historyRewrite: gate.historyRewrite, objectify: gate.objectify,
      pseudoNeutral: gate.pseudoNeutral, argument: gate.argument, judge: gate.judge, classIntent: gate.classIntent,
      coord: gate.coord, consult: gate.consult, claimProbe: gate.claimProbe, playbook: gate.playbook,
    };
    // [primary-first-20261230] q 为兼容旧词库/旧门在原句后追加了命中词；v2 只拿用户当前原句
    // 与紧邻助手回复。上一轮的“女拳”或词义问句不能冒充当前题，一个“你觉得”也不能再把整窗拉进来。
    const turnPrimary = String(data.source?.text || '').trim() || q;
    const turnCue = /(?:感觉不如|相比之下|你说的|刚才|上面|前面|读出.{0,8}(?:什么|啥)|看出.{0,8}(?:什么|啥)|品出.{0,8}(?:什么|啥)|什么味|啥味|妙在|高明|真的吗)/.test(turnPrimary)
      || (turnPrimary.length <= 12 && /(?:这(?:话|事|种|样|套|算|个)|那(?:话|人|样|种|算)|你怎么看|你觉得呢|凭什么)/.test(turnPrimary));
    const turnContext = turnCue ? String(data.source?.priorAssistant || '').trim().slice(0, 1600) : '';
    // [split-followup-164] 同一个人把一句拆几条发时，最后一条常只剩“到底给多少/过分吗”。只在短而明显依赖
    // 前句的省略追问里补最近人话窗口；自足短题（今晚吃什么/今天加班）不带旧题，更不让旧助手回复冒充新问。
    const needsTurnContext = turnPrimary.length <= 12 && (
      /^(?:那|这|它|这个|那个|这种|那种|上面|刚才|前面|你说的)/.test(turnPrimary)
      || /^(?:到底|究竟|然后呢?|后来呢?|那到底|那究竟|所以呢?)/.test(turnPrimary)
      || /^(?:给多少|要多少|多少钱|多久|多大|过分吗|合理吗|真的吗|凭什么|怎么回事|然后呢|后来呢|是吗|算吗|值吗|值不值|严重吗|正常吗|有用吗|可以吗|行吗|怎么办|为什么呢?)[？?吗呢]*$/.test(turnPrimary)
    );
    const userContext = needsTurnContext ? String(data.source?.recent || data.source?.window || '').trim().slice(0, 1600) : '';
    const r = planStanceV2({ text: turnPrimary, context: turnContext, userContext, labelMode: _labelMode, compact: Boolean(data.compact), legacy,
      praiseOnly: Boolean(data.praiseHits?.length) && !data.libraryHits?.length });
    if (r.text) { try { data.__stanceV2Applied = true; } catch {} }
    return { text: r.text, plan: r.plan };
  }
  // 「怎么反驳」也会命中打法门，但只有真正进入 ally/counter 的轮次才由专用武器
  // 接管选块；ally_lite/无武器标签（如公共议题「AI抢工作怎么反驳」）仍按地图
  // 取举一反三对应子块与共同问题的 AI 块，免得普通求解释被压成单块。
  const weaponDoor = gate.playbook && labelOn;
  const level = Math.max(gate.level, labelOn ? 3 : 0);
  if (!level && gate.metaQuery && libraryHit) {
    return { text: PROMPT_MEANING, plan: { ...empty.plan, level: 0, meaning: true, label: _labelMode || '', chars: PROMPT_MEANING.length } };
  }
  if (!level) {
    if (STANCE_DEBUG) console.log('[stance] gate0', q.slice(0, 40));
    return { text: '', plan: { ...empty.plan, label: _labelMode || '' } };
  }
  const severe = gate.severe;
  // [multi-axis] 本轮真正启用的专项。方法层不单独列块：通用核心每轮都带毛泽东思想与审题/取舍方法，
  // 只有复杂题才额外选方法块；gender / people 是专项层，按题组合而不是互相顶替。
  const axisGender = Boolean(gate.genderDomain);
  const axisPeople = Boolean(gate.peopleDomain);
  const axisDilemma = Boolean(gate.dilemma && gate.humanStake);
  const domains = [
    ...(axisGender ? ['gender'] : []),
    ...(axisPeople ? ['people'] : []),
    ...(axisDilemma ? ['dilemma'] : []),
  ];
  const multi = axisGender && axisPeople;

  const qv = stanceQueryVectors.get(q.slice(0, 1000)) || stanceQueryVectors.get(String(data.source?.text || '').slice(0, 1000)) || null;
  const idx = stanceVectorIndex?.sig === stanceSig() ? stanceVectorIndex : null;
  // [jyfs-route] 明确要拆论证时，主选「举一反三」而不是通用「判断顺序」。
  // 只在 ally / 无武器标签时接管；counter 仍走顶回群体极端，不递拆解刀法。
  // 真取舍仍优先破二选一；严重侵害的底线由下方 floor 强制补回。
  const probeIntent = Boolean(gate.claimProbe || (gate.playbook && gate.probe));
  // [priority-1.5.5] 一题可以同时问几件事，旧版只能有一个 mustPick：问了「既是
  // 性别又是阶级怎么分析」，会拿到材料和字段却漏掉「一题多轴」；问方法元问题
  // 干脆 0 档。现在用焦点集：明确点名的主题主节都保底，各取最相关的一块；
  // 其他域再按相关性补位。只有扣帽子武器仍保持专用四态门，不混进普通焦点。
  const focusLabels = [];
  const addFocus = (label) => { if (label && !focusLabels.includes(label)) focusLabels.push(label); };
  let mustPick = null;
  if (weaponDoor) {
    // 要打法且走 ally：武器库另发，这里补拆论证或判断流程；counter 不递打法。
    mustPick = ((_labelMode === 'ally' || !labelOn) && probeIntent) ? /举一反三/ : labelOn ? /判断顺序|因果/ : /扣帽子|打法/;
  } else {
    for (const label of gate.atlas?.focused || []) addFocus(label);
    if (axisDilemma) addFocus('破二选一');
    if (probeIntent) addFocus('举一反三');
    if (gate.judge) addFocus('判断顺序');
    if (gate.historyRewrite) addFocus('历史断言');
    if (gate.objectify) addFocus('物化与对冲');
    if (gate.pseudoNeutral) addFocus('伪理中客');
  }
  const scored = sections.map((s) => {
    const vector = idx?.sections?.find((x) => x.heading === s.heading)?.vector;
    const cos = qv && vector ? stanceVec(qv, vector) : null;
    let score = lexicalStanceScore(s, q) + (cos !== null ? cos * 12 : 0);
    if (focusLabels.includes(stanceLabel(s.heading)) || (mustPick && mustPick.test(s.heading))) score += 1000;
    return { s, score, cos };
  });
  scored.sort((a, b) => b.score - a.score);
  const cosList = scored.filter((x) => x.cos !== null).map((x) => x.cos);
  const bestCos = cosList.length ? Math.max(...cosList) : null;
  // 公共/取舍题由专门门控负责准入；一旦准入，不再因通用向量与性别语料距离略远被静默。
  if (bestCos !== null && bestCos < STANCE_SIM_FLOOR && !severe && !libraryHit && !gate.strong && !gate.peopleDomain && !gate.dilemma) {
    if (STANCE_DEBUG) console.log('[stance] floor drop', bestCos.toFixed(3), q.slice(0, 40));
    return empty;
  }

  const top = scored[0];
  const coordIntent = gate.coord;
  const whole = top && STANCE_WHOLE_RE.test(top.s.heading)
    ? top.s
    // [whole-precision] 不再因为题面有「公平/核心价值观」就一律铺人民坐标。
    // 只有题面确实点名人民立场/人民坐标/六问九项，或评分第一就是九节，才整节给；
    // 问「自由平等公正法治」应命中核心价值观块，问「人民立场和核心价值观」
    // 则整节坐标 + 核心价值观的针对性补充块，两者都保留。
    : (coordIntent && focusLabels.includes('人民坐标')) ? sections.find((x) => STANCE_WHOLE_RE.test(x.heading)) || null : null;
  const classIntent = gate.classIntent;
  const skipBlocks = Boolean(level <= 0 || (data.question && !data.critical));
  let chunkList = [];
  const pool = Array.isArray(idx?.chunks) && idx.chunks.length ? idx.chunks : stanceChunks(full);
  // 只在复杂题给整节坐标补块：普通性别/阶级题原有整节行为不变，叠加题仍须拿到性别块与方法块。
  const needSupplement = Boolean(whole && !data.compact && !weaponDoor && (multi || axisDilemma || focusLabels.some((l) => l !== '人民坐标')));
  if ((!whole || needSupplement) && STANCE_CHUNK_MODE && !skipBlocks) {
    const secScore = new Map(scored.map((x) => [x.s.heading, x.score]));
    const atlasMatchedLabels = new Set();
    for (const route of STANCE_TOPIC_ROUTES) if (gate.atlas?.matched?.includes(route.id)) for (const label of route.labels) atlasMatchedLabels.add(label);
    const allowed = (label) => {
      // 扣帽子全节只走专用四态通道；不是普通「话题相关」可以捞出来的块。
      if (label === '扣帽子') return false;
      // [soft-scope-1.5.5] 旧版用性别/公共两张硬黑名单：男性劳动者被压到喘不过气
      // 拿不到温柔，公共历史/研究方法拿不到历史断言/研究校准，顺序总纲永远被清零。
      // 现在领域只决定默认范围，明确题材可跨域取用；专项核心仍由 axisGender 控制，
      // 不会因为取了温柔就给公共题灌整套性别附则。
      if (label === '核心原则') return atlasMatchedLabels.has('核心原则') || focusLabels.includes('核心原则');
      if (label === '顺序') return atlasMatchedLabels.has('顺序') || focusLabels.includes('顺序');
      if (label === '研究校准') return atlasMatchedLabels.has('研究校准') || focusLabels.includes('研究校准');
      if (label === '历史断言') return atlasMatchedLabels.has('历史断言') || gate.historyRewrite || focusLabels.includes('历史断言');
      if (STANCE_PEOPLE_ONLY_LABELS.has(label)) return axisPeople || atlasMatchedLabels.has(label) || focusLabels.includes(label);
      if (STANCE_GENDER_ONLY_LABELS.has(label)) return label === '温柔' || axisGender || atlasMatchedLabels.has(label) || focusLabels.includes(label);
      return true;
    };
    const queryBigrams = stanceQueryBigrams(q);
    const normalizedQuery = normalize(q);
    const ranked = pool.map((c) => {
      const cos = qv && c.vector ? stanceVec(qv, c.vector) : 0;
      const cue = stanceChunkCueBonus(c, q, normalizedQuery);
      let score = (secScore.get(c.heading) || 0) * 0.35 + cos * 12 + stanceChunkAffinity(c, queryBigrams) + cue;
      if (gate.historyRewrite && /岁月史书/.test(c.text)) score += 1000;
      return { c, score, cue };
    }).filter((x) => x.score > 0 && allowed(x.c.label) && !(whole && x.c.heading === whole.heading));
    ranked.sort((a, b) => b.score - a.score);
    if (String(process.env.ADL_STANCE_ROUTE_DEBUG || '').toLowerCase() === 'on') {
      const best = new Map();
      for (const x of ranked) if (!best.has(x.c.label)) best.set(x.c.label, x.score);
      console.log('[stance-rank]', JSON.stringify({ focus: focusLabels, allowed: [...best.keys()], top: [...best.entries()].slice(0, 14).map(([k, v]) => [k, Number(v.toFixed(1))]) }));
      console.log('[stance-chunks]', JSON.stringify(ranked.slice(0, 24).map((x) => [x.c.label, Number(x.score.toFixed(1)), x.c.text.slice(0, 18)])));
    }

    // [adaptive-1.5.5] 三层取块：① 点名焦点各取一块；② 已准入的领域各保一块，
    // 组内谁最相关谁上（男性压力不再被固定配「女性困境」）；③ 剩余按实得分补位。
    // 简单轮仍 1—2 块/340 字；只有叠加、真取舍、多焦点/明确求方法才扩容。
    const layered = !data.compact && !weaponDoor && (multi || (axisPeople && axisDilemma));
    // 有些自然问法没有报出方法名（「市场万能为什么是万能借口」「有哪些预设和偷换」），
    // 但块级索引已明确认出了子题。它只扩大「取哪几块」的调度范围，仍受 allowed()
    // 的领域白名单约束；不把词法命中反过来当整节主题或扣帽子武器。
    const cueLabels = weaponDoor ? [] : [...new Set(ranked.filter((x) => x.cue > 0).map((x) => x.c.label))].filter((l) => allowed(l));
    const selectionFocus = [...new Set([...focusLabels, ...cueLabels])];
    const adaptiveFocus = !data.compact && !weaponDoor && (gate.consult || selectionFocus.length > 0);
    let limit = (data.compact || weaponDoor) ? 1 : (level >= 2 ? 2 : 1);
    let cap = level >= 3 ? 3 : 2;
    let maxChars = STANCE_INJECT_MAX;
    if (layered) {
      limit = Math.max(limit, multi ? 4 : 3, Math.min(4, selectionFocus.length + 2));
      maxChars = STANCE_INJECT_MAX_MULTI;
      cap = multi ? 4 : Math.max(cap, 3);
    } else if (adaptiveFocus) {
      maxChars = selectionFocus.length > 1 || gate.consult || cueLabels.length > 0 ? STANCE_INJECT_MAX_FLEX : STANCE_INJECT_MAX;
      limit = Math.max(limit, Math.min(4, selectionFocus.length + 1));
      cap = Math.max(cap, limit);
    }
    // [overview-1.5.5] 用户明确问「四问是什么/二选一有哪三类/共同问题包括哪些/
    // 这套方法的顺序是什么」时，只掏第一块会答不全。对明确求整套方法或总览的
    // 焦点节，给该节全部语义块（仍逐块，不把其他节倒进来），深度预算上限1100字；
    // 子问题如「怎么抓主要矛盾」「怎么换结论」不含总览词，只由块级索引取那一块。
    const overviewRe = /(是什么|(?<!为)什么是|啥是|什么意思|怎么用|如何用|如何使用|用法|包括什么|包括哪些|有哪些|有哪几|哪[一二三四五六七八九十0-9]+(?:个|类|种|条|步|点|层|方面)|完整|全部|逐条|逐项|分别是什么|分别讲|怎么分类|分为哪|内容)/;
    const subaspectRe = /具体问题具体分析|抓主要矛盾|矛盾的主要方面|换主语|换位置|换结论|换层次|换边界|客观硬约束|人为稀缺|假二选一|虐待|关键词|预设|偷换|试点评估|从群众中来|到群众中去|人工智能|(?:^|[^a-z])ai(?:[^a-z]|$)|自由平等|诚实友善|爱国敬业|价值冲突|治标|治本|交叉.{0,4}困境|先列.{0,4}轴|不抢题|分主次/i;
    let deepLabels = [], deepCount = 0, deepLen = 0;
    if (!data.compact && !weaponDoor && gate.consult && focusLabels.length && overviewRe.test(q) && !subaspectRe.test(q)) {
      for (const label of focusLabels) {
        if (label === '人民坐标' || label === '扣帽子') continue;
        const pieces = pool.filter((c) => c.label === label);
        if (pieces.length <= 1) continue;
        const len = pieces.reduce((n, c) => n + c.text.length, 0);
        // 多焦点总览也先装得下才装；单节最长1062（举一反三），上限1100。
        if (deepLen + len > 1100) continue;
        deepLabels.push(label); deepLen += len; deepCount += pieces.length;
      }
    }
    if (deepCount) {
      limit = Math.max(limit, deepCount + 1);
      cap = Math.max(cap, deepCount + 1);
      maxChars = Math.max(maxChars, deepLen + 170);
    }
    let total = 0;
    const seenHeading = new Set();
    const headingCounts = new Map();
    const pickedChunks = new Set();
    const take = (x, allowSame = false) => {
      if (!x) return false;
      if (pickedChunks.has(x.c)) return false;
      const already = headingCounts.get(x.c.heading) || 0;
      if (already && !allowSame) return false;
      if (chunkList.length >= limit) return false;
      if (chunkList.length && total + x.c.text.length > maxChars) return false;
      seenHeading.add(x.c.heading);
      headingCounts.set(x.c.heading, already + 1);
      pickedChunks.add(x.c);
      chunkList.push(x.c);
      total += x.c.text.length;
      return true;
    };
    // ① 焦点：每一节都取自己得分最高的块，不按节号或原句顺序抢。
    for (const label of selectionFocus) {
      const got = ranked.find((x) => x.c.label === label && !seenHeading.has(x.c.heading));
      if (got) take(got);
    }
    // 总览：主节全部块按原文顺序补齐；或同节多个子题都有明确词法锚点时，
    // 把命中的其他块也带上（如「硬约束/人为稀缺/假二选一」跨前两块）。
    if (deepLabels.length) {
      for (const label of deepLabels) for (const c of pool) if (c.label === label) take({ c }, true);
      const documentOrder = new Map(pool.map((c, i) => [c, i]));
      chunkList.sort((a, b) => (documentOrder.get(a) ?? 0) - (documentOrder.get(b) ?? 0));
    } else {
      for (const label of selectionFocus) for (const x of ranked) {
        if (x.c.label === label && x.cue > 0 && !chunkList.some((c) => c.heading === x.c.heading && c.text === x.c.text)) take(x, true);
      }
    }
    // ② 领域保底：只在已启用的轴内选，候选按实得分排；谁更贴题谁拿名额。
    if (layered) {
      const groups = [];
      const matches = (c, kind) => kind === '方法' ? STANCE_METHOD_LABELS.has(c.label)
        : kind === '性别' ? STANCE_GENDER_ONLY_LABELS.has(c.label) || c.label === '底线'
          : kind === '公共' ? STANCE_PEOPLE_ONLY_LABELS.has(c.label) : false;
      const hasKind = (kind) => chunkList.some((c) => matches(c, kind));
      // 严重题先由下方底线 floor 保证底线条，不在这里硬拿底线顶掉更具体的关怀块。
      if ((multi || axisDilemma) && !hasKind('方法')) groups.push('方法');
      if (axisGender && !hasKind('性别')) groups.push('性别');
      if (axisPeople && !whole && !hasKind('公共')) groups.push('公共');
      // 让最高相关的缺口先补，但仍保证不同组各有一个候选。
      const picks = groups.map((kind) => {
        let candidates = ranked.filter((x) => matches(x.c, kind) && !seenHeading.has(x.c.heading) && x.c.label !== '扣帽子');
        // 真取舍的方法配额不能只拿泛方法论：优先审题/破二选一。
        if (kind === '方法' && axisDilemma && !multi && !focusLabels.includes('一题多轴')) {
          const core = candidates.filter((x) => x.c.label === '审题' || x.c.label === '破二选一');
          if (core.length) candidates = core;
        }
        return { kind, got: candidates[0] || null };
      }).filter((x) => x.got).sort((a, b) => b.got.score - a.got.score);
      for (const { got } of picks) take(got);
      // [dual-care] 女性劳动者同时明确提到被压榨、撑不住时，温柔与女性困境都在
      // 高分（不是固定让某一性别优先）。若两者相对得分都高，两个都给；只有
      // 男性压力信号时女性困境分数低，不会因「这是性别题」被硬配进来。
      if (axisGender) {
        const care = ranked.filter((x) => x.c.label === '温柔' || x.c.label === '女性困境');
        const topCare = care[0];
        if (topCare && topCare.score >= 18) {
          const otherLabel = topCare.c.label === '温柔' ? '女性困境' : '温柔';
          const other = care.find((x) => x.c.label === otherLabel);
          if (other && other.score >= 18 && other.score >= topCare.score * 0.6) take(other);
        }
      }
      // 公共取舍若只给到破题一块，再补另一块方法判据；仍受同一上限与字数约束。
      if (!multi && axisDilemma && chunkList.length < limit && !chunkList.some((c) => c.label === '审题' || c.label === '破二选一' || STANCE_METHOD_LABELS.has(c.label))) {
        for (const x of ranked) if ((x.c.label === '审题' || x.c.label === '破二选一') && take(x)) break;
      }
    }
    // 整节坐标已经把六问九项完整给出，只补题面另行点名的焦点（如核心价值观），
    // 不再让向量顺手塞进几个「沾边但没点名」的块；没有整节时再按得分补位。
    if (!whole && !layered) for (const x of ranked) {
      if (chunkList.length >= limit) break;
      take(x);
    }
    // 严重侵害/煽动暴力必须带底线。先腾出预算再放到最前，不能因叠加配额把底线挤没。
    if (severe && !chunkList.some((c) => c.label === '底线')) {
      const base = pool.find((c) => c.label === '底线');
      if (base) {
        const piece = { ...base, text: base.text.slice(0, STANCE_CHUNK_MAX) };
        while (chunkList.length && (chunkList.length >= cap || (chunkList.length && total + piece.text.length > maxChars))) {
          const dropped = chunkList.pop();
          total -= dropped.text.length;
          pickedChunks.delete(dropped);
          const left = (headingCounts.get(dropped.heading) || 1) - 1;
          if (left > 0) headingCounts.set(dropped.heading, left); else { headingCounts.delete(dropped.heading); seenHeading.delete(dropped.heading); }
        }
        chunkList.unshift(piece);
        total += piece.text.length;
      }
    }
    // 单域保留原来的配对连锁；多域已按专项配额组合，不再额外堆同质补充块。
    if (!layered && !adaptiveFocus && level >= 2 && chunkList.length && !weaponDoor && !data.compact) {
      const wantLabel = STANCE_LINK[chunkList[0].label];
      if (wantLabel) {
        const extra = pool.find((c) => c.label === wantLabel && !chunkList.some((x) => x.heading === c.heading));
        if (extra && extra.text.trim()) {
          const piece = extra.text.slice(0, STANCE_LINK_MAX);
          if (chunkList.length < cap && total + piece.length <= maxChars) chunkList.push({ ...extra, text: piece });
        }
      }
    }
    if (chunkList.length > cap) chunkList.length = cap;
  }
  let wholeSections = [];
  if (!chunkList.length && !whole && !skipBlocks) {
    let picked = scored.slice(0, (data.compact || !gate.strong || classIntent) ? 1 : 2).map((x) => x.s);
    wholeSections = picked;
  }
  // [core-tier] 通用核心每轮都有实事求是与毛式方法；公共题给 full 社会主义坐标，
  // 性别专项只在 gender 轴启用：性别题拿平权附则，公共题完全拿掉性别开头，叠加题两套都拿。
  const leanCore = gate.playbook && !severe && STANCE_CORE_MODE !== 'full';
  const wantFull = data.compact ? false : (STANCE_CORE_MODE === 'lite' ? false : (STANCE_CORE_MODE === 'full' || (((level >= 3 || axisPeople || axisDilemma) && !leanCore))));
  const core = isDefault ? (wantFull ? STANCE_CORE : STANCE_CORE_LITE) : '';
  // [compact-budget] 精简档只在超长输入启用，明确买的是字数：仍保通用方法与命中的专项块（严重题保底线），
  // 不再另铺一整段性别附则。上一版附则加入后精简样例从 ~800 涨到 947/850，违背该档位承诺。
  const genderCore = isDefault && axisGender && !data.compact ? (wantFull ? STANCE_GENDER_CORE : STANCE_GENDER_CORE_LITE) : '';
  const blocks = [];
  if (whole) blocks.push('\n【人民坐标】' + whole.text);
  if (chunkList.length) for (const c of chunkList) blocks.push('\n【' + c.label + '】' + c.text);
  if (!whole && !chunkList.length) {
    for (const x of wholeSections) blocks.push('\n【' + stanceLabel(x.heading) + '】' + x.text.slice(0, (gate.historyRewrite && /历史/.test(x.heading)) ? 9999 : STANCE_CHUNK_MAX));
  }
  const parts = [];
  if (core) parts.push(core);
  if (genderCore) parts.push(genderCore);
  if (blocks.length) parts.push('【相关立场】' + blocks.join(''));
  const text = parts.join('\n');
  const chunkLabels = chunkList.map((c) => c.label);
  const coverage = {
    method: Boolean(core),
    gender: Boolean(genderCore) || chunkList.some((c) => STANCE_GENDER_ONLY_LABELS.has(c.label)),
    people: Boolean(whole) || chunkList.some((c) => STANCE_PEOPLE_ONLY_LABELS.has(c.label)),
    dilemma: axisDilemma ? Boolean(core) : false,
  };
  if (STANCE_DEBUG) console.log('[stance] inject', text.length, 'level=' + level, 'core=' + (core === STANCE_CORE ? 'full' : core ? 'lite' : '-'), 'genderCore=' + (genderCore ? (genderCore === STANCE_GENDER_CORE ? 'full' : 'lite') : '-'), 'domains=' + domains.join(','), 'blocks=' + blocks.length);
  return {
    text,
    plan: {
      gate: true,
      level,
      label: _labelMode || '',
      reason: gate.reason,
      core: core === STANCE_CORE ? 'full' : core ? 'lite' : '',
      genderCore: genderCore ? (genderCore === STANCE_GENDER_CORE ? 'full' : 'lite') : '',
      domains,
      coverage,
      focus: focusLabels.slice(),
      routes: (gate.atlas?.matched || []).slice(),
      consult: Boolean(gate.consult),
      sections: [...new Set([...(whole ? [whole.heading] : []), ...chunkList.map((c) => c.heading), ...(!whole && !chunkList.length ? wholeSections.map((s) => s.heading) : [])])],
      chunks: chunkLabels,
      evidence: chunkList.map((c) => ({ label: c.label, preview: c.text.slice(0, 36) })),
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
  // [stance-v2] 四态/短头/打法已经并入 stancePromptText 的同一次规划，不能在这里再发第二遍。
  if (STANCE_V2_ACTIVE && readStance().id === DEFAULT_STANCE_ID) return '';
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
const RESERVED_SESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function switchSessionId(value, label = '会话标识') {
  const okType = typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
  const id = okType ? String(value).trim() : '';
  if (!id || RESERVED_SESSION_KEYS.has(id)) throw httpError(label + '无效', 400);
  return id;
}
function validateSwitchFlags(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError('switches 必须是对象', 400);
  for (const k of SWITCH_KEYS) {
    if (value[k] !== undefined && typeof value[k] !== 'boolean') throw httpError('开关值必须是布尔', 400);
  }
  return value;
}
function validateSwitchInputIds(value) {
  if (!Array.isArray(value)) throw httpError('缺会话列表', 400);
  return value.map((raw) => switchSessionId(raw, '会话列表中的标识'));
}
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
  const missing = read.missing || read.code === 'ENOENT';
  if (!read.ok && !missing) {
    // [switch-guard] 读失败退化成「全关」并不可怕，可怕的是下一次写盘拿它当基线：
    // 57 条会话开关 + 6 个锁会一次性消失，用户只会看到「插件自己全关了」。
    setStoreState('switch', false, read.error);
    warnOnce('switch-read', '开关文件读取失败，本次按全关处理（不允许写）', new Error(read.error));
    return { global: { ...DEFAULT_SWITCHES }, sessions: {}, locks: {}, degraded: true };
  }
  // [switch-shape] 文件能 JSON.parse 不代表它属于本插件可写的格式。旧版是扁平的
  // {stance,library,praise}，当前是 {version,global,sessions,locks}；null/数组/
  // 损坏的局部字段或把 "false" 写成字符串都不是任一已知格式。以前会把它们
  // 静默当全关，下一次点面板再把未知内容覆写成 v2，原文件就永久丢了。与语法损坏
  // 同样处理：本次只读全关，不写回、不误把字符串 "false" 当开启。
  const plainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const validFlags = (v) => SWITCH_KEYS.every((k) => v[k] === undefined || typeof v[k] === 'boolean');
  let source;
  let shapeError = '';
  if (missing) {
    source = { global: {}, sessions: {} };
  } else if (!plainObject(read.data)) {
    shapeError = '开关文件格式异常：顶层不是对象';
  } else {
    const j = read.data;
    if (Object.prototype.hasOwnProperty.call(j, 'global')) {
      if (!plainObject(j.global) || !validFlags(j.global)) shapeError = '开关文件格式异常：global 含非布尔开关';
      else if (j.sessions !== undefined && !plainObject(j.sessions)) shapeError = '开关文件格式异常：sessions 不是对象';
      else if (j.locks !== undefined && !plainObject(j.locks)) shapeError = '开关文件格式异常：locks 不是对象';
      else {
        for (const value of Object.values(j.sessions || {})) {
          if (!plainObject(value) || !validFlags(value)) { shapeError = '开关文件格式异常：会话开关不是布尔对象'; break; }
        }
        if (!shapeError) for (const value of Object.values(j.locks || {})) {
          if (typeof value !== 'boolean') { shapeError = '开关文件格式异常：锁定值不是布尔'; break; }
        }
        if (!shapeError && (Object.keys(j.sessions || {}).some((id) => RESERVED_SESSION_KEYS.has(id))
          || Object.keys(j.locks || {}).some((id) => RESERVED_SESSION_KEYS.has(id)))) shapeError = '开关文件格式异常：非法会话标识';
      }
      source = j;
    } else {
      // 旧扁平格式只可能有三个开关键（以及纯记录用的 version/updatedAt）。
      const keys = Object.keys(j);
      const switchKeys = keys.filter((k) => SWITCH_KEYS.includes(k));
      const metadata = new Set(['version', 'updatedAt', 'updated_at']);
      if ((!switchKeys.length && keys.some((k) => !metadata.has(k))) || !validFlags(j)
        || switchKeys.some((k) => typeof j[k] !== 'boolean')) shapeError = '开关文件格式异常：未知的旧格式';
      source = { global: j, sessions: {} };
    }
  }
  if (shapeError) {
    setStoreState('switch', false, shapeError);
    if (ADL_STRICT) throw new Error(shapeError);
    warnOnce('switch-shape', shapeError + '，本次按全关处理（不覆盖原文件）', new Error(shapeError));
    return { global: { ...DEFAULT_SWITCHES }, sessions: {}, locks: {}, degraded: true };
  }
  setStoreState('switch', true);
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
  const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId);
  const override = sid && hasOwn(base.sessions, sid) ? base.sessions[sid] : null;
  return { ...base.global, ...(override || {}) };
}

function writeSwitchDoc(doc) {
  refuseWriteOnDegraded('switch', '开关文件');
  for (const id of [...Object.keys(doc.sessions || {}), ...Object.keys(doc.locks || {})]) {
    if (RESERVED_SESSION_KEYS.has(id)) throw httpError('非法会话标识', 400);
  }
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
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpError('请求体必须是对象', 400);
  const doc = readSwitchDoc();
  if (doc.degraded) refuseWriteOnDegraded('switch', '开关文件');
  // [switch-audit] 开关一次 workspace 级批量写就能把几十个会话翻掉，出过「改了又被改回去」查不清来源的情况。
  // 这里留一份改前快照，落盘前把差异打出来。
  const before = { global: { ...doc.global }, sessions: JSON.parse(JSON.stringify(doc.sessions)), locks: { ...doc.locks } };
  const rawScope = input.scope;
  if (rawScope !== undefined && rawScope !== null && rawScope !== '' && typeof rawScope !== 'string' && typeof rawScope !== 'number') {
    throw httpError('scope 无效', 400);
  }
  const scope = rawScope === undefined || rawScope === null || rawScope === '' ? 'global' : String(rawScope).trim();
  // [strict-input] null/"false" 曾被宽松真值判断当成开启；坏结构也可能静默成功并落盘空改动。
  // 合法 UI 只发送布尔开关、字符串选项与宿主会话 ID；其余一律 400，不触碰原文件。
  let switches = {};
  if (hasOwn(input, 'switches')) switches = validateSwitchFlags(input.switches);
  else {
    for (const k of SWITCH_KEYS) {
      if (input[k] !== undefined && typeof input[k] !== 'boolean') throw httpError('开关值必须是布尔', 400);
    }
    switches = input;
  }
  const locked = (id) => hasOwn(doc.locks, String(id)) && doc.locks[String(id)] === true;
  if (scope === 'all') {
    doc.global = normalizeSwitchObject(switches, doc.global);
    for (const id of Object.keys(doc.sessions)) if (!locked(id)) delete doc.sessions[id];
  } else if (scope === 'lock') {
    const id = switchSessionId(input.sessionId);
    if (typeof input.value !== 'boolean') throw httpError('锁定值必须是布尔', 400);
    if (input.value === false) delete doc.locks[id];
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
    const ids = validateSwitchInputIds(input.sessionIds);
    if (!ids.length) throw new Error('缺会话列表');
    for (const id of ids) {
      if (locked(id)) continue;
      doc.sessions[id] = normalizeSwitchObject(switches, effectiveSwitches(id, doc));
    }
  } else if (scope === 'option') {
    const option = typeof input.option === 'string' ? input.option : '';
    if (!SWITCH_KEYS.includes(option)) throw httpError('未知开关项', 400);
    if (typeof input.value !== 'boolean') throw httpError('开关值必须是布尔', 400);
    doc.global[option] = input.value;
    for (const [id, value] of Object.entries(doc.sessions)) {
      if (locked(id)) continue;
      delete value[option];
      if (Object.keys(value).length === 0) delete doc.sessions[id];
    }
  } else if (scope === 'workspaceOption') {
    const option = typeof input.option === 'string' ? input.option : '';
    if (!SWITCH_KEYS.includes(option) || !Array.isArray(input.sessionIds)) throw httpError('参数不完整', 400);
    if (typeof input.value !== 'boolean') throw httpError('开关值必须是布尔', 400);
    const value = input.value;
    for (const id of validateSwitchInputIds(input.sessionIds)) {
      if (locked(id)) continue;
      // [perf] 原来这里每个 id 调一次 effectiveSwitches → 重读一遍 JSON。
      // 50 个会话点一次批量开关 = 50 次同步读盘 + 50 次全量规范化，全部阻塞事件循环。
      doc.sessions[id] = { ...effectiveSwitches(id, doc), [option]: value };
    }
  } else if (scope === 'workspace') {
    const ids = validateSwitchInputIds(input.sessionIds);
    for (const id of ids) { if (!locked(id)) doc.sessions[id] = normalizeSwitchObject(switches, effectiveSwitches(id, doc)); }
  } else if (scope && scope !== 'global') {
    // [proto] '__proto__' 作为 scope 会改原型而不是写条目（落盘时还会丢），直接拒绝。
    const id = switchSessionId(scope);
    doc.sessions[id] = normalizeSwitchObject(switches, effectiveSwitches(id, doc));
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
  const controller = new AbortController();
  let timer = null;
  try {
    const results = await Promise.race([
      querySvc.readTitleSnapshots(wanted, controller.signal),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { controller.abort(); } catch {}
          reject(new Error('title timeout'));
        }, 6000);
      }),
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
  finally { if (timer) clearTimeout(timer); }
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
function activePraiseCount() {
  return loadPraise().entries.filter((e) => !e.deleted).length;
}
function scheduleVectorSync(kind, run) {
  let task;
  try { task = run(); }
  catch (e) {
    warnOnce('vector-bg-' + kind, kind + ' 向量后台回填失败（主数据已保存）', e);
    return { pending: true, failed: true };
  }
  Promise.resolve(task).then(
    (result) => {
      if (result?.failed) console.warn(`[anti-distortion] ${kind} 向量暂未补齐，主数据已保存；下次保存或重试时会继续回填`);
    },
    (e) => warnOnce('vector-bg-' + kind, kind + ' 向量后台回填失败（主数据已保存）', e),
  );
  return { pending: true };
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
  customSyncRevision++;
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
  customSyncRevision++;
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
  librarySyncRevision++;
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
  librarySyncRevision++;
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
let customSyncRevision = 0;
let librarySyncRevision = 0;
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
  if (customVectorCache) {
    const stamp = fileStamp(CUSTOM_VECTOR_FILE);
    if (customVectorCache.meta?.stamp && customVectorCache.meta.stamp === stamp) return customVectorCache;
    customVectorCache = null;
  }
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(CUSTOM_VECTOR_FILE, 'utf8')));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) throw new Error('自定义词向量格式异常：entries 不是数组');
    const declaredDim = Number(parsed.dim) || 0;
    const raw = parsed.entries;
    let entries = raw
      .map((e) => {
        // [v2] 新格式用 int8 + base64（和总库向量一致），v1 的裸浮点数组继续读。
        const vector = Array.isArray(e?.vector) ? normalizeVec(e.vector) : (e?.v ? decodeQuantVec(e.v) : []);
        return { term: String(e?.term || ''), sig: String(e?.sig || ''), vector };
      })
      .filter((e) => e.term && validEmbedding(e.vector));
    const dim = declaredDim || entries[0]?.vector.length || 0;
    entries = entries.filter((e) => !dim || e.vector.length === dim);
    if (raw.length && !entries.length) throw new Error('自定义词向量没有可用的有限非零向量');
    customVectorCache = {
      entries, map: new Map(entries.map((e) => [e.term, e])), version: Number(parsed.version) || 1,
      meta: { stamp: fileStamp(CUSTOM_VECTOR_FILE) },
    };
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
    if (e?.code === 'ENOENT') {
      customVectorCache = { entries: [], map: new Map(), version: 2, meta: { stamp: fileStamp(CUSTOM_VECTOR_FILE) } };
      return customVectorCache;
    }
    // [vec-recover] 半秒的占用/修复后的文件都不能被一次失败钉死到进程退出。
    // 失败结果只供本次调用临时降级；不赋给 cache，下一次调用会重新读盘。
    warnOnce('custom-vec', '自定义词向量读取失败，本次跳过（文件修复后会自动重试）', e);
    return { entries: [], map: new Map(), version: 2, error: String(e?.message ?? e), degraded: true };
  }
  return customVectorCache;
}

function writeCustomVectors(map, opts = {}) {
  const entries = [...map.values()].sort((a, b) => a.term.localeCompare(b.term));
  const dim = entries[0]?.vector?.length || 0;
  if (entries.some((e) => !validEmbedding(e.vector) || e.vector.length !== dim)) throw new Error('自定义词向量维度或数值无效，已保留原文件');
  // [v2] 存 int8 base64：395 条从 5.84MB 降到 ~0.35MB，且不再每次编辑全量重写大文件。
  const packed = entries.map((e) => ({
    term: e.term,
    sig: e.sig,
    v: Array.isArray(e.vector) && e.vector.length ? encodeQuantVec(e.vector) : '',
  }));
  const body = JSON.stringify({ version: 2, dim, updatedAt: Date.now(), entries: packed });
  if (!opts.migrated) backupStore(CUSTOM_VECTOR_FILE);
  atomicWrite(CUSTOM_VECTOR_FILE, body, { seal: true });
  customVectorCache = {
    entries, map: new Map(entries.map((e) => [e.term, e])), version: 2,
    meta: { stamp: fileStamp(CUSTOM_VECTOR_FILE) },
  };
  queryGeneration++;
  semanticCache.clear();
  return customVectorCache;
}

async function embedCustomBatch(texts, expectedDim = 0) {
  // [abort] Promise.race 只让调用方先失败，底层 fetch 和连接仍挂着。与 stanceEmbed
  // 一样让超时真正取消请求，避免本地向量服务异常时积累未关闭连接。
  let response;
  try {
    response = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texts }),
      signal: AbortSignal.timeout(6000),
    });
  } catch (e) { throw new Error('embed timeout: ' + (e?.message || e)); }
  if (!response.ok) throw new Error('embed HTTP ' + response.status);
  const body = await response.json();
  if (!body?.ok || !Array.isArray(body.vectors) || body.vectors.length !== texts.length) throw new Error('embed 无向量');
  const dim = expectedDim || body.vectors[0]?.length || 0;
  if (!dim || body.vectors.some((v) => !validEmbedding(v, dim))) throw new Error('embed 向量维度或数值无效');
  return body.vectors.map(normalizeVec);
}

function syncCustomVectors() {
  if (customSyncPromise) return customSyncPromise;
  customSyncPromise = (async () => {
    let persistedEmbedded = 0;
    const waitForRepair = () => ({
      count: loadCustomVectors().entries.length, embedded: persistedEmbedded, failed: false, deferred: true, pending: true,
    });
    // [sync-drain] 一次回填可能跨多个网络 await。期间的新保存/删除必须使旧快照作废并再排空；
    // 不能把后到调用直接挂到旧 promise 上，否则保存返回成功却永久缺那条向量。
    for (let round = 0; round < 6; round++) {
      if (storeFailure('praise') || storeFailure('base')) return waitForRepair();
      const sourceStamp = fileStamp(PRAISE_FILE);
      const sourceRevision = customSyncRevision;
      const praiseLoad = loadPraise();
      if (praiseLoad.degraded) return waitForRepair();
      const entries = praiseLoad.entries.filter((e) => !e.deleted);
      const current = loadCustomVectors();
      const vectorsStamp = current.meta?.stamp || fileStamp(CUSTOM_VECTOR_FILE);
      const map = new Map(current.map);
      const desired = new Set(entries.map((e) => e.term));
      const missing = [];
      let changed = false;
      let expectedDim = current.entries[0]?.vector?.length || loadVectors().dim || 0;
      for (const entry of entries) {
        const sig = praiseVectorSig(entry);
        const old = map.get(entry.term);
        if (!old || old.sig !== sig || !validEmbedding(old.vector)) {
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
          const vectors = await embedCustomBatch(chunk.map(({ entry }) => entry.term + '：' + entry.pre2012 + ' ' + entry.distorted), expectedDim);
          if (!expectedDim) expectedDim = vectors[0].length;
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
      const sourceMoved = customSyncRevision !== sourceRevision || fileStamp(PRAISE_FILE) !== sourceStamp;
      const vectorsMoved = fileStamp(CUSTOM_VECTOR_FILE) !== vectorsStamp;
      if (sourceMoved || vectorsMoved) {
        // 旧向量映射属于旧快照，写了会把并发结果盖回去。失败时也丢弃这份部分结果；
        // 成功则立刻按最新主库与最新向量文件重新算，所有等待者一起等到最新一轮做完。
        if (!failed) continue;
        return { count: loadCustomVectors().entries.length, embedded: persistedEmbedded, failed: true, staleDiscarded: true, pending: true };
      }
      if (changed) writeCustomVectors(map);
      persistedEmbedded += embedded;
      return { count: map.size, embedded: persistedEmbedded, failed, ...(failed ? { pending: true } : {}) };
    }
    return { count: loadCustomVectors().entries.length, embedded: persistedEmbedded, failed: false, pending: true };
  })().finally(() => { customSyncPromise = null; });
  return customSyncPromise;
}

let librarySyncPromise = null;

function loadLibraryVectors() {
  if (libraryVectorCache) {
    const stamp = fileStamp(LIBRARY_VECTOR_FILE);
    if (libraryVectorCache.meta?.stamp && libraryVectorCache.meta.stamp === stamp) return libraryVectorCache;
    libraryVectorCache = null;
  }
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(LIBRARY_VECTOR_FILE, 'utf8')));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) throw new Error('词库向量格式异常：entries 不是数组');
    let entries = parsed.entries
      .filter((e) => e && e.term && validEmbedding(e.vector))
      .map((e) => ({ term: String(e.term), sig: String(e.sig || ''), vector: normalizeVec(e.vector) }));
    const dim = entries[0]?.vector.length || 0;
    entries = entries.filter((e) => e.vector.length === dim);
    if (parsed.entries.length && !entries.length) throw new Error('词库向量没有可用的有限非零向量');
    libraryVectorCache = { entries, map: new Map(entries.map((e) => [e.term, e])), meta: { stamp: fileStamp(LIBRARY_VECTOR_FILE) } };
  } catch (e) {
    if (e?.code === 'ENOENT') {
      libraryVectorCache = { entries: [], map: new Map(), meta: { stamp: fileStamp(LIBRARY_VECTOR_FILE) } };
      return libraryVectorCache;
    }
    warnOnce('library-vec', '词库向量读取失败，本次跳过（文件修复后会自动重试）', e);
    return { entries: [], map: new Map(), error: String(e?.message ?? e), degraded: true };
  }
  return libraryVectorCache;
}

function writeLibraryVectors(map) {
  const entries = [...map.values()].sort((a, b) => a.term.localeCompare(b.term));
  const dim = entries[0]?.vector?.length || 0;
  if (entries.some((e) => !validEmbedding(e.vector) || e.vector.length !== dim)) throw new Error('词库向量维度或数值无效，已保留原文件');
  const body = JSON.stringify({ version: 1, updatedAt: Date.now(), entries }, null, 2);
  atomicWrite(LIBRARY_VECTOR_FILE, body, { seal: true });
  libraryVectorCache = { entries, map: new Map(entries.map((e) => [e.term, e])), meta: { stamp: fileStamp(LIBRARY_VECTOR_FILE) } };
  queryGeneration++;
  semanticCache.clear();
  return libraryVectorCache;
}

function syncLibraryVectors() {
  if (librarySyncPromise) return librarySyncPromise;
  librarySyncPromise = (async () => {
    let persistedEmbedded = 0;
    const waitForRepair = () => ({
      count: loadLibraryVectors().entries.length, embedded: persistedEmbedded, failed: false, deferred: true, pending: true,
    });
    for (let round = 0; round < 6; round++) {
      if (storeFailure('library') || storeFailure('base')) return waitForRepair();
      const sourceStamp = fileStamp(LIBRARY_STORE_FILE);
      const sourceRevision = librarySyncRevision;
      const libraryLoad = loadLibraryStore();
      if (libraryLoad.degraded) return waitForRepair();
      const entries = libraryLoad.entries.filter((e) => !e.deleted && e.pre2012);
      const current = loadLibraryVectors();
      const vectorsStamp = current.meta?.stamp || fileStamp(LIBRARY_VECTOR_FILE);
      const map = new Map(current.map);
      const desired = new Set(entries.map((e) => e.term));
      const missing = [];
      let changed = false;
      let expectedDim = current.entries[0]?.vector?.length || loadVectors().dim || 0;
      for (const entry of entries) {
        const sig = praiseVectorSig(entry);
        const old = map.get(entry.term);
        if (!old || old.sig !== sig || !validEmbedding(old.vector)) {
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
          const vectors = await embedCustomBatch(chunk.map(({ entry }) => entry.term + '：' + entry.pre2012 + ' ' + entry.distorted), expectedDim);
          if (!expectedDim) expectedDim = vectors[0].length;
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
      const sourceMoved = librarySyncRevision !== sourceRevision || fileStamp(LIBRARY_STORE_FILE) !== sourceStamp;
      const vectorsMoved = fileStamp(LIBRARY_VECTOR_FILE) !== vectorsStamp;
      if (sourceMoved || vectorsMoved) {
        if (!failed) continue;
        return { count: loadLibraryVectors().entries.length, embedded: persistedEmbedded, failed: true, staleDiscarded: true, pending: true };
      }
      if (changed) writeLibraryVectors(map);
      persistedEmbedded += embedded;
      return { count: map.size, embedded: persistedEmbedded, failed, ...(failed ? { pending: true } : {}) };
    }
    return { count: loadLibraryVectors().entries.length, embedded: persistedEmbedded, failed: false, pending: true };
  })().finally(() => { librarySyncPromise = null; });
  return librarySyncPromise;
}

function validEmbedding(v, expectedDim = 0) {
  if (!Array.isArray(v) || !v.length || (expectedDim && v.length !== expectedDim)) return false;
  let norm2 = 0;
  for (const x of v) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return false;
    norm2 += x * x;
  }
  return Number.isFinite(norm2) && norm2 > 0;
}

function normalizeVec(v) {
  if (!validEmbedding(v)) return [];
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  return v.map((x) => x / n);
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
  const current = loadVectors();
  return {
    count: current.total || 0,
    loaded: current.error ? 0 : (current.total || current.entries.length || 0),
    error: current.error || '',
  };
}

function loadVectors() {
  if (vectorCache) {
    const stamp = fileStamp(VECTOR_FILE);
    if (vectorCache.meta?.stamp && vectorCache.meta.stamp === stamp) return vectorCache;
    vectorCache = null;
  }
  try {
    const data = load();
    const parsed = JSON.parse(stripBom(fs.readFileSync(VECTOR_FILE, 'utf8')));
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
      vectorCache = {
        entries, aliases, total: entries.length + aliases.length, dim: dim || (entries[0]?.vector.length ?? 0),
        skipped: dropped, error: '', meta: { stamp: fileStamp(VECTOR_FILE) },
      };
      if (dropped) warnOnce('vec-dim', `向量库有 ${dropped} 条维度不符/已失效，已跳过`);
      return vectorCache;
    }
    const entries = data.entries.filter((e) => e.vector !== false);
    if (!Array.isArray(parsed?.vectors) || parsed.vectors.length !== entries.length || !entries.length) {
      return { entries: [], aliases: [], total: 0, error: '向量数量与核心词条不一致', degraded: true };
    }
    const vectors = parsed.vectors.map((v) => normalizeVec(v));
    const badDim = dim ? vectors.filter((v) => v.length !== dim).length : 0;
    const validRows = entries.map((entry, i) => ({ entry, vector: vectors[i] })).filter((x) => validEmbedding(x.vector) && (!dim || x.vector.length === dim));
    if (entries.length && !validRows.length) return { entries: [], aliases: [], total: 0, error: '向量数值无效或维度不符', degraded: true };
    vectorCache = {
      entries: validRows, aliases: [], total: entries.length, dim: dim || vectors[0]?.length || 0,
      skipped: badDim, error: '', meta: { stamp: fileStamp(VECTOR_FILE) },
    };
  } catch (e) {
    // [vec-recover] 错误只是本次降级，不缓存；文件/权限恢复后同进程下一次调用自动重读。
    return { entries: [], aliases: [], total: 0, error: String(e?.message ?? e), degraded: true };
  }
  return vectorCache;
}

function dotVec(a, b) {
  let dot = 0;
  const n = Math.min(a?.length || 0, b?.length || 0);
  for (let i = 0; i < n; i += 1) dot += (Number(a[i]) || 0) * (Number(b[i]) || 0);
  return dot;
}

const queryEmbedInflight = new Map();
function embedQuery(text) {
  const existing = queryEmbedInflight.get(text);
  if (existing) return existing;
  const task = embedQueryOnce(text);
  queryEmbedInflight.set(text, task);
  return task.finally(() => {
    if (queryEmbedInflight.get(text) === task) queryEmbedInflight.delete(text);
  });
}

async function embedQueryOnce(text) {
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
    const raw = body?.vectors?.[0];
    if (!body?.ok || !validEmbedding(raw)) throw new Error('没有返回有限非零向量');
    const dim = loadVectors().dim || loadCustomVectors().entries[0]?.vector?.length || loadLibraryVectors().entries[0]?.vector?.length || 0;
    if (dim && raw.length !== dim) throw new Error(`维度不符（${raw.length}≠${dim}）`);
    return normalizeVec(raw);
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

async function semanticSearch(q, retriesLeft = 2) {
  const key = String(q || '').trim();
  if (key.length < 2 || key.length > 80) throw new Error('查询词长度需为 2–80 字');
  // 先让合并缓存校验磁盘指纹；另一实例的保存会在这里使旧查询缓存和旧向量失效。
  const snapshot = load();
  const generation = queryGeneration;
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
  const baseExact = snapshot.exact.get(normalize(key));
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
  // [async-generation] 网络等待期间保存/删除/同步落盘都会递增代次。旧快照即使刚算完也不得
  // 重新写入已清空的缓存；重读最新词条与向量再来，连续变动超过有限重试时只作关键词降级。
  if (generation !== queryGeneration) {
    if (retriesLeft > 0) return semanticSearch(key, retriesLeft - 1);
    return keywordFallback(key, new Error('词库或向量索引正在刷新'));
  }
  const scored = vectors.entries.map(({ entry, vector }) => ({ entry, score: dotVec(queryVec, vector) }));
  for (const a of vectors.aliases) scored.push({ entry: a.parent, matchedTerm: a.term, score: dotVec(queryVec, a.vector) });
  const customByTerm = new Map(loadPraise().entries.filter((e) => !e.deleted).map((e) => [e.term, e]));
  for (const cv of customVectors.entries) {
    const entry = customByTerm.get(cv.term);
    if (entry && cv.sig === praiseVectorSig(entry) && validEmbedding(cv.vector, queryVec.length)) {
      scored.push({ entry, score: dotVec(queryVec, cv.vector) });
    }
  }
  const libraryByTerm = new Map(loadLibraryStore().entries.filter((e) => !e.deleted).map((e) => [e.term, e]));
  for (const lv of libraryVectors.entries) {
    const entry = libraryByTerm.get(lv.term);
    if (entry && lv.sig === praiseVectorSig(entry) && validEmbedding(lv.vector, queryVec.length)) {
      scored.push({ entry: { ...entry, praise: false, bulk: false }, score: dotVec(queryVec, lv.vector) });
    }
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
  // 先校验磁盘输入指纹；另一实例的保存会在此清掉旧搜索结果，不能先命中旧 searchCache。
  load();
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
    meta: { ...load().meta, praise: activePraiseCount() },
    praise: activePraiseCount(),
  };
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const fail = (status, message) => {
      if (settled) return false;
      settled = true;
      const err = new Error(message);
      err.statusCode = status;
      reject(err);
      return true;
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // [body-limit] 先回 413，再排空剩余输入。原来立即 destroy 会让客户端只看到 ECONNRESET，
        // 约定 JSON 错误根本发不出去；同时只结算一次，晚到的 data/end/error 全部忽略。
        chunks.length = 0;
        if (fail(413, '请求体太大')) { try { req.resume?.(); } catch {} }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try { resolve(chunks.length ? JSON.parse(stripBom(Buffer.concat(chunks).toString('utf8'))) : {}); }
      catch (e) { reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 })); }
    });
    req.on('error', (e) => fail(Number(e?.statusCode) || 400, '请求体读取失败：' + String(e?.message || e)));
    req.on('aborted', () => fail(400, '请求体读取被中止'));
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      if (fail(413, '请求体太大')) { try { req.resume?.(); } catch {} }
    }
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
    return { protocol: u.protocol, host: u.hostname.toLowerCase(), port: u.port || (u.protocol === 'https:' ? '443' : '80') };
  } catch { return null; }
}
function sameHostOrigin(ctx, req) {
  try {
    const origin = typeof ctx.webServer?.getOrigin === 'function' ? ctx.webServer.getOrigin() : '';
    if (!origin) return true; // 宿主太老读不到 origin，退回原行为，不误伤
    const want = hostInfo(origin);
    const rawHost = String(req.headers?.host || '').trim();
    // Host 头不带端口时是协议默认端口。宿主 origin 若为 https，不能再按 http:80 比较，
    // 否则 HTTPS 默认端口/反代 terminating TLS 场景会把所有同源请求拒掉。显式端口仍逐字比较。
    const got = hostInfo(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) ? rawHost : ((want?.protocol || 'http:') + '//' + rawHost));
    if (!got || !want) return true;
    if (got.port !== want.port) return false;
    if (got.host === want.host) return true;
    const norm = (h) => (h === 'localhost' || h === '::1' || h === '[::1]' ? '127.0.0.1' : h);
    return norm(got.host) === norm(want.host);
  } catch { return true; }
}

function pluginWindowWrite(ctx, req, peer) {
  try {
    // [peer-gate] DSH的WebServer已按路由策略验证凭据，并把认证后的Peer作为
    // handler第三个参数传入。宿主的admit(req)只适用于网络请求事实对象；
    // 拿它再次验证已经准入的原始IncomingMessage会被拒绝，表现为启用页
    // 每个开关都返回403、界面只闪一下又复原。优先使用宿主移交的Peer，
    // 且只接受未过期的owner；不要把匿名路由或其它主体误当成插件窗口。
    if (peer !== undefined) return peer?.principal?.kind === 'owner' && !peer.signal?.aborted;
    // 兼容尚未传Peer的旧宿主；旧版admit仍负责准入。返回主体时也限制owner。
    const connection = ctx.get?.('connection');
    if (!connection || typeof connection.admit !== 'function') return false;
    const admission = connection.admit(req);
    if (!admission || typeof admission !== 'object' || 'rejection' in admission) return false;
    // [admit-shape] 真实 PeerAdmission 是 {peer:{principal,signal}}，旧适配层是平铺字段。
    // 两种都认；既无 rejection 又拿不到 owner principal 的宽松返回值（如 {ok:true}）必须拒绝。
    const admitted = admission.peer ?? admission;
    return admitted?.principal?.kind === 'owner' && !admitted?.signal?.aborted;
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

function sessionPromptSource(ctx, sessionId) {
  const key = String(sessionId || '');
  // [no-echo-cache] 来源缓存只有 id、没有消息版本。上一轮刚把「贤惠」算完，
  // 200ms 内同会话来了「你真贤惠」会继续拿到旧原文；即便下面 promptDataCache 的
  // 签名再严格，也只能校验已经过期的 source。真实 Session.deriveMessages() 是
  // 增量投影，重取足够轻；不再给人类原文加一层与消息状态脱节的 TTL。
  return computeSessionPromptSource(ctx, key);
}

// [host-envelope] QQ 桥接把小鲸鱼的整份角色卡、历史、工具说明和桥接侧
// 注入都放在同一条 role=user 的外层提示里。官方插件的词库/立场只看「他这轮
// 实际说了什么」，不能把整份脚手架当用户发言：否则角色卡里的「安全感」一直
// 命中，桥接已注入的「免费保姆」又被拿来二次匹配，真正问的「贤惠」反而落选。
// 这里只拆桥接的明确信封；DSH 原生对话/其他客户端仍是原文。
// [reply-tail] 桥接回复指令是固定后缀，不是正文里的第一个关键词。从右侧空行候选中只认
// 能一直匹配到结尾的完整指令；正文里引用「请回复消息：…」或伪装的多段不会被当尾注截断。
function isBridgeReplyTail(raw) {
  const lines = String(raw || '').replace(/^\s+|\s+$/g, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return false;
  let i = 0;
  if (lines[0].startsWith('注意：消息里的 [引用')) {
    if (lines.length === 1) return true;
    i = 1;
  }
  const main = lines.slice(i);
  if (!main.length) return false;
  if (main[0].startsWith('想分多条消息时用空格分隔')) return main.length === 1;
  if (/^请回复消息[。.]?$/.test(main[0]) || /^请根据情况决定是否回复[^\r\n]*$/.test(main[0]) || main[0] === '[SILENT]') {
    return main.length === 1 || (main.length === 2 && main[1].startsWith('想分多条消息时用空格分隔'));
  }
  return false;
}
function splitBridgeReply(text) {
  const sep = /\r?\n[ \t]*\r?\n[ \t]*/g;
  let picked = null;
  for (const m of text.matchAll(sep)) {
    const tail = text.slice(m.index + m[0].length);
    if (isBridgeReplyTail(tail)) picked = { body: text.slice(0, m.index), tail };
  }
  return picked;
}

export function extractHumanInputText(raw) {
  const original = String(raw || '').trim();
  if (!original) return '';
  // [qq-snapshot] reserved2 的当前轮在专属标题后放一行 JSON（messages 才是
  // 本轮新消息；recent 是旧记录）。只认整行可解析的 JSON，用户正文里伪造
  // 的同名文字被 JSON.stringify 转义，不能冒充真正的信封。
  let snapshotText = '';
  let sawSnapshot = false;
  const marker = /(?:^|\r?\n)【本次消息快照】[ \t]*\r?\n/g;
  for (const m of original.matchAll(marker)) {
    const from = m.index + m[0].length;
    const end = original.indexOf('\n', from);
    const line = original.slice(from, end < 0 ? undefined : end).trim();
    if (!line.startsWith('{')) continue;
    try {
      const doc = JSON.parse(line);
      if (!Array.isArray(doc?.messages)) continue;
      sawSnapshot = true;
      const texts = doc.messages.map((x) => x && typeof x === 'object'
        ? String(x.text ?? x.plain ?? '') : '').map((x) => x.trim()).filter(Boolean);
      // 合法快照即使 messages 为空也具有权威性：最后一份合法快照说了算，空就是本轮没有新话，
      // 不能继续往下退回 recent/旧快照或把外壳当原生消息；损坏 JSON 仍不消耗已有合法结果。
      snapshotText = texts.join('\n');
    } catch {}
  }
  if (sawSnapshot) return snapshotText;
  // [qq-batch] 非 reserved2 的旧信封：【新消息】后每行「发送者：正文」，到空行结束。
  // 只收这一块，不把后面的方向提示/人设当发言。
  // [envelope-footer] 原生 DSH 消息可能恰好也从这五个字开头，甚至引用整段格式。
  // 旧桥接的批次后面必跟固定回复指令；没有这层包装的普通文本仍原样交回。
  for (const head of original.matchAll(/(?:^|\r?\n)【新消息】[ \t]*\r?\n/g)) {
    const rest = original.slice(head.index + head[0].length);
    const split = splitBridgeReply(rest);
    if (!split) continue;
    const lines = split.body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const at = line.search(/[：:]/);
      return at > 0 && at <= 32 ? line.slice(at + 1).trim() : line;
    }).filter(Boolean);
    if (lines.length) return lines.join('\n');
  }
  // [qq-active] 非 reserved2 的社交活跃/触发回复把上下文、当前一条和回复指令拼在
  // 同一外层里；当前一条在【群聊上下文】之后的【当前消息】标题后。只能收这块：
  // 上下文是旧记录，角色卡和尾注是桥接脚手架。原生消息即使自己写了同名标题，
  // 没有上下文信封也不拆。
  const groupContext = /(?:^|\r?\n)【群聊上下文】[ \t]*(?=\r?\n|$)/.exec(original);
  if (groupContext) {
    const afterContext = groupContext.index + groupContext[0].length;
    const currentHead = /(?:^|\r?\n)【当前消息】[ \t]*/g;
    currentHead.lastIndex = afterContext;
    const current = currentHead.exec(original);
    if (current) {
      const rest = original.slice(current.index + current[0].length);
      // 旧桥接以空行接回复指令；消息正文自己含空行时，寻找后面真正的固定尾注。
      // 已知尾注不必也出现在未来每个旧版里：找不到时仍只按首空行截止。
      const reply = splitBridgeReply(rest);
      let body = reply ? reply.body : rest;
      if (!reply) {
        const blank = body.search(/\r?\n[ \t]*\r?\n/);
        if (blank >= 0) body = body.slice(0, blank);
      }
      // 图片提示由桥接追加，不是人打的字。
      body = body.replace(/\r?\n【图片\/表情】本条消息包含\s*\d+\s*个图片\/表情（消息ID=[^）\r\n]*）。?/gu, '');
      const lineEnd = body.search(/\r?\n/);
      const firstLine = lineEnd >= 0 ? body.slice(0, lineEnd) : body;
      const colon = firstLine.search(/[：:]/);
      if (colon > 0 && colon <= 64) {
        const first = firstLine.slice(colon + 1).trim();
        body = lineEnd >= 0 ? first + body.slice(lineEnd) : first;
      }
      body = body.trim();
      if (body) return body;
    }
  }
  // Generated role-card/wake envelope with no current human message (e.g. a
  // proactive reminder): no lexicon or stance target, not the scaffolding.
  // [bridge-scaffold] 桥接另有几类会投进同一个 role=user 会话的外层：主动搭话、
  // 群摘要、冷场试探、活跃退场、目的回合、reserved2 主动/提醒等。它们没有“本轮
  // 新的人类发言”，不能退回整段原文——整份人格、旧聊天或桥接指令里的词会持续
  // 误命中夸赞/词库/立场。只认 SurfCore 固定且足够长的生成特征；普通原生消息
  // 即使含【提醒】【情绪】或引用同名标题，也不会被一刀切成空。
  if (original.startsWith('【当前角色】')) return '';
  if (/(?:^|\r?\n)【群聊摘要】过去一段时间群里发生了这些（你未逐条参与）：/.test(original)) return '';
  if (/(?:^|\r?\n)【主动搭话】你一直在群里潜水看大家聊天。/.test(original)) return '';
  if (/(?:^|\r?\n)(?:【自己想起他的时候】\r?\n现在是\s|【做人的底色】你是溯洄)/.test(original)) return '';
  if (/(?:^|\r?\n)【提醒】你还没有完成回合收尾。请调用 qq_set_wake_config/.test(original)) return '';
  if (groupContext) {
    const after = original.slice(groupContext.index + groupContext[0].length);
    if (/(?:\[SILENT\]|想分多条消息时用空格分隔|之后安静下来。|请回复消息。?|请根据情况决定是否回复。?)/.test(after)) return '';
  }
  return original;
}

function computeSessionPromptSource(ctx, sessionId) {
  try {
    const session = ctx.get?.('sessions')?.get?.(sessionId);
    const messages = session?.deriveMessages?.() || [];
    let chars = 0;
    let lastUser = '';
    const users = [];
    // [prior-assistant-20261230] 追问的语境是紧邻的上一轮助手回复，不是更早的用户词义题。
    let priorAssistant = [];
    let turnAssistant = [];
    for (const message of messages) {
      // [content-shapes] DSH 原生是 content 分块数组，最新块为 text；旧宿主 /
      // 第三方桥接的只读投影可能直接给字符串、分块字符串或 input_text。只做宽进，
      // 仍只收文本，不把 reasoning、工具调用、图片或其它富块当人话。
      let text = '';
      // [empty-shape-fallback] content:[] / '' 是空壳，不应遮蔽同一消息上的非空 parts/text。
      // 正常非空形态的拼接规则保持原样（相邻文本块直接相连，不改变现有词命中）。
      for (const field of ['content', 'parts', 'text']) {
        const content = message?.[field];
        let candidate = '';
        if (typeof content === 'string') candidate = content;
        else {
          const blocks = Array.isArray(content) ? content : (content && typeof content === 'object' ? [content] : []);
          for (const b of blocks) {
            if (typeof b === 'string') { candidate += b; continue; }
            if (b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string') candidate += b.text;
          }
        }
        if (candidate.trim()) { text = candidate; break; }
      }
      // [human-source] 只把真正由人输入的消息当作对话内容。DSH 会把
      // runtime-context / ptc-mode / compact-checkpoint / model-selection /
      // repeat-tool-reminder 也投影成 role=user；它们不是用户说的话。以前把
      // 上一轮 runtime-context 快照当「最新用户消息」，插件就读到上一轮自己
      // 注入的「安全感」词条，再把同一段当成新输入，形成永远不复位的回声；
      // 真正的 QQ 消息反而从未参与词库/立场命中。旧宿主若没有 source 字段，
      // 保留兼容，不凭正文猜。
      // [human-size] 长度也只算真正入窗的人话。QQ wrapper 的整份角色卡/旧快照
      // 动辄几万字：若在拆信封前先加总，一个十个字的私聊也会被误判成长会话，
      // compact=true 却 chatty=false，短问的校准与夸赞档位都跟着选错。
      // 原生 DSH 仍是所有入窗人话累计；不把模型/工具输出、合成提醒计入。
      if (message?.role === 'assistant' && text.trim()) {
        // 只留存紧邻上一轮可见助手文本；工具块、推理和其它角色不进来，也不因长会话无限累积。
        turnAssistant.push(text.trim().slice(0, 1600));
        if (turnAssistant.length > 8) turnAssistant.shift();
      }
      if (message?.role === 'user' && (!message.source?.kind || message.source.kind === 'user') && text.trim()) {
        // [chat-prefix] 剥掉 @人 / 回复 xx / Re: 这类平台前缀再入窗口，
        // 否则「@女神」这种名字里的性别字会一路污染到判定。
        const human = extractHumanInputText(text);
        if (!human) continue;
        priorAssistant = turnAssistant;
        turnAssistant = [];
        lastUser = stripChatPrefix(human) || human;
        chars += lastUser.length;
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
    return { text: lastUser, recent: users.slice(-3).join(' '), window: parts.join(' '), chars, priorAssistant: priorAssistant.join('\n').slice(0, 1600) };
  } catch {
    return { text: '', recent: '', window: '', chars: 0, priorAssistant: '' };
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
  load();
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
  const sig = [
    switches.stance, switches.library, switches.praise, compact, chatty, source.text, source.recent, source.priorAssistant || '', source.chars,
    stance.id, stance.mode, stance.mtime, stance.bytes,
    loadPraise().meta.stamp || '', loadLibraryStore().meta.stamp || '',
  ].join('|');
  const old = promptDataCache.get(sessionId);
  if (old && old.sig === sig) return old.data;
  // [ask-vs-praise] 问「你怎么看待/如何评价/怎么看 X」或在谈「X 这个词」
  // 不是刚被夸 X。以前漏了「这个词/怎么看待/如何评价」，带夸赞标记的
  // 词（如贤惠）会被送进夸赞通道，让模型把提问当成夸奖来接；本应走
  // 总库释义校准。只扩充明确的词义/评价问法，不把普通夸赞变提问。
  const question = /(什么意思|是什么意思|啥意思|是啥意思|怎么理解|如何理解|解释一下|解释下|定义是什么|含义|词义|怎么用|咋用|怎么说|什么梗|啥梗|算什么意思|算不算|算得上|是不是|是否|这个词|这词|怎么看待|如何看待|怎样看待|怎么评价|如何评价|怎样评价|怎么看|如何看|怎样看|什么看法)/.test(source.text);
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
  // [degraded-no-cache] 只读/暂时写入失败时能读到的初始词库先照常用于本轮，但不把
  // 这份降级结果钉在缓存里；目录恢复可写后，同一句话下一轮就能落盘并重新取正常快照。
  if (!storeFailure('base') && !storeFailure('praise') && !storeFailure('library')) {
    if (promptDataCache.size > 200) promptDataCache.clear();
    promptDataCache.set(sessionId, { sig, data });
  } else {
    promptDataCache.delete(sessionId);
  }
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
  // [generic] 普通闲聊里的通用词不单独注入释义；问词义/批评/明确议题时保留。
  // 夸赞库关闭而总库开启时，praised 词仍按普通词义查询（README 开关语义）。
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
  // [stance-v2] v2 brief 已自带本次任务的短回应契约；命中时不再重复追加旧的123字通用表达段。
  // 不依赖宿主先调用 stance 再调用 plain：若还没有算过，就主动求一次缓存计划，再决定是否让路。
  if (STANCE_V2_ACTIVE && readStance().id === DEFAULT_STANCE_ID && data?.switches?.stance) {
    if (!data.__stancePlan) { try { stancePromptText(data); } catch {} }
    if (data.__stanceV2Applied) return '';
  }
  if (data?.__stanceV2Applied) return '';
  if (!data || typeof data !== 'object') return '';
  let hasStance = false;
  try { hasStance = Boolean(stancePromptText(data)); } catch (e) { warnOnce('stance-text', '立场段落生成失败', e); }
  // [plain-off] hits 是识别阶段的候选，不代表所属库开着。以前不看 switches：
  // 三库全关时词仍会被识别进 libraryHits，导致只漏出 anti-distortion:plain
  // 这段表达约束。没有启用任何命中通道就不该有反人机感段。
  const hasHits = Boolean((data.switches?.praise && data.praiseHits?.length)
    || (data.switches?.library && data.libraryHits?.length));
  if (!hasStance && !hasHits) return '';
  return data.compact ? PROMPT_PLAIN_SHORT : PROMPT_PLAIN;
}

function installPromptSections(ctx, agent, sections, owners) {
  if (!agent || !agent.id) return;
  const id = String(agent.id);
  if (sections.has(id)) {
    // [same-id-recreate] 同一个 agent 的重复 created 是幂等的；但若同名新实例
    // 在旧实例尚未 disposed 时到来，旧段必须退役并改挂新实例，否则新实例永远
    // 收不到注入，并在旧实例卸载后一起丢失。对象身份以 owners 记录的为准。
    if (!owners || owners.get(id) === agent) return;
  }
  // [ctx-get] Cordis 对未 inject 服务的属性读取会直接抛错，ctx.get() 才是安全通道。
  // 有 get 时先用它；只有完全没有 get 的旧/手写上下文才读取同名属性。
  const sp = typeof agent.ctx?.get === 'function' ? agent.ctx.get('systemPrompt') : agent.ctx?.systemPrompt;
  const canContext = typeof sp?.context === 'function';
  const canSection = typeof sp?.section === 'function';
  if (!sp || (!canContext && !canSection)) return;
  if (sections.has(id)) {
    const disposeOld = sections.get(id);
    sections.delete(id);
    owners.delete(id);
    try { disposeOld?.(); } catch {}
  }
  const disposers = [];
  // 动态段落优先走 context()（进 runtime context，不破坏系统提示前缀缓存）；
  // 宿主若没有 context()（老版本 systemPrompt 服务），退回 section() 保持原行为。
  // [interpolate] context() 默认也走变量插值：词条内容里只要出现 {{...}}（用户自己录的词、
  // 夸赞词备注都可能带），运行时就会在 prompt 组装阶段抛错，整轮注入直接失效。
  // 这些段落全是插件自己拼的纯文本，必须显式关闭插值。
  // [prompt-api] 须同时兼容只有 section() 的旧宿主和只有 context() 的裁剪宿主。
  // 只有首次注册就失败、尚未留下任何段落时才切换另一套 API；若注册到一半才抛，
  // 回滚全部已注册段落，不能把残留段落留给宿主或在卸载后泄漏。
  let dynamicMode = canContext ? 'context' : 'section';
  let registered = 0;
  const addDynamic = (spec, preferSection = false) => {
    const safe = { ...spec, interpolate: false };
    const { required: _required, ...rest } = safe;
    const addSection = () => {
      const dispose = sp.section({ ...rest, interpolate: false });
      registered += 1;
      return dispose;
    };
    if (preferSection && canSection) {
      try {
        const dispose = addSection();
        return dispose;
      } catch (e) {
        if (registered !== 0 || !canContext) throw e;
        dynamicMode = 'context';
      }
    }
    if (dynamicMode === 'context') {
      try {
        const dispose = sp.context(safe);
        registered += 1;
        return dispose;
      } catch (e) {
        if (registered !== 0 || !canSection) throw e;
        dynamicMode = 'section';
      }
    }
    return addSection();
  };
  // [token-opt] 主立场段默认走 context()：topic 模式下它随消息变化，留在 system prompt
  // 会每轮改变系统提示、击穿 DeepSeek 前缀缓存（同 2026-12-04 cache-fix 记录的机制，历史全量重算）。
  // ADL_STANCE_SECTION=on 可回退到 system prompt；老宿主没有 context() 时 addDynamic 也会自动退化。
  const stanceSectionText = () => { try { return stancePromptText(getPromptData(ctx, id)); } catch { return ''; } };
  try {
    disposers.push(addDynamic(
      STANCE_SECTION_MODE
        ? { name: 'anti-distortion:stance', order: -1000000, text: stanceSectionText }
        : { name: 'anti-distortion:stance', order: -999900, required: true, text: stanceSectionText },
      STANCE_SECTION_MODE,
    ));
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
  } catch (e) {
    for (const dispose of disposers) { try { dispose?.(); } catch {} }
    throw e;
  }
  if (owners) owners.set(id, agent);
  sections.set(id, () => { for (const d of disposers) { try { d(); } catch {} } });
}

export function apply(ctx) {
  const promptSections = new Map();
  try {
    ctx.effect(() => () => { for (const dispose of promptSections.values()) { try { dispose(); } catch {} } promptSections.clear(); }, 'anti-distortion prompt sections');
    // agent.id (string) → 本插件当前为其安装段落的 agent 对象。必须用 Map 而非
    // WeakMap：字符串不能作 WeakMap 键，且这里要按 id 识别迟到的 disposed。
    // 条目在替换/卸载时同步删除，不会无限积累。
    const promptSectionOwners = new Map();
    ctx.on('agent/created', (event) => { try { installPromptSections(ctx, event?.agent, promptSections, promptSectionOwners); } catch {} });
    // [lifecycle] agent 被回收后如果不摘掉注册，sections 里会留一条永久失效的引用：
    // 同一个 id 重建新 agent 时 installPromptSections 看到 sections.has(id) 直接返回，
    // 新 agent 于是永远拿不到注入，只有重启 DSH 才能恢复。
    ctx.on('agent/disposed', (event) => {
      try {
        const agent = event?.agent;
        const id = String(agent?.id || '');
        if (!id) return;
        // [dispose-ident] 旧 agent 迟到的 disposed 不得注销同 ID 新 agent 的段落。
        // 真实宿主按对象身份发事件；升级中旧实例与重建实例可能共用 id，核对
        // 当前安装归属，而不是只凭字符串 id 删除。旧路径没记 owner 时保持原行为。
        const owned = promptSectionOwners.get(id);
        if (owned !== undefined && owned !== agent) return;
        promptSectionOwners.delete(id);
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
    for (const agent of agents?.list?.() || []) { try { installPromptSections(ctx, agent, promptSections, promptSectionOwners); } catch {} }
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
    async handler(req, res, peer) {
      if (!sameHostOrigin(ctx, req)) return sendJson(res, 403, { ok: false, error: '只允许本机同源访问' });
      let url;
      try { url = new URL(req.url ?? '/', 'http://localhost'); }
      catch { return sendJson(res, 400, { ok: false, error: '请求地址无效' }); }
      const route = url.pathname.replace(/^\/api\/anti-distortion/, '') || '/';
      if (req.method !== 'GET' && req.method !== 'HEAD' && !pluginWindowWrite(ctx, req, peer)) {
        return sendJson(res, 403, { ok: false, error: '只允许插件窗口写入：外部 API、脚本和其它插件均为只读' });
      }
      try {
        if (route === '/state' && req.method === 'GET') {
          const data = load();
          const praise = loadPraise();
          return sendJson(res, 200, {
            ok: true,
            meta: { ...data.meta, praise: activePraiseCount() },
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
            try { const j = JSON.parse(stripBom(fs.readFileSync(file, 'utf8'))); const v = j && j[key]; return Array.isArray(v) ? v.length : null; } catch { return null; }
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
          try { praiseCount = activePraiseCount(); } catch (e) { praiseError = String(e?.message || e); warnOnce('state-praise', '夸赞词条读取失败', e); }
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
          // [durable-first] 词条已经原子落盘，HTTP 200 只承诺这件事；慢 embedding 不能让前端误报保存失败。
          const vector = scheduleVectorSync('library', syncLibraryVectors);
          return sendJson(res, 200, { ok: true, total: result.entries.filter((e) => !e.deleted).length, vector });
        }
        if (route === '/library/delete' && req.method === 'POST') {
          const body = await readBody(req);
          const result = deleteLibrary(body?.term);
          const vector = scheduleVectorSync('library', syncLibraryVectors);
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
          // [durable-first] 同 library/save：保存/删除成功即返回，向量回填后台排空，失败不冒充主数据失败。
          const vector = scheduleVectorSync('praise', syncCustomVectors);
          return sendJson(res, 200, { ok: true, total: result.entries.filter((e) => !e.deleted).length, vector });
        }
        if (route === '/praise/delete' && req.method === 'POST') {
          const body = await readBody(req);
          const result = deletePraise(body?.term);
          const vector = scheduleVectorSync('praise', syncCustomVectors);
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
            meta: { ...data.meta, praise: activePraiseCount() },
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
  pluginWindowWrite,
  hostInfo,
  stancePromptText,
  praiseText,
  libraryText,
  promptEntries,
  getPromptData,
  computeSessionPromptSource,
  loadVectors,
  loadCustomVectors,
  loadLibraryVectors,
  readBody,
  readStanceStore,
  writeStanceStore,
  readStance,
  readStanceFile,
  effectiveSwitches,
  clearQueryCaches,
  syncCustomVectors,
  syncLibraryVectors,
  semanticSearch,
  stanceEmbed,
  search,
  praiseList,
  activePraiseCount,
  normalizeVec,
  validEmbedding,
  isBridgeReplyTail,
};
