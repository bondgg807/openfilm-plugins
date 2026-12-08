/**
 * 粗剪写进 OpenFilm 工程:保留的几段 → Studio 编辑操作(studio/server/ops.mjs 的 Op,由 roughcut.mjs 用
 * editProjectFilm 落地)。纯计算。原片段改成第一段,后面几段是它的复制(同一个文件,各自的 `#t=`,MANUAL "Cut a
 * long recording by trimming it"),一段接一段;同一轨道上它后面的片段往前挪,补上删掉的时间。别的轨道不动,有
 * 片段在它后面就提醒一句(B-roll 可能对不上了)。
 */

const round = (v) => Math.round(v * 1000) / 1000;

/** 片段在素材里用的那一段 [in, out];没有 `#t=` 的,整个文件。 */
export function clipRange(clip, duration) {
  const t = Array.isArray(clip.time) ? clip.time : [];
  return [Number(t[0] ?? 0), Number(t[1] ?? duration)];
}

/** 片段里素材的某一秒,在成片里是第几秒。 */
export function filmTime(clip, sourceSeconds) {
  const [from] = Array.isArray(clip.time) ? clip.time : [0];
  return round(Number(clip.at ?? 0) + (sourceSeconds - Number(from ?? 0)) / Number(clip.speed ?? 1));
}

function find(film, id) {
  for (let t = 0; t < film.tracks.length; t++) {
    const c = film.tracks[t].clips.findIndex((clip) => clip.id === id);
    if (c >= 0) return { t, clip: film.tracks[t].clips[c] };
  }
  return null;
}

/** 一段的淡入淡出:第一段留淡入,最后一段留淡出,中间的都不要(不然每个刀口都闪一下)。 */
function withFade(overrides, keepIn, keepOut) {
  if (!Array.isArray(overrides)) return overrides;
  const out = overrides.flatMap((o) => {
    if (o?.at !== undefined || !Array.isArray(o?.fade)) return [o];
    const fade = [keepIn ? o.fade[0] : 0, keepOut ? o.fade[1] : 0];
    if (!fade[0] && !fade[1]) {
      const { fade: _gone, ...rest } = o;
      return Object.keys(rest).length ? [rest] : [];
    }
    return [{ ...o, fade }];
  });
  return out.length ? out : null;
}

/**
 * Studio 编辑操作。`film`:工程现在的 value(`GET /api/projects/:id` 的 value),`clipId`:粗剪的片段,
 * `keeps`:保留的几段 [[from, to]](素材的秒),`duration`:素材时长(片段没有 `#t=` 时用)。
 * 返回 { ops, pieces, removedFilm, warnings }。
 * 轨道锁了、片段和别的片段连在一起(link,一起动)时报错,不写。
 */
export function buildOps(film, clipId, keeps, duration) {
  const found = find(film, clipId);
  if (!found) throw new Error('要粗剪的片段已经不在时间线上了,请重新分析');
  const { t, clip } = found;
  const track = film.tracks[t];
  if (track.locked) throw new Error('这个片段所在的轨道锁住了,先解锁再粗剪');
  if (clip.link) throw new Error('这个片段和别的片段连在一起(一起移动),先取消链接再粗剪');
  if (!keeps.length) throw new Error('没有要保留的内容');

  const speed = Number(clip.speed ?? 1);
  const at = Number(clip.at ?? 0);
  const [in0, out0] = clipRange(clip, duration);
  const oldLength = Number.isFinite(out0) ? (out0 - in0) / speed : null;
  const taken = new Set(film.tracks.flatMap((tr) => tr.clips.map((c) => c.id)));
  const newId = (n) => {
    let id = `${clipId}-rc${n}`;
    for (let k = 2; taken.has(id); k++) id = `${clipId}-rc${n}-${k}`;
    taken.add(id);
    return id;
  };

  /* 不超出片段原来用的那一段:转写算的时长可能比文件长一点(76.928 对 76.92),超出文件的片段 Studio 画不出来 */
  const kept = keeps.map(([from, to]) => [Math.max(from, in0), Number.isFinite(out0) ? Math.min(to, out0) : to]).filter(([from, to]) => to - from > 0.001);
  if (!kept.length) throw new Error('没有要保留的内容');

  const ops = [];
  const pieces = [];
  let cursor = at;
  kept.forEach(([from, to], n) => {
    const fields = {
      time: [round(from), round(to)],
      at: round(cursor) || null,
      overrides: withFade(clip.overrides, n === 0, n === kept.length - 1),
    };
    if (n === 0) {
      ops.push({ op: 'fields', clip: clipId, fields });
      pieces.push(clipId);
    } else {
      const { id: _id, ...rest } = structuredClone(clip);
      const id = newId(n + 1);
      const piece = { ...rest, id, time: fields.time, ...(fields.at ? { at: fields.at } : {}) };
      if (fields.overrides) piece.overrides = fields.overrides; else delete piece.overrides;
      if (!fields.at) delete piece.at;
      ops.push({ op: 'insert', clip: piece, after: pieces[pieces.length - 1] });
      pieces.push(id);
    }
    cursor += (to - from) / speed;
  });

  const newLength = cursor - at;
  const oldEnd = oldLength == null ? null : at + oldLength;
  const removedFilm = oldLength == null ? null : round(oldLength - newLength);
  const warnings = [];
  if (removedFilm && removedFilm > 0) {
    /* 同一轨道上在它后面的片段,往前挪删掉的时长 */
    const later = track.clips.filter((c) => c.id !== clipId && Number(c.at ?? 0) >= oldEnd - 0.001);
    for (const c of later.sort((x, y) => Number(x.at ?? 0) - Number(y.at ?? 0))) {
      ops.push({ op: 'move', clip: c.id, at: round(Math.max(0, Number(c.at ?? 0) - removedFilm)) });
    }
    /* 别的轨道上口播开始之后还在的片段(字幕、B-roll、一直放的音乐) */
    const endOf = (c) => (Array.isArray(c.time) && c.time.length === 2
      ? Number(c.at ?? 0) + (c.time[1] - c.time[0]) / Number(c.speed ?? 1) : Number(c.at ?? 0));
    const others = film.tracks.reduce((n, tr, k) => n + (k === t ? 0 : tr.clips.filter((c) => endOf(c) > at + 0.001).length), 0);
    if (others) warnings.push(`别的轨道上有 ${others} 个片段在这段口播开始之后,没有跟着挪,可能和口播对不上了`);
  }
  return { ops, pieces, removedFilm, warnings };
}

