// @ts-check
/**
 * 素材库面板的后端:不挂在哪个项目下(素材库跨项目共用),路由没有 /projects/:id 前缀。
 * 逻辑在 library.mjs,这里只接 HTTP、读 runtime.json 里配的看图 agent/模型。
 *
 *   GET  folder          现在选的文件夹 → { folder }
 *   POST folder          换一个文件夹(面板用 openfilmNative.pickFolder 选好路径再传过来) → { folder }
 *   GET  items           文件夹里的素材 + 分析状态 → { folder, videos }
 *   POST redo            标成要重新分析 → { count }  body: { paths?: string[] }(不给就是全部)
 *   POST analyze-next    分析队列里最前面一段(一次一段,面板循环调) → analyzeNext 的结果
 *   GET  thumb?path=     一段素材的缩略图(JPEG 原始字节),面板列表的预览图  query: path(必须在选的文件夹里面)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { libraryFolder, setLibraryFolder, libraryItems, redo, analyzeNext, thumbFor, pathInLibrary } from './library.mjs';

const RUNTIME = fileURLToPath(new URL('../roughcut/runtime.json', import.meta.url));

/** 看图用哪个 agent/模型,从 roughcut 插件的 runtime.json 读(跟配 B 素材共一份配置,见 SKILL.md)。 */
function brollModel() {
  let file = {};
  try { file = JSON.parse(readFileSync(RUNTIME, 'utf8')); } catch { /* 没配就算 */ }
  const b = file.broll;
  return b?.agent ? { agent: b.agent, options: b.model ? { model: b.model } : {} } : null;
}

/** @param {import('../../studio/server/plugin-servers.mjs').PluginStudio} studio */
export default (studio) => {
  const { HttpError, readJson } = studio;
  const bodyOf = async (/** @type {import('../../studio/server/http.mjs').Req} */ req) =>
    /** @type {{ folder?: string, paths?: string[] }} */ (await readJson(req).catch(() => ({})));

  /** @type {Record<string, import('../../studio/server/plugin-servers.mjs').PluginHandler>} */
  const routes = {
    'GET /folder': async () => ({ folder: libraryFolder() }),

    'POST /folder': async ({ req }) => {
      const { folder } = await bodyOf(req);
      if (typeof folder !== 'string' || !folder) throw new HttpError(400, '没给文件夹路径');
      setLibraryFolder(folder);
      return { folder };
    },

    'GET /items': async () => {
      try { return await libraryItems(); } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /redo': async ({ req }) => {
      const { paths } = await bodyOf(req);
      try { return { count: redo(paths) }; } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'POST /analyze-next': async () => {
      const model = brollModel();
      try { return await analyzeNext({ askAgent: studio.askAgent, model }); } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
    },

    'GET /thumb': async ({ res, url }) => {
      const path = url.searchParams.get('path');
      if (!path || !pathInLibrary(path)) throw new HttpError(400, '这个路径不在选的素材文件夹里面');
      let jpeg;
      try { jpeg = await thumbFor(path); } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : String(e)); }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length, 'cache-control': 'private, max-age=86400' });
      res.end(jpeg);
    },
  };
  return routes;
};
