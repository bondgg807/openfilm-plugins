// @ts-check
/**
 * 风格库(手动攒的,不是自动分析):一条条"风格",每条挂几张参考图/视频,每张自己写一行注释(颜色、
 * 排布、怎么用画面表达文案、怎么动——不建规则表,AI 生成时直接读这些图/注释,不走这个插件管)。
 * 跟 broll-library(素材库)是两个独立系统,不共享代码、不共享存储:那边是"选文件夹,AI 自动分析里面
 * 所有素材";这边是用户手动一条条建、手动传参考、手动写注释,不调用任何 AI。
 *
 * 存储跟 broll 平行:<studioHome>/styles/styles.json(索引)+ <studioHome>/styles/<styleId>/<refId>.<ext>
 * (参考文件原样复制进来,不是外部路径的引用)+ <studioHome>/styles/<styleId>/thumbs/<refId>.jpg(缩略图
 * 缓存,ffmpeg 生成,按文件 mtime 判断要不要重做)。
 */
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeAtomic } from '../../studio/server/atomic.mjs';

const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const STILL = /\.(jpe?g|png|webp|avif|gif|bmp)$/i;

/** 风格库自己的数据根目录:<studioHome>/styles/(跟 broll/ 平行,见 roughcut/broll-db.mjs 同样的取法)。 */
const dataDir = () => join(process.env.OPENFILM_HOME || join(homedir(), '.openfilm'), 'styles');
const indexFile = () => join(dataDir(), 'styles.json');
const styleDir = (styleId) => join(dataDir(), styleId);
const thumbsDir = (styleId) => join(styleDir(styleId), 'thumbs');

const newId = (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`;

/** 读索引;文件没有或坏了当空库(不抛错,第一次用的时候文件本来就不存在)。 */
function readIndex() {
  try {
    const parsed = JSON.parse(readFileSync(indexFile(), 'utf8'));
    return Array.isArray(parsed?.styles) ? parsed.styles : [];
  } catch { return []; }
}

/** 写索引,原子写(并发/半路崩了不会把文件写坏,同 project-settings.mjs 的用法)。 */
async function writeIndex(styles) {
  mkdirSync(dataDir(), { recursive: true });
  await writeAtomic(indexFile(), `${JSON.stringify({ styles }, null, 2)}\n`);
}

/** 按文件名分类:视频/图片/不认(不认的调用方自己报错,不在这里抛)。 */
function kindOf(filename) {
  if (VIDEO.test(filename)) return 'video';
  if (STILL.test(filename)) return 'still';
  return null;
}

const extOf = (filename) => (filename.includes('.') ? filename.slice(filename.lastIndexOf('.') + 1).toLowerCase() : '');

/** 风格库索引文件的绝对路径(给 vTask 打包任务时告诉 agent 去哪读)。 */
export const stylesIndexFile = () => indexFile();

/** 库里所有风格(含每条参考的 id/kind/ext/note,不含文件字节)。 */
export function listStyles() {
  return { styles: readIndex() };
}

function findStyle(styles, id) {
  const style = styles.find((s) => s.id === id);
  if (!style) throw new Error('这个风格不在了');
  return style;
}

/** 新建一条风格(名字可以留空,之后改名)。 */
export async function createStyle(name) {
  const styles = readIndex();
  const style = { id: newId('st'), name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : '未命名风格', createdAt: Date.now(), updatedAt: Date.now(), refs: [] };
  styles.push(style);
  await writeIndex(styles);
  return { style };
}

/** 改名。 */
export async function renameStyle(id, name) {
  const styles = readIndex();
  const style = findStyle(styles, id);
  if (typeof name !== 'string' || !name.trim()) throw new Error('名字不能是空的');
  style.name = name.trim().slice(0, 80);
  style.updatedAt = Date.now();
  await writeIndex(styles);
  return { style };
}

/** 删掉整条风格(连带它的参考文件和缩略图文件夹)。 */
export async function deleteStyle(id) {
  const styles = readIndex();
  findStyle(styles, id);
  const kept = styles.filter((s) => s.id !== id);
  await writeIndex(kept);
  rmSync(styleDir(id), { recursive: true, force: true });
  return { ok: true };
}

/**
 * 加一张参考图/视频:按文件名分类,存文件,索引里加一条。
 * @param {string} styleId @param {{ filename: string, bytes: Buffer }} file
 */
export async function addRef(styleId, { filename, bytes }) {
  const styles = readIndex();
  const style = findStyle(styles, styleId);
  const kind = kindOf(filename);
  if (!kind) throw new Error(`认不出这个文件类型:${filename}(只收图片和视频)`);
  const ext = extOf(filename);
  const ref = { id: newId('rf'), kind, ext, note: '', addedAt: Date.now() };
  mkdirSync(styleDir(styleId), { recursive: true });
  writeFileSync(join(styleDir(styleId), `${ref.id}.${ext}`), bytes);
  style.refs.push(ref);
  style.updatedAt = Date.now();
  await writeIndex(styles);
  return { ref };
}

function findRef(style, refId) {
  const ref = style.refs.find((r) => r.id === refId);
  if (!ref) throw new Error('这张参考不在了');
  return ref;
}

/** 删一张参考图/视频(连带它的文件和缩略图缓存)。 */
export async function removeRef(styleId, refId) {
  const styles = readIndex();
  const style = findStyle(styles, styleId);
  const ref = findRef(style, refId);
  style.refs = style.refs.filter((r) => r.id !== refId);
  style.updatedAt = Date.now();
  await writeIndex(styles);
  rmSync(join(styleDir(styleId), `${refId}.${ref.ext}`), { force: true });
  rmSync(join(thumbsDir(styleId), `${refId}.jpg`), { force: true });
  return { ok: true };
}

/** 改一张参考图的注释(颜色/排布/怎么动,随便写)。 */
export async function setRefNote(styleId, refId, note) {
  const styles = readIndex();
  const style = findStyle(styles, styleId);
  const ref = findRef(style, refId);
  ref.note = typeof note === 'string' ? note.slice(0, 2000) : '';
  style.updatedAt = Date.now();
  await writeIndex(styles);
  return { ref };
}

/** 跑 ffmpeg,拿退出码(失败抛错带 stderr),仿 broll-library/library.mjs 的 run()。 */
function run(cmd, args) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err = (err + String(d)).slice(-2000); });
    child.once('error', fail);
    child.once('exit', (code) => (code === 0 ? done() : fail(new Error(`${cmd} ${args.join(' ')}\n${err.trim() || `退出,代码 ${code}`}`))));
  });
}

const THUMB_W = 320;

/** 跑 ffprobe 拿时长(秒);读不出来就是 0(调用方当没有时长处理)。 */
function probeDuration(path) {
  return new Promise((done) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.once('error', () => done(0));
    child.once('exit', () => done(Number(out.trim()) || 0));
  });
}

/**
 * 一张参考的原始文件绝对路径(不是缩略图字节)。"生成V"打包任务给聊天框用:那边真正读文件的是聊天框里的
 * agent 自己(用 Read/Bash),不能只给它一张压缩过的缩略图,必须是这个路径。
 * @param {string} styleId @param {string} refId @returns {string}
 */
export function fileFor(styleId, refId) {
  const { styles } = listStyles();
  const style = findStyle(styles, styleId);
  const ref = findRef(style, refId);
  const path = join(styleDir(styleId), `${refId}.${ref.ext}`);
  if (!existsSync(path)) throw new Error('文件不在了');
  return path;
}

/**
 * 一张参考的缩略图(JPEG 字节):图片原图缩小;视频截一帧(时长 20%处,太短就截第 0 帧,避免开头常见的
 * 黑场/过渡)。缓存在 thumbs/,文件没改过直接用缓存。
 * @param {string} styleId @param {string} refId @returns {Promise<Buffer>}
 */
export async function thumbFor(styleId, refId) {
  const { styles } = listStyles();
  const style = findStyle(styles, styleId);
  const ref = findRef(style, refId);
  const src = join(styleDir(styleId), `${refId}.${ref.ext}`);
  if (!existsSync(src)) throw new Error('文件不在了');
  const srcStat = statSync(src);
  const cache = join(thumbsDir(styleId), `${refId}.jpg`);
  if (existsSync(cache) && statSync(cache).mtimeMs >= srcStat.mtimeMs) return readFileSync(cache);

  mkdirSync(thumbsDir(styleId), { recursive: true });
  if (ref.kind === 'still') {
    await run('ffmpeg', ['-v', 'error', '-y', '-i', src, '-frames:v', '1', '-vf', `scale=${THUMB_W}:-2:force_original_aspect_ratio=decrease`, '-q:v', '4', cache]);
  } else {
    const duration = await probeDuration(src);
    const at = duration > 0.4 ? duration * 0.2 : 0;
    await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', src, '-frames:v', '1', '-an', '-vf', `scale=${THUMB_W}:-2:force_original_aspect_ratio=decrease`, '-q:v', '4', cache]);
  }
  if (!existsSync(cache)) throw new Error('截不出缩略图');
  return readFileSync(cache);
}
