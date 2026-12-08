/**
 * 粗剪:从一条口播的逐字转写里,找出该删的地方,算出保留哪几段。纯计算,不读文件、不起进程,改档位、改勾选
 * 时直接重算(转写由 roughcut/transcribe.py 做,一次)。和混剪(remix-pipeline)无关。
 *
 *   findItems(transcript, range, script?)  要逐条确认的删除建议:重读、口头语、现场对话、文案外的话
 *   planCuts(transcript, range, items, pause)  勾选的建议 + 停顿档位 → 删掉哪些时间、保留哪些时间
 *
 * transcript 是 transcribe.py 的输出:{ duration, frame, words: [{t, s, e, p?}], sentences: [{s, e, w: [i, j]}], energy }。
 * 时间都是素材文件自己的秒,range 是片段用到的那一段 [in, out]。
 *
 * 停顿:两个保留的字之间的空白(包括吸气、被删掉的字)压到 `pause` 秒,三档 0.1 / 0.2 / 0.3。空白里要留的
 * 那一点,前后各分一半;字的尾音、起音按音量往外多留一点,下刀落在最安静的那一帧,不切到字。
 */

export const PAUSES = Object.freeze([0.1, 0.2, 0.3]);
export const DEFAULT_PAUSE = 0.2;

/* 尾音、起音最多往空白里多留多少秒(FunASR 的字时间是 60ms 一格,字尾常常还有声音) */
const TAIL_MAX = 0.12;
const HEAD_MAX = 0.08;
/* 比静音高这么多 dB 算还在出声 */
const VOICE_DB = 14;
/* 空白至少要多出这么多秒才动刀,太碎的刀听不出差别,还容易有杂音 */
const MIN_CUT = 0.06;
/* 下刀点在前后这么多秒里找最安静的一帧 */
const SNAP = 0.03;
/* 整段开头、结尾留多少空白 */
const EDGE_KEEP = 0.15;

const TERMINAL = /[。？！?!…]/;
const STRONG_FILLERS = new Set(['嗯', '呃', '唔']);
const WEAK_FILLERS = new Set(['啊', '哦', '噢', '额', '诶', '欸', '哎']);
const FILLER_PHRASES = new Set(['那个', '就是说', '然后呢', '怎么说呢', '这个这个', '那个那个']);
/* 拍摄现场的话:喊重来、倒数、对摄影师说的 */
const CUE = /(重来|再来一遍|重新来|重新说|从头来|这段不要|剪掉|这句不要|三二一|一二三走|开拍|开始录|准备好了吗|说错了|不对不对)/;
/* 倒数开拍:它前面的都不是正片 */
const COUNTDOWN = /(三二一|一二三走|开拍|开始录)/;
/* 拍完收尾的话 */
const WRAP = /^(好|好嘞|好了|好的|行|行了|可以|可以了|ok|停|就这样|结束)+$/;
/* 正常的叠字(看看、试试、天天…),不算口吃 */
const DOUBLES = new Set([...'看试想说听走谈聊问找等写读练学刚常渐慢偷悄宝爸妈哥姐弟妹奶爷婆公星人个样处时事家天年月次遍点些轻好明清白满稳够早多']);

const KIND_RANK = { cue: 4, retake: 3, offscript: 2, filler: 1 };

/** 只留汉字、字母、数字,数字统一成汉字,用来比对。 */
export function plain(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[0-9]/g, (d) => '零一二三四五六七八九'[Number(d)])
    .replace(/幺/g, '一')
    .replace(/[^\p{Script=Han}a-z零一二三四五六七八九十百千万]/gu, '');
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) out.set(s.slice(i, i + 2), (out.get(s.slice(i, i + 2)) ?? 0) + 1);
  return out;
}

/** 两段话的相似度(0–1),按两个字一组比。 */
export function dice(a, b) {
  if (a === b) return a ? 1 : 0;
  if (a.length < 2 || b.length < 2) return 0;
  const left = bigrams(a);
  let hit = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const k = b.slice(i, i + 2);
    const n = left.get(k) ?? 0;
    if (n > 0) { hit++; left.set(k, n - 1); }
  }
  return (2 * hit) / (a.length + b.length - 2);
}

/** 这段话有多少落在文案里(0–1):两个字一组,在文案里出现过的比例。转写错一两个字只少一两组。 */
export function inScript(text, scriptGrams) {
  if (!scriptGrams || text.length < 2) return null;
  let hit = 0;
  for (let i = 0; i < text.length - 1; i++) if (scriptGrams.has(text.slice(i, i + 2))) hit++;
  return hit / (text.length - 1);
}

const commonPrefix = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; };
const round = (v) => Math.round(v * 1000) / 1000;

/** 片段范围里的字(序号),和按这些字重新截的句子。 */
function within(transcript, range) {
  const [from, to] = range;
  const words = transcript.words;
  const ids = [];
  for (let i = 0; i < words.length; i++) if (words[i].s >= from - 0.02 && words[i].e <= to + 0.02) ids.push(i);
  const inside = new Set(ids);
  const sentences = [];
  for (const s of transcript.sentences) {
    const w = [];
    for (let i = s.w[0]; i < s.w[1]; i++) if (inside.has(i)) w.push(i);
    if (w.length) sentences.push({ first: w[0], last: w[w.length - 1], text: plain(w.map((i) => words[i].t).join('')) });
  }
  return { ids, sentences };
}

/**
 * 喊重来之后,说话人从哪里重说:`next`(倒数后的第一句)开头的几个字,在 `since` 秒到 `before`(字序号)之间
 * 最后一次出现的地方。→ 那个字的序号,找不到 -1。先用 6 个字找,再 5、4、3 个。
 */
function restartPoint(words, ids, next, since, before) {
  const pool = ids.filter((i) => i < before && words[i].s >= since);
  let text = '';
  const at = [];
  for (const i of pool) {
    const p = plain(words[i].t);
    for (let c = 0; c < p.length; c++) at.push(i);
    text += p;
  }
  for (let n = Math.min(6, next.text.length); n >= 3; n--) {
    const pos = text.lastIndexOf(next.text.slice(0, n));
    if (pos >= 0) return at[pos];
  }
  return -1;
}

const textOf = (words, first, last) => words.slice(first, last + 1).map((w) => w.t + (w.p ?? '')).join('');
const gapBefore = (words, i) => (i > 0 ? words[i].s - words[i - 1].e : Infinity);
const gapAfter = (words, i) => (i < words.length - 1 ? words[i + 1].s - words[i].e : Infinity);

/**
 * 要人确认的删除建议。每条 { id, kind, reason, first, last, start, end, text, on, confidence }:
 * first/last 是字的序号(含),on 是默认勾不勾(把握大才勾)。
 * kind:retake 重读/读错重说,filler 口头语,cue 现场对话,offscript 文案外的话(给了文案才有)。
 * @param {{ words: any[], sentences: any[] }} transcript @param {[number, number]} range @param {string} [script]
 */
export function findItems(transcript, range, script = '') {
  const { words } = transcript;
  const { ids, sentences } = within(transcript, range);
  const scriptText = plain(script);
  const scriptGrams = scriptText.length >= 8 ? new Set(bigrams(scriptText).keys()) : null;
  const items = [];
  const add = (kind, first, last, reason, on, confidence) => {
    if (last < first) return;
    items.push({ kind, first, last, reason, on, confidence });
  };
  const scriptTwice = (text) => {
    if (!scriptText || text.length < 2) return false;
    const at = scriptText.indexOf(text);
    return at >= 0 && scriptText.indexOf(text, at + 1) >= 0;
  };

  const [from, to] = range;
  /* 开拍前:片段前段里第一次倒数("三二一走"),它和它前面的都是现场的话 */
  const opening = sentences.findIndex((s) => s.text.length <= 14 && COUNTDOWN.test(s.text)
    && words[s.first].s - from <= Math.min(30, (to - from) * 0.35));
  if (opening >= 0) add('cue', sentences[0].first, sentences[opening].last, '开拍前的现场对话', true, 0.95);

  /* 拍到一半喊重来、倒数:说话人接着从前面某句重说。在倒数前 20 秒里找重说的那几个字最后一次出现的地方,
     从那里删到倒数结束;找不到,只删现场的话,前面那句列出来不默认勾 */
  const isCue = (s) => s.text.length <= 14 && CUE.test(s.text);
  const afterOpening = opening >= 0 ? words[sentences[opening].last].e : -Infinity;
  sentences.forEach((s, k) => {
    if (k <= opening || !isCue(s)) return;
    /* 重说的第一句:跳过紧跟着的现场的话("不对不对,三二一走"),找的范围不进开拍前 */
    const next = sentences.slice(k + 1).find((m) => !isCue(m));
    const restart = next ? restartPoint(words, ids, next, Math.max(words[s.first].s - 20, afterOpening), s.first) : -1;
    if (restart >= 0) {
      add('retake', restart, s.last, '喊重来,前面说坏的一遍和现场的话', true, 0.9);
      return;
    }
    add('cue', s.first, s.last, '现场对话', true, 0.95);
    const prev = sentences[k - 1];
    if (prev && k - 1 > opening && words[s.first].s - words[prev.last].e < 2.5) add('retake', prev.first, prev.last, '喊重来之前的一遍', false, 0.6);
  });

  /* 拍完收尾的"好嘞、好了" */
  for (let k = sentences.length - 1; k > 0 && WRAP.test(sentences[k].text); k--) {
    add('cue', sentences[k].first, sentences[k].last, '拍完收尾的话', true, 0.85);
  }

  /* 口头语:嗯、呃这类单独的字;啊、哦要前后都有停顿才算(句尾的"啊"常常是语气) */
  for (let k = 0; k < ids.length; k++) {
    const i = ids[k];
    const t = words[i].t;
    /* 后面跟着标点:转写也把它当成单独的一下 */
    const alone = Boolean(words[i].p);
    const strong = STRONG_FILLERS.has(t) && (gapBefore(words, i) >= 0.08 || gapAfter(words, i) >= 0.08 || alone);
    const weak = WEAK_FILLERS.has(t) && gapBefore(words, i) >= 0.2 && gapAfter(words, i) >= 0.2;
    if (strong || weak) add('filler', i, i, `口头语「${t}」`, true, strong ? 0.9 : 0.75);
  }
  for (const s of sentences) {
    if (FILLER_PHRASES.has(s.text)) add('filler', s.first, s.last, `口头语「${s.text}」`, true, 0.8);
  }

  /* 词级重复:同一串字紧挨着说了两遍("我们要我们要先读题"),删前一遍 */
  for (let k = 0; k < ids.length; k++) {
    for (let n = Math.min(6, Math.floor((ids.length - k) / 2)); n >= 2; n--) {
      const a = ids.slice(k, k + n), b = ids.slice(k + n, k + 2 * n);
      if (b.length < n || a[n - 1] + 1 !== b[0]) continue;
      /* 前一句说完了(句号)、下一句恰好用同样的字开头,是正常的顶真,不是重复 */
      if (TERMINAL.test(words[a[n - 1]].p ?? '')) continue;
      const left = plain(a.map((i) => words[i].t).join('')), right = plain(b.map((i) => words[i].t).join(''));
      const pauseBetween = words[b[0]].s - words[a[n - 1]].e;
      if (left.length < 2 || left !== right || pauseBetween > 1.5) continue;
      /* 两个字的(一点一点、慢慢来):中间顿了一下才像说重了,连着说的多半是本来就这么说 */
      if (left.length < 3 && pauseBetween < 0.12) continue;
      if (scriptTwice(left + right) || scriptTwice(left)) continue;
      add('retake', a[0], a[n - 1], `重复「${left}」`, left.length >= 3, left.length >= 3 ? 0.85 : 0.6);
      k += n - 1;
      break;
    }
  }

  /* 一个字说了两三遍(是是是、知知道):列出来不默认勾,刀口在一个字里,要人听一下 */
  for (let k = 0; k + 1 < ids.length; k++) {
    const i = ids[k];
    const t = plain(words[i].t);
    if (t.length !== 1 || DOUBLES.has(t) || ids[k + 1] !== i + 1 || plain(words[i + 1].t) !== t || words[i].p) continue;
    let end = k + 1;
    while (end + 1 < ids.length && ids[end + 1] === ids[end] + 1 && plain(words[ids[end + 1]].t) === t) end++;
    add('retake', i, ids[end - 1], `「${t}」说了 ${end - k + 1} 遍`, false, 0.5);
    k = end;
  }

  /* 句子级重读:一句没说完又从头说、说错了重说一遍。前一遍(连同中间说坏的半句)删掉,留后一遍 */
  for (let k = 0; k < sentences.length; k++) {
    const a = sentences[k];
    if (a.text.length < 4) continue;
    for (let j = k + 1; j < Math.min(sentences.length, k + 4); j++) {
      const b = sentences[j];
      if (words[b.first].s - words[a.last].e > 8) break;
      /* 中间夹着的句子要短(说坏的半句、口头语),夹着一句正经话就不是重读 */
      const between = sentences.slice(k + 1, j);
      if (between.some((m) => m.text.length > Math.max(6, a.text.length * 0.6))) break;
      const prefix = commonPrefix(a.text, b.text);
      const restart = b.text.length > a.text.length && b.text.startsWith(a.text);
      const same = Math.abs(a.text.length - b.text.length) <= Math.max(3, a.text.length * 0.3) && dice(a.text, b.text) >= 0.75;
      const partial = prefix >= 4 && prefix / a.text.length >= 0.6 && dice(a.text, b.text.slice(0, a.text.length + 3)) >= 0.6;
      if (!restart && !same && !partial) continue;
      if (scriptTwice(a.text)) continue;
      const fa = inScript(a.text, scriptGrams), fb = inScript(b.text, scriptGrams);
      /* 给了文案:两遍都在文案里、又不是一模一样,多半是文案本来就这样排比,不删 */
      if (fa !== null && fb !== null && fa >= 0.9 && fb >= 0.9 && !same && !restart) continue;
      /* 文案说前一遍才对:删后一遍 */
      if (fa !== null && fb !== null && fa > fb + 0.1) {
        add('retake', b.first, b.last, '重读,这一遍和文案对不上', true, 0.8);
        break;
      }
      const sure = restart || same || (fb !== null && fb >= 0.8);
      add('retake', a.first, (between.length ? between[between.length - 1].last : a.last),
        restart ? '没说完又从头说' : same ? '同一句说了两遍,留后一遍' : '说错重说,留后一遍', sure, sure ? 0.85 : 0.65);
      break;
    }
  }

  /* 文案外的话:给了文案时,和文案几乎没有关系的句子 */
  if (scriptGrams) {
    for (const s of sentences) {
      if (s.text.length < 4) continue;
      const f = inScript(s.text, scriptGrams);
      if (f < 0.15) add('offscript', s.first, s.last, '文案里没有这句', true, 0.8);
      else if (f < 0.3) add('offscript', s.first, s.last, '文案里没有这句(可能是转写错字)', false, 0.55);
    }
  }

  /* 去重:被别的建议整个盖住的,留更重要的那条 */
  items.sort((x, y) => (y.last - y.first) - (x.last - x.first) || KIND_RANK[y.kind] - KIND_RANK[x.kind]);
  const kept = [];
  for (const it of items) {
    if (kept.some((o) => o.first <= it.first && o.last >= it.last)) continue;
    kept.push(it);
  }
  return kept
    .sort((x, y) => x.first - y.first)
    .map((it) => ({
      id: `${it.kind}-${it.first}-${it.last}`, ...it,
      start: words[it.first].s, end: words[it.last].e, text: textOf(words, it.first, it.last),
    }));
}

/* ── 停顿 ── */

function noiseFloor(energy, from, to, frame) {
  const part = energy.slice(Math.max(0, Math.floor(from / frame)), Math.ceil(to / frame));
  if (!part.length) return -60;
  const sorted = [...part].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.1)];
}

const level = (energy, frame, t) => energy[Math.min(energy.length - 1, Math.max(0, Math.floor(t / frame)))] ?? -90;

/** 字的尾音还在出声的地方:从 e 往后,最多 TAIL_MAX,最多到 limit。 */
function tailEnd(tr, floor, e, limit) {
  const { energy, frame } = tr;
  const stop = Math.min(e + TAIL_MAX, limit);
  let t = e;
  while (t + frame <= stop && level(energy, frame, t) > floor + VOICE_DB) t += frame;
  return Math.min(t, stop);
}

/** 字的起音开始出声的地方:从 s 往前,最多 HEAD_MAX,最早到 limit。 */
function headStart(tr, floor, s, limit) {
  const { energy, frame } = tr;
  const stop = Math.max(s - HEAD_MAX, limit);
  let t = s;
  while (t - frame >= stop && level(energy, frame, t - frame) > floor + VOICE_DB) t -= frame;
  return Math.max(t, stop);
}

/** 在 t 前后 SNAP 秒里(不出 [lo, hi])找最安静的一帧。 */
function quietest(tr, t, lo, hi) {
  const { energy, frame } = tr;
  if (!energy?.length) return t;
  let best = t, bestDb = level(energy, frame, t);
  for (let x = Math.max(lo, t - SNAP); x <= Math.min(hi, t + SNAP); x += frame) {
    const db = level(energy, frame, x);
    if (db < bestDb - 0.5) { best = x; bestDb = db; }
  }
  return best;
}

/**
 * 删掉哪些时间、保留哪些时间。`on`:勾选的建议的 id。返回
 * { cuts: [{ start, end, kind, reason }], keeps: [[from, to]], removed: Set<字序号>, stats }。
 * @param {{ words: any[], sentences: any[], energy: number[], frame: number }} transcript
 * @param {[number, number]} range @param {Array<{ id: string, first: number, last: number, kind: string, reason: string }>} items
 * @param {Iterable<string>} on @param {number} pause
 */
export function planCuts(transcript, range, items, on, pause = DEFAULT_PAUSE) {
  const { words } = transcript;
  const tr = { energy: transcript.energy ?? [], frame: transcript.frame ?? 0.01 };
  const [from, to] = range;
  const { ids } = within(transcript, range);
  const chosen = new Set(on);
  const removedBy = new Map();
  for (const it of items) {
    if (!chosen.has(it.id)) continue;
    for (let i = it.first; i <= it.last; i++) {
      const was = removedBy.get(i);
      if (!was || KIND_RANK[it.kind] > KIND_RANK[was.kind]) removedBy.set(i, it);
    }
  }
  const kept = ids.filter((i) => !removedBy.has(i));
  if (!kept.length) throw new Error('勾选的删除建议把整段话都删光了,至少要留一句');
  const floor = noiseFloor(tr.energy, from, to, tr.frame);

  const cuts = [];
  /** 一段空白(prev 和 next 是保留的字,null 是整段的开头/结尾)里删掉什么。 */
  const gap = (prev, next) => {
    const lo = prev == null ? from : words[prev].e;
    const hi = next == null ? to : words[next].s;
    const inGap = ids.filter((i) => removedBy.has(i) && words[i].s >= lo - 0.001 && words[i].e <= hi + 0.001);
    const firstGone = inGap.length ? words[inGap[0]].s : hi;
    const lastGone = inGap.length ? words[inGap[inGap.length - 1]].e : lo;
    /* 尾音只能留到下一个字(被删的也算)开始之前,起音只能从上一个字结束之后算 */
    const tail = prev == null ? lo : tailEnd(tr, floor, lo, firstGone);
    const head = next == null ? hi : headStart(tr, floor, hi, lastGone);
    const keepHere = prev == null || next == null ? EDGE_KEEP : pause;
    const silent = head - tail;
    if (!inGap.length && silent <= keepHere + MIN_CUT) return;
    let a, b;
    if (prev == null) { a = from; b = Math.max(from, head - keepHere); }
    else if (next == null) { a = Math.min(to, tail + keepHere); b = to; }
    else if (silent <= keepHere) { a = tail; b = head; } /* 删了字,空白本来就不够长:字删掉,空白不再留 */
    else { a = tail + keepHere / 2; b = head - keepHere / 2; }
    /* 删掉的字必须整个在刀口里;一边被它挤小了,另一边多留一点,合起来还是 keepHere */
    if (inGap.length) {
      a = Math.min(a, firstGone);
      b = Math.max(b, lastGone);
      if (prev != null && next != null && silent > keepHere) {
        b = Math.max(lastGone, Math.min(b, head - (keepHere - (a - tail))));
        a = Math.min(firstGone, Math.max(a, tail + (keepHere - (head - b))));
      }
    }
    /* 整段的头、尾就是刀口,不找安静的地方 */
    if (prev != null) a = quietest(tr, a, Math.max(lo, tail - 0.001), inGap.length ? firstGone : b);
    if (next != null) b = quietest(tr, b, inGap.length ? lastGone : a, Math.min(hi, head + 0.001));
    if (b - a < (inGap.length ? 0.01 : MIN_CUT)) return;
    const by = inGap.map((i) => removedBy.get(i)).sort((x, y) => KIND_RANK[y.kind] - KIND_RANK[x.kind])[0];
    const reason = by ? by.reason
      : prev == null ? '开头空白' : next == null ? '结尾空白'
        : (level(tr.energy, tr.frame, (tail + head) / 2) > floor + 8 ? '气口' : silent >= 1 ? '长停顿' : '停顿');
    cuts.push({ start: round(a), end: round(b), kind: by ? by.kind : 'pause', reason, ...(by ? { item: by.id } : {}) });
  };

  gap(null, kept[0]);
  for (let k = 1; k < kept.length; k++) gap(kept[k - 1], kept[k]);
  gap(kept[kept.length - 1], null);

  /* 刀口之间、刀口和整段头尾之间留下不到 0.05 秒的碎片,并进刀口 */
  cuts.sort((x, y) => x.start - y.start);
  for (const c of cuts) {
    if (c.start - from < 0.05) c.start = from;
    if (to - c.end < 0.05) c.end = to;
  }
  const merged = [];
  for (const c of cuts) {
    const last = merged[merged.length - 1];
    if (last && c.start - last.end < 0.05) {
      last.end = Math.max(last.end, c.end);
      if (KIND_RANK[c.kind] > (KIND_RANK[last.kind] ?? 0)) Object.assign(last, { kind: c.kind, reason: c.reason, item: c.item });
    } else merged.push({ ...c });
  }
  const keeps = [];
  let cursor = from;
  for (const c of merged) {
    if (c.start > cursor) keeps.push([round(cursor), round(c.start)]);
    cursor = Math.max(cursor, c.end);
  }
  if (to > cursor) keeps.push([round(cursor), round(to)]);

  const removedSeconds = merged.reduce((sum, c) => sum + c.end - c.start, 0);
  /* 删掉了几条建议(勾了、而且真在这段里) */
  const count = (kind) => new Set([...removedBy.values()].filter((it) => it.kind === kind).map((it) => it.id)).size;
  const pauses = merged.filter((c) => c.kind === 'pause');
  return {
    cuts: merged,
    keeps,
    removed: new Set(removedBy.keys()),
    stats: {
      source: round(to - from),
      output: round(to - from - removedSeconds),
      removed: round(removedSeconds),
      pauses: pauses.length,
      pauseSeconds: round(pauses.reduce((sum, c) => sum + c.end - c.start, 0)),
      retakes: count('retake'), fillers: count('filler'), cues: count('cue'), offscript: count('offscript'),
    },
  };
}
