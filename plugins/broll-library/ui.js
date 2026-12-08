/**
 * 素材库抽屉(独立 tab,跟配 B 的时间线操作分开):选文件夹 → 看素材和分析状态 → 点「分析素材」,
 * AI 一段一段看关键帧写描述,存共用库(配 B 素材时照这些描述挑)。裸 fetch 调同源
 * `/api/plugins/broll-library/…`,cookie 自动带鉴权;文件夹选择器用 `window.openfilmNative.pickFolder`
 * (渲染进程原生有,面板能直接调,见 apps/desktop/src/preload.cjs)。
 */
const CSS = `
:host { display:block; height:100%; font:13px/1.5 system-ui,sans-serif; color:var(--of-fg,#e7e7e7); overflow:auto; }
.wrap { padding:14px 16px; display:flex; flex-direction:column; gap:12px; }
.row { display:flex; gap:8px; align-items:center; }
.folder { flex:1; padding:7px 9px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.folder.empty { opacity:.5; }
button { padding:7px 12px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; cursor:pointer; }
button.go { background:var(--of-accent,#4a7cff); border-color:var(--of-accent,#4a7cff); color:#fff; font-weight:600; }
button:disabled { opacity:.5; cursor:default; }
.stat { font-size:12px; opacity:.72; }
.prog { font-size:12px; opacity:.8; }
.list { display:flex; flex-direction:column; gap:3px; }
.item { border-radius:7px; background:var(--of-bg2,#1e1e1e); overflow:hidden; }
.item .head { padding:6px 9px; display:flex; gap:8px; align-items:center; cursor:pointer; }
.item .thumb { flex:0 0 auto; width:56px; height:32px; border-radius:5px; overflow:hidden; background:var(--of-bg,#141414);
  display:flex; align-items:center; justify-content:center; }
.item .thumb img { width:100%; height:100%; object-fit:cover; display:block; }
.item .main { flex:1; min-width:0; display:flex; flex-direction:column; gap:2px; }
.item .nm { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.item .sm { font-size:11px; opacity:.65; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.item .tag { font-size:10px; padding:1px 6px; border-radius:5px; flex:0 0 auto; }
.tag.new { background:#3a3a3a; opacity:.7; }
.tag.stale { background:#5a4a1a; color:#e0b44a; }
.tag.redo { background:#4a2a5a; color:#c98ae0; }
.tag.done { background:#1a4a2a; color:#6ad48a; }
.item .chev { flex:0 0 auto; opacity:.5; font-size:11px; transition:transform .15s; }
.item.open .chev { transform:rotate(90deg); }
.item .detail { display:none; padding:4px 9px 10px 77px; font-size:12px; line-height:1.6; border-top:1px solid var(--of-line,#333); }
.item.open .detail { display:block; }
.item .detail .row2 { display:flex; gap:6px; margin:4px 0; flex-wrap:wrap; }
.item .detail .chip { font-size:10px; padding:1px 6px; border-radius:5px; background:var(--of-bg,#141414); opacity:.8; }
.item .detail .k { opacity:.55; margin-right:4px; }
.item .detail .shot { opacity:.85; }
.err { color:#e86b6b; font-size:12px; }
.muted { opacity:.6; }
`;

const TAG = { new: '未分析', stale: '文件改过', redo: '待重写', done: '已分析' };

class BrollLibraryPanel extends HTMLElement {
  connectedCallback() {
    if (this._wired) return;
    this._wired = true;
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `<style>${CSS}</style>`;
    this.build();
    this.load();
  }

  api(path, init) {
    return fetch(`/api/plugins/broll-library/${path}`, init).then(async (r) => {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `Studio ${r.status}`);
      return body;
    });
  }

  build() {
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = `
      <div class="row">
        <div class="folder empty" id="folder">还没选文件夹</div>
        <button id="pick">选文件夹…</button>
      </div>
      <div class="row">
        <span class="stat" id="stat"></span>
      </div>
      <div class="row">
        <button id="analyze" class="go" disabled>分析素材</button>
        <button id="redoAll" disabled>全部标记重新分析</button>
      </div>
      <div class="prog" id="prog"></div>
      <div class="list" id="list"></div>
    `;
    this.shadowRoot.append(wrap);
    const $ = (id) => this.shadowRoot.getElementById(id);
    this.el = { folder: $('folder'), pick: $('pick'), stat: $('stat'), analyze: $('analyze'), redoAll: $('redoAll'), prog: $('prog'), list: $('list') };
    this.el.pick.addEventListener('click', () => this.pickFolder());
    this.el.analyze.addEventListener('click', () => this.analyzeAll());
    this.el.redoAll.addEventListener('click', () => this.redoAll());
    this.opened = new Set();   /* 展开了详情的素材路径 */
    this.el.list.addEventListener('click', (e) => {
      const head = e.target.closest('.head');
      if (!head) return;
      const path = head.closest('.item').dataset.path;
      if (this.opened.has(path)) this.opened.delete(path); else this.opened.add(path);
      this.renderList();
    });
  }

  async pickFolder() {
    const picker = window.openfilmNative?.pickFolder;
    if (!picker) { this.el.stat.innerHTML = '<span class="err">这个环境选不了文件夹</span>'; return; }
    const folder = await picker({ title: '选素材库文件夹', button: '选择' });
    if (!folder) return;
    try {
      await this.api('folder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ folder }) });
      await this.load();
    } catch (e) { this.el.stat.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 读文件夹和素材列表,画出来。 */
  async load() {
    const { folder, stat, analyze, redoAll } = this.el;
    try {
      const { folder: f, videos } = await this.api('items');
      folder.textContent = f || '还没选文件夹';
      folder.classList.toggle('empty', !f);
      this.videos = videos || [];
      const left = this.videos.filter((v) => v.status !== 'done').length;
      stat.textContent = f ? `共 ${this.videos.length} 段，${left ? `${left} 段待分析` : '全部分析过了'}` : '';
      analyze.disabled = redoAll.disabled = !f || !this.videos.length;
      analyze.textContent = left ? `分析素材（${left} 段）` : '分析素材';
      this.renderList();
    } catch (e) { stat.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 画素材列表(不重新请求后端,纯按 this.videos + this.opened 画)。 */
  renderList() {
    const { list } = this.el;
    list.innerHTML = '';
    for (const v of this.videos ?? []) {
      const open = this.opened.has(v.path);
      const row = document.createElement('div');
      row.className = `item${open ? ' open' : ''}`;
      row.dataset.path = v.path;
      row.innerHTML = `
        <div class="head">
          <span class="chev">▶</span>
          <div class="thumb"><img loading="lazy" src="/api/plugins/broll-library/thumb?path=${encodeURIComponent(v.path)}" alt="" onerror="this.remove()"></div>
          <div class="main">
            <span class="nm"></span>
            <span class="sm"></span>
          </div>
          <span class="tag ${v.status}">${TAG[v.status] ?? v.status}</span>
        </div>
        <div class="detail"></div>`;
      row.querySelector('.nm').textContent = v.rel;
      row.querySelector('.sm').textContent = v.note?.summary ?? (v.status === 'done' ? '' : '还没有描述');
      if (open) row.querySelector('.detail').append(this.noteView(v));
      list.append(row);
    }
  }

  /** 一段素材分析出来的详情(只看,不改):类别/画面内容/字/情绪/用场/能配不能配/镜头。没分析过就是提示文字。 */
  noteView(v) {
    const wrap = document.createElement('div');
    const n = v.note;
    if (!n) { wrap.className = 'muted'; wrap.textContent = v.status === 'stale' ? '素材文件改过,之前的描述先不显示了,重新分析一下' : '还没分析,点上面「分析素材」'; return wrap; }
    const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const chips = (xs) => (xs?.length ? `<div class="row2">${xs.map((x) => `<span class="chip">${esc(x)}</span>`).join('')}</div>` : '');
    const lines = (xs) => (xs?.length ? xs.map((x) => `<div>· ${esc(x)}</div>`) : []).join('');
    const clock = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
    wrap.innerHTML = [
      `<div><span class="k">画面</span>${esc(n.summary)}</div>`,
      n.kind ? `<div><span class="k">类别</span>${esc(n.kind === '产品' && n.product ? `产品 · ${n.product}` : n.kind)}</div>` : '',
      n.onScreen ? `<div><span class="k">画面里的字</span>${esc(n.onScreen)}</div>` : '',
      chips(n.moods), chips(n.uses),
      n.fits?.length ? `<div><span class="k">能配</span></div>${lines(n.fits)}` : '',
      n.avoid?.length ? `<div><span class="k">不能配</span></div>${lines(n.avoid)}` : '',
      n.shots?.length ? `<div><span class="k">镜头</span></div>${n.shots.map((s) => `<div class="shot">${clock(s.from)}–${clock(s.to)} ${esc(s.desc)}</div>`).join('')}` : '',
      n.source === 'person' ? '<div class="muted">人改过</div>' : '',
    ].filter(Boolean).join('');
    return wrap;
  }

  /** 全部标记重新分析。 */
  async redoAll() {
    try { await this.api('redo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); await this.load(); }
    catch (e) { this.el.stat.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 一段一段分析,直到队列空了或者点了停。 */
  async analyzeAll() {
    const { analyze, prog } = this.el;
    analyze.disabled = true;
    this._stop = false;
    analyze.textContent = '停止';
    analyze.disabled = false;
    const onClickStop = () => { this._stop = true; };
    analyze.onclick = onClickStop;
    try {
      for (;;) {
        if (this._stop) { prog.textContent = '已停止。'; break; }
        const r = await this.api('analyze-next', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        if (r.done) { prog.textContent = '都分析完了。'; break; }
        prog.textContent = r.saved ? `✓ ${r.rel}（还剩 ${r.left} 段）` : `⚠ ${r.rel}：${r.reason}（还剩 ${r.left} 段）`;
        await this.load();
      }
    } catch (e) {
      prog.innerHTML = `<span class="err">${e.message}</span>`;
    } finally {
      analyze.onclick = () => this.analyzeAll();
      await this.load();
    }
  }
}

if (!customElements.get('of-broll-library-panel')) customElements.define('of-broll-library-panel', BrollLibraryPanel);
export default BrollLibraryPanel;
