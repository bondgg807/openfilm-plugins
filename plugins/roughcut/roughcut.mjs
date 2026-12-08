#!/usr/bin/env node
// @ts-check
/**
 * `openfilm roughcut [片段id]`:把时间线上一条口播视频按它的转写粗剪——删掉重读、口头语、现场杂话,
 * 把句子之间的气口/停顿压短。一条命令一次改完:转写(离线 FunASR,结果缓存)→ 找该删的 → 算保留哪几段 →
 * editProjectFilm 落地。原片段变成第一段,后面几段是它的复制(同一文件,各自 `#t=`),同轨道后面的片段往前挪。
 *
 * 片段 id 不给:时间线上只有一条口播视频就用它,多条就列出来让你挑。
 *   --script <文件>   口播的原始文案(.txt),用来校对认错的字、认出文案外的话,更准
 *   --pause <秒>      句子之间留多长的停顿,0.1 / 0.2 / 0.3,默认 0.2
 *   --all             把所有删除建议都采纳(默认只采纳把握大的;停顿/气口一向都剪)
 *   --dry-run         只算、打印方案,不改工程
 *
 * 工程根从 OPENFILM_PROJECT 拿。转写环境见同目录 SKILL.md(ROUGHCUT_PYTHON / MODELSCOPE_CACHE)。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILM_FILE } from '../../src/film-doc.mjs';
import { EditError, readProjectFilm, editProjectFilm } from '../../studio/server/film.mjs';
import { inProject } from '../../studio/server/files.mjs';
import { DEFAULT_PAUSE, PAUSES, findItems, planCuts } from './plan.mjs';
import { buildOps, clipRange, filmTime } from './cut-ops.mjs';
import { transcribe } from './transcribe.mjs';

const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

const USAGE = `openfilm roughcut [clip-id]

  Rough-cuts one talking-head video on the timeline by its transcript: drops retakes, fillers and
  on-set chatter, and shortens the breath gaps between sentences. One command, applied at once.

  --script <file>   the script that was read (a .txt), to proofread and spot off-script talk
  --pause <seconds> gap left between sentences: 0.1 / 0.2 / 0.3 (default 0.2)
  --all             take every cut suggestion (default: only the confident ones; pauses always go)
  --dry-run         work out the plan and print it, change nothing`;

/** 时间线上的口播视频片段(排掉从视频拆出来的纯音频片段)。→ [{ clip, track, locked }] */
export const videoClips = (value) => (value?.tracks ?? []).flatMap((track, t) => (track.clips ?? [])
  .filter((c) => typeof c.src === 'string' && VIDEO.test(c.src) && !c.sound)
  .map((c) => ({ clip: c, track: t, locked: Boolean(track.locked) })));

/**
 * 时间线上可粗剪的口播视频,给面板选。→ [{ id, src, locked, length }](length:成片里的秒,量不出来是 null)。
 * @param {string} root
 */
export async function listClips(root) {
  const current = await readProjectFilm(root);
  if (!current.value) return [];
  const facts = (await import('../../src/host.mjs')).mediaFacts;
  const out = [];
  for (const { clip, locked } of videoClips(current.value)) {
    const file = (await facts(sourceOf(root, clip)))?.duration ?? 0;
    const [in0, out0] = clipRange(clip, file || Infinity);
    const length = Number.isFinite(out0) ? Math.round((out0 - in0) / Number(clip.speed ?? 1) * 10) / 10 : null;
    out.push({ id: clip.id, src: clip.src, locked, length });
  }
  return out;
}

const pauseOf = (v) => (PAUSES.includes(Number(v)) ? Number(v) : DEFAULT_PAUSE);
/* a clip's src may be a link record (big media kept in place, .film/media-links.json): inProject follows it */
const sourceOf = (root, clip) => {
  if (isAbsolute(clip.src)) return clip.src;
  return inProject(root, clip.src) ?? resolve(root, clip.src);
};
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/**
 * 粗剪工程 `root` 里的一条口播视频。`clipId` 不给就自动挑(只有一条时)或报错列出候选。
 * @param {string} root
 * @param {{ clipId?: string, script?: string, pause?: number, all?: boolean, dryRun?: boolean,
 *   onStage?: (s: string) => void }} [opts]
 * @returns {Promise<{ clipId: string, stats: object, cuts: any[], pieces: number, removed: number,
 *   warnings: string[], dryRun: boolean }>}
 */
export async function roughcut(root, { clipId, script = '', pause, all = false, dryRun = false, onStage = () => {} } = {}) {
  const current = await readProjectFilm(root);
  if (!current.value) throw new Error(current.problems?.join('\n') || `${FILM_FILE} 读不出来`);
  const clips = videoClips(current.value);
  if (!clips.length) throw new Error('时间线上没有口播视频片段');

  let found;
  if (clipId) {
    found = clips.find((c) => c.clip.id === clipId);
    if (!found) throw new Error(`时间线上找不到片段「${clipId}」。口播视频有:${clips.map((c) => c.clip.id).join('、')}`);
  } else if (clips.length === 1) {
    found = clips[0];
  } else {
    throw new Error(`时间线上有 ${clips.length} 条口播视频,挑一条:\n${clips.map((c) => `  ${c.clip.id}  (${c.clip.src})`).join('\n')}`);
  }
  if (found.locked) throw new Error('这个片段所在的轨道锁住了,先解锁再粗剪');

  const video = sourceOf(root, found.clip);
  if (!existsSync(video)) throw new Error(`找不到视频文件:${found.clip.src}`);
  const transcript = await transcribe(root, video, onStage);
  if (!transcript.words?.length) throw new Error('这段视频里没有识别到说话');

  /* 文件真正的长度:转写按音频算,可能比文件长一点,切到文件外 Studio 画不出来 */
  const facts = (await import('../../src/host.mjs')).mediaFacts;
  const file = (await facts(video))?.duration ?? 0;
  const length = file > 0 ? Math.min(file, transcript.duration) : transcript.duration;
  const range = clipRange(found.clip, length);

  const items = findItems(transcript, range, script);
  const on = new Set(items.filter((it) => all || it.on).map((it) => it.id));
  const plan = planCuts(transcript, range, items, on, pauseOf(pause));
  const { ops, pieces, removedFilm, warnings } = buildOps(current.value, found.clip.id, plan.keeps, length);
  const at = (s) => filmTime(found.clip, s);
  const cuts = plan.cuts.map((c) => ({ reason: c.reason, kind: c.kind, start: at(c.start), end: at(c.end) }));
  const result = { clipId: found.clip.id, stats: plan.stats, cuts, pieces: pieces.length,
    removed: removedFilm ?? plan.stats.removed, warnings, dryRun };
  if (dryRun) return result;

  await editProjectFilm(root, current.rev, ops);
  return result;
}

/** 读文案文件(--script);读不出来当没给。 */
const readScriptFile = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); return 0; }
  const root = process.env.OPENFILM_PROJECT;
  if (!root) { console.error(`openfilm roughcut: run it in a film's folder (one with ${FILM_FILE}).`); return 1; }

  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') opts.all = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--script') opts.script = readScriptFile(argv[++i]);
    else if (a === '--pause') opts.pause = Number(argv[++i]);
    else if (a.startsWith('-')) { console.error(`openfilm roughcut: unknown option ${a}`); return 1; }
    else rest.push(a);
  }
  if (rest.length > 1) { console.error('openfilm roughcut: name at most one clip id'); return 1; }
  opts.clipId = rest[0];
  opts.onStage = (s) => console.error(`  ${s}…`);

  try {
    const r = await roughcut(root, opts);
    const s = r.stats;
    console.log(`${r.dryRun ? '方案(未改)' : '已粗剪'} ${r.clipId}:${fmt(s.source)} → ${fmt(s.output)}(删 ${s.removed}s,${r.pieces} 段)`);
    console.log(`  重读 ${s.retakes} · 口头语 ${s.fillers} · 现场 ${s.cues} · 文案外 ${s.offscript} · 停顿 ${s.pauses}(${s.pauseSeconds}s)`);
    if (r.dryRun) for (const c of r.cuts) console.log(`  剪 ${fmt(c.start)}–${fmt(c.end)}  ${c.reason}`);
    for (const w of r.warnings) console.log(`  ⚠ ${w}`);
    return 0;
  } catch (e) {
    if (!(e instanceof EditError) && !(e instanceof Error)) throw e;
    console.error(`openfilm roughcut: ${e.message}`);
    return 1;
  }
}

/* 只在被当命令直接跑时执行;被 server.mjs import 时不跑。realpathSync 包一层:argv[1] 不是可解析路径时
   (studio 进程里常见)返回空而不抛,import 不会因此崩。 */
const realOf = (p) => { try { return realpathSync(p); } catch { return ''; } };
if (process.argv[1] && realOf(process.argv[1]) && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) process.exitCode = await main();
