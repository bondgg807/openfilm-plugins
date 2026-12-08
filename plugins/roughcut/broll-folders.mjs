// @ts-check
/**
 * 项目自己选的 B 素材文件夹(可以加好几个),跟全局的"素材库"(broll-library 插件,只管分析、不管铺设
 * 范围)是两件事——老 fork 的 shots-ipc.mjs 里本来就是分开的:素材库页只负责分析、看素材;分镜自己
 * 选的 B 素材文件夹(存在 plan.json 的 brolls 数组)才决定铺的时候从哪挑。这次把后面这半截加回来。
 *
 * 存这个项目自己的 .film/roughcut/broll-folders.json({ folders: [绝对路径...] }),跟 transcribe.mjs
 * 的转写缓存同一个落地惯例(root/.film/<插件>/...)。素材的分析状态/描述还是共用那份 broll.db(按
 * 绝对路径查),所以"素材库"分析过的素材,只要路径落在这里选的文件夹里,立刻能被铺设用到,不用重分析。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { mediaIn } from '../broll-library/library.mjs';
import { brollDbPath, openBrollDb } from './broll-db.mjs';

const configFile = (root) => join(root, '.film', 'roughcut', 'broll-folders.json');

/** 这个项目存的 B 素材文件夹列表(原样返回,不检查是否还存在)。 */
export function foldersOf(root) {
  try {
    const list = JSON.parse(readFileSync(configFile(root), 'utf8')).folders;
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function save(root, list) {
  const file = configFile(root);
  mkdirSync(join(root, '.film', 'roughcut'), { recursive: true });
  writeFileSync(file, JSON.stringify({ folders: list }, null, 2));
}

/** 加一个 B 素材文件夹(已经有就不重复加);文件夹不存在会抛错。 */
export function addFolder(root, folder) {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('文件夹不存在');
  const list = foldersOf(root);
  if (!list.some((f) => resolve(f) === resolve(folder))) save(root, [...list, folder]);
  return foldersOf(root);
}

/** 去掉一个 B 素材文件夹。 */
export function removeFolder(root, folder) {
  save(root, foldersOf(root).filter((f) => resolve(f) !== resolve(folder)));
  return foldersOf(root);
}

/**
 * 这个文件夹是不是"通用库"(不属于某个 IP 的空镜):文件夹名,或者里面某一级子目录名,带"通用"就算。
 * 讲产品的句子只能用 IP 自己文件夹里的素材,通用库的空镜只给讲学生问题这类句子用(见 broll-prompts.mjs)。
 */
const isGeneralName = (name) => name.includes('通用');
const isGeneral = (folder, rel) => isGeneralName(basename(folder)) || rel.split('/').slice(0, -1).some(isGeneralName);

/** 每个文件夹的统计,给面板显示:{ folder, general, missing, total, analyzed }。 */
export function folderStats(root) {
  const db = openBrollDb(brollDbPath());
  try {
    return foldersOf(root).map((folder) => {
      const general = isGeneralName(basename(folder));
      if (!existsSync(folder)) return { folder, general, missing: true, total: 0, analyzed: 0 };
      const videos = mediaIn(folder);
      const analyzed = videos.filter((v) => db.status(v.path) === 'done').length;
      return { folder, general, missing: false, total: videos.length, analyzed };
    });
  } finally { db.close(); }
}

/**
 * 这个项目选的几个文件夹,合起来去重后的素材,带分析状态和描述(给 matchAndLay 当候选池用)。
 * 同一个文件只算一次;选了不止一个文件夹时,rel 前面加文件夹名,免得重名素材认错。
 */
export function projectVideos(root) {
  const db = openBrollDb(brollDbPath());
  try {
    const folders = foldersOf(root).filter(existsSync);
    const seen = new Set();
    const videos = [];
    for (const folder of folders) {
      for (const v of mediaIn(folder)) {
        if (seen.has(v.path)) continue;
        seen.add(v.path);
        const rel = folders.length > 1 ? `${basename(folder)}/${v.rel}` : v.rel;
        videos.push({ ...v, rel, general: isGeneral(folder, v.rel), status: db.status(v.path), note: db.get(v.path) });
      }
    }
    return videos;
  } finally { db.close(); }
}
