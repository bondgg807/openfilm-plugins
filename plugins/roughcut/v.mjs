// @ts-check
/**
 * 配 V 的命令内核:读标了 V 的句子,AI 两段式生成画面(先分段判断逻辑角色+选风格参考,再按参考生成
 * page 代码)铺到时间线。跟配 B(broll.mjs 的 matchAndLay)结构基本对称,核心差异是 V 没有现成素材
 * 可挑——film.html 的 clip 只能是 video/img/audio/page 四种之一,CSS 动效只能动已有画面的外层,
 * 画不出新内容,所以每段都要生成一个新的 page,不是从候选池里选。
 *
 * 重点词(v-emphasis-word-render-rule 记忆)在这里作为 V 生成的输入条件接进来,分两种情况:
 * 1. 重点词所在句子落在某段 V 的覆盖范围内:这个词传进那段 V 的生成 ctx(`pageText` 的
 *    `emphasis` 字段),让 AI 把它嵌进那段画面的设计本身当视觉焦点,不是另外叠一层。
 * 2. 没被任何 V 覆盖的重点词:单独生成一个透明背景的小 page(`emphasisText`),算出这个词
 *    大致的播放时长(句子总时长按字符位置线性插值,转写不到字级时间,这是近似),铺在时间线
 *    最顶层(`emphasisOps`,永远盖在 V/B/裸画面之上)。
 * 两种情况提交时机不同(见下面 `generateV` 末尾):V 画面先提交一次 editProjectFilm,重点词兜底
 * 段再读一次新状态、单独提交第二次——不合并成一批,因为 vOps/emphasisOps 各自基于同一份旧状态算
 * 轨道下标,合并执行会有下标错位的风险(复用现有轨道那条路径算的是旧下标,前一批插入新轨道会
 * 把它挤偏;新建轨道插在下标 0 那条路径不受影响,但复用路径不是总能保证安全,拆两次提交更稳)。
 *
 *   generateV(root, { clipId, script, styleId, askAgent, model, dryRun })  标了 V 的句子 → 生成画面 → 铺
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILM_FILE } from '../../src/film-doc.mjs';
import { readProjectFilm, editProjectFilm } from '../../studio/server/film.mjs';
import { inProject } from '../../studio/server/files.mjs';
import { pickSource, sentencesOf } from './broll.mjs';
import { adjacentRuns, BROLL_PREFIX, segmentSpan, sourceTimeAt, splitRun } from './broll-plan.mjs';
import { EMPHASIS_PREFIX, emphasisOps, V_PREFIX, vOps } from './v-plan.mjs';
import { genText, pageText, pageAgain, emphasisText, emphasisAgain } from './v-prompts.mjs';
import { listStyles, stylesIndexFile, thumbFor } from '../style-library/styles.mjs';

const round = (v) => Math.round(v * 1000) / 1000;
/* 生成的 page 代码安全上限(不是"写得好不好",只是别让异常长的回复拖垮后续流程) */
const MAX_PAGE = 300 << 10;
/* 结构校验不合规,带原因重问几次 */
const PAGE_RETRY = 1;
/* 打包任务文字(vTask)指给聊天框里 agent 看的两份权威依据的绝对路径:page/轨道的格式契约,V/重点词
   现在的轨道约定——指过去让它自己查,不在任务文字里整段转述,免得转述走样、跟真实代码脱节。 */
const SPEC_FILE = fileURLToPath(new URL('../../SPEC.md', import.meta.url));
const V_PLAN_FILE = fileURLToPath(new URL('./v-plan.mjs', import.meta.url));
const GUIDE_FILE = fileURLToPath(new URL('./v-guide.md', import.meta.url));

/** 紧挨着 `id` 这句前面(dir=-1)或后面(dir=1)那一句的文字,没有就是 undefined。 */
function contextOf(sentences, id, dir) {
  const i = sentences.findIndex((s) => s.id === id);
  return sentences[i + dir]?.text;
}

/** 重点词(句子 id + 字符范围)对应的原文:按码点切(跟 ui.js 拖选时用的单位一致),范围对不上
 *  这句现在的文字就是 undefined(sentencesOf 的 restoredWords 已经做过这层校验,这里是再兜底)。 */
function wordText(sentences, w) {
  const s = sentences.find((x) => x.id === w.id);
  if (!s) return undefined;
  const chars = [...s.text];
  if (w.to > chars.length) return undefined;
  return chars.slice(w.from, w.to).join('');
}

/** 重点词大致的播放时间区间:转写只给整句的起止,没有字级时间——按这个词在句子文字里的字符位置,
 *  在整句时长里线性插值(不是精确的字级时间,只是够用的近似:单独生成的强调效果不用卡到毫秒)。
 *  返回 { start, end }(绝对秒),句子对不上/取不到文字就是 null。 */
function wordSpan(sentences, w) {
  const s = sentences.find((x) => x.id === w.id);
  if (!s) return null;
  const chars = [...s.text];
  if (!chars.length || w.to > chars.length) return null;
  const dur = s.end - s.start;
  return { start: s.start + dur * (w.from / chars.length), end: s.start + dur * (w.to / chars.length) };
}

/** AI 回的文字里抽数组:从第一个 `[` 到最后一个 `]`,解析不出来或不是数组就是 null。 */
function parseArray(answer) {
  const from = answer.indexOf('['), to = answer.lastIndexOf(']');
  if (from < 0 || to <= from) return null;
  try { const v = JSON.parse(answer.slice(from, to + 1)); return Array.isArray(v) ? v : null; } catch { return null; }
}

/**
 * 生成的 page 代码合不合规(只挡结构性失败,不判断内容好坏,跟 style-library/analyze.mjs 的
 * cleanScan 同一个尺度):是不是字符串、非空、doctype 开头、含 window.film、长度不超限。
 * 合规返回 null,不合规返回给 AI 看的原因。
 */
function cleanPage(html) {
  if (typeof html !== 'string') return '回复不是文字';
  const trimmed = html.trim();
  if (!trimmed) return '回复是空的';
  if (!/^<!doctype html>/i.test(trimmed)) return '没有以 <!doctype html> 开头';
  if (!html.includes('window.film')) return '没找到 window.film';
  if (html.length > MAX_PAGE) return `太长了(${html.length} 字符,上限 ${MAX_PAGE})`;
  return null;
}

/**
 * 标了 V 的句子 → AI 两段式生成画面 → 铺。
 * @param {string} root
 * @param {{ clipId?: string, script?: string, styleId: string,
 *   askAgent: import('../../studio/server/get.mjs').AskAgent, model: { agent: string, options: Record<string, any> },
 *   dryRun?: boolean }} opts
 * @returns {Promise<{ placed: any[], skipped: any[], ops: number }>}
 */
export async function generateV(root, { clipId, script = '', styleId, askAgent, model, dryRun = false } = {}) {
  if (!askAgent) throw new Error('生成V要借聊天里 agent 的模型,现在没有能用的 agent');
  if (!model?.agent) throw new Error('没配生成V用哪个 agent/模型(插件 runtime.json 的 v 项)');
  if (!styleId) throw new Error('还没选用哪个风格生成');
  const { styles } = listStyles();
  const style = styles.find((s) => s.id === styleId);
  if (!style) throw new Error('这个风格不在了');
  const refs = style.refs.filter((r) => r.note?.trim());
  if (!refs.length) throw new Error('这个风格还没有带注释的参考,先去风格库写几条注释');

  const { sentences, segments, words, aTrack } = await sentencesOf(root, { clipId, script });
  const idx = (id) => sentences.findIndex((s) => s.id === id);
  const markedSet = new Set((segments ?? []).filter((s) => s.kind === 'V')
    .flatMap((s) => { const a = idx(s.from), b = idx(s.to); return a < 0 || b < 0 || b < a ? [] : sentences.slice(a, b + 1).map((x) => x.id); }));
  if (!markedSet.size) throw new Error('还没标哪几句要配 V');

  const runs = adjacentRuns(sentences, markedSet);
  if (!runs.length) throw new Error('标的句子都对不上现在的转写了(文案或素材换过?),重新读取句子再标');

  const index = new Map();
  runs.forEach((run, i) => run.ids.forEach((id) => index.set(id, i)));
  const task = {
    script: sentences.map((s) => s.text),
    runs: runs.map((run) => ({
      sentences: run.sentences.map((s) => ({ id: s.id, text: s.text })),
      before: contextOf(sentences, run.ids[0], -1),
      after: contextOf(sentences, run.ids[run.ids.length - 1], 1),
    })),
    catalog: refs.map((r, i) => ({ ref: i, kind: r.kind, note: r.note })),
  };

  const ask = genText(task);
  let proposed = parseArray(await askAgent(ask, undefined, model));
  if (!proposed) {
    proposed = parseArray(await askAgent(
      `上次回的不是纯 JSON 数组,重新回复——只回一个 JSON 数组,不要加别的话、不要用代码块包。\n\n${ask}`, undefined, model,
    ));
  }
  proposed ??= [];

  const byRun = new Map();
  for (const seg of proposed) {
    const i = index.get(seg?.from);
    if (i == null) continue;
    if (!byRun.has(i)) byRun.set(i, []);
    byRun.get(i).push(seg);
  }

  /* 每组校验 AI 分的段站不站得住(不重不漏、按顺序分完这组);站不住整组跳过 */
  const finalSegs = [];
  const runSkips = [];
  runs.forEach((run, i) => {
    const segs = byRun.get(i) ?? [];
    const split = splitRun(run, segs);
    if (!split) { runSkips.push({ id: run.ids[0], reason: 'AI 没给这组站得住的分段结果(句子对不上、漏了、顺序乱了),整组跳过' }); return; }
    const spans = split.map((seg) => segmentSpan(sentences, seg));
    for (let k = 0; k + 1 < spans.length; k++) {
      if (spans[k] && spans[k + 1] && spans[k].end > spans[k + 1].start) {
        const mid = round((spans[k].end + spans[k + 1].start) / 2);
        spans[k] = { ...spans[k], end: mid };
        spans[k + 1] = { ...spans[k + 1], start: mid };
      }
    }
    split.forEach((seg, k) => {
      const span = spans[k];
      if (!span) return;
      /* 这段覆盖的句子范围里,有没有人标的重点词(v-emphasis-word-render-rule:覆盖到的要嵌进这段
         画面本身当焦点,不是另外叠一层)——按句子下标落在 [seg.from, seg.to] 之间判断,一段可能
         覆盖好几句,每句最多一个重点词,理论上可能不止一个重点词落进同一段。 */
      const a = idx(seg.from), b = idx(seg.to);
      const covered = (words ?? []).filter((w) => { const i = idx(w.id); return i >= 0 && i >= a && i <= b; });
      finalSegs.push({ id: seg.from, from: seg.from, to: seg.to, kind: 'V', span, role: segs[k]?.role, ref: segs[k]?.ref, why: segs[k]?.why, seconds: round(span.end - span.start), coveredWords: covered });
    });
  });

  const current = await readProjectFilm(root);
  if (!current.value) throw new Error(current.problems?.join('\n') || 'film.html 读不出来');
  const stage = current.value.stage?.w && current.value.stage?.h ? current.value.stage : { w: 1920, h: 1080 };
  const vDir = join(root, 'v-pages');

  /* 阶段二:逐段按选中的参考生成 page 代码(每段独立一次 askAgent 调用,不批量塞进一次 JSON 回复——
     避免把整段 HTML 塞进 JSON 字符串转义的脆弱性)。 */
  const matchSkips = [];
  for (const seg of finalSegs) {
    const ref = refs[Number(seg.ref)];
    if (!ref) { matchSkips.push({ id: seg.id, reason: 'AI 没选出能用的参考' }); continue; }
    let images;
    try { images = [{ mimeType: 'image/jpeg', data: (await thumbFor(styleId, ref.id)).toString('base64') }]; }
    catch { matchSkips.push({ id: seg.id, reason: '选中的参考读不出缩略图' }); continue; }

    const emphasis = (seg.coveredWords ?? []).map((w) => wordText(sentences, w)).filter(Boolean);
    const ctx = {
      lines: seg.span ? sentences.slice(idx(seg.from), idx(seg.to) + 1).map((s) => s.text) : [],
      role: seg.role ?? '', why: seg.why ?? '', note: ref.note, seconds: seg.seconds, stage, emphasis,
    };
    let html = await askAgent(pageText(ctx), undefined, model, images);
    let reason = cleanPage(html);
    for (let tries = 1; reason && tries <= PAGE_RETRY; tries++) {
      html = await askAgent(pageAgain(reason, tries, ctx), undefined, model, images);
      reason = cleanPage(html);
    }
    if (reason) { matchSkips.push({ id: seg.id, reason: `生成的画面代码不合规(${reason})` }); continue; }

    seg.page = `v-pages/${seg.id}.html`;
    if (!dryRun) { mkdirSync(vDir, { recursive: true }); writeFileSync(join(vDir, `${seg.id}.html`), html); }
  }

  const laySegs = finalSegs.filter((s) => s.page);
  /* 这段覆盖到的重点词,只有在它覆盖的 V 真的生成出画面(进了 laySegs)才算"被覆盖"——V 生成失败
     被跳过的,它覆盖的重点词要落进下面的兜底,不能因为"曾经被某段 V 认领过"就白白漏掉。 */
  const coveredIds = new Set(laySegs.flatMap((s) => (s.coveredWords ?? []).map((w) => w.id)));
  const uncovered = (words ?? []).filter((w) => !coveredIds.has(w.id));

  /* 重点词兜底(v-emphasis-word-render-rule 的另一半):没被任何 V 覆盖的,单独生成一个透明背景
     小 page。不走两步判断角色选参考——这不是另起一段画面,只是给当时正在播的画面叠一个强调效果,
     给个选中风格的大致调子(带注释的参考 note 拼起来,截断)当参考就够,不用挑一张对应的参考。 */
  const emphasisNote = refs.map((r) => r.note).join('；').slice(0, 400);
  const emphSegs = [];
  const emphSkips = [];
  for (const w of uncovered) {
    const span = wordSpan(sentences, w);
    const text = wordText(sentences, w);
    if (!span || !text) { emphSkips.push({ id: w.id, reason: '句子对不上了(粗剪改过或文案换了),重新标一下重点词' }); continue; }
    if (!(span.end - span.start > 0.04)) { emphSkips.push({ id: w.id, reason: '这个重点词太短了' }); continue; }
    const sentence = sentences.find((s) => s.id === w.id)?.text ?? '';
    const ctx = { word: text, sentence, seconds: round(span.end - span.start), stage, note: emphasisNote };
    let html = await askAgent(emphasisText(ctx), undefined, model);
    let reason = cleanPage(html);
    for (let tries = 1; reason && tries <= PAGE_RETRY; tries++) {
      html = await askAgent(emphasisAgain(reason, tries, ctx), undefined, model);
      reason = cleanPage(html);
    }
    if (reason) { emphSkips.push({ id: w.id, reason: `生成的重点词强调效果不合规(${reason})` }); continue; }

    const page = `v-pages/w-${w.id}.html`;
    if (!dryRun) { mkdirSync(vDir, { recursive: true }); writeFileSync(join(vDir, `w-${w.id}.html`), html); }
    emphSegs.push({ id: w.id, page, span: { start: round(span.start), end: round(span.end) } });
  }

  if (!laySegs.length && !emphSegs.length) return { placed: [], skipped: [...runSkips, ...matchSkips, ...emphSkips], ops: 0 };

  /* 分两次提交,不合并成一批:vOps/emphasisOps 各自基于同一份旧状态算轨道下标,复用现有轨道那条
     路径算的是旧下标,要是合并一批执行,前一批插入新轨道会把它挤偏(新建轨道插在固定下标 0 那条
     路径不受影响,但复用路径不是总能保证安全)——V 画面先提交一次,重点词兜底段再读一次新状态、
     单独提交第二次,拆开避开这个风险。 */
  let vResult = { ops: [], placed: [], skipped: [] };
  if (laySegs.length) vResult = vOps(current.value, { segments: laySegs }, sentences, { aTrack });
  if (!dryRun && vResult.ops.length) await editProjectFilm(root, current.rev, vResult.ops);

  let eResult = { ops: [], placed: [], skipped: [] };
  if (emphSegs.length) {
    let filmForE = current;
    if (!dryRun && vResult.ops.length) filmForE = await readProjectFilm(root);
    if (!filmForE.value) {
      eResult = { ops: [], placed: [], skipped: emphSegs.map((s) => ({ id: s.id, reason: '铺完 V 画面后读工程文件失败,重点词强调效果没铺上,再点一次生成V' })) };
    } else {
      eResult = emphasisOps(filmForE.value, { segments: emphSegs });
      if (!dryRun && eResult.ops.length) await editProjectFilm(root, filmForE.rev, eResult.ops);
    }
  }

  return {
    placed: [...vResult.placed, ...eResult.placed],
    skipped: [...runSkips, ...matchSkips, ...emphSkips, ...vResult.skipped, ...eResult.skipped],
    ops: vResult.ops.length + eResult.ops.length,
  };
}

/**
 * 标了 V 的句子 → 打包成一段任务说明文字,交给聊天框里的 agent(真正有文件/命令行权限的那个,不是
 * askAgent)自己去看原始素材的真实画面、自己判断、自己写 page、自己编辑 film.html——不调用 askAgent,
 * 只整理信息、拼文字。结构照抄老 fork vfxBlocks/vtask 的思路(标了 V 的句子按挨不挨着分组,每组一段
 * 画面),不在这里用 AI 做阶段一那种再分段/选参考的判断,交给聊天框里的 agent 自己决定。跟 `generateV`
 * (两段式自动调用 AI、写 page、铺时间线)并列存在,不影响它,也不影响它的路由。
 * @param {string} root
 * @param {{ clipId?: string, script?: string, styleId: string }} opts
 * @returns {Promise<{ text: string }>}
 */
export async function vTask(root, { clipId, script = '', styleId } = {}) {
  if (!styleId) throw new Error('还没选用哪个风格生成');
  const { styles } = listStyles();
  const style = styles.find((s) => s.id === styleId);
  if (!style) throw new Error('这个风格不在了');
  const refs = style.refs.filter((r) => r.note?.trim());
  if (!refs.length) throw new Error('这个风格还没有带注释的参考,先去风格库写几条注释');

  const { sentences, segments, words, clipId: resolvedClipId, sourceDuration } = await sentencesOf(root, { clipId, script });
  const idx = (id) => sentences.findIndex((s) => s.id === id);
  const markedSet = new Set((segments ?? []).filter((s) => s.kind === 'V')
    .flatMap((s) => { const a = idx(s.from), b = idx(s.to); return a < 0 || b < 0 || b < a ? [] : sentences.slice(a, b + 1).map((x) => x.id); }));
  if (!markedSet.size) throw new Error('还没标哪几句要配 V');

  const runs = adjacentRuns(sentences, markedSet);
  if (!runs.length) throw new Error('标的句子都对不上现在的转写了(文案或素材换过?),重新读取句子再标');

  const current = await readProjectFilm(root);
  if (!current.value) throw new Error(current.problems?.join('\n') || 'film.html 读不出来');
  const { clip, pieces } = pickSource(current.value, resolvedClipId);
  const video = isAbsolute(clip.src) ? clip.src : (inProject(root, clip.src) ?? resolve(root, clip.src));
  const srcAt = (t) => sourceTimeAt(pieces, t, sourceDuration);

  const coveredSentenceIds = new Set();
  runs.forEach((run) => run.ids.forEach((id) => coveredSentenceIds.add(id)));

  const blocks = runs.map((run, i) => {
    const span = segmentSpan(sentences, { from: run.ids[0], to: run.ids[run.ids.length - 1] });
    const emphasis = (words ?? []).filter((w) => run.ids.includes(w.id)).map((w) => wordText(sentences, w)).filter(Boolean);
    return [
      `第 ${i + 1} 段(建议 id:${run.ids[0]}):`,
      `  成片时间轴第 ${span?.start ?? '?'} 秒到第 ${span?.end ?? '?'} 秒。`,
      '  段内每句(拆段时按这个算每段的起止):',
      ...run.sentences.map((s) => {
        const sp = sentences.find((x) => x.id === s.id);
        const st = sp ? segmentSpan(sentences, { from: s.id, to: s.id }) : null;
        return `    [${s.id}] ${st ? `${round(st.start)}~${round(st.end)}s` : '时间对不上'} ${JSON.stringify(s.text)}`;
      }),
      ...(emphasis.length ? [`  这几句里人工标了重点词:${emphasis.map((w) => `"${w}"`).join('、')}——嵌进这段画面设计本身当视觉焦点,不要另外叠一层。`] : []),
    ].join('\n');
  });

  /* 没被任何 V 段覆盖的重点词,单独给换算结果(跟 generateV 的兜底逻辑并行,但这里不生成画面,只报告) */
  const wordBlocks = (words ?? []).filter((w) => !coveredSentenceIds.has(w.id)).map((w) => {
    const text = wordText(sentences, w);
    const span = wordSpan(sentences, w);
    if (!text || !span) return null;
    const start = round(span.start), end = round(span.end);
    const srcStart = srcAt(start), srcEnd = srcAt(end - 0.02);
    const srcLine = srcStart != null && srcEnd != null
      ? `对应原始素材 ${srcStart} 秒到 ${srcEnd} 秒`
      : '换算不出对应的原始素材时间(落在粗剪切掉的空隙附近,自己核对一下)';
    return [
      `重点词(建议 id:${w.id}):"${text}"`,
      `  成片时间轴第 ${start} 秒到第 ${end} 秒。`,
    ].join('\n');
  }).filter(Boolean);

  /* 把每张参考的缩略图 base64 一起返回——ui.js 会把这些组成 StudioRef image,
     走顶层消息块传给 agent(不经 tool_result,能真正看到图片)。 */
  const refThumbs = await Promise.all(refs.map(async (r) => {
    try {
      const jpeg = await thumbFor(styleId, r.id);
      return { id: r.id, note: r.note, kind: r.kind, data: jpeg.toString('base64') };
    } catch { return null; }
  })).then((arr) => arr.filter(Boolean));

  const filmPath = join(root, FILM_FILE);
  const vDir = join(root, 'v-pages');

  const text = [
    '这是教育培训的产品推广视频。时间线上标了 V 的句子需要生成动效/重点视觉画面,另外几个重点词/短语需要',
    '单独的强调效果——自己看一眼原始素材的真实画面、自己判断怎么设计,不用回来问我,直接把 page 写出来、',
    '把 film.html 编辑好。',
    '',
    `项目目录:${root}`,
    `时间线:${filmPath}`,
    '',
    '## 标了 V 的句子(按时间先后,每段配一段画面)',
    '',
    blocks.join('\n\n'),
    '',
    ...(wordBlocks.length ? ['## 没被任何 V 段覆盖的重点词(单独生成强调效果,叠在当时正在播的画面上)', '', wordBlocks.join('\n\n'), ''] : []),
    `## 选中的风格:${style.name}`,
    '',
    `参考图已附在这条消息里(共 ${refThumbs.length} 张)。每张的注释和原始文件信息见 ${stylesIndexFile()}。`,
    '',
    `完整的写法指南(怎么选参考图、怎么按逻辑关系分段、五类关系对应的可视化手法)见 ${GUIDE_FILE},`,
    '开工前先读完,这是跟 SPEC.md 同级的强制依据,不是可选阅读。',
    '',
    '## 写法要求',
    '',
    `- 每段配一个独立的 page(html 文件),存进 ${vDir}(没有就新建),文件名用上面给的"建议 id"。page 的`,
    `  格式、\`window.film.frame(t)\` 的契约、"同一个 t 必须画出同一张画面"的要求,见 ${SPEC_FILE} 的第 2、`,
    '  3 节——这是强制契约,不是建议。',
    '- 重点词的强调效果,画布背景必须完全透明(不画满屏背景色/背景图),因为它会盖在当时正在播的画面之上,',
    '  只画这个词本身的强调效果(放大、描边、发光这类),没有文字的地方必须透明,能看见底下的画面。',
    `- page 写完之后,自己编辑 ${filmPath},把生成的画面插进时间线。轨道规则(照抄 ${V_PLAN_FILE} 现在的`,
    `  约定——V_PREFIX 是 \`${V_PREFIX}\`、EMPHASIS_PREFIX 是 \`${EMPHASIS_PREFIX}\`,B 画面(配B 铺的)是`,
    `  \`${BROLL_PREFIX}\` 开头):V 画面的 clip id 用 \`${V_PREFIX}\` 加建议 id,盖在人物口播画面之上`,
    `  (时间线上有 \`${BROLL_PREFIX}\` 开头的 B 画面就盖在它之上,新建轨道插在它上面;没有 B 就插在人物`,
    `  轨道上面);重点词的 clip id 用 \`${EMPHASIS_PREFIX}\` 加建议 id,永远插在时间线最顶层(不管 V、B`,
    '  还是裸口播画面之上都要看得见)。每种画面只留一套,时间线上已经有旧的同前缀 clip,铺之前先删掉。',
    '  clip 的 `src` 填 page 的相对路径(没有自己长度的 page 要带 `#t=0,这段的秒数`),`at` 填上面给的',
    '  成片时间轴起点,没有自己的位置/大小就整屏铺满,不用写 style。',
  ].join('\n');

  return { text, refThumbs };
}
