/**
 * 风格库面板:列表(每条风格一张封面缩略图 + 名字 + 参考数)→ 点进详情页(改名、参考图/视频网格、
 * 每张参考自己的大预览图 + 注释输入框、删单张参考、加参考、删整条风格)。手动管理,没有任何 AI 调用。
 * 裸 fetch 调同源 `/api/plugins/style-library/…`,cookie 自动带鉴权;不碰上游一行。
 *
 * "按这个风格生成V画面"按钮不在这里调用 AI:打包一段任务说明文字(roughcut 插件的 `/v/task`,见那边
 * v.mjs 的 vTask),交给 Studio 集成的聊天框自动发送(`openfilm/studio` 的 `chat.ask`,`send: true`)——
 * 真正有文件/命令行权限的那个 agent 自己去看原始素材的画面、自己生成、自己编辑时间线。
 */
import { chat } from 'openfilm/studio';
const CSS = `
:host { display:block; height:100%; font:13px/1.5 system-ui,sans-serif; color:var(--of-fg,#e7e7e7); overflow:auto; }
.wrap { padding:14px 16px; display:flex; flex-direction:column; gap:12px; }
.row { display:flex; gap:8px; align-items:center; }
input[type="text"] { flex:1; padding:7px 9px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; }
button { padding:7px 12px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; cursor:pointer; }
button.go { background:var(--of-accent,#4a7cff); border-color:var(--of-accent,#4a7cff); color:#fff; font-weight:600; }
button.danger { color:#e86b6b; border-color:#5a2a2a; }
button:disabled { opacity:.5; cursor:default; }
.err { color:#e86b6b; font-size:12px; }
.muted { opacity:.6; }

/* 列表 */
.grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(140px, 1fr)); gap:10px; }
.card { border-radius:9px; background:var(--of-bg2,#1e1e1e); border:1px solid var(--of-line,#333); cursor:pointer;
  overflow:hidden; display:flex; flex-direction:column; }
.card:hover { border-color:var(--of-accent,#4a7cff); }
.card .cover { aspect-ratio:16/9; background:var(--of-bg,#141414); display:flex; align-items:center; justify-content:center; }
.card .cover img { width:100%; height:100%; object-fit:cover; display:block; }
.card .cover .ph { font-size:11px; opacity:.4; }
.card .meta { padding:7px 9px; display:flex; flex-direction:column; gap:2px; }
.card .nm { font-size:12.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.card .ct { font-size:11px; opacity:.6; }

/* 详情页 */
.back { align-self:flex-start; }
.titlebar { display:flex; gap:8px; align-items:center; }
.refgrid { display:grid; grid-template-columns:repeat(auto-fill, minmax(220px, 1fr)); gap:14px; }
.ref { border-radius:9px; background:var(--of-bg2,#1e1e1e); border:1px solid var(--of-line,#333); overflow:hidden;
  display:flex; flex-direction:column; }
.ref .prev { aspect-ratio:16/9; background:var(--of-bg,#141414); position:relative; }
.ref .prev img { width:100%; height:100%; object-fit:contain; display:block; }
.ref .prev .kind { position:absolute; top:5px; left:6px; font-size:10px; padding:1px 6px; border-radius:5px;
  background:rgba(0,0,0,.55); }
.ref .prev .rm { position:absolute; top:5px; right:5px; width:20px; height:20px; border-radius:50%; border:0;
  background:rgba(0,0,0,.55); color:#fff; cursor:pointer; font-size:12px; line-height:1; padding:0; }
.ref .note { margin:8px; padding:7px 9px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg,#191919); color:inherit; font:inherit; font-size:12px; resize:vertical; min-height:44px; }
.addref { border:1.5px dashed var(--of-line,#444); border-radius:9px; display:flex; align-items:center;
  justify-content:center; min-height:120px; cursor:pointer; opacity:.7; }
.addref:hover { opacity:1; border-color:var(--of-accent,#4a7cff); }
.prog { font-size:12px; opacity:.75; }
.confirm { display:flex; gap:8px; align-items:center; font-size:12px; }
`;

const fmtDate = (ms) => new Date(ms).toLocaleDateString();

class StyleLibraryPanel extends HTMLElement {
  connectedCallback() {
    if (this._wired) return;
    this._wired = true;
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `<style>${CSS}</style>`;
    this.view = 'list';   /* 'list' | 'detail' */
    this.openId = null;
    this.styles = [];
    this.renderRoot();
    this.load();
  }

  api(path, init) {
    return fetch(`/api/plugins/style-library/${path}`, init).then(async (r) => {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `Studio ${r.status}`);
      return body;
    });
  }

  /* Studio 挂面板时塞的属性(components/surfaces.tsx)——风格库本身跨项目共享,一直没用过这个属性,
   * "生成V"要知道当前是哪个项目(调 roughcut 插件的接口),这里才用上。 */
  get projectId() { return this.getAttribute('project-id') || ''; }

  /** 跨插件调 roughcut 插件的接口(风格库自己的 api() 硬编码了 style-library 的路径前缀,不能用)。 */
  roughcutApi(path, init) {
    return fetch(`/api/plugins/roughcut/projects/${encodeURIComponent(this.projectId)}/${path}`, init).then(async (r) => {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `Studio ${r.status}`);
      return body;
    });
  }

  async load() {
    try {
      const { styles } = await this.api('styles');
      this.styles = styles ?? [];
      this.renderRoot();
    } catch (e) {
      this.shadowRoot.querySelector('.wrap')?.insertAdjacentHTML('beforeend', `<div class="err">${e.message}</div>`);
    }
  }

  renderRoot() {
    this.shadowRoot.querySelector('.wrap')?.remove();
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    this.shadowRoot.append(wrap);
    this.wrap = wrap;
    if (this.view === 'detail' && this.styles.some((s) => s.id === this.openId)) this.renderDetail();
    else { this.view = 'list'; this.openId = null; this.renderList(); }
  }

  /* ── 列表 ── */

  renderList() {
    this.wrap.innerHTML = `
      <div class="row">
        <input type="text" id="newName" placeholder="新风格的名字(可留空)">
        <button class="go" id="create">+ 新建风格</button>
      </div>
      <div class="grid" id="grid"></div>
      <div id="listMsg"></div>
    `;
    const $ = (id) => this.wrap.querySelector(`#${id}`);
    $('create').addEventListener('click', () => this.createStyle($('newName').value));
    $('newName').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.createStyle($('newName').value); });
    const grid = $('grid');
    if (!this.styles.length) { grid.innerHTML = '<div class="muted">还没有风格,新建一条试试。</div>'; return; }
    for (const s of this.styles) {
      const card = document.createElement('div');
      card.className = 'card';
      const cover = s.refs[0];
      card.innerHTML = `
        <div class="cover">${cover ? `<img loading="lazy" src="/api/plugins/style-library/styles/${s.id}/refs/${cover.id}/thumb" alt="" onerror="this.closest('.cover').innerHTML='<span class=&quot;ph&quot;>看不出来</span>'">` : '<span class="ph">还没有参考图</span>'}</div>
        <div class="meta">
          <span class="nm"></span>
          <span class="ct">${s.refs.length} 张参考 · ${fmtDate(s.updatedAt)}</span>
        </div>`;
      card.querySelector('.nm').textContent = s.name;
      card.addEventListener('click', () => { this.view = 'detail'; this.openId = s.id; this.renderRoot(); });
      grid.append(card);
    }
  }

  async createStyle(name) {
    try { const { style } = await this.api('styles', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
      await this.load(); this.view = 'detail'; this.openId = style.id; this.renderRoot();
    } catch (e) { this.wrap.querySelector('#listMsg').innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /* ── 详情页 ── */

  renderDetail() {
    const style = this.styles.find((s) => s.id === this.openId);
    this.wrap.innerHTML = `
      <button class="back" id="back">← 回风格列表</button>
      <div class="titlebar">
        <input type="text" id="name" value="">
        <button class="danger" id="del">删除整条风格</button>
      </div>
      <div id="delConfirm"></div>
      <div class="row">
        <button id="analyzeBtn">AI 分析视频生成参考…</button>
        <button id="genVBtn" title="用这个风格给当前项目里标了 V 的句子生成动效画面">按这个风格生成 V 画面</button>
      </div>
      <div class="refgrid" id="refgrid"></div>
      <div class="prog" id="prog"></div>
      <input type="file" id="file" multiple accept="image/*,video/*" style="display:none">
      <input type="file" id="analyzeFile" accept="video/*" style="display:none">
    `;
    const $ = (id) => this.wrap.querySelector(`#${id}`);
    $('name').value = style.name;
    $('back').addEventListener('click', () => { this.view = 'list'; this.openId = null; this.renderRoot(); });
    $('name').addEventListener('blur', () => this.renameStyle(style.id, $('name').value));
    $('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
    $('del').addEventListener('click', () => this.askDeleteStyle(style.id));
    $('file').addEventListener('change', (e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; if (files.length) this.uploadRefs(style.id, files); });
    $('analyzeBtn').addEventListener('click', () => $('analyzeFile').click());
    $('analyzeFile').addEventListener('change', (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) this.analyzeVideo(style.id, f); });
    $('genVBtn').addEventListener('click', () => this.generateV(style.id));

    const refgrid = $('refgrid');
    for (const ref of style.refs) {
      const row = document.createElement('div');
      row.className = 'ref';
      row.innerHTML = `
        <div class="prev">
          <span class="kind">${ref.kind === 'video' ? '视频' : '图片'}</span>
          <button class="rm" title="删掉这张">✕</button>
          <img loading="lazy" src="/api/plugins/style-library/styles/${style.id}/refs/${ref.id}/thumb" alt="">
        </div>
        <textarea class="note" placeholder="这张图/视频想传达什么:颜色、排布、怎么用画面表达文案、怎么动……"></textarea>
      `;
      row.querySelector('.note').value = ref.note ?? '';
      row.querySelector('.note').addEventListener('blur', (e) => this.saveNote(style.id, ref.id, e.target.value));
      row.querySelector('.rm').addEventListener('click', () => this.removeRef(style.id, ref.id));
      refgrid.append(row);
    }
    const add = document.createElement('div');
    add.id = 'addTile';
    add.className = 'addref';
    add.textContent = '+ 添加参考图/视频';
    add.addEventListener('click', () => { if (!this._busy) $('file').click(); });
    refgrid.append(add);
  }

  async renameStyle(id, name) {
    const style = this.styles.find((s) => s.id === id);
    if (name === style.name) return;
    try { await this.api(`styles/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) }); await this.load(); }
    catch (e) { this.wrap.querySelector('#prog').innerHTML = `<span class="err">${e.message}</span>`; }
  }

  askDeleteStyle(id) {
    const box = this.wrap.querySelector('#delConfirm');
    box.innerHTML = `<div class="confirm">确定删除整条风格?不可恢复。
      <button class="danger" id="yes">确定删除</button><button id="no">取消</button></div>`;
    box.querySelector('#yes').addEventListener('click', () => this.deleteStyle(id));
    box.querySelector('#no').addEventListener('click', () => { box.innerHTML = ''; });
  }

  async deleteStyle(id) {
    try { await this.api(`styles/${id}`, { method: 'DELETE' }); this.view = 'list'; this.openId = null; await this.load(); }
    catch (e) { this.wrap.querySelector('#delConfirm').innerHTML = `<span class="err">${e.message}</span>`; }
  }

  async saveNote(styleId, refId, note) {
    try { await this.api(`styles/${styleId}/refs/${refId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note }) }); await this.load(); }
    catch (e) { this.wrap.querySelector('#prog').innerHTML = `<span class="err">${e.message}</span>`; }
  }

  async removeRef(styleId, refId) {
    try { await this.api(`styles/${styleId}/refs/${refId}`, { method: 'DELETE' }); await this.load(); }
    catch (e) { this.wrap.querySelector('#prog').innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /**
   * 上传一段视频交给 AI 分析(一次性长调用,没有中间步骤可汇报,只给粗粒度提示)。期间锁住
   * 分析按钮/删除整条风格/手动加参考,避免冲突。无论成败都重新 load(),因为部分参考可能已经
   * 落库,不能让界面停在跟库状态不一致的地方。
   */
  async analyzeVideo(styleId, file) {
    const prog = this.wrap.querySelector('#prog');
    const btns = [this.wrap.querySelector('#analyzeBtn'), this.wrap.querySelector('#del')].filter(Boolean);
    this._busy = true;
    btns.forEach((b) => { b.disabled = true; });
    prog.textContent = 'AI 分析中,可能需要一会…';
    try {
      const { added } = await this.api(`styles/${styleId}/analyze?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
      prog.textContent = `AI 分析完成:新增 ${added.styleFrames} 张风格参考、${added.motionRanges} 张动效参考`;
    } catch (e) {
      prog.innerHTML = `<span class="err">${e.message}</span>`;
    } finally {
      this._busy = false;
      await this.load();
    }
  }

  /**
   * 用这个风格给当前项目里标了 V 的句子生成画面:不在这里调用 AI,打包一段任务说明文字(roughcut
   * 插件的 `/v/task`),交给 Studio 集成的聊天框自动发送(`chat.ask` 的 `send: true`,跳过草稿框,
   * 不用人手动点发送)——真正生成画面是聊天框里的 agent 接下来自己做的事,这个按钮只管打包和转交。
   * 期间锁住按钮/删除整条风格,避免重复点。跟 `analyzeVideo` 的关键差异同原来一样:这个操作不改
   * 风格库自己的数据,完事**不** reload()(见原来这条注释的理由,`load()` 的整体重渲染会把刚设置
   * 好的提示文字冲掉)。
   */
  async generateV(styleId) {
    const prog = this.wrap.querySelector('#prog');
    const btns = [this.wrap.querySelector('#genVBtn'), this.wrap.querySelector('#del')].filter(Boolean);
    this._busy = true;
    btns.forEach((b) => { b.disabled = true; });
    prog.textContent = '在打包任务…';
    try {
      const { text, refThumbs } = await this.roughcutApi('v/task', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ styleId }) });
      if (!chat.ask) throw new Error('这个版本的 Studio 还没开放聊天框的自动发送接口');
      /* 把参考图缩略图组成 StudioRef,走顶层消息块传给 agent,agent 能直接看到图片 */
      const refs = (refThumbs ?? []).map((r) => ({
        kind: 'file',
        path: '',
        fileKind: r.kind === 'video' ? 'video' : 'image',
        image: { src: `data:image/jpeg;base64,${r.data}` },
        label: r.note ?? '',
      }));
      chat.ask({ text, refs, send: true });
      prog.textContent = '已经交给聊天框,AI 在处理(去聊天面板看进度)';
    } catch (e) {
      prog.innerHTML = `<span class="err">${e.message}</span>`;
    } finally {
      this._busy = false;
      btns.forEach((b) => { b.disabled = false; });
    }
  }

  /** 逐个传(每个文件一次 POST,原始字节),显示"正在上传 N/M"。 */
  async uploadRefs(styleId, files) {
    const prog = this.wrap.querySelector('#prog');
    for (let i = 0; i < files.length; i++) {
      prog.textContent = `正在上传 ${i + 1}/${files.length}…`;
      try {
        await this.api(`styles/${styleId}/refs?name=${encodeURIComponent(files[i].name)}`, { method: 'POST', body: files[i] });
      } catch (e) {
        prog.innerHTML = `<span class="err">${files[i].name}:${e.message}</span>`;
        await this.load();
        return;
      }
    }
    prog.textContent = '';
    await this.load();
  }
}

if (!customElements.get('of-style-library-panel')) customElements.define('of-style-library-panel', StyleLibraryPanel);
export default StyleLibraryPanel;
