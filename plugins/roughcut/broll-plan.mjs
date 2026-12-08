/**
 * 配 B:口播的句子换算到成片时间、哪几句一段、B 段铺成时间线操作。纯计算,不读文件(server.mjs 读写)。
 *
 *   A  口播的人物画面:时间线上本来就有,什么都不用做
 *   B  素材库里的视频或图片(详情页、商品头图这种截图):盖在人物上面,同样的位置和大小,视频不出声
 *
 *   filmSentences(transcript, clips, script)  口播素材的句子,换算到成片里的时间(粗剪剪掉的字不算),按文案的标点分
 *   segmentSpan(sentences, seg)       一段(连续几句)在成片里从哪秒到哪秒
 *   anchor(segments, sentences)       句子换了分法,标好的段跟过去
 *   brollOps(film, plan, sentences)   B 段 → Studio 编辑操作(studio/server/ops.mjs)
 *   proofread(sentences, script)      用原始文案校对识别出来的句子(认错的字),时间和 id 不变
 *
 * 一句的 id 是它在整个素材转写里第一个字的序号,加上它的文字:粗剪改了时间,句子还是那句;句子换了分法,
 * 标好的段按它盖的字跟过去(anchor);素材换了、转写变了,对不上,这一段就作废。
 *
 * 从老 fork shots-plan.mjs 原样搬来(配 B 部分),去掉纯 V 的 vfxBlocks,只把 `openfilm/film-doc` 裸名改相对路径。
 * 「挨着的句按语义并段」那步(老 fork vfxBlocks 的思路)等接 AI 时另写,不在这里。
 */

/* 哪些扩展名算图片:用上游那一份,时间线认 <img> 靠的就是它 */
import { isStill, sourceAt } from '../../src/film-doc.mjs';

const round = (v) => Math.round(v * 1000) / 1000;
/* B 画面起止往两边借多少停顿:隔得近(停顿不到这么多)就整段吞掉,隔得远就只借这么多,不贴着字头字尾贴脸出现——
   跟粗剪裁完留的气口对齐,不是哪个字一出声画面就跳出来 */
const TAIL = 0.6;
/* 按逗号分出来的半句,不到这么多字的并进下一句 */
const SHORT = 4;
/* B 片段的 id 前缀:重新铺的时候,把这些换掉,别的不动 */
export const BROLL_PREFIX = 'broll-';

/**
 * 片段播的素材范围 [in, out](秒),没有 `#t=` 的就是整个素材。
 */
export const rangeOf = (clip, duration) => {
  const t = Array.isArray(clip.time) ? clip.time : [];
  return [Number(t[0] ?? 0), Number(t[1] ?? duration)];
};

/**
 * 口播素材的每一个字,在成片里的时间:落在某个片段播的范围里才算(粗剪剪掉的不算)。
 * @param {{ words: any[], duration: number }} transcript @param {any[]} clips 这个素材在时间线上的片段
 */
export function filmWords(transcript, clips, duration = transcript.duration) {
  const spans = clips.map((c) => {
    const [from, to] = rangeOf(c, duration);
    return { from, to, at: Number(c.at ?? 0), speed: Number(c.speed ?? 1), id: c.id };
  });
  const out = [];
  transcript.words.forEach((w, i) => {
    const mid = (w.s + w.e) / 2;
    const span = spans.find((s) => mid >= s.from && mid < s.to);
    if (!span) return;
    const at = (t) => span.at + (Math.min(Math.max(t, span.from), span.to) - span.from) / span.speed;
    out.push({ i, t: w.t, p: w.p ?? '', start: round(at(w.s)), end: round(at(w.e)), clip: span.id });
  });
  return out;
}

/**
 * `filmWords` 的反向:成片时间轴上的一个时刻(`filmT`),换算回这个口播源素材自己的时间——哪一秒的画面。
 * 落在粗剪剪掉的空隙里(这一刻不在任何片段的成片范围内)返回 `null`。给"生成V"打包任务用:标了 V 的句子
 * 是按成片时间记的,AI 要去看的是原始素材文件,必须先换算才知道该看哪一秒。
 * @param {any[]} clips 这个源在时间线上的片段(`pickSource` 的 `pieces`)
 * @param {number} filmT @param {number} duration 没写 `#t=` 的片段兜底用的素材长度
 * @returns {number | null}
 */
export function sourceTimeAt(clips, filmT, duration) {
  for (const c of clips) {
    const [from, to] = rangeOf(c, duration);
    const at = Number(c.at ?? 0), speed = Number(c.speed ?? 1);
    const filmEnd = at + (to - from) / speed;
    if (filmT >= at && filmT < filmEnd) return round(sourceAt({ from, speed }, filmT - at, c));
  }
  return null;
}


/**
 * 成片里的句子(按时间先后):{ id, first, last, text, start, end, words }(first、last:素材转写里第几个字)。
 * 按标点分句,逗号也分。给了原文案(`script`),按文案的标点分:识别出来的标点常常和文案不一样("是踩分,不精准"),
 * 和文案对不上的地方才用识别的标点。一句话中间被剪掉一段,还是一句,只算留下来的字。
 */
export function filmSentences(transcript, clips, script = '') {
  const words = filmWords(transcript, clips).sort((a, b) => a.start - b.start);
  const asr = asrCuts(transcript, words);
  const cuts = script ? scriptCuts(words, script, asr) : asr;
  const sentences = [];
  let cur = null;
  words.forEach((w, k) => {
    if (!cur) cur = { first: w.i, words: [] };
    cur.words.push(w);
    if (cuts[k] || k + 1 === words.length) { sentences.push(close(cur)); cur = null; }
  });
  return sentences;
}

/** 按识别出来的标点:第 k 个字后面断不断 */
function asrCuts(transcript, words) {
  /* 每个字属于素材里的第几句:按整个转写分句,句末的字被剪掉了,前后两句也不会连成一句。逗号也分(口播常常一逗到底,
     按句号分一句有七八秒,配画面太粗);太短的(不到 SHORT 个字)并进下一句 */
  const sentenceOf = [];
  let n = 0, len = 0;
  for (const w of transcript.words) {
    sentenceOf.push(n);
    len++;
    const p = w.p ?? '';
    if (STRONG.test(p) || (WEAK.test(p) && len >= SHORT)) { n++; len = 0; }
  }
  return words.map((w, k) => k + 1 < words.length && sentenceOf[w.i] !== sentenceOf[words[k + 1].i]);
}

/**
 * 按原文案的标点:第 k 个字后面断不断。前后两个字都和文案对得上(同一个字,或者认错的字、两边都对上了),
 * 文案里这两个字之间有句号一类的就断,有逗号一类的、这句已经够 SHORT 个字也断,没有标点就不断;
 * 对不上的地方用识别的(`asr`)。整篇和文案对得上的字不到一半,全用识别的。
 */
function scriptCuts(words, script, asr) {
  const { S, at, B } = scriptChars(script);
  const A = [], first = [], last = [];
  for (const w of words) {
    first.push(A.length);
    for (const ch of String(w.t)) if (CONTENT.test(ch)) A.push(norm(ch));
    last.push(A.length - 1);
  }
  if (!A.length || !B.length || A.length > PROOFREAD_MOST || B.length > PROOFREAD_MOST) return asr;
  const to = align(A, B);
  const same = (i) => i >= 0 && i < A.length && to[i] >= 0 && A[i] === B[to[i]];
  let agree = 0;
  for (let i = 0; i < A.length; i++) if (same(i)) agree++;
  if (agree / A.length < AGREE) return asr;
  const sure = (i) => same(i) || (to[i] >= 0 && same(i - 1) && same(i + 1));
  const out = [];
  let len = 0;
  for (let k = 0; k < words.length; k++) {
    len++;
    let cut = asr[k];
    const a = last[k], b = first[k + 1];
    if (k + 1 < words.length && a >= first[k] && b <= last[k + 1] && sure(a) && sure(b) && to[b] > to[a]) {
      let g = 0;
      for (let c = to[a]; c < to[b]; c++) g = Math.max(g, gapOf(S, at, c));
      cut = g === 2 || (g === 1 && len >= SHORT);
    }
    out.push(cut);
    if (cut) len = 0;
  }
  return out;
}

function close(cur) {
  const text = cur.words.map((w) => w.t + (/[？?！!]/.test(w.p) ? w.p.match(/[？?！!]/)[0] : '')).join('');
  return { id: sentenceId(cur.first, text), first: cur.first, last: cur.words[cur.words.length - 1].i, text,
    start: cur.words[0].start, end: cur.words[cur.words.length - 1].end, words: cur.words.length };
}

/** 句子的 id:第一个字的序号 + 文字的短指纹(文字变了,id 就变)。 */
export function sentenceId(first, text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return `s${first}-${h.toString(36)}`;
}

/**
 * 一段(从 seg.from 到 seg.to 这几句,id)在成片里的时间 { start, end }:两头都往外借停顿时间,跟粗剪裁完
 * 留的气口对齐,不是字刚出声/说完那一瞬间切——前面到上一句说完(隔得近就整段吞掉,隔得远就只借 TAIL 秒),
 * 后面到下一句开始(同样的借法)。第一句/最后一句没有邻居,就只借 TAIL 秒(不会借到负数)。句子找不到,返回 null。
 */
export function segmentSpan(sentences, seg) {
  const a = sentences.findIndex((s) => s.id === seg.from);
  const b = sentences.findIndex((s) => s.id === seg.to);
  if (a < 0 || b < 0 || b < a) return null;
  const first = sentences[a];
  const last = sentences[b];
  const prev = sentences[a - 1];
  const next = sentences[b + 1];
  const start = prev && first.start - prev.end <= TAIL ? prev.end : first.start - TAIL;
  const end = next && next.start - last.end <= TAIL ? next.start : last.end + TAIL;
  return {
    start: round(Math.max(0, prev ? Math.max(start, prev.end) : start)),
    end: round(next ? Math.min(end, next.start) : end),
  };
}

/**
 * 标了 B 的句子(`marked`:句子 id 的 Set)按挨不挨着分组:中间没有别的句子的并一组,隔开的分两组。
 * "挨不挨着"是能算出来的事实,"该不该合成一段画面"交给 AI 判断(配素材的时候,见 broll-prompts.mjs autoText)。
 * → [{ ids: [句子 id,按时间先后], sentences: [对应的句子对象] }],一个都没标返回 []
 */
export function adjacentRuns(sentences, marked) {
  const runs = [];
  let cur = null;
  sentences.forEach((s, i) => {
    if (marked.has(s.id)) { if (cur) cur.push(s); else cur = [s]; }
    else if (cur) { runs.push(cur); cur = null; }
  });
  if (cur) runs.push(cur);
  return runs.map((run) => ({ ids: run.map((s) => s.id), sentences: run }));
}

/**
 * AI 回的分段(`{ from, to }[]`,句子 id)是不是把一组(`run.ids`,按时间先后)不重不漏、按顺序正好分完:
 * 第一段从这组第一句开始,每一段紧接上一段结束的下一句,最后一段到这组最后一句。乱了(AI 编了组里没有的
 * 句子、漏了中间一截、顺序反了)就不信——整组当一段,比用一份算错的分段结果去铺画面安全。
 * → 分好的 { from, to }[](原样,顺序确认过);不合规返回 null
 */
export function splitRun(run, proposed) {
  if (!Array.isArray(proposed) || !proposed.length) return null;
  const at = new Map(run.ids.map((id, i) => [id, i]));
  let want = 0;
  const out = [];
  for (const seg of proposed) {
    const a = at.get(seg?.from), b = at.get(seg?.to);
    if (a !== want || b == null || b < a) return null;
    out.push({ from: seg.from, to: seg.to });
    want = b + 1;
  }
  return want === run.ids.length ? out : null;
}

/** 两段有没有共用的句子(同一种画面不能叠两层)。句子对不上的段不算(铺的时候也是跳过它)。 */
export function overlaps(sentences, x, y) {
  if (!segmentSpan(sentences, x) || !segmentSpan(sentences, y)) return false;
  const at = (id) => sentences.findIndex((s) => s.id === id);
  return at(x.from) <= at(y.to) && at(y.from) <= at(x.to);
}

/**
 * 句子换了分法(文案改了、断句的规则改了),标好的 B 段跟过去:每段记着它盖的是素材转写里第几个字到第几个字
 * (`words: [first, last]`),句子 id 对不上了,就找现在盖住这些字的那几句。没记过字的(以前标的),用 `legacy()`
 * (老的分法,按需算)找到它原来那几句的字。跟过去会和别的段叠在一起、或者那些字都被剪掉了的,原样留着(铺的时候跳过)。
 * → { segments, changed }
 */
export function anchor(segments, sentences, legacy = () => null) {
  const index = new Map(sentences.map((s, i) => [s.id, i]));
  let old = null;
  const wordsOf = (seg) => {
    if (Array.isArray(seg.words) && seg.words.length === 2) return seg.words;
    old ??= legacy() ?? [];
    const a = old.find((s) => s.id === seg.from), b = old.find((s) => s.id === seg.to);
    return a && b ? [a.first, b.last] : null;
  };
  const out = segments.map((seg) => ({ ...seg }));
  const taken = [];   /* 已经定下来的段:{ kind, a, b }(现在第几句到第几句) */
  const clash = (kind, a, b) => taken.some((t) => t.kind === kind && t.a <= b && a <= t.b);
  const moving = [];
  for (const seg of out) {
    const a = index.get(seg.from), b = index.get(seg.to);
    if (a != null && b != null && a <= b) {
      seg.words = [sentences[a].first, sentences[b].last];
      taken.push({ kind: seg.kind, a, b });
    } else moving.push(seg);
  }
  /* 后标的先跟过去 */
  for (const seg of moving.reverse()) {
    const w = wordsOf(seg);
    if (!w) continue;
    /* 现在的哪几句算这一段的:一句的字一半以上在这段里;一句都不够一半,就用重叠最多的那句 */
    const overlap = (s) => Math.max(0, Math.min(s.last, w[1]) - Math.max(s.first, w[0]) + 1);
    const inside = sentences.map((s, i) => (overlap(s) * 2 > s.last - s.first + 1 ? i : -1)).filter((i) => i >= 0);
    let a = inside[0] ?? -1, b = inside[inside.length - 1] ?? -1;
    if (a < 0) {
      let best = 0;
      sentences.forEach((s, i) => { if (overlap(s) > best) { best = overlap(s); a = b = i; } });
    }
    if (a < 0 || clash(seg.kind, a, b)) continue;
    Object.assign(seg, { from: sentences[a].id, to: sentences[b].id, words: [sentences[a].first, sentences[b].last] });
    taken.push({ kind: seg.kind, a, b });
  }
  const changed = out.some((s, i) => s.from !== segments[i].from || s.to !== segments[i].to || String(s.words) !== String(segments[i].words));
  return { segments: out, changed };
}

/**
 * B 段 → Studio 编辑操作:先删掉上次铺的 B 片段(id 以 broll- 开头),再按现在的分镜铺一遍。B 片段在人物上面
 * 一条轨道(第一次铺的时候新建),位置大小和人物一样,视频不出声,画面裁满(object-fit: cover)。
 * `files`:每段素材复制进项目后的路径(segment id → 'assets/broll/xx.mp4',图片是 .jpg)。
 * 返回 { ops, placed: [{ id, start, end }], skipped: [{ id, reason }] }。
 * @param {{ tracks: any[] }} film @param {{ segments: any[] }} plan @param {any[]} sentences
 * @param {Record<string, string>} files @param {{ aTrack: number, box?: any }} where
 */
export function brollOps(film, plan, sentences, files, { aTrack, box }) {
  const ops = [];
  const placed = [];
  const skipped = [];
  /*
   * 时间线上只留一套 B 画面:以前铺的 B 片段(不管在哪条轨道)都删掉,新的铺在 B 片段最多的那条上;
   * 一个都没有就在人物那条上面新建一条。以前的样子在版本历史里(铺之前存了一个版本)。
   */
  const isB = (c) => String(c.id).startsWith(BROLL_PREFIX);
  let bTrack = -1;
  film.tracks.forEach((tr, i) => {
    const n = tr.clips.filter(isB).length;
    if (n && (bTrack < 0 || n > film.tracks[bTrack].clips.filter(isB).length)) bTrack = i;
  });
  for (const tr of film.tracks) {
    if (!tr.clips.some(isB)) continue;
    if (tr.locked) throw new Error('B 画面那条轨道锁住了,先解锁再铺');
    for (const c of tr.clips) if (isB(c)) ops.push({ op: 'remove', clip: c.id });
  }
  /* `seg.span` 给了就用它(配素材时,同一组里拆出的相邻子段已经在重叠处切开了中点,不能再重算一遍
     把切开的地方借回来);没给就照常算(人工挑的单段、老数据) */
  const bs = plan.segments.filter((s) => s.kind === 'B').map((s) => ({ seg: s, span: s.span ?? segmentSpan(sentences, s) }));
  let made = false;
  for (const { seg, span } of bs.sort((x, y) => (x.span?.start ?? 0) - (y.span?.start ?? 0))) {
    if (!span) { skipped.push({ id: seg.id, reason: '句子对不上了(粗剪改过或素材换了),重新选一下' }); continue; }
    if (!seg.clip?.path || !files[seg.id]) { skipped.push({ id: seg.id, reason: '还没选素材' }); continue; }
    const length = span.end - span.start;
    const from = Number(seg.clip.in ?? 0);
    /*
     * 图片和视频在时间线上是两类片段(film-doc.mjs):
     * 图片是 <img>,没有自己的长度——`time` 的两个数是它停多久,从 0 算;也没有声音,写了 volume 会被判不合格。
     * 所以图片永远盖得满这一段,不会"素材太短"。
     */
    const still = isStill(files[seg.id]);
    const have = still ? Infinity : Number(seg.clip.duration ?? Infinity) - from;
    const use = Math.min(length, have);
    if (!(use > 0.04)) { skipped.push({ id: seg.id, reason: '素材太短' }); continue; }
    const clip = {
      id: `${BROLL_PREFIX}${seg.id}`,
      src: files[seg.id],
      time: still ? [0, round(use)] : [round(from), round(from + use)],
      ...(still ? {} : { volume: 0 }),
      style: 'object-fit: cover',
      ...(box ? { box } : {}),
      ...(round(span.start) ? { at: round(span.start) } : {}),
    };
    if (bTrack < 0 && !made) {
      /* 第一次铺:人物那条轨道的上面新建一条(轨道 0 在最上面) */
      ops.push({ op: 'insert', clip, track: { insert: aTrack } });
      bTrack = aTrack;
    } else {
      ops.push({ op: 'insert', clip, track: bTrack });
    }
    made = true;
    placed.push({ id: seg.id, start: span.start, end: round(span.start + use), short: use < length - 0.04 });
  }
  return { ops, placed, skipped };
}

/* ── 用原文案校对 ─────────────────────────────────────────────────────────── */

/* 只比字和数字,标点、空格不算 */
const CONTENT = /[\p{L}\p{N}]/u;
const norm = (ch) => ch.normalize('NFKC').toLowerCase();
/** 文案、句子各最多这么多个字(再多,逐字对齐太慢,不校对) */
export const PROOFREAD_MOST = 6000;
/* 一句里对得上的字至少占这么多,才换成文案里的字:对不上的多半是文案外的话,不是认错了 */
const AGREE = 0.5;
/* 断句的标点:句号一类一定断,逗号一类够长才断。英文句点不算(120.5 里的小数点) */
const STRONG = /[。？！?!…\n]/;
const WEAK = /[，,、；;：:]/;

/** 文案的每个字(S),其中字和数字在第几个(at),比对用的样子(B) */
function scriptChars(script) {
  const S = [...String(script ?? '')];
  const at = [];
  for (let i = 0; i < S.length; i++) if (CONTENT.test(S[i])) at.push(i);
  return { S, at, B: at.map((i) => norm(S[i])) };
}

/** 文案第 c 个字(只数字、字母和汉字)和下一个之间的标点:2 句号一类(文案结尾也算),1 逗号一类,0 没有 */
function gapOf(S, at, c) {
  if (c + 1 >= at.length) return 2;
  const between = S.slice(at[c] + 1, at[c + 1]);
  return between.some((ch) => STRONG.test(ch)) ? 2 : between.some((ch) => WEAK.test(ch)) ? 1 : 0;
}

/**
 * 口播的字(A)和文案的字(B)逐字对齐(编辑距离),文案开头、结尾多出来的不算错(口播可能只说了文案的一部分)。
 * → 口播第 i 个字对上文案第几个字(同字或认错),口播多出来的是 -1
 */
function align(A, B) {
  const n = A.length, m = B.length, W = m + 1;
  const dir = new Uint8Array((n + 1) * W);   /* 0 对上(同字或认错),1 口播多的字,2 文案多的字 */
  let prev = new Int32Array(W), cur = new Int32Array(W);
  dir.fill(2, 0, W);
  for (let i = 1; i <= n; i++) {
    cur[0] = i; dir[i * W] = 1;
    for (let j = 1; j <= m; j++) {
      let best = prev[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1), k = 0;
      if (prev[j] + 1 < best) { best = prev[j] + 1; k = 1; }
      if (cur[j - 1] + 1 < best) { best = cur[j - 1] + 1; k = 2; }
      cur[j] = best; dir[i * W + j] = k;
    }
    [prev, cur] = [cur, prev];
  }
  /* 结尾一样好时取靠后的:最后一个字认错了,算换字,不算口播多说了一个字 */
  let j = 0;
  for (let x = 1; x <= m; x++) if (prev[x] <= prev[j]) j = x;
  const to = new Int32Array(n).fill(-1);
  for (let i = n; i > 0;) {
    const k = dir[i * W + j];
    if (k === 0) { to[i - 1] = j - 1; i--; j--; } else if (k === 1) i--; else j--;
  }
  return to;
}

/**
 * 用编导给的原始文案校对识别出来的句子:整篇逐字对齐,每句换成文案里对应的那一段(认错的字、"一百二十"写成
 * "120" 都按文案)。时间、id 不变,标好的 B 段照样对得上;换过的句子 `heard` 是原来识别的字。
 * 文案里有、口播没说的话不出现;口播说了、文案里没有的句子不动。
 * → { sentences, fixed: 换了几句, long?: 太长没校对 }
 */
export function proofread(sentences, script) {
  const { S, at, B } = scriptChars(script);
  const A = [], owner = [], heardLen = new Array(sentences.length).fill(0);
  sentences.forEach((s, k) => { for (const ch of s.text) if (CONTENT.test(ch)) { A.push(norm(ch)); owner.push(k); heardLen[k]++; } });
  if (!A.length || !B.length) return { sentences, fixed: 0 };
  if (A.length > PROOFREAD_MOST || B.length > PROOFREAD_MOST) return { sentences, fixed: 0, long: true };

  /* 每句对上文案的哪一段(文案里第几个字到第几个字),有几个字一样 */
  const to = align(A, B);
  const lo = new Array(sentences.length).fill(Infinity), hi = new Array(sentences.length).fill(-1), same = new Array(sentences.length).fill(0);
  to.forEach((j, i) => {
    if (j < 0) return;
    const o = owner[i];
    lo[o] = Math.min(lo[o], j); hi[o] = Math.max(hi[o], j);
    if (A[i] === B[j]) same[o]++;
  });
  /* 相邻两句的分界离文案里的标点不到 2 个字:挪到标点上(识别的断句和文案的断句常常差一两个字) */
  const brk = (c) => gapOf(S, at, c) > 0;
  for (let k = 0; k + 1 < sentences.length; k++) {
    if (hi[k] < 0 || hi[k + 1] < 0 || hi[k] + 1 !== lo[k + 1] || brk(hi[k])) continue;
    for (let d = 1; d <= 2; d++) {
      if (lo[k + 1] + d - 1 < hi[k + 1] && brk(lo[k + 1] + d - 1)) { hi[k] += d; lo[k + 1] += d; break; }
      if (hi[k] - d + 1 > lo[k] && brk(hi[k] - d)) { hi[k] -= d; lo[k + 1] -= d; break; }
    }
  }
  const content = (t) => [...t].filter((ch) => CONTENT.test(ch)).map(norm).join('');
  let fixed = 0;
  const out = sentences.map((s, k) => {
    if (hi[k] < 0 || same[k] / Math.max(heardLen[k], hi[k] - lo[k] + 1) < AGREE) return s;
    const end = at[hi[k]] + 1;
    const text = S.slice(at[lo[k]], end).join('') + (/[？?！!]/.test(S[end] ?? '') ? S[end] : '');
    if (content(text) === content(s.text)) return s;
    fixed++;
    return { ...s, text, heard: s.text };
  });
  return { sentences: out, fixed };
}
