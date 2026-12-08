// @ts-check
/**
 * 素材库(独立抽屉,跟配 B 的时间线操作分开):选一个文件夹,AI 看关键帧给每段素材写描述,存进共用库
 * (<studioHome>/broll/broll.db,跟 roughcut 插件共用一份,见 broll-db.mjs)。配 B 素材时(roughcut 插件
 * 的「铺设B」栏)照这些描述挑,这边只管"库里有什么、分析到哪了"。
 *
 * 文件夹路径存这个插件自己的 folder.json(跟 broll.db 放一块,机器专属、不跟库文件混)。
 * 一次只分析一段:analyzeNext 处理队列里最前面那一段(建拼图/读原图 → 问 askAgent → cleanNote 校验 →
 * 不合格 analyzeAgain 重写,最多 2 次 → 存库),面板按钮循环调,能看到进度、能半路停。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { cleanNote, isStill, makeSheets, openBrollDb, brollDbPath } from '../roughcut/broll-db.mjs';
import { analyzeOne, analyzeStill, analyzeAgain } from '../roughcut/broll-prompts.mjs';

export { brollDbPath, pathInLibrary, mediaIn };

const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const STILL = /\.(jpe?g|png|webp|avif|gif|bmp)$/i;
const MEDIA = new RegExp(`(${VIDEO.source})|(${STILL.source})`, 'i');
/* 文件夹往下找几层、最多列多少个文件:跟老 fork 一样的数,文件夹里混着别的东西也不会扫太久 */
const DEPTH = 3;
const MOST = 2000;
/* 一段重写最多几次,还不合格就放过(记下原因,人自己改) */
const AGAIN = 2;

/** 这个插件自己的数据文件夹:跟 broll.db 放一块(dirname(brollDbPath()) = <studioHome>/broll/) */
const dataDir = () => dirname(brollDbPath());
const folderFile = () => join(dataDir(), 'folder.json');

/** 现在选的素材库文件夹,没选过是 null。 */
export function libraryFolder() {
  try { return JSON.parse(readFileSync(folderFile(), 'utf8')).folder || null; } catch { return null; }
}

/** 换一个素材库文件夹(面板用原生选择器选好路径后调这个存)。 */
export function setLibraryFolder(folder) {
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(folderFile(), JSON.stringify({ folder }, null, 2));
}

/** 文件夹里的素材(视频 + 图片),往下 DEPTH 层,最多 MOST 个,按文件名排。 */
function mediaIn(at) {
  const out = [];
  const walk = (dir, depth) => {
    let names = [];
    try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names.sort((a, b) => a.name.localeCompare(b.name, 'zh'))) {
      if (out.length >= MOST || d.name.startsWith('.')) continue;
      const full = join(dir, d.name);
      if (d.isDirectory() && depth < DEPTH) walk(full, depth + 1);
      else if (d.isFile() && MEDIA.test(d.name)) out.push({ path: full, name: d.name, rel: relative(at, full).split(sep).join('/'), still: isStill(d.name) });
    }
  };
  walk(at, 0);
  return out;
}

/**
 * 素材库文件夹里每段素材,带分析状态和描述。文件夹没选过是 []。
 * @returns {Promise<{ folder: string | null, videos: any[] }>}
 */
export async function libraryItems() {
  const folder = libraryFolder();
  if (!folder || !existsSync(folder)) return { folder: null, videos: [] };
  const db = openBrollDb(brollDbPath());
  try {
    const videos = mediaIn(folder).map((v) => ({ ...v, status: db.status(v.path), note: db.get(v.path) }));
    return { folder, videos };
  } finally { db.close(); }
}

/** 标成要重新分析;`paths` 不给就是文件夹里全部。 */
export function redo(paths) {
  const folder = libraryFolder();
  if (!folder) throw new Error('先选一个素材文件夹');
  const db = openBrollDb(brollDbPath());
  try {
    const marked = Array.isArray(paths) && paths.length ? paths : mediaIn(folder).map((v) => v.path);
    db.redo(marked);
    return marked.length;
  } finally { db.close(); }
}

/** 跑 ffmpeg/ffprobe,拿 stdout(字符串)。失败(退出码非 0)抛错。 */
function run(cmd, args) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + String(d)).slice(-2000); });
    child.once('error', fail);
    child.once('exit', (code) => (code === 0 ? done(out) : fail(new Error(`${cmd} ${args.join(' ')}\n${err.trim() || `退出,代码 ${code}`}`))));
  });
}

/** 一段视频多长(秒)。图片给 null:没有时长,时间线上停多久是铺的时候定的。 */
const lengthOf = async (path) => (isStill(path) ? null : Number((await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path])).trim()) || 0);

/** `path` 是不是在现在选的素材库文件夹里面(面板传路径来要缩略图,不能让它读文件夹外面的东西)。 */
function pathInLibrary(path) {
  const folder = libraryFolder();
  if (!folder || typeof path !== 'string') return false;
  const root = resolve(folder) + sep;
  return resolve(path).toLowerCase().startsWith(root.toLowerCase());
}

const THUMB_W = 320;
/** 缩略图缓存文件夹:跟 broll.db 放一块,按素材路径的 hash 命名,文件改过(mtime 变了)就重做。 */
const thumbsDir = () => join(dataDir(), 'thumbs');
const thumbCacheFile = (path) => join(thumbsDir(), `${createHash('sha1').update(path).digest('hex')}.jpg`);

/**
 * 一段素材的缩略图(JPEG,原始字节)。视频截中间那一帧,图片原图缩小;缓存在 thumbsDir,文件没改过直接用缓存。
 * `path` 必须在现在选的素材库文件夹里面(调用方先过 pathInLibrary)。
 * @returns {Promise<Buffer>}
 */
export async function thumbFor(path) {
  if (!existsSync(path)) throw new Error('文件不在了');
  const src = statSync(path);
  const cache = thumbCacheFile(path);
  if (existsSync(cache) && statSync(cache).mtimeMs >= src.mtimeMs) return readFileSync(cache);

  mkdirSync(thumbsDir(), { recursive: true });
  if (isStill(path)) {
    await run('ffmpeg', ['-v', 'error', '-y', '-i', path, '-frames:v', '1', '-vf', `scale=${THUMB_W}:-2:force_original_aspect_ratio=decrease`, '-q:v', '4', cache]);
  } else {
    const duration = await lengthOf(path);
    const at = duration > 0.4 ? duration * 0.2 : 0;
    await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', path, '-frames:v', '1', '-an', '-vf', `scale=${THUMB_W}:-2:force_original_aspect_ratio=decrease`, '-q:v', '4', cache]);
  }
  if (!existsSync(cache)) throw new Error('截不出缩略图');
  return readFileSync(cache);
}

/* 一条消息里的拼图合起来不超过这么大(量过:450KB 以内中转站不会 502)。原图(图片素材)不受这条限制——
 * 那是素材本身,压了字就糊了,见 broll-prompts.mjs 的话术。 */
const PICTURES_BUDGET = 450 * 1024;
/* 单张原图原始字节数的上限:超过这个,base64 编码后会撞上 askAgent 那层(local-agents-ipc.mjs)的
 * 协议大小上限,整条图片会被直接丢弃而不是报错说哪张——分析会"悄悄"用不到这张图,批处理还会因为
 * "附不上所有参考图"直接整体中断。原图本身不缩放(字压糊了就白看),只在真超限时降质压一下凑合发。 */
const STILL_BYTES_MAX = 5.5 * 1024 * 1024;
const mimeOf = (f) => (/\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg');

/** 图片素材发给 AI 的那一张:能发原图就发原图(不缩放不压),超过大小上限才降质压一下(不缩分辨率)。 */
async function stillPicture(path, tmp) {
  if (statSync(path).size <= STILL_BYTES_MAX) return { mimeType: mimeOf(path), data: readFileSync(path).toString('base64') };
  const out = join(tmp, 'still.jpg');
  for (const q of [4, 8, 14, 20]) {
    await run('ffmpeg', ['-v', 'error', '-y', '-i', path, '-q:v', String(q), out]);
    if (existsSync(out) && statSync(out).size <= STILL_BYTES_MAX) break;
  }
  if (!existsSync(out)) throw new Error('这张图太大,压不到能发给 AI 的大小');
  return { mimeType: 'image/jpeg', data: readFileSync(out).toString('base64') };
}

/** 一组拼图文件,压到预算以内(原图不动,只压关键帧拼图)。→ [{ mimeType, data }] */
async function picturesOf(files) {
  const size = (fs) => fs.reduce((a, f) => a + (existsSync(f) ? statSync(f).size : 0), 0);
  let use = files;
  for (const q of [6, 9, 12]) {
    if (size(use) <= PICTURES_BUDGET) break;
    const smaller = use.map((f, i) => `${files[i]}.q${q}.jpg`);
    await Promise.all(use.map((f, i) => run('ffmpeg', ['-v', 'error', '-y', '-i', f, '-q:v', String(q), smaller[i]])));
    if (smaller.every((f) => existsSync(f))) use = smaller;
  }
  return use.map((file) => ({ data: readFileSync(file).toString('base64'), mimeType: mimeOf(file) }));
}

/** 下一段要分析的素材:没分析过的优先,再是文件改过的,最后是标了重新分析的;都没有是 null。 */
function nextPending(folder) {
  const db = openBrollDb(brollDbPath());
  try {
    const order = { new: 0, stale: 1, redo: 2 };
    const todo = mediaIn(folder).map((v) => ({ ...v, status: db.status(v.path) })).filter((v) => v.status in order);
    todo.sort((a, b) => order[a.status] - order[b.status]);
    return { next: todo[0] ?? null, left: todo.length };
  } finally { db.close(); }
}

/**
 * 分析队列里最前面那一段:建拼图(视频)或读原图(图片)→ 问 askAgent → cleanNote 校验 →
 * 不合格重写(最多 AGAIN 次)→ 存库。一次只处理一段,面板循环调着看进度。
 * @param {{ askAgent: import('../../studio/server/get.mjs').AskAgent, model: { agent: string, options: Record<string, string> } }} opts
 * @returns {Promise<{ done: true } | { saved: true, rel: string, left: number } | { skipped: true, rel: string, reason: string, left: number }>}
 */
export async function analyzeNext({ askAgent, model }) {
  const folder = libraryFolder();
  if (!folder || !existsSync(folder)) throw new Error('先选一个素材文件夹');
  if (!askAgent) throw new Error('看图分析要借聊天里 agent 的模型,现在没有能用的 agent');
  if (!model?.agent) throw new Error('没配看图用哪个 agent/模型(插件 runtime.json 的 broll 项)');

  const { next, left } = nextPending(folder);
  if (!next) return { done: true };
  if (!existsSync(next.path)) return { skipped: true, rel: next.rel, reason: '文件不在了', left: left - 1 };

  const tmp = join(dataDir(), 'tmp', String(Date.now()));
  mkdirSync(tmp, { recursive: true });
  try {
    const at = { n: 1, total: left };
    let material, images;
    if (next.still) {
      /* 图片素材原图原样发,不缩不压:字是这种素材的全部价值,压糊了就白看(broll-prompts.mjs 的话术)。
       * 太大才例外(见 stillPicture),不然会被 askAgent 那层直接丢图,还把整个批处理拖断。 */
      material = { path: next.path, rel: next.rel, still: true };
      images = [await stillPicture(next.path, tmp)];
    } else {
      const duration = await lengthOf(next.path);
      if (!(duration > 0)) return { skipped: true, rel: next.rel, reason: '读不出这段素材的时长', left: left - 1 };
      const sheets = await makeSheets(run, next.path, duration, join(tmp, 'sheet'));
      if (!sheets) return { skipped: true, rel: next.rel, reason: '做不出关键帧', left: left - 1 };
      material = { path: next.path, rel: next.rel, duration: Math.round(duration * 100) / 100, sheets };
      images = await picturesOf(sheets.map((s) => s.file));
    }

    const times = next.still ? null : material.sheets.flatMap((s) => s.times);
    let ask = material.still ? analyzeStill(material, at) : analyzeOne(material, at);
    let reason = '';
    for (let tries = 0; tries <= AGAIN; tries++) {
      if (tries > 0) ask = analyzeAgain(material, reason, tries, at);
      const answer = await askAgent(ask, undefined, model, images);
      const from = answer.indexOf('{'), to = answer.lastIndexOf('}');
      let parsed;
      try { parsed = JSON.parse(from >= 0 && to > from ? answer.slice(from, to + 1) : answer); } catch { parsed = null; }
      const r = cleanNote(parsed, material.still ? null : material.duration, times);
      if (!r.error) {
        const db = openBrollDb(brollDbPath());
        try { db.save(next.path, material.still ? 0 : material.duration, r.note, 'agent'); } finally { db.close(); }
        return { saved: true, rel: next.rel, left: left - 1 };
      }
      reason = r.error;
    }
    return { skipped: true, rel: next.rel, reason: `写了 ${AGAIN} 次都没通过:${reason}`, left: left - 1 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
