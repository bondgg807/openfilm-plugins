// @ts-check
/**
 * 风格库面板的后端:不挂在哪个项目下(风格库跨项目共用),路由没有 /projects/:id 前缀。逻辑在
 * styles.mjs,这里只接 HTTP(含"加参考"这条要读原始文件字节,不是 JSON,readRawBody 自己写)。
 * "分析视频"这条调的是 analyze.mjs(唯一借 AI 的地方,styles.mjs 本身不碰 AI)。
 *
 *   GET    /styles                        全部风格(含每条参考的 id/kind/ext/note)→ { styles }
 *   POST   /styles                        新建  body: { name? } → { style }
 *   PATCH  /styles/:id                    改名  body: { name } → { style }
 *   DELETE /styles/:id                    删掉整条风格 → { ok }
 *   POST   /styles/:id/refs?name=<文件名>  加一张参考(body 是原始文件字节)→ { ref }
 *   PATCH  /styles/:id/refs/:refId        改注释  body: { note } → { ref }
 *   DELETE /styles/:id/refs/:refId        删一张参考 → { ok }
 *   GET    /styles/:id/refs/:refId/thumb  缩略图(JPEG 原始字节)
 *   POST   /styles/:id/analyze?name=<视频文件名>  AI 分析一段视频,产出风格/动效参考(body 是原始字节)
 *                                          → { style, added: { styleFrames, motionRanges } }
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { listStyles, createStyle, renameStyle, deleteStyle, addRef, removeRef, setRefNote, thumbFor } from './styles.mjs';
import { analyzeVideo } from './analyze.mjs';

const RUNTIME = fileURLToPath(new URL('./runtime.json', import.meta.url));
const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

/** 没配置时的报错自带完整配置示例:这个插件没有 SKILL.md、没有设置面板,靠这段话让用户知道怎么配。 */
const RUNTIME_HELP = '没配分析视频用哪个 agent/模型:在 plugins/style-library/ 目录下新建一个 runtime.json,内容类似\n'
  + '{ "agent": "codex", "model": "gpt-5.6-sol" }\n'
  + '(agent 填聊天里能用的 agent 名字;model 不写就用那个 agent 的默认模型)';

/** 分析视频用哪个 agent/模型,从这个插件自己的 runtime.json 读(机器专属,不跟 roughcut 共享配置)。 */
function analyzeModel() {
  let file = {};
  try { file = JSON.parse(readFileSync(RUNTIME, 'utf8')); } catch { /* 没配就算 */ }
  return file?.agent ? { agent: file.agent, options: file.model ? { model: file.model } : {} } : null;
}

/** 原始字节的请求体(参考文件可以是视频,留够空间);超限抛 413,仿 http.mjs readJson 的写法但不转 JSON。 */
function readRawBody(/** @type {import('../../studio/server/http.mjs').Req} */ req, limit = 200 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('文件太大了')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** @param {import('../../studio/server/plugin-servers.mjs').PluginStudio} studio */
export default (studio) => {
  const { HttpError, readJson } = studio;
  const errMsg = (e) => (e instanceof Error ? e.message : String(e));

  /** @type {Record<string, import('../../studio/server/plugin-servers.mjs').PluginHandler>} */
  const routes = {
    'GET /styles': async () => listStyles(),

    'POST /styles': async ({ req }) => {
      const body = /** @type {{ name?: string }} */ (await readJson(req).catch(() => ({})));
      return createStyle(body.name);
    },

    'PATCH /styles/:id': async ({ req, params }) => {
      const body = /** @type {{ name?: string }} */ (await readJson(req).catch(() => ({})));
      try { return await renameStyle(params.id, body.name); } catch (e) { throw new HttpError(422, errMsg(e)); }
    },

    'DELETE /styles/:id': async ({ params }) => {
      try { return await deleteStyle(params.id); } catch (e) { throw new HttpError(422, errMsg(e)); }
    },

    'POST /styles/:id/refs': async ({ req, params, url }) => {
      const filename = url.searchParams.get('name');
      if (!filename) throw new HttpError(400, '没给文件名');
      let bytes;
      try { bytes = await readRawBody(req); } catch (e) { throw new HttpError(413, errMsg(e)); }
      if (!bytes.length) throw new HttpError(400, '文件是空的');
      try { return await addRef(params.id, { filename, bytes }); } catch (e) { throw new HttpError(422, errMsg(e)); }
    },

    'PATCH /styles/:id/refs/:refId': async ({ req, params }) => {
      const body = /** @type {{ note?: string }} */ (await readJson(req).catch(() => ({})));
      try { return await setRefNote(params.id, params.refId, body.note); } catch (e) { throw new HttpError(422, errMsg(e)); }
    },

    'DELETE /styles/:id/refs/:refId': async ({ params }) => {
      try { return await removeRef(params.id, params.refId); } catch (e) { throw new HttpError(422, errMsg(e)); }
    },

    'GET /styles/:id/refs/:refId/thumb': async ({ res, params }) => {
      let jpeg;
      try { jpeg = await thumbFor(params.id, params.refId); } catch (e) { throw new HttpError(422, errMsg(e)); }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length, 'cache-control': 'private, max-age=86400' });
      res.end(jpeg);
    },

    'POST /styles/:id/analyze': async ({ req, params, url }) => {
      const filename = url.searchParams.get('name');
      if (!filename) throw new HttpError(400, '没给文件名');
      if (!VIDEO.test(filename)) throw new HttpError(400, '只能分析视频文件');
      if (!studio.askAgent) throw new HttpError(422, '看图分析要借聊天里 agent 的模型,现在没有能用的 agent');
      const model = analyzeModel();
      if (!model) throw new HttpError(422, RUNTIME_HELP);
      let bytes;
      try { bytes = await readRawBody(req); } catch (e) { throw new HttpError(413, errMsg(e)); }
      if (!bytes.length) throw new HttpError(400, '文件是空的');
      try { return await analyzeVideo(params.id, { filename, bytes }, { askAgent: studio.askAgent, model }); }
      catch (e) { throw new HttpError(422, errMsg(e)); }
    },
  };
  return routes;
};
