// @ts-check
/**
 * 混剪面板的后端(studio/server/plugin-servers.mjs):插件开着时,Studio 把 `/api/plugins/remix/…` 的请求
 * 转到这里,跑在 Studio 自己进程里。逻辑一行不重写——直接复用命令内核 remix.mjs。转写环境走 runtime.json
 * (见 transcribe.mjs),不靠环境变量。
 *
 *   POST /projects/:project/sources   文件夹里能混剪的素材 → { videos: [{ path, rel }] }
 *                                     body: { folder }
 *   POST /projects/:project/propose   转写全部 → AI 挑四类,生成 count 条(默认1,互不选一模一样的段) →
 *                                     校验(不合规重试一次) → 预览。body: { folder, targetSeconds?, count? }
 *   POST /projects/:project/stitch    确认后铺到时间线 → { placed, track }
 *                                     body: { picks, track? }
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { listSourceCandidates, proposeAndValidate, stitch } from './remix.mjs';

const RUNTIME = fileURLToPath(new URL('./runtime.json', import.meta.url));

/** 挑文案用哪个 agent/模型,从插件自己的 runtime.json 读。 */
function remixModel() {
  let file = {};
  try { file = JSON.parse(readFileSync(RUNTIME, 'utf8')); } catch { /* 没配就算 */ }
  return file.agent ? { agent: file.agent, options: file.model ? { model: file.model } : {} } : null;
}

/** @param {import('../../studio/server/plugin-servers.mjs').PluginStudio} studio */
export default (studio) => {
  const { HttpError, readJson } = studio;
  const rootOf = async (/** @type {string} */ id) => (await studio.project(id)).path;
  const bodyOf = async (/** @type {import('../../studio/server/http.mjs').Req} */ req) =>
    /** @type {{ folder?: string, targetSeconds?: number, count?: number, picks?: any[], track?: number }} */
    (await readJson(req).catch(() => ({})));

  /** @type {Record<string, import('../../studio/server/plugin-servers.mjs').PluginHandler>} */
  const routes = {
    'POST /projects/:project/sources': async ({ req }) => {
      const { folder } = await bodyOf(req);
      if (typeof folder !== 'string' || !folder) throw new HttpError(400, '没给文件夹路径');
      return { videos: listSourceCandidates(folder) };
    },

    'POST /projects/:project/propose': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      if (typeof b.folder !== 'string' || !b.folder) throw new HttpError(400, '没给文件夹路径');
      const model = remixModel();
      if (!model) throw new HttpError(422, '没配混剪用哪个 agent/模型(插件 runtime.json 的 agent 项)');
      const candidates = listSourceCandidates(b.folder);
      if (!candidates.length) throw new HttpError(422, '这个文件夹里没找到视频素材');
      try {
        return await proposeAndValidate(root, { paths: candidates.map((c) => c.path), targetSeconds: b.targetSeconds, count: b.count, askAgent: studio.askAgent, model });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /projects/:project/stitch': async ({ req, params }) => {
      const root = await rootOf(params.project);
      const b = await bodyOf(req);
      try {
        return await stitch(root, { picks: b.picks, track: b.track });
      } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },
  };
  return routes;
};
