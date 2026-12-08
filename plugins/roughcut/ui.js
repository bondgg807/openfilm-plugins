/**
 * 库抽屉里的一栏(openfilm.json `tab` + package.json `browser`)。一个自包含的自定义元素,Studio `import`
 * 后 `customElements.define`,再塞属性 `project-id`。左边一条竖排侧栏切两块:
 *   粗剪    选片段 → 拉松紧 → 预览 → 应用(已就绪,后端 server.mjs 复用 roughcut.mjs)
 *   铺设B  给口播铺画面(占位,等「配 B 素材」搬过来再填)
 * 裸 `fetch` 调同源 `/api/plugins/roughcut/…`,cookie 自动带鉴权。不碰上游一行。
 */
const CSS = `
:host { display:block; height:100%; font:13px/1.5 system-ui,sans-serif; color:var(--of-fg,#e7e7e7); }
.panel { display:flex; height:100%; }
.rail { flex:0 0 62px; display:flex; flex-direction:column; gap:2px; padding:8px 6px;
  border-right:1px solid var(--of-line,#333); background:var(--of-bg2,#1c1c1c); }
.rail button { display:flex; flex-direction:column; align-items:center; gap:3px; padding:8px 2px;
  border:0; border-radius:8px; background:transparent; color:inherit; font:inherit; cursor:pointer; opacity:.6; }
.rail button .ic { font-size:17px; line-height:1; }
.rail button .lb { font-size:11px; }
.rail button[aria-pressed="true"] { background:var(--of-bg,#2e2e2e); opacity:1; }
.content { flex:1; min-width:0; overflow:auto; }
.view { display:none; }
.view[data-on="true"] { display:block; }
.wrap { padding:14px 16px; display:flex; flex-direction:column; gap:14px; }
.soon { padding:28px 20px; display:flex; flex-direction:column; gap:10px; }
.soon .big { font-size:15px; font-weight:600; }
.soon p { margin:0; font-size:12px; opacity:.72; line-height:1.7; }
.brwrap { padding:14px 16px; display:flex; flex-direction:column; gap:12px; }
.scriptbox summary { font-size:11px; letter-spacing:.04em; text-transform:uppercase; opacity:.6; cursor:pointer; }
.scriptbox textarea { width:100%; box-sizing:border-box; margin-top:6px; min-height:60px; resize:vertical;
  padding:7px 9px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a); background:var(--of-bg2,#242424); color:inherit; font:inherit; }
.hint { font-size:12px; opacity:.6; }
.sents { display:flex; flex-direction:column; gap:3px; }
.sent { padding:7px 10px; border-radius:7px; border:1px solid transparent; cursor:pointer;
  background:var(--of-bg2,#242424); display:flex; gap:8px; align-items:baseline;
  user-select:none; -webkit-user-select:none; }
.sent:hover { border-color:var(--of-line,#444); }
.sent .tm { font-size:10px; opacity:.45; flex:0 0 38px; font-variant-numeric:tabular-nums; }
.sent .tx { flex:1; }
.sent:focus { outline:none; }
.sent[data-sel="true"] { background:rgba(74,124,255,.22); border-color:var(--of-accent,#4a7cff); }
.sent .badges { display:flex; gap:4px; margin-left:auto; align-self:center; flex:0 0 auto; }
.sent .bdg { font-size:10px; font-weight:700; padding:1px 5px; border-radius:4px; line-height:1.4; }
.sent .bdg.b { color:#fff; background:var(--of-accent,#4a7cff); }
.sent .bdg.v { color:#e0b44a; border:1px solid #e0b44a; }
.sent .ch { margin-right:2px; }
.sent .ch.wd-drag { background:rgba(255,171,64,.18); border-radius:3px; }
.sent .ch.wd-sel  { background:rgba(255,171,64,.16); padding:0 1px;
  border-top:1.5px solid rgba(255,171,64,.85); border-bottom:1.5px solid rgba(255,171,64,.85); }
.sent .ch.wd-sel:not(.wd-end) { margin-right:0; }
.sent .ch.wd-sel.wd-start { border-left:1.5px solid rgba(255,171,64,.85);
  border-top-left-radius:4px; border-bottom-left-radius:4px; }
.sent .ch.wd-sel.wd-end { border-right:1.5px solid rgba(255,171,64,.85);
  border-top-right-radius:4px; border-bottom-right-radius:4px; }
#bfolderAdd { align-self:flex-start; padding:6px 11px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; font-size:12px; cursor:pointer; }
.folders { display:flex; flex-direction:column; gap:3px; }
.folder-item { padding:6px 9px; border-radius:7px; background:var(--of-bg2,#1e1e1e);
  display:flex; gap:8px; align-items:center; }
.folder-item .nm { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; }
.folder-item .lib { flex:0 0 auto; font-size:10px; padding:1px 6px; border-radius:4px;
  background:var(--of-accent,#3a6fd8); color:#fff; opacity:.85; }
.folder-item .lib.general { background:var(--of-bg3,#3a3a3a); color:inherit; opacity:.7; }
.folder-item .stat { font-size:11px; opacity:.65; flex:0 0 auto; }
.folder-item .stat.warn { color:#e0b44a; opacity:1; }
.folder-item .rm { flex:0 0 auto; padding:3px 8px; border-radius:6px; border:1px solid var(--of-line,#3a3a3a);
  background:transparent; color:inherit; font:inherit; font-size:11px; cursor:pointer; }
.foot { position:sticky; bottom:0; margin:4px -16px -14px; padding:10px 16px;
  background:var(--of-bg,#1c1c1c); border-top:1px solid var(--of-line,#333); display:flex; gap:10px; align-items:center; }
.foot .cnt { flex:1; font-size:12px; opacity:.75; }
.row { display:flex; flex-direction:column; gap:6px; }
label.h { font-size:11px; letter-spacing:.04em; text-transform:uppercase; opacity:.6; }
select { width:100%; padding:7px 9px; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; }
.seg { display:flex; gap:6px; }
.seg button { flex:1; padding:7px 0; border-radius:7px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; cursor:pointer; }
.seg button[aria-pressed="true"] { background:var(--of-accent,#4a7cff); border-color:var(--of-accent,#4a7cff); color:#fff; }
.seg small { display:block; font-size:10px; opacity:.6; }
.checks { display:flex; flex-direction:column; gap:7px; }
.checks label { display:flex; gap:8px; align-items:center; cursor:pointer; }
.acts { display:flex; gap:8px; }
.acts button { flex:1; padding:9px 0; border-radius:8px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; cursor:pointer; }
.acts button.go { background:var(--of-accent,#4a7cff); border-color:var(--of-accent,#4a7cff); color:#fff; font-weight:600; }
.acts button:disabled { opacity:.5; cursor:default; }
.out { min-height:20px; padding:12px; border-radius:8px; background:var(--of-bg2,#1e1e1e);
  border:1px solid var(--of-line,#333); }
.big { font-size:18px; font-weight:600; }
.sub { font-size:12px; opacity:.72; margin-top:3px; }
.warn { font-size:12px; color:#e0b44a; margin-top:5px; }
.ok { font-size:12px; color:#6fcf7f; margin-top:5px; }
.err { color:#e86b6b; }
.muted { opacity:.6; }
`;

const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

class RoughcutPanel extends HTMLElement {
  static get observedAttributes() { return ['project-id']; }

  attributeChangedCallback(name, _old, val) {
    if (name === 'project-id' && val && this._wired) this.loadClips();
  }

  connectedCallback() {
    if (this._wired) return;
    this._wired = true;
    this.pause = 0.2;
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `<style>${CSS}</style>`;
    this.build();
    this.restoreUI();
    this.loadClips();
  }

  get projectId() { return this.getAttribute('project-id') || ''; }

  api(path, init) {
    const base = `/api/plugins/roughcut/projects/${encodeURIComponent(this.projectId)}/`;
    return fetch(base + path, init).then(async (r) => {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `Studio ${r.status}`);
      return body;
    });
  }
  build() {
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `
      <div class="rail" id="rail">
        <button data-view="cut" aria-pressed="true"><span class="ic">✂️</span><span class="lb">粗剪</span></button>
        <button data-view="broll" aria-pressed="false"><span class="ic">🎞️</span><span class="lb">铺设B</span></button>
      </div>
      <div class="content">
        <div class="view" data-view="cut" data-on="true">
          <div class="wrap">
            <div class="row">
              <label class="h">片段</label>
              <select id="clip"></select>
            </div>
            <div class="row">
              <label class="h">气口松紧</label>
              <div class="seg" id="pause">
                <button data-v="0.1" aria-pressed="false">紧<small>0.1s</small></button>
                <button data-v="0.2" aria-pressed="true">中<small>0.2s</small></button>
                <button data-v="0.3" aria-pressed="false">松<small>0.3s</small></button>
              </div>
            </div>
            <div class="checks">
              <label><input type="checkbox" id="all"> 删掉所有建议(含把握不大的)</label>
            </div>
            <div class="acts">
              <button id="btnPreview">预览</button>
              <button id="btnApply" class="go">应用</button>
            </div>
            <div class="out" id="out"><span class="muted">选片段，预览看删多少，满意再应用。</span></div>
          </div>
        </div>
        <div class="view" data-view="broll" data-on="false">
          <div class="brwrap">
            <div class="row">
              <label class="h">B 素材文件夹</label>
              <button id="bfolderAdd">加一个…</button>
            </div>
            <div class="folders" id="bfolders"></div>
            <div class="row">
              <label class="h">口播</label>
              <select id="bsrc"></select>
            </div>
            <details class="scriptbox">
              <summary>文案（可选，贴上分句更准）</summary>
              <textarea id="bscript" placeholder="把这条口播的文案贴进来…"></textarea>
            </details>
            <div class="acts">
              <button id="bread" class="go">读取句子</button>
            </div>
            <div class="hint" id="bhint">点「读取句子」把这条口播转写成一句一句，再点想配 B 的那几句。</div>
            <div class="sents" id="bsents"></div>
            <div class="out" id="bout" style="display:none"></div>
            <div class="foot" id="bfoot" style="display:none">
              <span class="cnt" id="bcnt"></span>
              <button id="blay" class="go" disabled>配素材并铺</button>
            </div>
          </div>
        </div>
      </div>`;
    this.shadowRoot.append(panel);
    const $ = (id) => this.shadowRoot.getElementById(id);
    this.el = { clip: $('clip'), pause: $('pause'), all: $('all'),
      out: $('out'), preview: $('btnPreview'), apply: $('btnApply'),
      bfolderAdd: $('bfolderAdd'), bfolders: $('bfolders'),
      bsrc: $('bsrc'), bscript: $('bscript'), bread: $('bread'), bhint: $('bhint'),
      bsents: $('bsents'), bfoot: $('bfoot'), bcnt: $('bcnt'), blay: $('blay'), bout: $('bout') };
    this.segments = [];   /* [{ from, to, kind:'B'|'V' }](句子 id,老 fork 的分段模型) */
    this.sel = null;      /* 当前选中的句子范围 { a, b }(句子在 this.sentences 里的下标) */
    this.sentences = [];
    this.words = new Map();  /* 句子id -> {from,to}(text 的码点下标,左闭右开)。一句最多一条,新选替换旧的。 */
    this._wdrag = null;      /* 拖选中的临时态 {i, a, b};松手后清空,不持久化,不接任何生成逻辑 */

    $('rail').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      for (const x of $('rail').children) x.setAttribute('aria-pressed', String(x === b));
      for (const v of this.shadowRoot.querySelectorAll('.view'))
        v.setAttribute('data-on', String(v.dataset.view === b.dataset.view));
      if (b.dataset.view === 'broll' && !this._brollReady) {
        this._brollReady = true;
        this.loadSources().then(() => { if (this.el.bsrc.value) this.readSentences(); });
        this.loadFolders();
      }
    });

    this.el.bfolderAdd.addEventListener('click', () => this.addBrollFolder());
    this.el.bfolders.addEventListener('click', (e) => {
      const btn = e.target.closest('.rm');
      if (btn) this.removeBrollFolder(btn.closest('.folder-item').dataset.folder);
    });
    this.el.bread.addEventListener('click', () => this.readSentences());
    this.el.bsents.addEventListener('mousedown', (e) => this.onWordMouseDown(e));
    this.el.bsents.addEventListener('click', (e) => {
      const row = e.target.closest('.sent');
      if (row) this.select(Number(row.dataset.i), e.shiftKey);
    });
    this.el.bsents.addEventListener('keydown', (e) => this.onKeys(e));
    this.el.blay.addEventListener('click', () => this.matchAndLay());

    this.el.pause.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      this.pause = Number(b.dataset.v);
      for (const x of this.el.pause.children) x.setAttribute('aria-pressed', String(x === b));
      this.saveUI();
    });
    this.el.preview.addEventListener('click', () => this.run(false));
    this.el.apply.addEventListener('click', () => this.run(true));
    this.el.all.addEventListener('change', () => this.saveUI());
    this.el.clip.addEventListener('change', () => { if (!this.el.clip.value) this.loadClips(); else this.saveUI(); });
    this.el.bsrc.addEventListener('change', () => this.saveUI());
    this.el.bscript.addEventListener('input', () => this.saveUI());
  }

  get _uiKey() { return `roughcut-ui-${this.projectId}`; }
  _savedUI() {
    try { return JSON.parse(localStorage.getItem(this._uiKey) || 'null') || {}; } catch { return {}; }
  }
  saveUI() {
    try {
      localStorage.setItem(this._uiKey, JSON.stringify({
        pause: this.pause,
        all: this.el.all.checked,
        clip: this.el.clip.value,
        bsrc: this.el.bsrc.value,
        bscript: this.el.bscript.value,
      }));
    } catch {}
  }
  restoreUI() {
    const s = this._savedUI();
    if (!s || typeof s !== 'object') return;
    if ([0.1, 0.2, 0.3].includes(s.pause)) {
      this.pause = s.pause;
      for (const b of this.el.pause.children) b.setAttribute('aria-pressed', String(Number(b.dataset.v) === this.pause));
    }
    if (typeof s.all === 'boolean') this.el.all.checked = s.all;
    if (s.bscript) this.el.bscript.value = s.bscript;
  }

  /** 填片段下拉;只有一条直接选它,没有就禁用按钮。 */
  async loadClips() {
    const { clip, preview, apply, out } = this.el;
    try {
      const { clips } = await this.api('clips');
      clip.innerHTML = '';
      if (!clips.length) {
        clip.innerHTML = '<option>时间线上没有口播视频</option>';
        preview.disabled = apply.disabled = true;
        return;
      }
      preview.disabled = apply.disabled = false;
      const refresh = document.createElement('option');
      refresh.value = '';
      refresh.textContent = '-- 刷新 --';
      clip.append(refresh);
      for (const c of clips) {
        const o = document.createElement('option');
        o.value = c.id;
        o.textContent = `${c.id}${c.length ? `  (${fmt(c.length)})` : ''}${c.locked ? '  🔒' : ''}`;
        o.disabled = c.locked;
        clip.append(o);
      }
      const savedClip = this._savedUI().clip;
      if (savedClip && clips.some((c) => c.id === savedClip && !c.locked)) clip.value = savedClip;
      else clip.value = clips.find((c) => !c.locked)?.id ?? '';
    } catch (e) { out.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 预览或应用:apply=true 才真改工程。 */
  async run(apply) {
    const { clip, all, preview, apply: btnApply, out } = this.el;
    preview.disabled = btnApply.disabled = true;
    out.innerHTML = '<span class="muted">转写 + 出刀中…(首次转写要几秒)</span>';
    const body = JSON.stringify({ clipId: clip.value || undefined, pause: this.pause, all: all.checked });
    try {
      const r = await this.api(apply ? 'apply' : 'plan',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      this.show(r, apply);
      if (apply) await this.loadClips();   /* 应用后 1→多段,刷新下拉 */
    } catch (e) {
      out.innerHTML = `<span class="err">${e.message}</span>`;
    } finally {
      preview.disabled = btnApply.disabled = false;
    }
  }

  /** 把结果画进输出框。 */
  show(r, applied) {
    const s = r.stats;
    const kinds = [['重读', s.retakes], ['口头语', s.fillers], ['现场', s.cues], ['文案外', s.offscript]]
      .filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ');
    let html = `<div class="big">${applied ? '已剪　' : ''}${fmt(s.source)} → ${fmt(s.output)}</div>`
      + `<div class="sub">删 ${s.removed}s · ${s.pauses} 处停顿${kinds ? ' · ' + kinds : ''} · ${r.pieces} 段</div>`;
    if (r.warnings?.length) html += r.warnings.map((w) => `<div class="warn">⚠ ${w}</div>`).join('');
    this.el.out.innerHTML = html;
  }

  /* ── 铺设 B ── */

  /** 列时间线上的口播源,填下拉。 */
  async loadSources() {
    const { bsrc, bread, bhint } = this.el;
    try {
      const { sources } = await this.api('broll/sources');
      bsrc.innerHTML = '';
      if (!sources.length) {
        bsrc.innerHTML = '<option>时间线上没有口播视频</option>';
        bread.disabled = true;
        return;
      }
      bread.disabled = false;
      for (const s of sources) {
        const o = document.createElement('option');
        o.value = s.id;
        o.textContent = `${s.id}${s.locked ? '  🔒' : ''}`;
        o.disabled = s.locked;
        bsrc.append(o);
      }
      const savedSrc = this._savedUI().bsrc;
      if (savedSrc && sources.some((s) => s.id === savedSrc && !s.locked)) bsrc.value = savedSrc;
    } catch (e) { bhint.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 列这个项目选的 B 素材文件夹(跟"素材库"抽屉的全局文件夹是两件事),画出来。 */
  async loadFolders() {
    const { bfolders } = this.el;
    try {
      const { folders } = await this.api('broll/folders');
      this.renderFolders(folders);
    } catch (e) { bfolders.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 画文件夹列表(路径用 textContent 赋值,防注入)。通用/IP 标签:文件夹名带"通用"就算通用库——
   *  讲产品的句子配素材时只认 IP 文件夹,通用库只给讲学生问题的句子用(broll-prompts.mjs)。 */
  renderFolders(folders) {
    const { bfolders } = this.el;
    bfolders.innerHTML = '';
    for (const f of folders) {
      const row = document.createElement('div');
      row.className = 'folder-item';
      row.dataset.folder = f.folder;
      row.innerHTML = '<span class="nm"></span><span class="lib"></span><span class="stat"></span><button class="rm">移除</button>';
      row.querySelector('.nm').textContent = f.folder;
      const lib = row.querySelector('.lib');
      lib.textContent = f.general ? '通用' : 'IP';
      lib.title = f.general
        ? '文件夹名带"通用":讲产品的句子配素材时不会用这里的素材'
        : '讲产品的句子配素材时只会从这类文件夹里挑';
      lib.classList.toggle('general', Boolean(f.general));
      const stat = row.querySelector('.stat');
      if (f.missing) { stat.textContent = '文件夹不见了'; stat.classList.add('warn'); }
      else stat.textContent = `共 ${f.total} 段 · 已分析 ${f.analyzed}`;
      bfolders.append(row);
    }
  }

  /** 加一个 B 素材文件夹(原生选择器选,存到这个项目)。 */
  async addBrollFolder() {
    const picker = window.openfilmNative?.pickFolder;
    if (!picker) { this.el.bfolders.innerHTML = '<span class="err">这个环境选不了文件夹</span>'; return; }
    const folder = await picker({ title: '添加 B 素材文件夹', button: '添加' });
    if (!folder) return;
    try {
      const body = JSON.stringify({ folder });
      const { folders } = await this.api('broll/folders/add', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      this.renderFolders(folders);
    } catch (e) { this.el.bfolders.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 去掉一个 B 素材文件夹。 */
  async removeBrollFolder(folder) {
    try {
      const body = JSON.stringify({ folder });
      const { folders } = await this.api('broll/folders/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      this.renderFolders(folders);
    } catch (e) { this.el.bfolders.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  /** 读取句子:转写选中的口播,成片句子列出来。 */
  async readSentences() {
    const { bsrc, bscript, bread, bhint, bsents } = this.el;
    bread.disabled = true;
    bhint.textContent = '转写中…（首次转写要几秒）';
    bsents.innerHTML = '';
    try {
      const body = JSON.stringify({ clipId: bsrc.value || undefined, script: bscript.value.trim() || undefined });
      const r = await this.api('broll/sentences', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      this.sentences = r.sentences || [];
      this.segments = r.segments ?? [];
      this.sel = null;
      this.words = new Map((r.words ?? []).map((w) => [w.id, { from: w.from, to: w.to }]));
      /* 框里没文案(比如重启后——文案本身不持久化)就回填存过那份(r.script),断句才能跟标记时
       * 一致,不然重点词按原文回溯的要求比 B/V 段严格,断句一变基本必丢(见 segments.mjs)。
       * 框里已经有文案(用户刚打开就自己贴了/编辑中)不覆盖。 */
      if (!bscript.value.trim() && r.script) { bscript.value = r.script; this.saveUI(); }
      this.renderSents();
      this.saveSegments();
      bhint.textContent = this.sentences.length
        ? '点一句选中，Shift+点或方向键选一段；按 B/V 标记，按 A 或 Backspace 清除标记。标了 V 的句子去风格库选个风格、点"生成V"。'
        : '这条口播没识别到句子。';
    } catch (e) {
      bhint.innerHTML = `<span class="err">${e.message}</span>`;
    } finally {
      bread.disabled = false;
    }
  }

  /** 把一句话按码点(不是 UTF-16 code unit)拆成若干 .ch span,每个挂 data-ci(字符下标,从 0 开始)。
   *  用 [...text] 迭代而不是 for(i<text.length) 按下标切,避免把代理对(emoji、生僻字)切坏——
   *  重点词拖选要靠这些 span 当鼠标落点的最小单位。 */
  renderChars(tx, text) {
    tx.textContent = '';
    const frag = document.createDocumentFragment();
    [...text].forEach((ch, ci) => {
      const span = document.createElement('span');
      span.className = 'ch';
      span.dataset.ci = String(ci);
      span.textContent = ch;
      frag.append(span);
    });
    tx.append(frag);
  }

  /** 画句子列表。 */
  renderSents() {
    const { bsents, bfoot } = this.el;
    bsents.innerHTML = '';
    this.sentences.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'sent';
      row.dataset.id = s.id;
      row.dataset.i = String(i);
      row.tabIndex = -1;   /* 能被 .focus() 聚焦接键盘,但不占 Tab 顺序 */
      row.innerHTML = `<span class="tm">${fmt(s.start)}</span><span class="tx"></span><span class="badges"></span>`;
      this.renderChars(row.querySelector('.tx'), s.text);
      bsents.append(row);
    });
    bfoot.style.display = this.sentences.length ? '' : 'none';
    this.renderMarks();
  }

  /** 选中范围 { a, b }(下标,a<=b),没选返回 null。 */
  get range() {
    if (!this.sel) return null;
    return { a: Math.min(this.sel.a, this.sel.b), b: Math.max(this.sel.a, this.sel.b) };
  }

  /** 点一句选中(shift 从上次锚点延伸到这句);方向键也走这个。聚焦这一行,好接着收键盘。 */
  select(i, shift) {
    if (!this.sentences.length) return;
    i = Math.max(0, Math.min(this.sentences.length - 1, i));
    this.sel = shift && this.sel ? { a: this.sel.a, b: i } : { a: i, b: i };
    this.renderMarks();
    this.el.bsents.children[i]?.focus();
  }

  /** 方向键换一句/多选,B/V 标记,A 清除(跟老 fork ShotsPanel 同一套键盘)。 */
  onKeys(e) {
    if (!this.sentences.length || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const cur = this.sel?.b ?? -1;
      this.select(cur < 0 ? 0 : cur + (e.key === 'ArrowDown' ? 1 : -1), e.shiftKey);
      return;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); this.clearMark(); return; }
    const k = e.key.toLowerCase();
    if (k === 'b' || k === 'v') { e.preventDefault(); this.mark(k === 'b' ? 'B' : 'V'); }
    else if (k === 'a') { e.preventDefault(); this.clearMark(); }
  }

  /** 选中的几句标成 B 或 V:跟它们重叠的同一种段先去掉(同一种画面不叠两层),插入一段新的。 */
  mark(kind) {
    const { range } = this;
    if (!range) return;
    const idx = (id) => this.sentences.findIndex((s) => s.id === id);
    const keep = this.segments.filter((s) => s.kind !== kind || idx(s.to) < range.a || idx(s.from) > range.b);
    this.segments = [...keep, { from: this.sentences[range.a].id, to: this.sentences[range.b].id, kind }];
    this.renderMarks();
    this.saveSegments();
  }

  /** 清掉跟选中范围重叠的段(不管 B 还是 V);如果选区正好是单句且这句有重点词,连同清掉——
   *  重点词是单句维度的东西,多句范围(批量清 B/V)不该波及它。 */
  clearMark() {
    const { range } = this;
    if (!range) return;
    const idx = (id) => this.sentences.findIndex((s) => s.id === id);
    this.segments = this.segments.filter((s) => idx(s.to) < range.a || idx(s.from) > range.b);
    if (range.a === range.b) {
      const id = this.sentences[range.a]?.id;
      if (id !== undefined) this.words.delete(id);
    }
    this.renderMarks();
    this.saveSegments();
  }

  /** 把标记(B/V 段 + 重点词)存盘(给跨插件的"生成V"按钮读,见 plugins/style-library/ui.js)。标记是
   *  高频交互,不等这个请求、吞掉错误——偶尔一次没存上不影响当次面板操作,下次标记时还会再存一次。 */
  saveSegments() {
    const { bsrc, bscript } = this.el;
    const words = [...this.words].map(([id, { from, to }]) => ({ id, from, to }));
    const body = JSON.stringify({ clipId: bsrc.value || undefined, script: bscript.value.trim() || undefined, segments: this.segments, words });
    this.api('segments', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => {});
  }

  /* ── 重点词拖选:鼠标 mousedown→mousemove→mouseup,跟已有的 click/keydown 整句选中共存,
   *  互不冲突(onWordMouseDown 只在命中 .ch 时介入,且不 stopPropagation,click 照常冒泡)。
   *  一句话最多一个重点词,新拖的直接替换旧的;不跨句,拖出起点那一行就按几何位置 clamp 回来。 */

  /** .ch 上按下才进入拖选态;命中行内空白(时间戳/徽标/padding)直接 return,原生 click 逻辑接管。
   *  preventDefault 只为挡住浏览器原生的拖动选字,不 stopPropagation——mouseup 后 click 仍会冒泡。 */
  onWordMouseDown(e) {
    const ch = e.target.closest('.ch');
    if (!ch) return;
    const row = ch.closest('.sent');
    if (!row) return;
    e.preventDefault();
    const i = Number(row.dataset.i);
    const ci = Number(ch.dataset.ci);
    this._wdrag = { i, a: ci, b: ci };
    const onMove = (ev) => this.onWordMouseMove(ev);
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      this.onWordMouseUp();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  /** 拖动中:按指针位置算落在哪个字符上(shadowRoot.elementFromPoint,不是 document 的——
   *  open shadow DOM 下 document.elementFromPoint 只会命中 host 元素)。越出起点那一行就按几何位置
   *  clamp 到该行首/尾字符——一句话最多一个重点词,不支持跨句拖选。只重画这一行(高频调用,不跑全量)。 */
  onWordMouseMove(e) {
    const d = this._wdrag;
    if (!d) return;
    const row = this.el.bsents.children[d.i];
    const chars = row?.querySelectorAll('.ch');
    if (!chars || !chars.length) return;
    const hit = this.shadowRoot.elementFromPoint(e.clientX, e.clientY)?.closest?.('.ch');
    if (hit && row.contains(hit)) {
      d.b = Number(hit.dataset.ci);
    } else {
      const first = chars[0].getBoundingClientRect();
      const last = chars[chars.length - 1].getBoundingClientRect();
      if (e.clientY <= first.top) d.b = 0;
      else if (e.clientY >= last.bottom) d.b = chars.length - 1;
      else if (e.clientX <= first.left) d.b = 0;
      else if (e.clientX >= last.right) d.b = chars.length - 1;
      /* 否则(落在本行内的 .tm/.badges 等非字符元素):保持 d.b 不变 */
    }
    this.renderWordPreview();
  }

  /** 松手:起点终点字符相同 = 没真拖动,等同一次普通点击,不碰 this.words(交给冒泡上来的 click 选整句)。
   *  真拖了才落成重点词,替换掉这句之前的标记。 */
  onWordMouseUp() {
    const d = this._wdrag;
    this._wdrag = null;
    if (!d) return;
    this.clearWordPreview(d.i);
    if (d.a === d.b) return;
    const from = Math.min(d.a, d.b);
    const to = Math.max(d.a, d.b) + 1;   /* 左闭右开 */
    this.words.set(this.sentences[d.i].id, { from, to });
    this.renderMarks();
    this.saveSegments();
  }

  /** 拖选中的预览高亮(.wd-drag,跟最终态 .wd-sel 是两套样式)。 */
  renderWordPreview() {
    const d = this._wdrag;
    if (!d) return;
    const row = this.el.bsents.children[d.i];
    if (!row) return;
    const a = Math.min(d.a, d.b), b = Math.max(d.a, d.b);
    row.querySelectorAll('.ch').forEach((ch) => {
      const ci = Number(ch.dataset.ci);
      ch.classList.toggle('wd-drag', ci >= a && ci <= b);
    });
  }

  /** 松手后摘掉预览态残留 class(不管最终是否提交成重点词),最终态由 renderMarks() 的 .wd-sel 重新画。 */
  clearWordPreview(i) {
    this.el.bsents.children[i]?.querySelectorAll('.ch.wd-drag')
      .forEach((ch) => ch.classList.remove('wd-drag'));
  }

  /** 按 this.segments / this.sel 重画每一行的选中高亮和 B/V 徽标,更新计数和"配素材并铺"按钮。 */
  renderMarks() {
    const order = this.sentences.map((s) => s.id);
    const idx = (id) => order.indexOf(id);
    const { range } = this;
    for (const row of this.el.bsents.children) {
      const i = Number(row.dataset.i);
      row.dataset.sel = String(Boolean(range && i >= range.a && i <= range.b));
      const badges = row.querySelector('.badges');
      const here = this.segments.filter((s) => idx(s.from) <= i && i <= idx(s.to));
      badges.innerHTML = ['B', 'V'].filter((k) => here.some((s) => s.kind === k))
        .map((k) => `<span class="bdg ${k.toLowerCase()}">${k}</span>`).join('');
      const w = this.words.get(this.sentences[i]?.id);
      row.querySelectorAll('.ch').forEach((ch) => {
        const ci = Number(ch.dataset.ci);
        const on = Boolean(w) && ci >= w.from && ci < w.to;
        ch.classList.toggle('wd-sel', on);
        ch.classList.toggle('wd-start', on && ci === w.from);
        ch.classList.toggle('wd-end', on && ci === w.to - 1);
      });
    }
    const bSegs = this.segments.filter((s) => s.kind === 'B').length;
    const vSegs = this.segments.filter((s) => s.kind === 'V').length;
    this.el.bcnt.textContent = this.segments.length
      ? `B ${bSegs} 段 · V ${vSegs} 段`
      : '还没标句子';
    /* 铺的时候只认 B;V 现在只是标记,不接任何生成逻辑 */
    this.el.blay.disabled = !bSegs;
    this.el.blay.title = bSegs ? '' : '先选句子按 B 标记';
  }

  /** 配素材并铺:把标好 B 的句子 id(展开每段的范围)交给后端(AI 并段 + 配素材 + 铺到时间线)。 */
  async matchAndLay() {
    const { bsrc, bscript, blay, bout, bread } = this.el;
    /* 只把标了 B 的句子 id 带给后端——V 现在只是标记,不接配素材/生成这一步。后端 adjacentRuns 认的还是
       扁平的句子 id 数组,这里把每个 B 段(范围)展开成它覆盖的那几句 id */
    const idx = (id) => this.sentences.findIndex((s) => s.id === id);
    const bIds = [...new Set(this.segments.filter((s) => s.kind === 'B')
      .flatMap((s) => this.sentences.slice(idx(s.from), idx(s.to) + 1).map((x) => x.id)))];
    if (!bIds.length) return;
    blay.disabled = bread.disabled = true;
    bout.style.display = '';
    bout.innerHTML = '<span class="muted">AI 在分段配素材中…（要问模型，会慢一点）</span>';
    try {
      const body = JSON.stringify({
        clipId: bsrc.value || undefined,
        script: bscript.value.trim() || undefined,
        marked: bIds,
      });
      const r = await this.api('broll/match', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      this.showMatch(r);
    } catch (e) {
      bout.innerHTML = `<span class="err">${e.message}</span>`;
    } finally {
      bread.disabled = false;
      blay.disabled = !bIds.length;
    }
  }

  /** 画配素材的结果:铺了几段、跳过了几段(带原因,带那一段第一句的文字,方便对着看是哪句)。 */
  showMatch(r) {
    const { bout } = this.el;
    const placed = r.placed ?? [];
    const skipped = r.skipped ?? [];
    const textOf = (id) => this.sentences.find((s) => s.id === id)?.text ?? '';
    let html = `<div class="big">铺了 ${placed.length} 段</div>`;
    if (placed.length) {
      html += placed.map((p) => `<div class="ok">✓ 「${esc(textOf(p.id))}」</div>`).join('');
    }
    if (skipped.length) {
      html += `<div class="sub">跳过 ${skipped.length} 处：</div>`
        + skipped.map((s) => `<div class="warn">⚠ 「${esc(textOf(s.id))}」${s.reason}</div>`).join('');
    } else if (placed.length) {
      html += '<div class="sub">都配上了。</div>';
    }
    bout.innerHTML = html;
  }
}

/* 存在性守卫:模块万一被重复 import(带版本查询串),define 同名会抛错 */
if (!customElements.get('of-roughcut-panel')) customElements.define('of-roughcut-panel', RoughcutPanel);
export default RoughcutPanel;
