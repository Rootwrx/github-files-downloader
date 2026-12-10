(() => {
  'use strict';

  /* ---------------- settings ---------------- */
  const DEFAULTS = { mode: 'downloads', token: '' }; // 'downloads' | 'folder' | 'zip'
  let settings = { ...DEFAULTS };
  const loadSettings = () => chrome.storage.sync.get(DEFAULTS, s => (settings = s));
  loadSettings();
  chrome.storage.onChanged.addListener(loadSettings);

  /* ---------------- helpers ---------------- */
  const encPath = p => p.split('/').map(encodeURIComponent).join('/');

  function parseHref(href) {
    try {
      const u = new URL(href, location.origin);
      const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/(tree|blob)\/(.+)$/);
      if (!m) return null;
      return {
        owner: m[1], repo: m[2], type: m[3],
        rest: m[4].split('/').filter(Boolean).map(decodeURIComponent), // [ref..., path...]
      };
    } catch {
      return null;
    }
  }

  async function api(path) {
    const headers = { Accept: 'application/vnd.github+json' };
    if (settings.token) headers.Authorization = `Bearer ${settings.token}`;
    return fetch('https://api.github.com' + path, { headers });
  }

  function checkRateLimit(res) {
    if (res.status === 403 || res.status === 429) {
      throw new Error('GitHub API rate limit reached. Add a personal access token in the extension popup.');
    }
  }

  /* Branch names can contain "/", so /tree/<ref>/<path> is ambiguous.
     Try the shortest ref first and grow until GitHub recognises it. */
  async function resolveRef({ owner, repo, rest }) {
    // rest = [] -> repo root on the default branch (HEAD)
    const candidates = rest.length ? rest.map((_, i) => i + 1) : [0];
    for (const i of candidates) {
      const name = i ? rest.slice(0, i).join('/') : 'HEAD';
      const res = await api(`/repos/${owner}/${repo}/commits/${encPath(name)}`);
      checkRateLimit(res);
      if (res.ok) {
        const j = await res.json();
        // From here on use the commit SHA: immutable snapshot, no branch-name ambiguity
        return { ref: j.sha, path: rest.slice(i).join('/'), treeSha: j.commit.tree.sha };
      }
    }
    throw new Error('Could not resolve the branch/tag (private repo? add a token in the popup).');
  }

  // URL + headers to read one file at an exact commit
  function fileRequest(owner, repo, ref, path) {
    if (settings.token) {
      return {
        url: `https://api.github.com/repos/${owner}/${repo}/contents/${encPath(path)}?ref=${encodeURIComponent(ref)}`,
        headers: [
          { name: 'Authorization', value: `Bearer ${settings.token}` },
          { name: 'Accept', value: 'application/vnd.github.raw+json' },
        ],
      };
    }
    return { url: `https://raw.githubusercontent.com/${owner}/${repo}/${encPath(ref)}/${encPath(path)}`, headers: [] };
  }

  async function fetchFile(owner, repo, ref, path) {
    const { url, headers } = fileRequest(owner, repo, ref, path);
    const res = await fetch(url, { headers: Object.fromEntries(headers.map(h => [h.name, h.value])) });
    if (!res.ok) throw new Error(`${res.status} on ${path}`);
    return res.blob();
  }

  // chrome.downloads rejects these characters / trailing dots in path segments
  const safeSeg = s => s.replace(/[<>:"|?*\\\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || '_';

  // Fallback when the recursive tree is truncated (huge repos)
  async function walkContents(owner, repo, ref, dirPath, base = dirPath) {
    const res = await api(`/repos/${owner}/${repo}/contents/${encPath(dirPath)}?ref=${encodeURIComponent(ref)}`);
    checkRateLimit(res);
    if (!res.ok) throw new Error(`Cannot list ${dirPath} (${res.status})`);
    const out = [];
    for (const it of await res.json()) {
      if (it.type === 'dir') out.push(...(await walkContents(owner, repo, ref, it.path, base)));
      else if (it.type === 'file') out.push({ full: it.path, rel: base ? it.path.slice(base.length + 1) : it.path });
    }
    return out;
  }

  async function listFolderFiles(info) {
    const { owner, repo } = info;
    const { ref, path, treeSha } = await resolveRef(info);
    const res = await api(`/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`);
    checkRateLimit(res);
    if (!res.ok) throw new Error(`Tree request failed (${res.status})`);
    const tree = await res.json();
    let files;
    if (!tree.truncated) {
      const prefix = path ? path + '/' : '';
      files = tree.tree
        .filter(e => e.type === 'blob' && e.path.startsWith(prefix))
        .map(e => ({ full: e.path, rel: e.path.slice(prefix.length) }));
    } else {
      files = await walkContents(owner, repo, ref, path);
    }
    if (!files.length) throw new Error('Folder is empty.');
    return { ref, path, files };
  }

  async function pool(items, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const idx = i++; await fn(items[idx], idx); }
    }));
  }

  function saveBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  /* ---------------- minimal ZIP writer (store, no compression) ---------------- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = u8 => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };

  class ZipWriter {
    constructor() {
      this.parts = []; this.central = []; this.offset = 0; this.count = 0; this.centralSize = 0;
      const d = new Date();
      this.time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
      this.date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    }
    add(name, data) {
      const nb = new TextEncoder().encode(name);
      const crc = crc32(data), len = data.length;
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint16(8, 0, true); h.setUint16(10, this.time, true); h.setUint16(12, this.date, true);
      h.setUint32(14, crc, true); h.setUint32(18, len, true); h.setUint32(22, len, true);
      h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
      this.parts.push(h.buffer, nb, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true); c.setUint16(12, this.time, true);
      c.setUint16(14, this.date, true); c.setUint32(16, crc, true); c.setUint32(20, len, true);
      c.setUint32(24, len, true); c.setUint16(28, nb.length, true); c.setUint32(42, this.offset, true);
      this.central.push(c.buffer, nb);
      this.centralSize += 46 + nb.length;
      this.offset += 30 + nb.length + len;
      this.count++;
    }
    finish() {
      const e = new DataView(new ArrayBuffer(22));
      e.setUint32(0, 0x06054b50, true); e.setUint16(8, this.count, true); e.setUint16(10, this.count, true);
      e.setUint32(12, this.centralSize, true); e.setUint32(16, this.offset, true);
      return new Blob([...this.parts, ...this.central, e.buffer], { type: 'application/zip' });
    }
  }

  /* ---------------- download actions ---------------- */
  async function downloadFile(info) {
    const { owner, repo, rest } = info;
    const name = rest[rest.length - 1] || repo;
    let blob;
    if (settings.token) {
      const { ref, path } = await resolveRef(info);
      blob = await fetchFile(owner, repo, ref, path);
    } else {
      const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${encPath(rest.join('/'))}`);
      if (!res.ok) {
        if (res.status === 404) {
          throw new Error(`Could not fetch "${name}" (404). If this is a private repo, add a token in the extension popup.`);
        }
        throw new Error(`${res.status} fetching ${name}`);
      }
      blob = await res.blob();
    }
    saveBlob(blob, name);
  }

  async function writeToDir(root, relPath, blob) {
    const parts = relPath.split('/');
    let d = root;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
    const fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
  }

  async function downloadFolder(info, dirHandle, onProgress) {
    const { owner, repo } = info;
    onProgress('…');
    const { ref, path, files } = await listFolderFiles(info);
    const folderName = path ? path.split('/').pop() : repo;

    const viaDownloads = !dirHandle && settings.mode === 'downloads';
    const zip = dirHandle || viaDownloads ? null : new ZipWriter();
    const root = dirHandle ? await dirHandle.getDirectoryHandle(folderName, { create: true }) : null;
    const failed = [];
    let done = 0;
    onProgress(`0/${files.length}`);

    await pool(files, 6, async f => {
      try {
        if (viaDownloads) {
          const { url, headers } = fileRequest(owner, repo, ref, f.full);
          // Downloads/<repo>/[<folder>/]<sub/dirs>/<file>
          const filename = [repo, ...(path ? [folderName] : []), ...f.rel.split('/')].map(safeSeg).join('/');
          const r = await chrome.runtime.sendMessage({ type: 'ghdl-download', url, headers, filename });
          if (!r || !r.ok) throw new Error((r && r.error) || 'download failed');
        } else {
          const blob = await fetchFile(owner, repo, ref, f.full);
          if (root) await writeToDir(root, f.rel, blob);
          else zip.add(`${folderName}/${f.rel}`, new Uint8Array(await blob.arrayBuffer()));
        }
      } catch (e) {
        failed.push(f.full);
      }
      onProgress(`${++done}/${files.length}`);
    });

    if (zip) saveBlob(zip.finish(), `${folderName}.zip`);
    if (failed.length) throw new Error(`${failed.length} file(s) failed, e.g. ${failed[0]}`);
  }

  /* ---------------- UI ---------------- */
  const ICON = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M7.25 1.75a.75.75 0 0 1 1.5 0v6.69l2.22-2.22a.75.75 0 1 1 1.06 1.06l-3.5 3.5a.75.75 0 0 1-1.06 0l-3.5-3.5a.75.75 0 0 1 1.06-1.06l2.22 2.22V1.75ZM2.5 12.25a.75.75 0 0 1 1.5 0v.5c0 .14.11.25.25.25h7.5a.25.25 0 0 0 .25-.25v-.5a.75.75 0 0 1 1.5 0v.5A1.75 1.75 0 0 1 11.75 14.5h-7.5A1.75 1.75 0 0 1 2.5 12.75v-.5Z"/></svg>';

  function makeButton(info, label = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghdl-btn' + (label ? ' ghdl-bar-btn' : '');
    const idle = ICON + (label ? `<span>${label}</span>` : '');
    b.innerHTML = idle;
    const name = info.rest[info.rest.length - 1] || info.repo || 'file';
    b.title = info.type === 'tree' ? `Download folder "${name}"` : `Download file "${name}"`;
    b.setAttribute('aria-label', b.title);

    b.addEventListener('click', async e => {
      e.preventDefault(); e.stopPropagation();
      if (b.classList.contains('ghdl-busy')) return;

      // Folder picker must be opened directly from the click (user gesture)
      let dir = null;
      if (info.type === 'tree' && settings.mode === 'folder' && window.showDirectoryPicker) {
        try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); }
        catch (err) { if (err.name === 'AbortError') return; dir = null; }
      }

      b.classList.remove('ghdl-err');
      b.classList.add('ghdl-busy');
      try {
        if (info.type === 'blob') await downloadFile(info);
        else await downloadFolder(info, dir, t => (b.textContent = t));
      } catch (err) {
        console.error('[GitHub Downloader]', err);
        b.classList.add('ghdl-err');
        b.title = err.message;
        alert('GitHub Downloader: ' + err.message);
      } finally {
        b.classList.remove('ghdl-busy');
        b.innerHTML = idle;
      }
    });
    return b;
  }

  const ROW_SEL = [
    'tr.react-directory-row',
    '.js-navigation-item[role="row"]',
    'div.Box-row.js-navigation-item',
    'table[aria-labelledby="folders-and-files"] tbody tr',
  ].join(', ');

  function enhance() {
    const seen = new Set();
    document.querySelectorAll(ROW_SEL).forEach(row => {
      if (seen.has(row)) return;
      seen.add(row);
      if (row.closest('thead')) return;

      // A row can contain multiple matching anchors (e.g. GitHub renders both a
      // small-screen and a large-screen name cell). Add a button for each cell.
      const links = [...row.querySelectorAll('a[href*="/tree/"], a[href*="/blob/"]')];
      for (const link of links) {
        const text = (link.textContent || '').trim();
        if (!text || text === '..') continue;
        const info = parseHref(link.getAttribute('href'));
        if (!info) continue;

        // Place the button next to the filename. Prefer the filename column
        // (current GitHub UI) so it sits inline with the name, then fall back.
        const container =
          link.closest('.react-directory-filename-column') ||
          link.closest('.react-directory-filename-cell') ||
          link.closest('[role="rowheader"]') ||
          link.closest('td') ||
          link.parentElement;
        if (!container || container.querySelector('.ghdl-btn')) continue;

        container.appendChild(makeButton(info));
        row.classList.add('ghdl-row');
      }
    });
    enhanceCurrentDir();
    enhanceCurrentFile();
  }

  // Matches /owner/repo (default branch) and /owner/repo/tree/<ref>[/<path>]
  function currentDirInfo() {
    const m = location.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/tree\/(.+?))?\/?$/);
    if (!m) return null;
    return {
      owner: m[1], repo: m[2], type: 'tree',
      rest: m[3] ? m[3].split('/').filter(Boolean).map(decodeURIComponent) : [],
    };
  }

  function enhanceCurrentDir() {
    const table = document.querySelector(
      'table[aria-labelledby="folders-and-files"], .js-navigation-container[role="grid"]'
    );
    const old = document.querySelector('.ghdl-bar');
    const info = table && currentDirInfo();
    if (!info) { if (old) old.remove(); return; }
    if (old && old.dataset.path === location.pathname && old.nextElementSibling === table) return;
    if (old) old.remove();
    const bar = document.createElement('div');
    bar.className = 'ghdl-bar';
    bar.dataset.path = location.pathname;
    bar.appendChild(makeButton(info, 'Download this folder'));
    table.parentElement.insertBefore(bar, table);
  }

  // File page: /owner/repo/blob/<ref>/<path>
  function enhanceCurrentFile() {
    const old = document.querySelector('.ghdl-file-wrap');
    const m = location.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
    if (!m) { if (old) old.remove(); return; }

    // Prefer to sit next to GitHub's own "Raw" button; fall back to the top of the page.
    // GitHub may use absolute or relative hrefs depending on the view.
    const rawHref = `/${m[1]}/${m[2]}/raw/`;
    const anchor =
      document.querySelector(`main a[data-testid="raw-button"][href*="${rawHref}"]`) ||
      document.querySelector(`main a[href*="${rawHref}"]`) ||
      document.querySelector(`main a[data-testid="raw-button"]`) ||
      document.querySelector(`a[data-testid="raw-button"]`);
    const placement = anchor ? 'anchor' : 'fallback';
    if (old && old.dataset.path === location.pathname && old.dataset.placement === placement) return;
    if (old) old.remove();

    let info;
    try {
      info = {
        owner: m[1], repo: m[2], type: 'blob',
        rest: m[3].split('/').filter(Boolean).map(decodeURIComponent),
      };
    } catch {
      return;
    }
    const wrap = document.createElement('span');
    wrap.className = 'ghdl-file-wrap';
    wrap.dataset.path = location.pathname;
    wrap.dataset.placement = placement;
    wrap.appendChild(makeButton(info, 'Download'));

    if (anchor) {
      const group =
        anchor.closest('[role="group"]') ||
        anchor.closest('[data-component="ButtonGroup"]') ||
        anchor.closest('.prc-ButtonGroup-ButtonGroup-vFUrY') ||
        anchor;
      const target = group.parentElement || anchor.parentElement;
      if (target) {
        target.insertBefore(wrap, group.nextSibling);
      } else {
        wrap.classList.add('ghdl-bar');
        (document.querySelector('main') || document.body).prepend(wrap);
      }
    } else {
      wrap.classList.add('ghdl-bar');
      (document.querySelector('main') || document.body).prepend(wrap);
    }
  }

  let timer;
  new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(enhance, 150); })
    .observe(document.documentElement, { childList: true, subtree: true });
  // GitHub is a SPA; re-run on soft navigations too.
  document.addEventListener('turbo:load', enhance);
  document.addEventListener('turbo:render', enhance);
  document.addEventListener('pjax:end', enhance);
  document.addEventListener('soft-nav:end', enhance);
  window.addEventListener('popstate', enhance);
  enhance();
})();
