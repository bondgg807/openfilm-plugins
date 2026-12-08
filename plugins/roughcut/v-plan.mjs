/**
 * 配 V:生成好的 page 段 → Studio 编辑操作。结构照抄 broll-plan.mjs 的 brollOps,但 V 没有"素材本身
 * 多长"的约束(每段对应一个专门生成的 page,要多长生成多长),也不需要裁切画面(page 自己按 width/
 * height 布局)。V 概念上盖在 B 之上(重点强调跟着 V 画面走,V 画面本身又是最上层的视觉呈现),所以
 * 新建轨道时优先插在已有 B 轨道之上,没有 B 才退到人物轨道之上。
 *
 * `emphasisOps` 是重点词没被任何 V 画面覆盖时的兜底(v-emphasis-word-render-rule 记忆):这些是
 * 独立生成的透明背景小 page,要盖在最上面(不管 V、B 还是裸口播画面之上都看得见),所以永远插在
 * 时间线最顶层(轨道下标 0),跟 vOps 的"找现有轨道插在它上面"不是一个逻辑——重点词覆盖效果本来
 * 就该在所有画面之上,不需要相对 B/V 定位。
 *
 *   V_PREFIX          V 片段的 id 前缀(呼应老 fork 的 vfxBlocks 概念)
 *   EMPHASIS_PREFIX   重点词兜底片段的 id 前缀
 *   vOps(film, plan, sentences, { aTrack })   V 段 → Studio 编辑操作(studio/server/ops.mjs)
 *   emphasisOps(film, plan)                   重点词兜底段(已经是绝对时间)→ Studio 编辑操作
 */
import { BROLL_PREFIX, segmentSpan } from './broll-plan.mjs';

const round = (v) => Math.round(v * 1000) / 1000;

/** V 片段的 id 前缀:重新铺的时候,把这些换掉,别的不动。 */
export const V_PREFIX = 'vfx-';

/** 重点词兜底片段的 id 前缀:同上,重新铺的时候只换这些。 */
export const EMPHASIS_PREFIX = 'emph-';

/**
 * V 段 → Studio 编辑操作。`plan.segments`:这次要铺的 V 段(已经生成好 page,挂着 `page` 相对路径)。
 * 返回 { ops, placed: [{ id, start, end }], skipped: [{ id, reason }] }。
 * @param {{ tracks: any[] }} film @param {{ segments: any[] }} plan @param {any[]} sentences
 * @param {{ aTrack: number }} where
 */
export function vOps(film, plan, sentences, { aTrack }) {
  const ops = [];
  const placed = [];
  const skipped = [];
  /* 时间线上只留一套 V 画面:以前铺的都删掉,新的铺在 V 片段最多的那条轨道上;没有 V 轨道就找 B
     片段最多的那条,插在它上面;一个 B 轨道都没有才退到人物轨道上面——保证 V 始终盖在 B 之上。 */
  const isV = (c) => String(c.id).startsWith(V_PREFIX);
  const isB = (c) => String(c.id).startsWith(BROLL_PREFIX);
  let vTrack = -1, bTrack = -1;
  film.tracks.forEach((tr, i) => {
    const nv = tr.clips.filter(isV).length;
    if (nv && (vTrack < 0 || nv > film.tracks[vTrack].clips.filter(isV).length)) vTrack = i;
    const nb = tr.clips.filter(isB).length;
    if (nb && (bTrack < 0 || nb > film.tracks[bTrack].clips.filter(isB).length)) bTrack = i;
  });
  for (const tr of film.tracks) {
    if (!tr.clips.some(isV)) continue;
    if (tr.locked) throw new Error('V 画面那条轨道锁住了,先解锁再铺');
    for (const c of tr.clips) if (isV(c)) ops.push({ op: 'remove', clip: c.id });
  }

  const vs = plan.segments.filter((s) => s.kind === 'V').map((s) => ({ seg: s, span: s.span ?? segmentSpan(sentences, s) }));
  let made = false;
  for (const { seg, span } of vs.sort((x, y) => (x.span?.start ?? 0) - (y.span?.start ?? 0))) {
    if (!span) { skipped.push({ id: seg.id, reason: '句子对不上了(粗剪改过或文案换了),重新标一下' }); continue; }
    if (!seg.page) { skipped.push({ id: seg.id, reason: '还没生成画面' }); continue; }
    const use = span.end - span.start;
    if (!(use > 0.04)) { skipped.push({ id: seg.id, reason: '这段太短了' }); continue; }
    const clip = {
      id: `${V_PREFIX}${seg.id}`,
      src: seg.page,
      time: [0, round(use)],
      ...(round(span.start) ? { at: round(span.start) } : {}),
    };
    if (vTrack < 0 && !made) {
      /* 第一次铺:B 轨道的上面新建一条;没有 B 就退到人物轨道上面 */
      ops.push({ op: 'insert', clip, track: { insert: bTrack >= 0 ? bTrack : aTrack } });
      vTrack = bTrack >= 0 ? bTrack : aTrack;
    } else {
      ops.push({ op: 'insert', clip, track: vTrack });
    }
    made = true;
    placed.push({ id: seg.id, kind: 'V', start: span.start, end: round(span.start + use) });
  }
  return { ops, placed, skipped };
}

/**
 * 重点词兜底段(没被任何 V 画面覆盖,单独生成的透明背景小 page)→ Studio 编辑操作。跟 vOps 不是
 * 同一批段,独立调用,独立一条轨道,永远插在最顶层(轨道下标 0)——所以不需要 `aTrack`/`sentences`。
 * `plan.segments`:[{ id, page, span:{start,end} }](span 已经是绝对时间,不用 segmentSpan 现算)。
 * @param {{ tracks: any[] }} film @param {{ segments: any[] }} plan
 */
export function emphasisOps(film, plan) {
  const ops = [];
  const placed = [];
  const skipped = [];
  const isE = (c) => String(c.id).startsWith(EMPHASIS_PREFIX);
  let eTrack = -1;
  film.tracks.forEach((tr, i) => { if (tr.clips.some(isE)) eTrack = i; });
  for (const tr of film.tracks) {
    if (!tr.clips.some(isE)) continue;
    if (tr.locked) throw new Error('重点词那条轨道锁住了,先解锁再铺');
    for (const c of tr.clips) if (isE(c)) ops.push({ op: 'remove', clip: c.id });
  }

  let made = false;
  for (const seg of plan.segments.slice().sort((x, y) => (x.span?.start ?? 0) - (y.span?.start ?? 0))) {
    if (!seg.page || !seg.span) { skipped.push({ id: seg.id, reason: '还没生成画面' }); continue; }
    const use = seg.span.end - seg.span.start;
    if (!(use > 0.04)) { skipped.push({ id: seg.id, reason: '这段太短了' }); continue; }
    const clip = {
      id: `${EMPHASIS_PREFIX}${seg.id}`,
      src: seg.page,
      time: [0, round(use)],
      ...(round(seg.span.start) ? { at: round(seg.span.start) } : {}),
    };
    if (eTrack < 0 && !made) {
      /* 重点词效果永远在最上面,不管别的轨道怎么排——直接插在下标 0,不像 vOps 那样找别的轨道当参照 */
      ops.push({ op: 'insert', clip, track: { insert: 0 } });
      eTrack = 0;
    } else {
      ops.push({ op: 'insert', clip, track: eTrack });
    }
    made = true;
    placed.push({ id: seg.id, kind: 'E', start: seg.span.start, end: round(seg.span.start + use) });
  }
  return { ops, placed, skipped };
}
