# OpenFilm 插件集

个人开发的 OpenFilm 插件，**全部以插件形式提供，不修改 OpenFilm 任何源码**，以便跟随程序频繁更新。

## 插件

| 目录 | 名称 | 作用 |
|---|---|---|
| `plugins/roughcut` | 粗剪 | 按转写粗剪口播视频：删重读、口头语和现场杂话，压短气口停顿；面板里还能标 B/V 句子、配素材铺 B、生成 V 画面 |
| `plugins/remix` | 混剪 | 按脚本和素材做混剪，转写、计划、出片走同一套流程 |
| `plugins/broll-library` | 素材库 | B 素材文件夹的批量分析与检索 |
| `plugins/style-library` | 风格库 | 手动攒的风格参考（图片/视频），每张单独写注释：颜色、排布、怎么动；AI 直接读，不走规则表 |

四个都是带面板的插件（`ui.js` + `openfilm.json` 的 `tab`），按 OpenFilm 0.4.x 的插件接口编写：
后端 `server.mjs` 由 Studio 的 `plugin-servers.mjs` 加载，通过 `PluginStudio`（`askAgent` / `project` / `readJson` / `HttpError`）与 Studio 和 agent 交互。

## 安装

把 `plugins/` 下的文件夹放进 OpenFilm 的 Skills 目录：

- macOS：`~/Movies/OpenFilm/Skills`
- Windows / Linux：`~/Videos/OpenFilm/Skills`
- 或设环境变量 `OPENFILM_SKILLS` 指向另一个目录
- 或放进某个项目的 `skills/` 目录，只给该项目用

重启 Studio 后，社区窗口里会列出这些工作台。

## 配置

每个要调用 agent 或转写的插件读自己目录下的 `runtime.json`。该文件**不进版本库**（机器相关路径），仓库里只放 `.example`，复制一份改路径即可：

```bash
cp plugins/roughcut/runtime.json.example plugins/roughcut/runtime.json
```

| 插件 | 字段 |
|---|---|
| roughcut | `python`（带 funasr 的 Python）、`models`（ModelScope 缓存）、`broll`/`v`（`agent`，可选 `model`） |
| remix | `python`、`models`、`agent`、可选 `model` |
| style-library | `agent`、可选 `model` |

`model` **不写就交给 Studio 决定**；写了就固定用那个模型。

## 转写环境

`transcribe.py` 依赖 Python + funasr / ModelScope，模型约 2.1G。`runtime.json` 的 `python` 和 `models` 指向本机的 venv 和缓存目录，不要在代码里写死。

## 与上游版本的关系

- 代码按 OpenFilm 0.4.1 时期的插件接口编写。换到更新的 OpenFilm 时，先看新版的 `plugins/README.md` 和 `studio/server/plugin-servers.mjs` 的 `askAgent` 签名，接口没变就能直接用。
- 本仓库**不含**任何 `apps/desktop` 源码改动。旧机器上"配B / 生成V 的模型跟随聊天选择器"是靠改源码实现的，插件侧没有对应能力：插件只能通过 `runtime.json` 指定，或完全不指定交给 Studio。

## 许可

个人使用。
