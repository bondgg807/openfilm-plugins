/**
 * 混剪面板:选文件夹(里面放几条口播素材)→「生成文案」问 AI 挑开头/介绍老师/介绍产品/结尾四段,
 * 预览 → 确认后「铺到时间线」。裸 fetch 调同源 `/api/plugins/remix/…`,cookie 自动带鉴权;
 * 文件夹选择器用 `window.openfilmNative.pickFolder`(跟素材库插件一样)。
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
.list { font-size:12px; opacity:.72; max-height:90px; overflow:auto; }
.target { display:flex; gap:6px; align-items:center; font-size:12px; opacity:.85; }
.target input { width:64px; padding:5px 7px; border-radius:6px; border:1px solid var(--of-line,#3a3a3a);
  background:var(--of-bg2,#242424); color:inherit; font:inherit; }
.out { border-radius:8px; background:var(--of-bg2,#1e1e1e); padding:10px 12px; font-size:12px; }
.cat { margin:6px 0; }
.cat .tt { opacity:.6; font-size:11px; }
.cat .tx { margin-top:2px; }
.big { font-size:13px; font-weight:600; margin-bottom:4px; }
.sub { opacity:.7; margin-bottom:4px; }
.warn { color:#e0b44a; }
.err { color:#e86b6b; }
.muted { opacity:.6; }
`;

class RemixPanel extends HTMLElement {
  connectedCallback() {
    if (this._wired) return;
    this._wired = true;
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `<style>${CSS}</style>`;
    this.build();
  }

  get projectId() { return this.getAttribute('project-id') || ''; }

  api(path, init) {
    const base = `/api/plugins/remix/projects/${encodeURIComponent(this.projectId)}/`;
    return fetch(base + path, init).then(async (r) => {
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
      <div class="list" id="list"></div>
      <div class="target">
        目标时长(秒,留空按 50-80 秒):<input id="seconds" type="number" min="1" placeholder="默认">
      </div>
      <div class="target">
        生成几条混剪(互不选一模一样的段):<input id="count" type="number" min="1" max="20" value="1">
      </div>
      <div class="row">
        <button id="propose" class="go" disabled>生成文案</button>
        <button id="lay" disabled>铺到时间线</button>
      </div>
      <div class="out" id="out" style="display:none"></div>
    `;
    this.shadowRoot.append(wrap);
    const $ = (id) => this.shadowRoot.getElementById(id);
    this.el = { folder: $('folder'), pick: $('pick'), stat: $('stat'), list: $('list'), seconds: $('seconds'), count: $('count'), propose: $('propose'), lay: $('lay'), out: $('out') };
    this.el.pick.addEventListener('click', () => this.pickFolder());
    this.el.propose.addEventListener('click', () => this.propose());
    this.el.lay.addEventListener('click', () => this.layDown());
  }

  async pickFolder() {
    const picker = window.openfilmNative?.pickFolder;
    if (!picker) { this.el.stat.innerHTML = '<span class="err">这个环境选不了文件夹</span>'; return; }
    const folder = await picker({ title: '选混剪素材文件夹', button: '选择' });
    if (!folder) return;
    this.folder = folder;
    this.el.folder.textContent = folder;
    this.el.folder.classList.remove('empty');
    this.el.lay.disabled = true;
    this.el.out.style.display = 'none';
    try {
      const { videos } = await this.api('sources', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ folder }) });
      this.videos = videos ?? [];
      this.el.stat.textContent = `共找到 ${this.videos.length} 条素材`;
      this.el.list.textContent = this.videos.map((v) => v.rel).join(' · ') || '(没有)';
      this.el.propose.disabled = this.videos.length < 4;
      if (this.videos.length < 4) this.el.stat.innerHTML += ' <span class="warn">混剪要四类各用一条不同的素材,至少要 4 条</span>';
    } catch (e) { this.el.stat.innerHTML = `<span class="err">${e.message}</span>`; }
  }

  async propose() {
    const { propose, lay, out, seconds, count } = this.el;
    propose.disabled = true;
    lay.disabled = true;
    out.style.display = '';
    out.innerHTML = '<span class="muted">AI 在转写素材、挑文案中…(要转写加问模型,会慢一点)</span>';
    try {
      const body = JSON.stringify({
        folder: this.folder,
        targetSeconds: seconds.value ? Number(seconds.value) : undefined,
        count: count.value ? Number(count.value) : 1,
      });
      const r = await this.api('propose', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      this.showVariants(r.variants ?? []);
    } catch (e) {
      out.innerHTML = `<span class="err">${e.message}</span>`;
    } finally {
      propose.disabled = this.videos.length < 4;
    }
  }

  showVariants(variants) {
    const { out, lay } = this.el;
    this.variants = variants;
    const titles = { open: '开头', teacher: '介绍老师', product: '介绍产品', end: '结尾' };
    const ok = variants.filter((v) => v.ok);
    out.innerHTML = variants.map((v) => {
      if (!v.ok) {
        return `<div class="cat"><div class="tt">第 ${v.track} 条 · 不合规</div>`
          + (v.problems ?? []).map((p) => `<div class="warn">⚠ ${p}</div>`).join('') + '</div>';
      }
      return `<div class="cat"><div class="big">第 ${v.track} 条 · 共 ${v.stats.duration_seconds} 秒</div>`
        + Object.entries(v.stats.categories).map(([c, cat]) => `<div class="cat"><div class="tt">${titles[c] ?? c} · ${cat.videoId}</div><div class="tx">${cat.text}</div></div>`).join('')
        + '</div>';
    }).join('');
    lay.disabled = !ok.length;
  }

  async layDown() {
    const { lay, out } = this.el;
    lay.disabled = true;
    const ok = (this.variants ?? []).filter((v) => v.ok);
    let placed = 0;
    for (const v of ok) {
      try {
        const r = await this.api('stitch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ picks: v.picks, track: v.track }) });
        placed += r.placed.length;
      } catch (e) {
        out.innerHTML += `<div class="err">第 ${v.track} 条铺失败:${e.message}</div>`;
      }
    }
    out.innerHTML += `<div class="sub">共铺了 ${ok.length} 条混剪、${placed} 段到时间线。</div>`;
    lay.disabled = false;
  }
}

if (!customElements.get('of-remix-panel')) customElements.define('of-remix-panel', RemixPanel);
export default RemixPanel;
