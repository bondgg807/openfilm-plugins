// @ts-check
/**
 * 标记(铺设B 面板标的 B/V 段,逐句的重点词)的持久化:存 `.film/roughcut/segments.json`,跟
 * `broll-folders.mjs` 的落地惯例一致(root/.film/roughcut/...)。标记本来只活在面板内存里(刷新就
 * 丢),现在存盘是因为"生成V"按钮挂在另一个插件(style-library)的面板上,那边拿不到 roughcut 面板
 * 内存里的标记,必须有个盘上的落点才能跨插件读到。
 *
 * B/V 段连同"存的时候那批句子"的精简快照({id,first,last}[])一起存:转写结果可能变(ASR 不是
 * 确定性的,文案改了分句也会变),句子 id 对不上时,靠这份快照配合 broll-plan.mjs 的 `anchor()` 的
 * legacy 参数按字符位置回溯,标记跟着文字走,不会因为 id 变了就直接丢。
 *
 * 重点词(句子 id → 字符范围)按句子原文(不是 id)回溯:字符范围是对着那句话的文字算的,只要那句
 * 话的文字没变,范围就还有效,不需要 anchor() 那套"跨句子找重叠"的逻辑——这是比 B/V 段更简单的
 * 另一套回溯,直接比句子原文是否完全相同。
 *
 * 连带存一份当时用的文案(`script`):面板的文案输入框本身不存盘,重启后是空的——如果标记的时候
 * 框里贴过文案,断句走的是"按文案标点分";不存文案,重启后空框再读句子,断句退回"按识别标点分",
 * 两种断句结果经常不一样,句子变了,重点词按原文回溯直接找不到(B/V 段还能靠 anchor() 的字符位置
 * 重叠追过去,重点词那套更严格,断句一变基本必丢)。存文案就是为了让重启后重新断句用的还是同一份
 * 文案,句子跟存盘时一致,回溯才有意义。
 *
 * 连带存标记时选的口播源(`clipId`):时间线上有不止一条口播视频时,`sentencesOf` 不知道该挑哪条
 * 就会报错,必须指定。"铺设B"面板有下拉框选源,但"生成V"按钮在另一个插件(style-library)的面板里,
 * 没有这个下拉框——存下标记时选的源,"生成V"没传 clipId 时就退回用这个,不用在那边重新选一遍。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anchor } from './broll-plan.mjs';

const configFile = (root) => join(root, '.film', 'roughcut', 'segments.json');

/** 原样读盘:文件不存在或坏了当空(不抛错,第一次用的时候文件本来就不存在)。 */
function readRaw(root) {
  try {
    const v = JSON.parse(readFileSync(configFile(root), 'utf8'));
    return {
      segments: Array.isArray(v.segments) ? v.segments : [],
      words: Array.isArray(v.words) ? v.words : [],
      sentences: Array.isArray(v.sentences) ? v.sentences : null,
      script: typeof v.script === 'string' ? v.script : '',
      clipId: typeof v.clipId === 'string' ? v.clipId : '',
    };
  } catch { return { segments: [], words: [], sentences: null, script: '', clipId: '' }; }
}

/**
 * 存标记:B/V 段 + 重点词,连同当次句子(要带 text,重点词按原文回溯;要带 first/last,B/V 段
 * 的 anchor() legacy 回溯用)一起写盘。整体覆盖(不提供增删单条的接口——调用方本来就一直拿着
 * 完整的标记状态)。形状不对的项直接丢,不报错:这是标记面板自己产出的数据,没必要让格式问题
 * 卡住保存。
 * @param {string} root @param {any[]} segments @param {any[]} words
 * @param {{id:string, text:string, first:number, last:number}[]} sentences @param {string} [script] @param {string} [clipId]
 */
export function setSegments(root, segments, words, sentences, script = '', clipId = '') {
  const kept = (Array.isArray(segments) ? segments : [])
    .filter((s) => typeof s?.from === 'string' && s.from && typeof s?.to === 'string' && s.to && (s.kind === 'B' || s.kind === 'V'))
    .map((s) => ({ from: s.from, to: s.to, kind: s.kind }));

  const byId = new Map((Array.isArray(sentences) ? sentences : []).map((s) => [s.id, s]));
  const keptWords = (Array.isArray(words) ? words : [])
    .filter((w) => typeof w?.id === 'string' && Number.isInteger(w?.from) && Number.isInteger(w?.to) && w.from >= 0 && w.from < w.to && byId.has(w.id))
    .map((w) => ({ id: w.id, text: byId.get(w.id).text, from: w.from, to: w.to }));

  const snap = (Array.isArray(sentences) ? sentences : [])
    .filter((s) => typeof s?.id === 'string' && Number.isInteger(s.first) && Number.isInteger(s.last))
    .map((s) => ({ id: s.id, first: s.first, last: s.last }));

  mkdirSync(join(root, '.film', 'roughcut'), { recursive: true });
  writeFileSync(configFile(root), JSON.stringify({
    segments: kept, words: keptWords, sentences: snap,
    script: typeof script === 'string' ? script : '',
    clipId: typeof clipId === 'string' ? clipId : '',
  }, null, 2));
  return { segments: kept, words: keptWords };
}

/** 存过的文案原文(断句用,见上面模块注释);没存过是空字符串。 */
export function savedScript(root) {
  return readRaw(root).script;
}

/** 存过的口播源 clipId(时间线上不止一条源、又没法另外选源时退回这条,见上面模块注释);没存过是空字符串。 */
export function savedClipId(root) {
  return readRaw(root).clipId;
}

/**
 * 存过的 B/V 标记,跟过去现在这批句子(anchor,legacy 用存盘时的句子快照按字符位置回溯)。
 * @param {string} root @param {{id:string, first:number, last:number}[]} sentences
 * @returns {any[]}
 */
export function restoredSegments(root, sentences) {
  const { segments, sentences: old } = readRaw(root);
  if (!segments.length) return [];
  return anchor(segments, sentences, () => old).segments;
}

/**
 * 存过的重点词标记,跟过去现在这批句子:句子 id 还对得上就直接用;对不上(转写变了)就找文字
 * 完全一样的那句,范围跟过去;两边都找不到就丢(不强行猜)。范围超出那句现在的字数也丢——
 * 防御性检查,不该发生但别因为这个把下游渲染搞坏。
 * @param {string} root @param {{id:string, text:string}[]} sentences
 * @returns {{id:string, from:number, to:number}[]}
 */
export function restoredWords(root, sentences) {
  const { words } = readRaw(root);
  if (!words.length) return [];
  const byId = new Map(sentences.map((s) => [s.id, s]));
  const chars = (s) => [...s.text].length;
  const out = [];
  for (const w of words) {
    const direct = byId.get(w.id);
    if (direct && w.to <= chars(direct)) { out.push({ id: w.id, from: w.from, to: w.to }); continue; }
    const byText = sentences.find((s) => s.text === w.text && w.to <= chars(s));
    if (byText) out.push({ id: byText.id, from: w.from, to: w.to });
  }
  return out;
}
