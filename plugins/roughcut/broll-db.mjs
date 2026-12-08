/**
 * B 素材库(SQLite,放 Studio 家目录 `<studioHome>/broll/broll.db`,所有项目共用):每段素材提前分析好(看关键帧
 * 拼图写的描述,人可以改),配 B 素材时按口播在讲什么从这里挑(规则在 broll-prompts.mjs,调用在 server.mjs)。
 *
 * 一段素材按"路径 + 大小 + 修改时间"认:文件改过就当没分析过。写的描述先过 cleanNote,不合格的不进库。
 *
 * 素材有视频也有图片(详情页、商品头图这种截图)。图片没有时长、没有镜头:它在时间线上是 `<img>`,
 * 停多久由铺的时候定(film-doc.mjs 的 clipSpan)。所以 cleanNote 的 `duration` 给 null 就当图片,
 * 不要 shots 和 frames;库里时长存 0。
 *
 * 从老 fork 原样搬来,只把 `openfilm/film-doc` 裸名 import 改成插件里的相对路径(插件 package.json 没列 openfilm 依赖)。
 */
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
/* 哪些扩展名算图片,用上游那一份:时间线认 <img> 靠的就是它,两边不一致就会铺上去才报错 */
import { isStill } from '../../src/film-doc.mjs';

export { isStill };

/** 素材库共用库的路径:<studioHome>/broll/broll.db(dev 下 ~/.openfilm-dev,跨项目、重装插件不丢)。
 * 配 B(roughcut 插件,铺时间线)和素材库(broll-library 插件,看图分析)两边都要开这个库,放这里两边共用一份。 */
export const brollDbPath = () => join(process.env.OPENFILM_HOME || join(homedir(), '.openfilm'), 'broll', 'broll.db');

/** 情绪只用这张表里的词:每段素材说法一致,才比得了 */
export const MOODS = ['难过', '焦虑', '着急', '疲惫', '心疼', '无奈', '平静', '专注', '认真', '轻松', '温暖', '希望', '自信', '开心', '惊喜'];
/** 素材拍的是什么:配的时候先看情绪,再看是学生还是产品(broll-prompts.mjs) */
export const KINDS = ['学生', '产品', '其他'];
/**
 * 这段素材能用来干什么。`kind` 说的是"拍的是什么",这个说的是"配口播时派什么用场"——两回事,
 * 挑的标准也不一样:举证看真不真、读不读得清,气氛看情绪对不对,拿情绪去挑一张成绩单截图没有意义。
 * 一段素材可以有几个用场。
 */
export const USES = ['举证', '具体物', '比方', '气氛'];

const text = (v, most) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, most) : '');
const list = (v, most, each) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、;；\n]/) : [])
  .map((x) => text(x, each)).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).slice(0, most);
const round = (x) => Math.round(x * 100) / 100;
export const stamp = (path) => { try { const st = statSync(path); return { size: st.size, mtime: Math.round(st.mtimeMs) }; } catch { return null; } };

/**
 * 一段素材的描述,检查过、整理好。`duration` 是我们量的时长,**给 null 就是一张图片**(没有时长,
 * 也就没有镜头和逐帧可写:整张就是一个画面)。`times`:分析时给它看的每张关键帧的秒数,
 * 给了就要逐帧写(frames 和它一样多,一帧一句),不给(人改描述、图片)就留着原来的。
 * → { note } | { error }:error 是给人看的原因
 */
export function cleanNote(x, duration, times = null) {
  const still = duration === null;
  let frames = Array.isArray(x?.frames) ? x.frames : [];
  if (still) {
    frames = [];
  } else if (times) {
    const said = frames.map((f) => text(typeof f === 'string' ? f : f?.desc, 80));
    if (said.length !== times.length || said.some((d) => !d)) return { error: `要逐帧写 frames:${times.length} 张关键帧,一张一句,写了 ${said.filter(Boolean).length} 句` };
    frames = times.map((t, i) => ({ t, desc: said[i] }));
  } else {
    frames = frames.map((f) => ({ t: round(Number(f?.t)), desc: text(f?.desc, 80) })).filter((f) => Number.isFinite(f.t) && f.desc);
  }
  if (!x || typeof x !== 'object') return { error: '不是一条描述' };
  const summary = text(x.summary, 120);
  if (!summary) return { error: '没写画面内容(summary)' };
  const kind = text(x.kind, 4);
  if (!KINDS.includes(kind)) return { error: `素材类别(kind)要从这些里选:${KINDS.join('、')}` };
  const moods = list(x.moods, 3, 8).filter((m) => MOODS.includes(m));
  if (!moods.length) return { error: `情绪(moods)要从这些词里选:${MOODS.join('、')}` };
  const uses = list(x.uses, 4, 4).filter((u) => USES.includes(u));
  if (!uses.length) return { error: `能派什么用场(uses)要从这些里选,至少一个:${USES.join('、')}` };
  /* 图片:整张就是一个画面,不分镜头。别的字段照样要写——配素材时挑的是那些 */
  if (still) {
    return {
      note: {
        summary, kind, moods, uses, shots: [], frames: [],
        product: kind === '产品' ? text(x.product, 40) : '',
        subjects: list(x.subjects, 8, 16),
        onScreen: text(x.onScreen, 120),
        fits: list(x.fits, 8, 40),
        avoid: list(x.avoid, 4, 40),
      },
    };
  }
  const shots = (Array.isArray(x.shots) ? x.shots : []).map((c) => {
    const from = Math.max(0, Number(c?.from)), to = Math.min(duration, Number(c?.to));
    return { from: round(from), to: round(to), desc: text(c?.desc, 80), moods: list(c?.moods, 2, 8).filter((m) => MOODS.includes(m)) };
  }).filter((c) => Number.isFinite(c.from) && Number.isFinite(c.to) && c.to - c.from >= 0.2 && c.desc).sort((a, b) => a.from - b.from).slice(0, 30);
  if (!shots.length) return { error: '没写镜头(shots),或者时间不在素材时长里' };
  /* 镜头要从画面变了的那一帧开始:分界不在关键帧上,就是没照着看到的帧分 */
  const off = times ? shots.slice(1).find((c) => !times.some((t) => Math.abs(t - c.from) < 0.05)) : null;
  if (off) return { error: `镜头从 ${off.from} 秒开始,不是哪一张关键帧的时间:按 frames 里画面变了的那一帧分` };
  return {
    note: {
      summary, kind, moods, uses, shots,
      /* 产品素材是哪个产品:书名、课程名 */
      product: kind === '产品' ? text(x.product, 40) : '',
      /* 每张关键帧看到的:哪一秒、什么动作和表情。配素材时按它找 from */
      frames,
      subjects: list(x.subjects, 8, 16),
      onScreen: text(x.onScreen, 120),
      fits: list(x.fits, 8, 40),
      avoid: list(x.avoid, 4, 40),
    },
  };
}

/** 素材库。`file`:数据库文件 */
export function openBrollDb(file) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS videos (
      path TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mtime INTEGER NOT NULL,
      duration REAL NOT NULL,
      note TEXT NOT NULL,
      source TEXT NOT NULL,        -- agent:程序分析写的;person:人改过
      redo INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL
    );`);
  const getRow = db.prepare('SELECT * FROM videos WHERE path = ?');
  const put = db.prepare(`INSERT INTO videos (path, size, mtime, duration, note, source, redo, updated) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, duration = excluded.duration, note = excluded.note,
      source = excluded.source, redo = 0, updated = excluded.updated`);
  const setRedo = db.prepare('UPDATE videos SET redo = ? WHERE path = ?');
  const del = db.prepare('DELETE FROM videos WHERE path = ?');
  const allPaths = db.prepare('SELECT path FROM videos');

  const fresh = (row) => { const s = row && stamp(row.path); return Boolean(s && s.size === row.size && s.mtime === row.mtime); };
  const entry = (row) => ({ path: row.path, duration: row.duration, source: row.source, redo: Boolean(row.redo), ...JSON.parse(row.note) });

  return {
    /** 一段素材现在的样子:new 没分析过、stale 分析过但文件改了、redo 等着重新分析、done 分析好了 */
    status(path) {
      const row = getRow.get(path);
      if (!row) return 'new';
      if (!fresh(row)) return 'stale';
      return row.redo ? 'redo' : 'done';
    },
    /** 分析好、文件没改过的描述(等着重新分析的也算:旧描述还能用) */
    get(path) { const row = getRow.get(path); return row && fresh(row) ? entry(row) : null; },
    /** 存一段素材的描述(已经过 cleanNote)。`source`:agent | person */
    save(path, duration, note, source) {
      const s = stamp(path);
      if (!s) return false;
      put.run(path, s.size, s.mtime, duration, JSON.stringify(note), source, Date.now());
      return true;
    },
    redo(paths, on = true) { for (const p of paths) setRedo.run(on ? 1 : 0, p); },
    /** 忘掉这几段素材的描述 */
    forget(paths) { for (const p of paths) del.run(p); return paths.length; },
    /**
     * 清掉文件已经不在了的描述。素材换过几轮,库里就积着一堆指向不存在文件的记录:
     * 配素材时取的是「文件夹里有的 ∩ 库里有记录的」,所以不会配到不存在的素材,但每次都要白查一遍。
     * → 清掉了几条
     */
    tidy() {
      const gone = allPaths.all().map((r) => r.path).filter((p) => !stamp(p));
      for (const p of gone) del.run(p);
      return gone.length;
    },
    close() { db.close(); },
  };
}

/* 一张拼图 2×2 四格,每格最长边 CELL。看图的模型会把图缩到短边 768 左右:原来一张塞 12 格,每格只剩 200 像素宽,
   人脸几十像素,看不清表情,就照着格子的行平均切镜头、套一样的话 */
const PER_SHEET = 4;
const COLS = 2;
const CELL = 640;

/** 一段 `duration` 秒的素材几张关键帧:大约每 2 秒一张,12–24 张,凑成 PER_SHEET 的整数倍 */
export const sheetCount = (duration) => Math.ceil(Math.max(12, Math.min(24, Math.round(duration / 2))) / PER_SHEET) * PER_SHEET;
/** 每张关键帧的时间 */
export const sheetTimes = (duration) => { const n = sheetCount(duration); return Array.from({ length: n }, (_, i) => round(((i + 0.5) * duration) / n)); };

/**
 * 一段素材的拼图:每张 PER_SHEET 帧,存成 `${base}-1.jpg`、`${base}-2.jpg`……`run(cmd, args)` 跑 ffmpeg,失败给 null。
 * → [{ file, times: 这张里几格的秒数 }],做不出来是 null
 */
export async function makeSheets(run, path, duration, base) {
  const tmp = `${base}.frames`;
  mkdirSync(tmp, { recursive: true });
  try {
    const times = sheetTimes(duration);
    for (let i = 0; i < times.length; i += 3) {
      await Promise.all(times.slice(i, i + 3).map((t, k) => run('ffmpeg',
        ['-v', 'error', '-y', '-ss', String(t), '-i', path, '-frames:v', '1', '-an', '-vf', `scale=${CELL}:${CELL}:force_original_aspect_ratio=decrease`, '-q:v', '3', join(tmp, `${i + k}.jpg`)])));
    }
    if (!times.every((_, i) => existsSync(join(tmp, `${i}.jpg`)))) return null;
    const sheets = [];
    for (let first = 0; first < times.length; first += PER_SHEET) {
      const file = `${base}-${first / PER_SHEET + 1}.jpg`;
      await run('ffmpeg', ['-v', 'error', '-y', '-start_number', String(first), '-i', join(tmp, '%d.jpg'),
        '-vf', `tile=${COLS}x${PER_SHEET / COLS}:padding=8:color=black`, '-frames:v', '1', '-q:v', '3', file]);
      if (!existsSync(file)) return null;
      sheets.push({ file, times: times.slice(first, first + PER_SHEET) });
    }
    return sheets;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/**
 * 给每段 B 挑的候选,检查过、整理好。`segments`:这次要配的 B 段 [{ id, seconds }];
 * `lookup(path)`:素材库里这段素材的描述(没有就 null)。每段最多 3 个候选,第一个是默认用的。
 * → Map<段 id, { mood, options: [{ path, in, duration, why }] }>
 */
export function cleanPicks(picks, segments, lookup, taken = new Set()) {
  const out = new Map();
  if (!Array.isArray(picks)) return out;
  const need = new Map(segments.map((s) => [s.id, s.seconds]));
  /* 一个素材文件整条视频只用一次:别的段已经用了的(`taken`)不要;一段的几个候选是不同的文件 */
  const found = new Map();
  for (const p of picks) {
    if (!need.has(p?.id) || found.has(p.id)) continue;
    const options = [];
    for (const o of Array.isArray(p.options) ? p.options : []) {
      const e = typeof o?.path === 'string' ? lookup(o.path) : null;
      if (!e || taken.has(o.path) || options.some((x) => x.path === o.path)) continue;
      /* 图片:没有"从第几秒开始",整张就是画面,盖多久都够。duration 给 0,铺的时候按段的长短定(broll-ops.mjs) */
      if (isStill(o.path)) { options.push({ path: o.path, in: 0, duration: 0, why: text(o.why, 80) }); continue; }
      /* 开始得太晚、往后不够长:往前挪,素材本身不够长就从头用 */
      const at = round(Math.max(0, Math.min(Number(o.from) || 0, e.duration - need.get(p.id))));
      options.push({ path: o.path, in: at, duration: e.duration, why: text(o.why, 80) });
    }
    if (options.length) found.set(p.id, { mood: list(p.mood, 2, 8).filter((m) => MOODS.includes(m)), options });
  }
  /* 按段的先后定第一个(直接铺上的):前面的段用了的文件,后面的段换下一个候选;都被用了,这段不配 */
  const first = new Map();
  for (const { id } of segments) {
    const f = found.get(id)?.options.find((o) => ![...first.values()].includes(o.path));
    if (f) first.set(id, f.path);
  }
  for (const { id } of segments) {
    if (!first.has(id)) continue;
    const { mood, options } = found.get(id);
    const others = new Set([...first].filter(([k]) => k !== id).map(([, path]) => path));
    const mine = options.find((o) => o.path === first.get(id));
    out.set(id, { mood, options: [mine, ...options.filter((o) => o !== mine && !others.has(o.path))].slice(0, 3) });
  }
  return out;
}
