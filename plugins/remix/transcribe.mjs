/**
 * 一条原始素材的逐字转写:交给离线的 FunASR(transcribe.py)跑出 { duration, frame, words, sentences, energy },
 * 缓存在 `<project>/.film/remix/<文件名>-<指纹>.json`(指纹:路径、大小、修改时间),同一个素材只转写一次。
 *
 * 跟 roughcut 插件的 transcribe.mjs 是同一套逻辑,各自独立一份(两个插件不共享转写进程/缓存)。
 * Python 解释器和模型缓存**不写死**:
 *   REMIX_PYTHON       FunASR 那个 venv 的 python.exe(装了 funasr + torch)
 *   MODELSCOPE_CACHE   ASR 模型下载到的目录(venv 里没有 remix-runtime.json 时必须给,否则会重新下载)
 * 都从 env 读,给 bin 命令和打包后的运行环境各自去设。ffmpeg 要在 PATH 上(抽音频用)。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./transcribe.py', import.meta.url));
const RUNTIME = fileURLToPath(new URL('./runtime.json', import.meta.url));
const STAGES = { audio: '正在提取音频', model: '正在加载转写模型', transcribe: '正在转写(逐字时间)' };

/**
 * 转写环境的两条设置,{ python, models }:
 *   python  装了 funasr + torch 的 python.exe
 *   models  ASR 模型下载到的目录(= MODELSCOPE_CACHE,否则模型会重下)
 * 环境变量(REMIX_PYTHON / MODELSCOPE_CACHE)优先;没有就读插件文件夹里机器专属的 runtime.json(git 忽略)。
 * 转写跑在 Studio 进程里(server.mjs),桌面 launcher 只放行 OPENFILM_*,这两个环境变量进不来,所以 runtime.json
 * 是桌面应用下的主路子(命令行/dev 里设了环境变量则优先)。
 */
function runtime() {
  let file = {};
  try { file = JSON.parse(readFileSync(RUNTIME, 'utf8')); } catch { /* 没有就算 */ }
  return {
    python: process.env.REMIX_PYTHON || file.python || '',
    models: process.env.MODELSCOPE_CACHE || file.models || '',
  };
}

/** FunASR 的 python;找不到就报一句能照着做的错。 */
function pythonOf() {
  const { python } = runtime();
  if (!python || !existsSync(python)) {
    throw new Error('转写环境没找到:把 REMIX_PYTHON 指向装了 funasr 的 python.exe,或在插件里放 runtime.json(见 SKILL.md)');
  }
  return python;
}

/** 给子进程的环境:PYTHONUTF8=1,补上 MODELSCOPE_CACHE(没有就重下模型)。 */
function env() {
  const { models } = runtime();
  return { ...process.env, PYTHONUTF8: '1', ...(models ? { MODELSCOPE_CACHE: models } : {}) };
}

/** 素材的缓存文件路径(指纹 = 路径|大小|修改时间)。 */
function cacheFile(root, video) {
  const st = statSync(video);
  const key = createHash('sha256').update(`${video}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 12);
  const dir = join(root, '.film', 'remix');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${basename(video, extname(video)).slice(0, 40)}-${key}.json`);
}

/** 跑 transcribe.py:视频 → out.json。stdout 每行一个 JSON(进度/结果)。 */
function run(video, out, onStage) {
  return new Promise((done, fail) => {
    const child = spawn(pythonOf(), ['-X', 'utf8', SCRIPT, '--input', video, '--output', out],
      { cwd: dirname(SCRIPT), env: env(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let result = null;
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-3000); });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let p;
      try { p = JSON.parse(line); } catch { return; }
      if (p?.progress) onStage(STAGES[p.stage] ?? p.stage);
      else if (typeof p?.ok === 'boolean') result = p;
    });
    child.once('error', fail);
    child.once('exit', (code) => {
      if (result?.ok) done();
      else fail(new Error(result?.error ?? (stderr.trim().split('\n').slice(-3).join('\n') || `转写退出,代码 ${code}`)));
    });
  });
}

/**
 * 素材的转写:有缓存用缓存,没有就转写一次。
 * @param {string} root 工程根 @param {string} video 素材的绝对路径
 * @param {(stage: string) => void} [onStage] 转写进度回调
 */
export async function transcribe(root, video, onStage = () => {}) {
  const file = cacheFile(root, video);
  if (!existsSync(file)) await run(video, file, onStage);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** 这个素材转写过没有(不触发转写)。 */
export const cached = (root, video) => existsSync(cacheFile(root, video));
