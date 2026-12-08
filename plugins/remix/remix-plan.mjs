/**
 * 混剪:原始素材的逐字转写 → 整句(units) → 四个固定类别(开头/介绍老师/介绍产品/结尾)各挑一段连续的话。
 * 纯计算,不读写文件(读写在 remix.mjs)。
 *
 *   buildUnits(transcript, videoId)                 一条素材转写出的整句列表
 *   validateSelection(unitsByVideo, picks, opts)     AI 挑的结果站不站得住(硬性规则)
 *
 * 新规则(跟老 fork 的「自由挑句子拼本」不一样,2026-11 跟用户确认):
 *   1. 固定四类,不可配置:开头 / 介绍老师 / 介绍产品 / 结尾。
 *   2. 每类选一段连续的话,不能跳着选——用数组切片天然保证连续,不用再单独校验。
 *   3. 同一条原始视频,同一次混剪里最多给一个类别用(四类必须来自四条不同的视频)。
 *   4. 四段按顺序拼接,铺时间线时每类合成一个片段(stitch 里做,这里只管选得对不对)。
 */

export const CATEGORIES = ['open', 'teacher', 'product', 'end'];
export const CATEGORY_TITLE = { open: '开头', teacher: '介绍老师', product: '介绍产品', end: '结尾' };

const EPS = 1e-6;
const DEFAULT_SECONDS = [50, 80];
/* 断句:句号一类一定断,逗号一类够长才断(太短的半句并进下一句,配出来的类别别一句就切) */
const TERMINAL = /[。？！?!…]/;
const WEAK = /[，,、；;：:]/;
const SHORT = 4;
/* 一句话以这些词开头,说明接的是原视频里前面的话(指代、转折、递进、列举);放在一类的开头,语义会突然跳开。
 * 跟老 fork reorganize.py 的 CONTINUATION_STARTS 一样一份。 */
const CONTINUATION_STARTS = [
  '这', '那就', '那么', '那些', '那个', '那种', '那样', '它', '他', '她',
  '所以', '因此', '于是', '但', '可是', '不过', '然而', '而', '并且', '也', '另外', '同时',
  '然后', '接着', '再', '还有', '包括', '比如', '例如', '第二', '第三', '其次', '最后',
  '上面', '前面', '刚才', '刚刚',
];

function continuationStart(text) {
  const head = String(text ?? '').replace(/^[\s，,、“"'']+/, '');
  return CONTINUATION_STARTS.find((w) => head.startsWith(w)) ?? null;
}

function closeUnit(words, videoId, seq) {
  const text = words.map((w) => w.t + (w.p ?? '')).join('');
  return {
    id: `${videoId}#${seq}`,
    videoId,
    seq,
    start: words[0].s,
    end: words[words.length - 1].e,
    text,
    continues: continuationStart(text) != null,
  };
}

/**
 * 一条素材转写出的整句(按标点合并:句号一类一定切,逗号一类够长才切,太短的并进下一句)。
 * @param {{ words: { t: string, s: number, e: number, p?: string }[] }} transcript
 * @param {string} videoId
 * @returns {{ id: string, videoId: string, seq: number, start: number, end: number, text: string, continues: boolean }[]}
 */
export function buildUnits(transcript, videoId) {
  const words = transcript.words ?? [];
  const units = [];
  let cur = [];
  let len = 0;
  words.forEach((w, k) => {
    cur.push(w);
    len++;
    const p = w.p ?? '';
    const isLast = k === words.length - 1;
    if (TERMINAL.test(p) || (WEAK.test(p) && len >= SHORT) || isLast) {
      units.push(closeUnit(cur, videoId, units.length));
      cur = [];
      len = 0;
    }
  });
  return units;
}

/** 一个类别挑中的那一段,跨多条混剪去重用的 key(同一类别选了同一条视频的同一段,算重复)。 */
export const pickKey = (category, videoId, from, to) => `${category}|${videoId}|${from}|${to}`;

/**
 * AI 挑的四类结果站不站得住。`picks`: [{ category, videoId, from, to }](from/to 是 unit id)。
 * 每类选中的几个 unit 在 `unitsByVideo.get(videoId)` 里必须是连续一段(数组切片天然保证,顺序反了/
 * id 不存在直接判不合规)。
 * @param {Map<string, any[]>} unitsByVideo videoId → 该素材按时间顺序的 units
 * @param {{ category: string, videoId: string, from: string, to: string }[]} picks
 * @param {{ targetSeconds?: number, tolerance?: number, avoid?: Set<string> }} [opts] `avoid`:要生成好几条混剪时,
 *   前面几条已经用过的 pickKey,这一条不能跟它们一模一样(同一类别选了同一段)
 * @returns {{ ok: boolean, stats: any, problems?: string[] }}
 */
export function validateSelection(unitsByVideo, picks, { targetSeconds, tolerance = 0.1, avoid } = {}) {
  const problems = [];
  const byCategory = new Map((picks ?? []).map((p) => [p?.category, p]));
  const missing = CATEGORIES.filter((c) => !byCategory.get(c));
  if (missing.length) problems.push(`这几类没选到内容:${missing.map((c) => CATEGORY_TITLE[c]).join('、')}`);

  const resolved = new Map();  /* category → { videoId, units } */
  const videoUsedBy = new Map();  /* videoId → 第一个用它的 category */

  for (const category of CATEGORIES) {
    const pick = byCategory.get(category);
    if (!pick) continue;
    const units = unitsByVideo.get(pick.videoId);
    if (!units) { problems.push(`${CATEGORY_TITLE[category]}:视频「${pick.videoId}」不存在或还没转写`); continue; }
    const ia = units.findIndex((u) => u.id === pick.from);
    const ib = units.findIndex((u) => u.id === pick.to);
    if (ia < 0 || ib < 0 || ib < ia) {
      problems.push(`${CATEGORY_TITLE[category]}:选的句子对不上转写结果(句子不存在,或 from/to 顺序反了)`);
      continue;
    }
    const run = units.slice(ia, ib + 1);
    const already = videoUsedBy.get(pick.videoId);
    if (already) problems.push(`${CATEGORY_TITLE[category]}和${CATEGORY_TITLE[already]}用了同一条视频,同一次混剪里每条视频只能给一个类别用,换一条`);
    else videoUsedBy.set(pick.videoId, category);
    if (avoid?.has(pickKey(category, pick.videoId, pick.from, pick.to))) {
      problems.push(`${CATEGORY_TITLE[category]}这一段前面已经生成过的混剪用过了,换一段不一样的`);
    }
    const word = continuationStart(run[0].text);
    if (word) problems.push(`${CATEGORY_TITLE[category]}开头「${run[0].text.slice(0, 12)}」以"${word}"开头,接的是原视频里前面的话,不能放在这一类的开头`);
    resolved.set(category, { videoId: pick.videoId, units: run });
  }

  const total = [...resolved.values()].reduce(
    (sum, r) => sum + r.units.reduce((s, u) => s + Math.max(u.end - u.start, 0), 0), 0,
  );
  if (resolved.size === CATEGORIES.length) {
    const [lo, hi] = targetSeconds
      ? [targetSeconds * (1 - tolerance), targetSeconds * (1 + tolerance)]
      : [DEFAULT_SECONDS[0] * (1 - tolerance), DEFAULT_SECONDS[1] * (1 + tolerance)];
    if (!(total >= lo - EPS && total <= hi + EPS)) {
      problems.push(`总时长 ${total.toFixed(1)} 秒,要求 ${lo.toFixed(0)}-${hi.toFixed(0)} 秒${targetSeconds ? `(目标 ${targetSeconds} 秒)` : ''}`);
    }
  }

  const stats = {
    duration_seconds: Math.round(total * 10) / 10,
    categories: Object.fromEntries([...resolved.entries()].map(([c, r]) => [c, {
      videoId: r.videoId,
      from: r.units[0].id,
      to: r.units[r.units.length - 1].id,
      start: r.units[0].start,
      end: r.units[r.units.length - 1].end,
      text: r.units.map((u) => u.text).join(''),
    }])),
  };
  return problems.length ? { ok: false, problems, stats } : { ok: true, stats };
}
