// @ts-check
/**
 * 配 B 的命令内核:读口播、转写成句子给面板逐句点标 B、把标好的 B 段铺到时间线。跟粗剪同住一个插件,
 * 复用粗剪的 videoClips(口播视频片段)、transcribe(转写)、readProjectFilm/editProjectFilm。
 *
 *   listSources(root)                      时间线上的口播视频(面板选哪条配 B)→ [{ id, src, locked }]
 *   sentencesOf(root, { clipId, script })  那条口播转写成成片句子 → { clipId, aTrack, sentences:[{id,text,start,end}] }
 *   layBroll(root, { clipId, segments, script, files }) 标好的 B 段 → brollOps → editProjectFilm
 *
 * 口播被粗剪切成了很多段(clipId + clipId-rc2…,同一个 src):filmSentences 要吃这个源在时间线上的**所有**片段,
 * 才能把逐字映射到成片时间。素材分析状态/描述共用库在 <studioHome>/broll/broll.db(studioHome =
 * OPENFILM_HOME || ~/.openfilm),但"配素材并铺"从哪几个文件夹里挑,是这个项目自己选的(broll-folders.mjs,
 * 跟"素材库"抽屉那个全局文件夹是两件事——那边只管分析,不决定铺设范围)。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { FILM_FILE, isStill } from '../../src/film-doc.mjs';
import { readProjectFilm, editProjectFilm } from '../../studio/server/film.mjs';
import { inProject } from '../../studio/server/files.mjs';
import { videoClips } from './roughcut.mjs';
import { transcribe } from './transcribe.mjs';
import { filmSentences, segmentSpan, anchor, adjacentRuns, splitRun, brollOps, proofread } from './broll-plan.mjs';
import { brollDbPath, cleanPicks } from './broll-db.mjs';
import { autoText } from './broll-prompts.mjs';
import { projectVideos, foldersOf } from './broll-folders.mjs';
import { restoredSegments, restoredWords, savedScript, savedClipId } from './segments.mjs';

const sourceOf = (root, clip) => {
  if (isAbsolute(clip.src)) return clip.src;
  return inProject(root, clip.src) ?? resolve(root, clip.src);
};
const round = (v) => Math.round(v * 1000) / 1000;

export { brollDbPath };

/**
 * 时间线上可配 B 的口播视频(按 src 去重,每个源一条;粗剪切出来的多段算一条)。→ [{ id, src, locked }]
 * `id` 是这个源在时间线上第一段的 id(拿它当"选了哪条口播")。
 * @param {string} root
 */
export async function listSources(root) {
  const current = await readProjectFilm(root);
  if (!current.value) return [];
  const bySrc = new Map();
  for (const { clip, locked } of videoClips(current.value)) {
    if (!bySrc.has(clip.src)) bySrc.set(clip.src, { id: clip.id, src: clip.src, locked });
    else if (locked) bySrc.get(clip.src).locked = true;
  }
  return [...bySrc.values()];
}

/** 选中的口播源:clipId 指到的那条,或只有一条源时自动选。→ { clip, headSrc, pieces, aTrack }(pieces 同源全部片段) */
export function pickSource(value, clipId) {
  const all = videoClips(value);
  if (!all.length) throw new Error('时间线上没有口播视频片段');
  let head;
  if (clipId) {
    head = all.find((c) => c.clip.id === clipId);
    if (!head) throw new Error(`时间线上找不到片段「${clipId}」`);
  } else {
    const srcs = new Set(all.map((c) => c.clip.src));
    /* 这个报错是共用的(配B、生成V 都会走到这里),不点名哪个具体操作——"生成V"按钮在风格库插件
       的面板里,没有选源的下拉框,点名"配B"反而误导人(见 segments.mjs 的 savedClipId:正常情况
       这里会退回存过的源,不会报到这一步;报到这一步说明还没在"铺设B"面板里选过源存过) */
    if (srcs.size > 1) throw new Error(`时间线上有 ${srcs.size} 条口播视频,先去"铺设B"面板的下拉框选一条、读一次句子(选过之后会记住,下次不用再选)`);
    head = all[0];
  }
  const headSrc = head.clip.src;
  const pieces = value.tracks.flatMap((tr) => tr.clips).filter((c) => c.src === headSrc);
  return { clip: head.clip, headSrc, pieces, aTrack: head.track };
}

/**
 * 选中的口播转写成成片句子(给面板逐句点标 B)。口播的同源片段一起喂 filmSentences,粗剪剪掉的字不算。
 * 给了文案(script)按文案标点分句、再校对认错的字。
 * 返回的 `sentences` 带着 `first`/`last`(素材转写里第几个字,给 `.film/roughcut/segments.json`
 * 存快照用,见 segments.mjs 的 restoredSegments);`segments` 是存过的 B/V 标记跟过去现在这批句子
 * 的结果(没存过就是 []);`words` 是存过的重点词标记(句子 id + 字符范围),同样跟过去现在这批
 * 句子的结果(没存过就是 [])。
 *
 * 没给 `script` 就退回存过的那份(面板的文案输入框本身不存盘,重启后是空的;退回存过的文案,
 * 断句方式才能跟存盘时一致,重点词的回溯——比 B/V 段更严格,要求句子原文完全相同——才不会因为
 * 断句变了就丢,见 segments.mjs 模块注释)。返回的 `script` 是实际生效的文案(给了就是给的那份,
 * 没给就是存过的那份),调用方(server.mjs 的 /broll/sentences 路由)原样带给面板,面板把空的
 * 文案框回填成这份,下次存标记时就是同一份文案,不会来回跳。
 *
 * 没给 `clipId` 也一样退回存过的那份:时间线上有不止一条口播源时,"铺设B"面板靠下拉框选,但
 * "生成V"按钮在另一个插件(style-library)的面板里,没有选源的下拉框——退回存过的 clipId,
 * "生成V"才知道该用哪条源,不然会报"时间线上有几条口播视频"那个错(pickSource)。
 * `sourceDuration` 是这段素材本身的长度(转写出来的);换算成片时间回原始素材时间(`broll-plan.mjs`
 * 的 `sourceTimeAt`)要拿它当没写 `#t=` 的片段的兜底长度,见那个函数的调用方("生成V"打包任务用)。
 * @param {string} root
 * @param {{ clipId?: string, script?: string, onStage?: (s: string) => void }} [opts]
 * @returns {Promise<{ clipId: string, aTrack: number, sentences: any[], segments: any[], words: any[], script: string, sourceDuration: number, fixed?: number }>}
 */
export async function sentencesOf(root, { clipId, script, onStage = () => {} } = {}) {
  const current = await readProjectFilm(root);
  if (!current.value) throw new Error(current.problems?.join('\n') || `${FILM_FILE} 读不出来`);
  const { clip, pieces, aTrack } = pickSource(current.value, clipId || savedClipId(root));
  const video = sourceOf(root, clip);
  if (!existsSync(video)) throw new Error(`找不到视频文件:${clip.src}`);
  const transcript = await transcribe(root, video, onStage);
  if (!transcript.words?.length) throw new Error('这段视频里没有识别到说话');

  const effectiveScript = script || savedScript(root);
  let sentences = filmSentences(transcript, pieces, effectiveScript);
  let fixed;
  if (effectiveScript) { const pf = proofread(sentences, effectiveScript); sentences = pf.sentences; fixed = pf.fixed; }
  const segments = restoredSegments(root, sentences);
  const words = restoredWords(root, sentences);
  /* 面板只要这几样:id、文字、成片起止秒,加 first/last 给存盘快照用(anchor() 的 legacy 要靠它们回溯) */
  const slim = sentences.map((s) => ({ id: s.id, text: s.text, start: s.start, end: s.end, first: s.first, last: s.last, ...(s.heard ? { heard: s.heard } : {}) }));
  return { clipId: clip.id, aTrack, sentences: slim, segments, words, script: effectiveScript, sourceDuration: transcript.duration, ...(fixed ? { fixed } : {}) };
}

/**
 * 标好的 B 段铺到时间线。`segments`:[{ id, kind:'B', from, to, clip:{ path, in, duration } }](from/to 是句子 id)。
 * `files`:段 id → 项目里的素材相对路径(assets/broll/xx.mp4,图片 .jpg);由调用方先把素材复制进项目(server.mjs)。
 * 先存一个版本(撤销用),再 editProjectFilm。dryRun 只算 brollOps 不改。
 * @param {string} root
 * @param {{ clipId?: string, segments: any[], script?: string, files?: Record<string,string>, dryRun?: boolean }} opts
 * @returns {Promise<{ placed: any[], skipped: any[], ops: number }>}
 */
export async function layBroll(root, { clipId, segments = [], script = '', files = {}, dryRun = false } = {}) {
  const current = await readProjectFilm(root);
  if (!current.value) throw new Error(current.problems?.join('\n') || `${FILM_FILE} 读不出来`);
  const { clip, pieces, aTrack } = pickSource(current.value, clipId);
  const transcript = await transcribe(root, sourceOf(root, clip));
  const sentences = filmSentences(transcript, pieces, script);
  /* 句子若换了分法,标好的段按它盖的字跟过去 */
  const { segments: moved } = anchor(segments, sentences);
  const { ops, placed, skipped } = brollOps(current.value, { segments: moved }, sentences, files, { aTrack });
  if (dryRun || !ops.length) return { placed, skipped, ops: ops.length };
  await editProjectFilm(root, current.rev, ops);
  return { placed, skipped, ops: ops.length };
}

export { segmentSpan };

/**
 * 素材库里分析好的一段,给 AI 配素材用的样子(broll-prompts.mjs autoText 的 catalog 项)。`ref`:这段
 * 素材在这次 catalog 里的编号,AI 选素材时抄这个数字而不是抄路径——路径里文件夹名常有重复字(比如
 * "春春"),AI 抄长字符串容易漏抄一个字,抄出来的路径在库里查不到,这段就被当成"没有候选"白白跳过。
 * 数字不会抄错,配的时候再用这个编号换回真实路径(matchAndLay 里的 known[ref])。
 * `lib`:这段素材出自"通用库"(不属于哪个 IP 的空镜)还是 IP 自己的文件夹,讲产品的句子只能用后者。
 */
function catalogEntry(v, ref) {
  const n = v.note;
  const base = { ref, lib: v.general ? '通用' : 'IP', kind: n.kind, summary: n.summary, subjects: n.subjects, onScreen: n.onScreen, moods: n.moods, uses: n.uses, fits: n.fits, avoid: n.avoid };
  if (n.kind === '产品' && n.product) base.product = n.product;
  return v.still ? { ...base, still: true } : { ...base, duration: n.duration, shots: n.shots };
}

/** 紧挨着 `id` 这句前面(dir=-1)或后面(dir=1)那一句的文字,没有就是 undefined(JSON.stringify 会把这个键丢掉)。 */
function contextOf(sentences, id, dir) {
  const i = sentences.findIndex((s) => s.id === id);
  return sentences[i + dir]?.text;
}

/** AI 回的文字里抽数组:从第一个 `[` 到最后一个 `]`,解析不出来或不是数组就是 null。 */
function parseArray(answer) {
  const from = answer.indexOf('['), to = answer.lastIndexOf(']');
  if (from < 0 || to <= from) return null;
  try { const v = JSON.parse(answer.slice(from, to + 1)); return Array.isArray(v) ? v : null; } catch { return null; }
}

/**
 * 标了 B 的句子 → AI 一次 pass 按语义分段 + 配素材 → 挑中的素材复制进项目 `assets/broll/` → layBroll 铺。
 * `marked`:标了 B 的句子 id(Set 或数组,来自 sentencesOf 同一次转写结果,否则句子对不上)。
 * @param {string} root
 * @param {{ clipId?: string, script?: string, marked: Iterable<string>,
 *   askAgent: import('../../studio/server/get.mjs').AskAgent, model: { agent: string, options: Record<string, any> },
 *   dryRun?: boolean }} opts
 * @returns {Promise<{ placed: any[], skipped: any[], ops: number }>}
 */
export async function matchAndLay(root, { clipId, script = '', marked, askAgent, model, dryRun = false } = {}) {
  if (!askAgent) throw new Error('配素材要借聊天里 agent 的模型,现在没有能用的 agent');
  if (!model?.agent) throw new Error('没配配素材用哪个 agent/模型(插件 runtime.json 的 broll 项)');
  const markedSet = marked instanceof Set ? marked : new Set(marked ?? []);
  if (!markedSet.size) throw new Error('还没标哪几句要配 B');

  const { sentences, clipId: resolvedClipId } = await sentencesOf(root, { clipId, script });
  const runs = adjacentRuns(sentences, markedSet);
  if (!runs.length) throw new Error('标的句子都对不上现在的转写了(文案或素材换过?),重新读取句子再标');

  const videos = projectVideos(root);
  /* 图片(详情页、商品头图这种截图)暂时不拿来配 B,只配视频;素材库那边照样分析图片,以后要用再放开这一行 */
  const known = videos.filter((v) => v.status === 'done' && v.note && !v.still);
  const lookup = (path) => known.find((v) => v.path === path)?.note ?? null;
  if (!known.length) {
    const reason = foldersOf(root).length
      ? '这几个文件夹的素材还没分析,先去素材库分析素材'
      : '还没给这个项目选 B 素材文件夹(铺设B 面板里加一个)';
    return { placed: [], skipped: runs.map((run) => ({ id: run.ids[0], reason })), ops: 0 };
  }

  const index = new Map();
  runs.forEach((run, i) => run.ids.forEach((id) => index.set(id, i)));
  const task = {
    script: sentences.map((s) => s.text),
    runs: runs.map((run) => ({
      sentences: run.sentences.map((s) => ({ id: s.id, text: s.text })),
      before: contextOf(sentences, run.ids[0], -1),
      after: contextOf(sentences, run.ids[run.ids.length - 1], 1),
    })),
    catalog: known.map((v, i) => catalogEntry(v, i)),
  };

  const ask = autoText(task);
  let proposed = parseArray(await askAgent(ask, undefined, model));
  if (!proposed) {
    proposed = parseArray(await askAgent(
      `上次回的不是纯 JSON 数组,重新回复——只回一个 JSON 数组,不要加别的话、不要用代码块包。\n\n${ask}`, undefined, model,
    ));
  }
  proposed ??= [];

  /* 临时调试:把 AI 原始分段+判断(tone、mood、options 的 ref 和 why)连同 ref 对应的素材一起落盘,排查"配的太少"
     时不用再猜 AI 到底怎么判断的。跟 transcribe.mjs 缓存同一个落地惯例(root/.film/<插件>/...),排查完可以删。
     放在下面换路径、挡通用库之前,存的是 AI 原样回的。 */
  try {
    mkdirSync(join(root, '.film', 'roughcut'), { recursive: true });
    writeFileSync(join(root, '.film', 'roughcut', 'last-match-debug.json'),
      JSON.stringify({
        at: new Date().toISOString(), runs: task.runs, proposed,
        catalog: known.map((v, ref) => ({ ref, lib: v.general ? '通用' : 'IP', path: v.path })),
      }, null, 2));
  } catch { /* 调试用,写不进去不影响正常流程 */ }

  /* AI 选素材抄的是 catalog 里的编号(ref),不是路径(见 catalogEntry 的注释)——这里换回真实路径,
     后面 cleanPicks 还是按路径查库、按路径去重,这一层只是把"抄错字"这个风险挡在这一步。
     ref 不是数字、或者对不上 known 里的下标,这个候选就丢掉(等于 AI 没选出这个候选)。
     讲产品的句子(tone 是"正面")只能用 IP 自己文件夹的素材:AI 要是还挑了通用库的,在这里挡掉(prompt 里
     也写了,这是兜底);一个都没剩的段记在 ipOnly 里,跳过时给准确的原因,不说成"没找到合适的"。 */
  const byRef = (ref) => (ref == null || ref === '' ? undefined : known[Number(ref)]);
  const ipOnly = new Set();
  for (const seg of proposed) {
    if (!Array.isArray(seg?.options)) continue;
    const productTalk = String(seg.tone ?? '').includes('正面');
    const picks = seg.options.map((o) => ({ o, video: byRef(o?.ref) })).filter((x) => x.video);
    const kept = productTalk ? picks.filter((x) => !x.video.general) : picks;
    if (productTalk && picks.length && !kept.length) ipOnly.add(seg.from);
    seg.options = kept.map(({ o, video }) => ({ ...o, path: video.path }));
  }

  const byRun = new Map();
  for (const seg of proposed) {
    const i = index.get(seg?.from);
    if (i == null) continue;
    if (!byRun.has(i)) byRun.set(i, []);
    byRun.get(i).push(seg);
  }

  /* 每组校验 AI 分的段站不站得住(不重不漏、按顺序分完这组);站不住整组跳过,不拿半份瞎分的结果去铺画面 */
  const finalSegs = [];
  const runSkips = [];
  runs.forEach((run, i) => {
    const segs = byRun.get(i) ?? [];
    const split = splitRun(run, segs);
    if (!split) { runSkips.push({ id: run.ids[0], reason: 'AI 没给这组站得住的分段结果(句子对不上、漏了、顺序乱了),整组跳过' }); return; }
    const spans = split.map((seg) => segmentSpan(sentences, seg));
    /* 同一组内拆出来的相邻子段,中间那段停顿是两边一起借的(segmentSpan 只认"这段"和"下一句",不知道隔壁
       还有个同组的兄弟段也在借),借多了会重叠——在重叠部分的中点切开,两段各退一半,不切到字上 */
    for (let k = 0; k + 1 < spans.length; k++) {
      if (spans[k] && spans[k + 1] && spans[k].end > spans[k + 1].start) {
        const mid = round((spans[k].end + spans[k + 1].start) / 2);
        spans[k] = { ...spans[k], end: mid };
        spans[k + 1] = { ...spans[k + 1], start: mid };
      }
    }
    split.forEach((seg, k) => {
      const span = spans[k];
      if (span) finalSegs.push({ id: seg.from, from: seg.from, to: seg.to, span, mood: segs[k]?.mood, options: segs[k]?.options, seconds: round(span.end - span.start) });
    });
  });

  const picksIn = finalSegs.map((s) => ({ id: s.id, mood: s.mood, options: s.options }));
  const picked = cleanPicks(picksIn, finalSegs.map((s) => ({ id: s.id, seconds: s.seconds })), lookup);

  const files = {};
  const laySegments = [];
  const matchSkips = [];
  for (const seg of finalSegs) {
    const r = picked.get(seg.id);
    if (!r) {
      matchSkips.push({
        id: seg.id,
        reason: ipOnly.has(seg.from)
          ? '讲产品的句子只能用 IP 自己文件夹里的素材,AI 只挑到了通用库的,IP 文件夹里没有合适的'
          : '没找到合适的素材(情绪、内容都对得上的)',
      });
      continue;
    }
    const chosen = r.options[0];
    if (!dryRun) {
      const brollDir = join(root, 'assets', 'broll');
      mkdirSync(brollDir, { recursive: true });
      /* 同一句反复配(AI 每次给的候选素材扩展名大小写可能不一样,比如上次是 .MP4 这次是 .mp4):Windows
         同名不同大小写当一个文件,但目录项的大小写一旦定下来,换内容覆盖不一定跟着变——留着旧大小写,
         film.html 里新写的路径大小写就对不上,时间轴上的素材缺失检查是精确字符串比较(studio 的
         ProjectView.tsx `paths.has(b.src)`,不区分大小写归一化),会被误判成"找不到素材"(上游的 bug,
         不改上游代码,这边先把旧文件删掉再复制新的,保证目录项大小写总是跟刚写的一致)。 */
      for (const old of readdirSync(brollDir)) {
        if (basename(old, extname(old)) === seg.id) unlinkSync(join(brollDir, old));
      }
      copyFileSync(chosen.path, join(brollDir, `${seg.id}${extname(chosen.path)}`));
    }
    files[seg.id] = `assets/broll/${seg.id}${extname(chosen.path)}`;
    laySegments.push({ id: seg.id, kind: 'B', from: seg.from, to: seg.to, span: seg.span, clip: { path: chosen.path, in: chosen.in, duration: chosen.duration } });
  }

  if (!laySegments.length) return { placed: [], skipped: [...runSkips, ...matchSkips], ops: 0 };
  const laid = await layBroll(root, { clipId: resolvedClipId, segments: laySegments, script, files, dryRun });
  return { placed: laid.placed, skipped: [...runSkips, ...matchSkips, ...laid.skipped], ops: laid.ops };
}

