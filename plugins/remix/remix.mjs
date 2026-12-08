/**
 * 混剪的命令内核:列文件夹里的候选素材 → 全部转写 → 问 AI 挑「开头/介绍老师/介绍产品/结尾」四段 →
 * 校验 → 确认后铺到时间线(每类合成一个片段,不是按句子数铺一堆小片段)。
 *
 *   listSourceCandidates(folder)                 文件夹里能拿来混剪的视频 → [{ path, rel }]
 *   proposeAndValidate(root, opts)                转写全部 → 问 AI → 校验(不合规重试一次) → 预览
 *   stitch(root, { picks, track })                确认后铺时间线
 *
 * 跟「配 B」(roughcut/broll.mjs)一样的套路:一次 askAgent 调用 + 校验 + 不合规带着问题重试一次,
 * 不走老 fork「聊天里多轮推理跑命令行」的路子。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, extname, join, relative, sep } from 'node:path';
import { FILM_FILE } from '../../src/film-doc.mjs';
import { readProjectFilm, editProjectFilm } from '../../studio/server/film.mjs';
import { transcribe } from './transcribe.mjs';
import { CATEGORIES, CATEGORY_TITLE, buildUnits, pickKey, validateSelection } from './remix-plan.mjs';
import { proposeSplit } from './remix-prompts.mjs';

const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
/* 文件夹往下找几层、最多列多少个文件:跟素材库插件一样的扫描口径 */
const DEPTH = 3;
const MOST = 2000;
const round = (v) => Math.round(v * 1000) / 1000;

/** 文件夹里能拿来混剪的视频,往下 DEPTH 层,最多 MOST 个,按文件名排。 */
export function listSourceCandidates(folder) {
  if (!folder || !existsSync(folder)) return [];
  const out = [];
  const walk = (dir, depth) => {
    let names = [];
    try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names.sort((a, b) => a.name.localeCompare(b.name, 'zh'))) {
      if (out.length >= MOST || d.name.startsWith('.')) continue;
      const full = join(dir, d.name);
      if (d.isDirectory() && depth < DEPTH) walk(full, depth + 1);
      else if (d.isFile() && VIDEO.test(d.name)) out.push({ path: full, rel: relative(folder, full).split(sep).join('/') });
    }
  };
  walk(folder, 0);
  return out;
}

/** AI 回的文字里抽数组:从第一个 `[` 到最后一个 `]`,解析不出来或不是数组就是 null。 */
function parseArray(answer) {
  const from = answer.indexOf('['), to = answer.lastIndexOf(']');
  if (from < 0 || to <= from) return null;
  try { const v = JSON.parse(answer.slice(from, to + 1)); return Array.isArray(v) ? v : null; } catch { return null; }
}

/** 单条混剪:问一次 AI,不合规带着问题重试一次。avoid:前面几条已经用过的 pickKey,这条要换不一样的。 */
async function proposeOne(unitsByVideo, task, { askAgent, model, targetSeconds, avoid }) {
  const ask = proposeSplit(task);
  let picks = parseArray(await askAgent(ask, undefined, model));
  let result = picks ? validateSelection(unitsByVideo, picks, { targetSeconds, avoid }) : { ok: false, problems: ['AI 没回合规的 JSON 数组'] };

  if (!result.ok) {
    const retryAsk = [
      '上次挑的结果不合规,问题如下,请重新挑一遍(只回 JSON 数组,不要加别的话、不要用代码块包):',
      ...result.problems.map((p) => `- ${p}`),
      '',
      ask,
    ].join('\n');
    picks = parseArray(await askAgent(retryAsk, undefined, model));
    result = picks ? validateSelection(unitsByVideo, picks, { targetSeconds, avoid }) : { ok: false, problems: ['重试后 AI 还是没回合规的 JSON 数组'] };
  }
  return result;
}

/**
 * 转写全部候选素材 → 建 units → 问 AI 挑四类,生成 `count` 条混剪(每条互相不用一模一样的段) →
 * 校验(不合规把问题带回去重问一次)。不改时间线,只给预览。
 * @param {string} root
 * @param {{ paths: string[], targetSeconds?: number, count?: number, askAgent: Function, model: { agent: string, options: Record<string, any> }, onStage?: (s: string) => void }} opts
 * @returns {Promise<{ variants: { track: number, ok: boolean, text?: string, stats?: any, picks?: any[], problems?: string[] }[] }>}
 */
export async function proposeAndValidate(root, { paths, targetSeconds, count = 1, askAgent, model, onStage = () => {} } = {}) {
  if (!askAgent) throw new Error('挑文案要借聊天里 agent 的模型,现在没有能用的 agent');
  if (!model?.agent) throw new Error('没配混剪用哪个 agent/模型(插件 runtime.json 的 agent 项)');
  if (!paths?.length) throw new Error('没有候选素材');
  const n = Math.max(1, Math.trunc(count) || 1);

  const videos = [];
  const unitsByVideo = new Map();
  /* videoId 给 AI 当 key 抄:真实文件名常常是又长又夹杂中文、方括号的标题式文字(比如营销素材的命名),
     AI 原样抄的时候容易改写掉一两个字,抄错了查表就查不到——用短的不透明 id(v1、v2…),真实文件名
     只当 name 字段给它看,不参与匹配 */
  paths.forEach((path, i) => {
    if (!existsSync(path)) throw new Error(`找不到素材:${path}`);
    const videoId = `v${i + 1}`;
    onStage(`正在转写 ${basename(path)}`);
    videos.push({ videoId, path, name: basename(path) });
  });
  for (const v of videos) {
    const transcript = await transcribe(root, v.path, onStage);
    const units = buildUnits(transcript, v.videoId);
    unitsByVideo.set(v.videoId, units);
    v.units = units.map((u) => ({ id: u.id, text: u.text, duration: round(u.end - u.start) }));
  }
  if (videos.length < CATEGORIES.length) {
    throw new Error(`候选素材只有 ${videos.length} 条,混剪要四类各用一条不同的素材,至少要 ${CATEGORIES.length} 条`);
  }

  const pathByVideoId = new Map(videos.map((v) => [v.videoId, v.path]));
  const avoid = new Set();
  const variants = [];
  for (let track = 1; track <= n; track++) {
    const used = [...avoid].map((k) => { const [category, videoId, from, to] = k.split('|'); return { category, videoId, from, to }; });
    const task = { targetSeconds, videos: videos.map((v) => ({ videoId: v.videoId, name: v.name, units: v.units })), ...(used.length ? { used } : {}) };
    const result = await proposeOne(unitsByVideo, task, { askAgent, model, targetSeconds, avoid });

    if (!result.ok) { variants.push({ track, ok: false, problems: result.problems, stats: result.stats }); continue; }
    for (const c of CATEGORIES) { const cat = result.stats.categories[c]; avoid.add(pickKey(c, cat.videoId, cat.from, cat.to)); }
    const text = CATEGORIES.map((c) => result.stats.categories[c]?.text ?? '').join('');
    const resolvedPicks = CATEGORIES.map((c) => {
      const cat = result.stats.categories[c];
      return { category: c, videoId: cat.videoId, path: pathByVideoId.get(cat.videoId), start: cat.start, end: cat.end, text: cat.text };
    });
    variants.push({ track, ok: true, text, stats: result.stats, picks: resolvedPicks });
  }
  return { variants };
}

/**
 * 素材复制进 assets/remix/,文件名按 track+类别固定(不是按源文件名):同一个 track 重新铺时直接覆盖,
 * 不会像按源文件名去重那样越铺越堆(老 fork stitch.py 的去重只在单次调用内生效,每次点"铺到时间线"
 * 都会新复制一份)。
 */
function ensureAssetCopied(root, sourcePath, track, category) {
  const assetsDir = join(root, 'assets', 'remix');
  mkdirSync(assetsDir, { recursive: true });
  const dest = join(assetsDir, `${track}-${category}${extname(sourcePath)}`);
  copyFileSync(sourcePath, dest);
  return relative(root, dest).split(sep).join('/');
}

/**
 * 确认后铺时间线:每类的连续几句合成**一个** `<video>` 片段(不是按句子数铺多个小片段),四段按 1234
 * 顺序首尾相接铺在新建的一条轨道上(铺在最上面)。
 * @param {string} root
 * @param {{ picks: { category: string, path: string, start: number, end: number }[], track?: number }} opts
 */
export async function stitch(root, { picks, track = 1 } = {}) {
  if (!picks?.length) throw new Error('没有选好的四段,先生成文案');
  const current = await readProjectFilm(root);
  if (!current.value) throw new Error(current.problems?.join('\n') || `${FILM_FILE} 读不出来`);

  const ordered = CATEGORIES.map((c) => picks.find((p) => p.category === c)).filter(Boolean);
  if (ordered.length !== CATEGORIES.length) throw new Error('四类没有选全,不能铺');

  /* 片段 id 编进 track 序号和类别(跟 broll-plan.mjs 的 BROLL_PREFIX 一样的办法:film-doc.mjs 只认
     id/src/at/size/style 这些固定字段,写上任意 data-* 字段会被 clipTag 悄悄丢掉,不会真的写进 html) */
  const mark = `remix-${track}-`;
  let cursor = 0;
  const clips = ordered.map((p) => {
    const rel = ensureAssetCopied(root, p.path, track, p.category);
    const clip = {
      id: `${mark}${p.category}`,
      src: rel,
      time: [round(p.start), round(p.end)],
      at: round(cursor),
    };
    cursor += p.end - p.start;
    return clip;
  });

  /* 重复铺同一个 track 序号:先删掉这个序号上一次铺的片段,不碰别的序号或用户自己的轨道 */
  const ops = [];
  for (const tr of current.value.tracks) {
    for (const c of tr.clips) if (String(c.id).startsWith(mark)) ops.push({ op: 'remove', clip: c.id });
  }
  clips.forEach((clip, i) => {
    ops.push(i === 0 ? { op: 'insert', clip, track: { insert: 0 } } : { op: 'insert', clip, track: 0 });
  });

  await editProjectFilm(root, current.rev, ops);
  const placed = ordered.map((p, i) => ({ category: p.category, title: CATEGORY_TITLE[p.category], start: clips[i].at, end: round(clips[i].at + (p.end - p.start)) }));
  return { placed, track };
}
