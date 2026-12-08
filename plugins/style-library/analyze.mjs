// @ts-check
/**
 * "上传视频,AI 分析生成参考图+动效合成图"的编排层。风格库本身(styles.mjs)是纯手动管理、零 AI
 * 调用的数据层,这个文件是唯一调用 AI 的地方,只借 styles.mjs 已导出的公开 API(addRef/setRefNote/
 * listStyles)——不改 styles.mjs,保持它文件头"不调用任何 AI"的说法始终成立。
 *
 * 流程:原始视频只落临时目录(分析完整个删掉,不存成参考)→ 粗抽样拼图发给 AI,让 AI 选"风格代表
 * 时间点"+"动效代表时间区间"各配一条注释 → 按选中结果精抽帧(风格时间点抽单帧全分辨率图;动效区间
 * 抽多帧按时间顺序拼成一张长图)→ 产出的图当成普通参考存入风格库,注释用 AI 写的。AI 产出的东西
 * 事后仍可用现有的 setRefNote/removeRef 手动改/删,不是什么新的、需要单独维护的东西。
 *
 * 只在"AI 回复解析不出 JSON / 两个数组都是空的"这种结构性失败时重问,不对内容写得好不好做判断——
 * 这是跟风格库"不校验"原则的分界线。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { addRef, listStyles, setRefNote } from './styles.mjs';
import { scanAgain, scanPrompt } from './analyze-prompts.mjs';

/* 粗抽样:给 AI 挑时间点用的候选拼图。跟 roughcut/broll-db.mjs 的 sheetTimes/makeSheets 是同一个
 * 思路(约定几秒抽一张、拼成几宫格),但这里独立写一份,不跨插件 import——两边是独立系统。 */
const SCAN_GAP = 1.5;
const SCAN_MIN = 12;
const SCAN_MAX = 30;
const SCAN_PER_SHEET = 6;
const SCAN_COLS = 3;
const SCAN_CELL = 480;
const SCAN_AGAIN = 2;
/* 结构性安全上限(不是"选多了不好",只是防 AI 回复里数组异常长把后面流程拖垮) */
const MAX_STYLE_FRAMES = 8;
const MAX_MOTION_RANGES = 6;

/* 精抽:动效区间按这个密度抽帧,缩到统一高度后横向拼成一条长图 */
const MOTION_FRAME_GAP = 0.4;
const MOTION_MIN_FRAMES = 4;
const MOTION_MAX_FRAMES = 6;
const MOTION_CELL_H = 320;
const MOTION_GAP = 8;

/* 一条消息里的拼图合起来不超过这么大(仿 broll-library/library.mjs 的 PICTURES_BUDGET,同样的中转站限制) */
const PICTURES_BUDGET = 450 * 1024;

const round = (v) => Math.round(v * 100) / 100;
const mimeOf = (f) => (/\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg');
const extOf = (filename) => { const m = /\.([a-z0-9]+)$/i.exec(filename); return m ? m[1].toLowerCase() : 'mp4'; };

/* 跟 styles.mjs 的 dataDir() 是同一条公式,这里独立重写一份(避免逼 styles.mjs 导出跟 CRUD 无关的内部路径) */
const dataDir = () => join(process.env.OPENFILM_HOME || join(homedir(), '.openfilm'), 'styles');

/** 跑 ffmpeg/ffprobe 之类的命令,失败(退出码非 0)抛错带 stderr。 */
function run(cmd, args) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err = (err + String(d)).slice(-2000); });
    child.once('error', fail);
    child.once('exit', (code) => (code === 0 ? done() : fail(new Error(`${cmd} ${args.join(' ')}\n${err.trim() || `退出,代码 ${code}`}`))));
  });
}

/** 跑 ffprobe 拿时长(秒);读不出来是 0。 */
function probeDuration(path) {
  return new Promise((done) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.once('error', () => done(0));
    child.once('exit', () => done(Number(out.trim()) || 0));
  });
}

/** 一段 `duration` 秒的视频抽几张候选帧:大约每 SCAN_GAP 秒一张,SCAN_MIN–SCAN_MAX 张,凑成 SCAN_PER_SHEET 整数倍。 */
const scanCount = (duration) => Math.ceil(Math.max(SCAN_MIN, Math.min(SCAN_MAX, Math.round(duration / SCAN_GAP))) / SCAN_PER_SHEET) * SCAN_PER_SHEET;
const scanTimes = (duration) => { const n = scanCount(duration); return Array.from({ length: n }, (_, i) => round(((i + 0.5) * duration) / n)); };

/** 粗抽样拼图(给 AI 挑时间点用):每张 SCAN_PER_SHEET 帧,拼成 SCAN_COLS 列的格子。做不出来返回 null。 */
async function makeScanSheets(path, duration, base) {
  const tmp = `${base}.frames`;
  mkdirSync(tmp, { recursive: true });
  try {
    const times = scanTimes(duration);
    for (let i = 0; i < times.length; i += 3) {
      await Promise.all(times.slice(i, i + 3).map((t, k) => run('ffmpeg',
        ['-v', 'error', '-y', '-ss', String(t), '-i', path, '-frames:v', '1', '-an', '-vf', `scale=${SCAN_CELL}:${SCAN_CELL}:force_original_aspect_ratio=decrease`, '-q:v', '3', join(tmp, `${i + k}.jpg`)])));
    }
    if (!times.every((_, i) => existsSync(join(tmp, `${i}.jpg`)))) return null;
    const sheets = [];
    for (let first = 0; first < times.length; first += SCAN_PER_SHEET) {
      const file = `${base}-${first / SCAN_PER_SHEET + 1}.jpg`;
      await run('ffmpeg', ['-v', 'error', '-y', '-start_number', String(first), '-i', join(tmp, '%d.jpg'),
        '-vf', `tile=${SCAN_COLS}x${SCAN_PER_SHEET / SCAN_COLS}:padding=8:color=black`, '-frames:v', '1', '-q:v', '3', file]);
      if (!existsSync(file)) return null;
      sheets.push({ file, times: times.slice(first, first + SCAN_PER_SHEET) });
    }
    return sheets;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** 一组拼图文件,压到预算以内(原图不动,只压候选拼图),仿 broll-library/library.mjs 的 picturesOf。 */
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

/**
 * AI 第一轮回复的结构校验(只挡"格式不对",不判断"写得好不好"):时间点/区间要落在视频时长内、
 * note 要是非空字符串,数组超过安全上限就截断。两个数组都剩空才算结构性失败。
 */
function cleanScan(parsed, duration) {
  if (!parsed || typeof parsed !== 'object') return { error: '回复不是一个 JSON 对象' };
  const rawFrames = Array.isArray(parsed.styleFrames) ? parsed.styleFrames : [];
  const rawRanges = Array.isArray(parsed.motionRanges) ? parsed.motionRanges : [];

  const styleFrames = [];
  for (const f of rawFrames) {
    const t = Number(f?.t);
    const note = typeof f?.note === 'string' ? f.note.trim() : '';
    if (!Number.isFinite(t) || t < 0 || t > duration || !note) continue;
    styleFrames.push({ t, note });
    if (styleFrames.length >= MAX_STYLE_FRAMES) break;
  }

  const motionRanges = [];
  for (const r of rawRanges) {
    const note = typeof r?.note === 'string' ? r.note.trim() : '';
    let from = Number(r?.from), to = Number(r?.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || !note || to <= from) continue;
    from = Math.max(0, Math.min(from, duration));
    to = Math.max(0, Math.min(to, duration));
    if (to - from <= 0) continue;
    if (to - from < 0.3) to = Math.min(duration, from + 0.3);
    if (to - from > 4) to = from + 4;
    if (to - from <= 0) continue;
    motionRanges.push({ from, to, note });
    if (motionRanges.length >= MAX_MOTION_RANGES) break;
  }

  if (!styleFrames.length && !motionRanges.length) return { error: 'styleFrames 和 motionRanges 都是空的,或者里面的时间点/区间格式不对' };
  return { styleFrames, motionRanges };
}

/** 一个风格时间点 → 全分辨率静态帧(不缩,-q:v 2 保证质量)。 */
async function extractStyleFrame(src, t, outFile) {
  await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', src, '-frames:v', '1', '-an', '-q:v', '2', outFile]);
  if (!existsSync(outFile)) throw new Error('抽不出这一帧');
}

/** 一段动效区间 → 按时间顺序抽几帧、缩到统一高度、横向拼成一张长图。 */
async function extractMotionStrip(src, from, to, outFile, tmpDir) {
  const dur = to - from;
  const n = Math.max(MOTION_MIN_FRAMES, Math.min(MOTION_MAX_FRAMES, Math.round(dur / MOTION_FRAME_GAP) || MOTION_MIN_FRAMES));
  const frameDir = join(tmpDir, `motion-frames-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(frameDir, { recursive: true });
  try {
    const times = Array.from({ length: n }, (_, i) => from + ((i + 0.5) * dur) / n);
    await Promise.all(times.map((t, i) => run('ffmpeg',
      ['-v', 'error', '-y', '-ss', String(t), '-i', src, '-frames:v', '1', '-an', '-vf', `scale=-2:${MOTION_CELL_H}`, '-q:v', '3', join(frameDir, `${i}.jpg`)])));
    if (!times.every((_, i) => existsSync(join(frameDir, `${i}.jpg`)))) throw new Error('抽不出这段动效的帧');
    await run('ffmpeg', ['-v', 'error', '-y', '-start_number', '0', '-i', join(frameDir, '%d.jpg'),
      '-vf', `tile=${n}x1:padding=${MOTION_GAP}:color=black`, '-frames:v', '1', '-q:v', '2', outFile]);
    if (!existsSync(outFile)) throw new Error('合成动效长图失败');
  } finally { rmSync(frameDir, { recursive: true, force: true }); }
}

/**
 * 分析一段上传的视频,产出风格库参考(一条 HTTP 请求里跑完,不是循环点击)。原始视频只落临时目录,
 * 分析完 finally 整个删掉,不存成参考——风格库里留下的是 AI 选中的几张图 + 它写的注释。
 * @param {string} styleId
 * @param {{ filename: string, bytes: Buffer }} video
 * @param {{ askAgent: import('../../studio/server/get.mjs').AskAgent, model: { agent: string, options: Record<string, string|number|boolean> } }} opts
 * @returns {Promise<{ style: any, added: { styleFrames: number, motionRanges: number } }>}
 */
export async function analyzeVideo(styleId, { filename, bytes }, { askAgent, model }) {
  const { styles } = listStyles();
  if (!styles.some((s) => s.id === styleId)) throw new Error('这个风格不在了');

  const tmp = join(dataDir(), 'tmp', String(Date.now()));
  mkdirSync(tmp, { recursive: true });
  try {
    const src = join(tmp, `src.${extOf(filename)}`);
    writeFileSync(src, bytes);

    const duration = await probeDuration(src);
    if (!(duration > 3)) throw new Error(`视频太短或读不出时长(${duration || 0} 秒),分析不出来,换一段再试`);

    const sheets = await makeScanSheets(src, duration, join(tmp, 'scan'));
    if (!sheets) throw new Error('做不出候选关键帧,这段视频可能有问题(编码、文件损坏)');
    const images = await picturesOf(sheets.map((s) => s.file));

    let ask = scanPrompt({ duration, sheets });
    let reason = '';
    let picked = null;
    for (let tries = 0; tries <= SCAN_AGAIN; tries++) {
      if (tries > 0) ask = scanAgain(reason, tries);
      const answer = await askAgent(ask, undefined, model, images);
      const from = answer.indexOf('{'), to = answer.lastIndexOf('}');
      let parsed;
      try { parsed = JSON.parse(from >= 0 && to > from ? answer.slice(from, to + 1) : answer); } catch { parsed = null; }
      const r = cleanScan(parsed, duration);
      if (!r.error) { picked = r; break; }
      reason = r.error;
    }
    if (!picked) throw new Error(`AI 选不出能用的时间点(试了 ${SCAN_AGAIN + 1} 次):${reason}`);

    let styleAdded = 0, motionAdded = 0;
    for (const [i, f] of picked.styleFrames.entries()) {
      const out = join(tmp, `style-${i + 1}.jpg`);
      try {
        await extractStyleFrame(src, f.t, out);
        const { ref } = await addRef(styleId, { filename: `style-${i + 1}.jpg`, bytes: readFileSync(out) });
        await setRefNote(styleId, ref.id, f.note);
        styleAdded++;
      } catch { /* 这一帧抽不出来就跳过,不拖累其它帧 */ }
    }
    for (const [i, r] of picked.motionRanges.entries()) {
      const out = join(tmp, `motion-${i + 1}.jpg`);
      try {
        await extractMotionStrip(src, r.from, r.to, out, tmp);
        const { ref } = await addRef(styleId, { filename: `motion-${i + 1}.jpg`, bytes: readFileSync(out) });
        await setRefNote(styleId, ref.id, r.note);
        motionAdded++;
      } catch { /* 同上 */ }
    }
    if (!styleAdded && !motionAdded) throw new Error('AI 选出了时间点,但一张参考图都没抽出来(ffmpeg 失败),这段视频可能有问题');

    const { styles: after } = listStyles();
    return { style: after.find((s) => s.id === styleId), added: { styleFrames: styleAdded, motionRanges: motionAdded } };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
