// @ts-check
/**
 * 粗剪面板的后端(studio/server/plugin-servers.mjs):插件开着时,Studio 把 `/api/plugins/roughcut/…` 的请求
 * 转到这里,跑在 Studio 自己进程里。逻辑一行不重写——直接复用命令内核 roughcut.mjs 的 `listClips` / `roughcut`,
 * 跟命令行、智能体走同一套。转写环境走 runtime.json(见 transcribe.mjs),不靠环境变量。
 *
 *   GET  projects/:project/clips       时间线上可粗剪的口播视频 → { clips: [{ id, src, locked, length }] }
 *   POST projects/:project/plan        只算不改(dry-run)→ { clipId, stats, cuts, pieces, removed, warnings }
 *                                      body: { clipId?, pause?, all?, script? }
 *   POST projects/:project/apply       真改工程(editProjectFilm,可撤销)→ 同 plan
 *                                      body: { clipId?, pause?, all? }
 *   POST projects/:project/broll/match 标好的句子 → AI 并段配素材 → 铺到时间线 → { placed, skipped, ops }
 *                                      body: { clipId?, script?, marked }
 *   GET  projects/:project/broll/folders         这个项目选的 B 素材文件夹 → { folders: [{folder,missing,total,analyzed}] }
 *   POST projects/:project/broll/folders/add     加一个,body: { folder } → 同上
 *   POST projects/:project/broll/folders/remove  去掉一个,body: { folder } → 同上
 *   POST projects/:project/segments      存这个项目的 B/V 标记 + 重点词标记(铺设B 面板标的),连同
 *                                        当时选的口播源/文案一起存(给跨插件的"生成V"按钮没法选源/
 *                                        没存文案时退回用)→ { segments, words }
 *                                        body: { clipId?, script?, segments, words }
 *   POST projects/:project/v/generate    标了 V 的句子 → AI 两段式生成画面 → 铺;重点词覆盖到 V 画面的
 *                                        嵌进那段画面,没覆盖的单独生成透明背景强调效果铺在最上层(见 v.mjs)
 *                                        → { placed, skipped, ops }
 *                                        body: { clipId?, script?, styleId, dryRun? }(跨插件调用,见 v.mjs)
 *   POST projects/:project/v/task        标了 V 的句子 → 打包成任务说明文字,不调用 AI → { text }；
 *                                        "生成V"按钮现在走这条,交给聊天框里的 agent 自己读视频、自己生成
 *                                        (见 v.mjs 的 vTask)——跟 /v/generate 并列,不是它的替代
 *                                        body: { clipId?, script?, styleId }(跨插件调用,见 v.mjs)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { listClips, roughcut } from './roughcut.mjs';
import { listSources, sentencesOf, layBroll, matchAndLay } from './broll.mjs';
import { addFolder, removeFolder, folderStats } from './broll-folders.mjs';
import { setSegments } from './segments.mjs';
import { generateV, vTask } from './v.mjs';

const RUNTIME = fileURLToPath(new URL('./runtime.json', import.meta.url));

/**
 * 配素材用哪个 agent,从插件自己的 runtime.json 读(跟素材库看图共一份配置,见 SKILL.md)。
 * `model` 不写就跟随程序里聊天选的那个模型(Studio 的 ask 会套用当前选择),写了就固定用它。
 */
function brollModel() {
  let file = {};
  try { file = JSON.parse(readFileSync(RUNTIME, 'utf8')); } catch { /* 没配就算 */ }
  const b = file.broll;
  return b?.agent ? { agent: b.agent, options: b.model ? { model: b.model } : {} } : null;
}

/** 生成V用哪个 agent,跟配素材分开配(生成画面可能想配一个更强的模型);模型不写同样跟随程序里的选择。 */
function vModel() {
  let file = {};
  try { file = JSON.parse(readFileSync(RUNTIME, 'utf8')); } catch { /* 没配就算 */ }
  const v = file.v;
  return v?.agent ? { agent: v.agent, options: v.model ? { model: v.model } : {} } : null;
}

/** @param {import('../../studio/server/plugin-servers.mjs').PluginStudio} studio */
export default (studio) => {
  const { HttpError, readJson } = studio;
  const rootOf = async (/** @type {string} */ id) => (await studio.project(id)).path;
  /** 请求体当 JSON 读(空体/坏体给 {})。 */
  const bodyOf = async (/** @type {import('../../studio/server/http.mjs').Req} */ req) =>
    /** @type {{ clipId?: string, pause?: number, all?: boolean, script?: string,
     *   segments?: any[], words?: any[], files?: Record<string,string>, dryRun?: boolean, marked?: string[],
     *   image?: string, agent?: string, options?: Record<string, any>, folder?: string, styleId?: string }} */
    (await readJson(req).catch(() => ({})));

  /** @type {Record<string, import('../../studio/server/plugin-servers.mjs').PluginHandler>} */
  const routes = {
    'GET /projects/:project/clips': async ({ params }) => {
      const root = await rootOf(params.project);
      return { clips: await listClips(root) };
    },

    'POST /projects/:project/plan': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      try {
        return await roughcut(root, { clipId: b.clipId, pause: b.pause, all: b.all, script: b.script, dryRun: true });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /projects/:project/apply': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      try {
        return await roughcut(root, { clipId: b.clipId, pause: b.pause, all: b.all, dryRun: false });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    /* ── 配 B ── */

    'GET /projects/:project/broll/sources': async ({ params }) => {
      const root = await rootOf(params.project);
      return { sources: await listSources(root) };
    },

    'POST /projects/:project/broll/sentences': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      try {
        return await sentencesOf(root, { clipId: b.clipId, script: b.script });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /projects/:project/broll/lay': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      try {
        return await layBroll(root, { clipId: b.clipId, segments: b.segments, script: b.script, files: b.files, dryRun: b.dryRun });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /projects/:project/broll/match': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      const model = brollModel();
      if (!model) throw new HttpError(422, '没配配素材用哪个 agent/模型(插件 runtime.json 的 broll 项)');
      try {
        return await matchAndLay(root, { clipId: b.clipId, script: b.script, marked: b.marked, askAgent: studio.askAgent, model, dryRun: b.dryRun });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    /* 这个项目自己选的 B 素材文件夹(可以加好几个),跟"素材库"抽屉的全局文件夹是两件事——
     * 那边只管分析,这里决定「配素材并铺」从哪几个文件夹里挑。 */

    'GET /projects/:project/broll/folders': async ({ params }) => {
      const root = await rootOf(params.project);
      return { folders: folderStats(root) };
    },

    'POST /projects/:project/broll/folders/add': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      if (!b.folder) throw new HttpError(422, '没给文件夹路径');
      try {
        addFolder(root, b.folder);
        return { folders: folderStats(root) };
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /projects/:project/broll/folders/remove': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      if (!b.folder) throw new HttpError(422, '没给文件夹路径');
      removeFolder(root, b.folder);
      return { folders: folderStats(root) };
    },

    /* ── 配 V(铺设B 面板标了 V 的句子、重点词存盘,给跨插件的"生成V"按钮读) ── */

    'POST /projects/:project/segments': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      const { sentences, script, clipId } = await sentencesOf(root, { clipId: b.clipId, script: b.script });
      return setSegments(root, b.segments ?? [], b.words ?? [], sentences, script, clipId);
    },

    'POST /projects/:project/v/generate': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      const model = vModel();
      if (!model) throw new HttpError(422, '没配生成V用哪个 agent/模型(插件 runtime.json 的 v 项)');
      try {
        return await generateV(root, { clipId: b.clipId, script: b.script, styleId: b.styleId, askAgent: studio.askAgent, model, dryRun: b.dryRun });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /projects/:project/v/task': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      try {
        return await vTask(root, { clipId: b.clipId, script: b.script, styleId: b.styleId });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

  };
  return routes;
};
