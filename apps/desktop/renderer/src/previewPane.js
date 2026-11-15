// Catalase — built-in preview pane (1.0.22): browser tab (live HTML/web
// preview via the main-process static server in main/previewServer.js) and
// document viewers (markdown, PDF, image, 1.0.25: docx/xlsx/pptx) for
// review/demo/testing without leaving the editor. All open-source: marked
// (markdown→HTML, MIT), DOMPurify (sanitizer, Apache-2.0/MPL-2.0), pdfjs-dist
// (Mozilla's own PDF renderer, Apache-2.0), mammoth (docx→HTML, BSD-2),
// SheetJS xlsx (Apache-2.0, installed from cdn.sheetjs.com -- npm's own
// published build, 0.18.5, carries a known prototype-pollution advisory
// SheetJS never patched there; their documented fix is their own CDN
// build instead, see package.json's xlsx dependency entry), fflate
// (pptx is a zip; MIT) for the slide-text outline extractor below.
//
// Every renderer here outputs into the SAME shared #preview-content host
// (tabs.js's previewContentEl) -- each tab's onShow callback owns clearing
// and repopulating it, since only one preview tab is ever visible at a time
// (the Monaco editor's own single-instance pattern, applied to previews).
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import * as mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import { unzipSync, strFromU8 } from 'fflate';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// marked's default output already escapes raw HTML in source text, but a
// markdown file can still embed literal <script>/<img onerror> etc -- run
// everything through DOMPurify regardless of source trust, matching this
// codebase's existing posture (chatPanel.js's own escapeHtml-before-innerHTML
// rule for anything LLM- or file-derived).
function renderMarkdownToHtml(markdownText) {
  const rawHtml = marked.parse(markdownText, { breaks: false, gfm: true });
  return DOMPurify.sanitize(rawHtml, { ADD_ATTR: ['target'] });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ---- Markdown preview --------------------------------------------------
// openMarkdownPreview(tabs, filePath, content): opens/updates a preview tab
// rendering `content` as sanitized HTML. Re-render on every call (the
// caller passes fresh content on file save) rather than diffing -- markdown
// documents are small enough that a full re-render is imperceptible.
export function openMarkdownPreview(tabs, filePath, getContent) {
  const key = `preview:md:${filePath}`;
  return tabs.openDomTab({
    key,
    title: filePath.split(/[\\/]/).pop(),
    icon: '📄',
    onShow: (host) => {
      host.innerHTML = `<div class="preview-doc-body">${renderMarkdownToHtml(getContent())}</div>`;
    },
    onClose: () => {},
  });
}

// ---- Image preview ------------------------------------------------------
export function openImagePreview(tabs, filePath, dataUrl) {
  const key = `preview:img:${filePath}`;
  return tabs.openDomTab({
    key,
    title: filePath.split(/[\\/]/).pop(),
    icon: '🖼',
    onShow: (host) => {
      host.innerHTML = `<div class="preview-image-view"><img src="${dataUrl}" alt="${escapeHtml(filePath)}" /></div>`;
    },
    onClose: () => {},
  });
}

// ---- PDF preview (pdf.js) ------------------------------------------------
// Renders every page to its own <canvas> at device pixel ratio, stacked
// scrollably -- the simplest correct approach for a review/demo viewer
// (no virtualization needed; Catalase isn't aiming to replace a dedicated
// PDF reader for huge documents).
export async function openPdfPreview(tabs, filePath, base64) {
  const key = `preview:pdf:${filePath}`;
  let destroyed = false;
  return tabs.openDomTab({
    key,
    title: filePath.split(/[\\/]/).pop(),
    icon: '📕',
    onShow: async (host) => {
      destroyed = false;
      host.innerHTML = '<div class="preview-error">Loading PDF…</div>';
      try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
        if (destroyed) return;
        host.innerHTML = '';
        const dpr = window.devicePixelRatio || 1;
        for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
          const page = await doc.getPage(pageNum);
          const viewport = page.getViewport({ scale: 1.25 * dpr });
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.style.width = `${viewport.width / dpr}px`;
          canvas.style.height = `${viewport.height / dpr}px`;
          canvas.style.display = 'block';
          canvas.style.margin = '0 auto 12px';
          canvas.style.boxShadow = '0 1px 4px rgba(0,0,0,0.4)';
          host.appendChild(canvas);
          const ctx = canvas.getContext('2d');
          await page.render({ canvasContext: ctx, viewport }).promise;
          if (destroyed) return;
        }
      } catch (err) {
        if (!destroyed) host.innerHTML = `<div class="preview-error">Could not render PDF: ${escapeHtml(err.message)}</div>`;
      }
    },
    onClose: () => {
      destroyed = true;
    },
  });
}

// Shared by all three office viewers below: base64 -> Uint8Array, same
// atob-loop pattern openPdfPreview already uses (no shape change to the
// file:openBinary IPC contract needed).
function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---- Word document preview (mammoth) ------------------------------------
// docx -> HTML. mammoth's output can carry the document's own formatting,
// links and images -- run it through the same DOMPurify pass as markdown
// rather than trusting it, since a .docx is as much "foreign file content"
// as any other.
export async function openDocxPreview(tabs, filePath, base64) {
  const key = `preview:docx:${filePath}`;
  return tabs.openDomTab({
    key,
    title: filePath.split(/[\\/]/).pop(),
    icon: '📝',
    onShow: async (host) => {
      host.innerHTML = '<div class="preview-error">Loading document…</div>';
      try {
        const bytes = base64ToBytes(base64);
        const result = await mammoth.convertToHtml({ arrayBuffer: bytes.buffer });
        const safeHtml = DOMPurify.sanitize(result.value, { ADD_ATTR: ['target'] });
        host.innerHTML = `<div class="preview-doc-body">${safeHtml}</div>`;
      } catch (err) {
        host.innerHTML = `<div class="preview-error">Could not render document: ${escapeHtml(err.message)}</div>`;
      }
    },
    onClose: () => {},
  });
}

// ---- Spreadsheet preview (SheetJS) ---------------------------------------
// Renders one sheet at a time as an HTML table, with tab buttons to switch
// sheets when there's more than one -- a readable review view, not a full
// spreadsheet editor/calculator.
export async function openXlsxPreview(tabs, filePath, base64) {
  const key = `preview:xlsx:${filePath}`;
  return tabs.openDomTab({
    key,
    title: filePath.split(/[\\/]/).pop(),
    icon: '📊',
    onShow: (host) => {
      host.innerHTML = '<div class="preview-error">Loading spreadsheet…</div>';
      try {
        const bytes = base64ToBytes(base64);
        const workbook = XLSX.read(bytes, { type: 'array' });
        const sheetNames = workbook.SheetNames;
        let activeSheet = sheetNames[0];

        function renderSheet() {
          const sheet = workbook.Sheets[activeSheet];
          const tableHtml = XLSX.utils.sheet_to_html(sheet, { editable: false });
          const tabsHtml = sheetNames.length > 1
            ? `<div class="preview-xlsx-tabs">${sheetNames.map((name) =>
                `<button type="button" class="preview-xlsx-tab${name === activeSheet ? ' preview-xlsx-tab-active' : ''}" data-sheet="${escapeHtml(name)}">${escapeHtml(name)}</button>`
              ).join('')}</div>`
            : '';
          host.innerHTML = `${tabsHtml}<div class="preview-doc-body preview-xlsx-table">${DOMPurify.sanitize(tableHtml)}</div>`;
          host.querySelectorAll('.preview-xlsx-tab').forEach((btn) => {
            btn.addEventListener('click', () => { activeSheet = btn.dataset.sheet; renderSheet(); });
          });
        }
        renderSheet();
      } catch (err) {
        host.innerHTML = `<div class="preview-error">Could not render spreadsheet: ${escapeHtml(err.message)}</div>`;
      }
    },
    onClose: () => {},
  });
}

// ---- Slide outline preview (pptx) ----------------------------------------
// No mature lightweight pure-JS visual pptx renderer exists, so this is
// deliberately a TEXT OUTLINE, not a slide-image view: unzip the pptx (it's
// a zip, like docx/xlsx under the hood) and pull each slide's text runs
// straight out of ppt/slides/slideN.xml. Labeled as an outline in the UI
// itself so expectations are set correctly -- this is for "what does this
// deck say", not "what does it look like".
function extractSlideText(slideXml) {
  // Each <a:t>...</a:t> is one run of literal text; a paragraph break is
  // <a:p>. Good enough for a readable outline without a full XML parser.
  const paragraphs = slideXml.split(/<a:p[ >]/).slice(1);
  return paragraphs
    .map((p) => [...p.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => m[1]).join(''))
    .filter((line) => line.trim())
    .join('\n');
}

export async function openPptxPreview(tabs, filePath, base64) {
  const key = `preview:pptx:${filePath}`;
  return tabs.openDomTab({
    key,
    title: filePath.split(/[\\/]/).pop(),
    icon: '📑',
    onShow: (host) => {
      host.innerHTML = '<div class="preview-error">Loading slide outline…</div>';
      try {
        const bytes = base64ToBytes(base64);
        const files = unzipSync(bytes);
        const slideNames = Object.keys(files)
          .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
          .sort((a, b) => {
            const na = parseInt(a.match(/slide(\d+)\.xml/)[1], 10);
            const nb = parseInt(b.match(/slide(\d+)\.xml/)[1], 10);
            return na - nb;
          });
        if (slideNames.length === 0) {
          host.innerHTML = '<div class="preview-error">No slides found in this file.</div>';
          return;
        }
        const slidesHtml = slideNames.map((name, i) => {
          const xml = strFromU8(files[name]);
          const text = extractSlideText(xml);
          return `<div class="preview-pptx-slide">
            <div class="preview-pptx-slide-num">Slide ${i + 1}</div>
            <pre class="preview-pptx-slide-text">${escapeHtml(text || '(no text)')}</pre>
          </div>`;
        }).join('');
        host.innerHTML = `
          <div class="preview-error preview-pptx-notice">Text outline only — not a visual slide view.</div>
          <div class="preview-doc-body">${slidesHtml}</div>`;
      } catch (err) {
        host.innerHTML = `<div class="preview-error">Could not read slides: ${escapeHtml(err.message)}</div>`;
      }
    },
    onClose: () => {},
  });
}

// ---- Browser / live preview tab -----------------------------------------
// One persistent tab backed by an <iframe>, re-navigable via the toolbar's
// URL field. `getPreviewInfo` resolves { port, root } from the main-process
// static server (main/previewServer.js); openWorkspacePreview() defaults the
// iframe to that server's root so a user can demo project HTML immediately,
// but the URL bar accepts ANY http(s) URL too (general-purpose browser tab,
// not just a project-file viewer).
export function createBrowserPreview(tabs, { urlInputEl, reloadBtnEl, popoutBtnEl, getPreviewInfo }) {
  const KEY = 'preview:browser';
  let iframeEl = null;
  // Tracks which source file (if any) the tab is currently rendering, for
  // the "View source" toggle (main.js) to know what to open back into
  // Monaco -- the tab's own key is always the fixed 'preview:browser', so
  // tabs.getActiveFilePath() alone can't distinguish "showing a.html" from
  // "showing b.html" the way a per-file preview key (markdown/pdf/image)
  // can. Cleared whenever the tab navigates to something that isn't a
  // file-tree-opened .html (a manually typed URL, or no workspace file).
  let currentSourcePath = null;

  function getCurrentSourcePath() {
    return currentSourcePath;
  }

  function navigate(url) {
    if (!iframeEl) return;
    urlInputEl.value = url;
    iframeEl.src = url;
  }

  // `overrideUrl` (1.0.25): an explicit URL that always wins, used when a
  // caller already knows exactly what to show (e.g. openFileAtPath's
  // .html routing) -- without it, re-opening this tab for a SECOND file
  // would silently load the FIRST file's now-stale urlInputEl.value instead
  // of the new one, since the "use the URL bar's current value" fallback
  // below has no way to distinguish "user typed this on purpose" from
  // "left over from the last file I opened".
  // `sourcePath` (1.0.25): the real filesystem path this call is previewing
  // (if any), stashed for the "View source" toggle. Cleared, not left
  // stale, whenever a caller opens the tab for something that isn't a
  // tracked source file.
  function openTab(initialPath, overrideUrl, sourcePath) {
    currentSourcePath = sourcePath || null;
    tabs.openDomTab({
      key: KEY,
      title: 'Browser',
      icon: '🌐',
      onShow: async (host) => {
        if (!iframeEl) {
          host.innerHTML = '';
          iframeEl = document.createElement('iframe');
          // sandbox: allow-scripts + allow-same-origin is the minimum for a
          // workspace's own HTML/JS demo to actually run; allow-forms/
          // allow-popups cover common demo needs (a contact form, "open in
          // new tab" links) without granting top-navigation or full
          // unrestricted access.
          iframeEl.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals');
          host.appendChild(iframeEl);
        }
        let startUrl = overrideUrl || urlInputEl.value;
        if (!startUrl) {
          const info = await getPreviewInfo();
          startUrl = info ? `http://127.0.0.1:${info.port}/${initialPath || ''}` : 'about:blank';
          if (!info) {
            host.querySelector('.preview-error')?.remove();
            const warn = document.createElement('div');
            warn.className = 'preview-error';
            warn.textContent = 'No workspace open — enter a URL above, or open a folder to preview its files.';
            host.prepend(warn);
          }
        }
        navigate(startUrl);
      },
      onClose: () => {
        iframeEl = null;
      },
    });
  }

  reloadBtnEl.addEventListener('click', () => navigate(urlInputEl.value));
  // Pop out to the user's real OS browser -- the in-app preview is a
  // sandboxed iframe (no devtools, no extensions, limited by its sandbox
  // flags), so anyone who hits one of those limits needs a one-click way
  // out rather than retyping the URL into an actual browser by hand.
  popoutBtnEl?.addEventListener('click', async () => {
    const url = urlInputEl.value.trim();
    if (!url) return;
    await window.catalase.openExternal(url);
    // openExternal only rejects http(s) URLs (see main.js), which can't
    // happen here -- the URL bar is always navigate()'d to an http(s) URL
    // already (preview server / file-tree .html routing / manual entry
    // auto-prefixed with http://) -- so no user-visible error path needed.
  });
  urlInputEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    currentSourcePath = null; // a manually typed URL is no longer "viewing <file>'s source"
    let url = urlInputEl.value.trim();
    if (url && !/^[a-z]+:\/\//i.test(url)) url = `http://${url}`;
    navigate(url);
  });

  // Forces the iframe to re-fetch, same as clicking the reload button --
  // for main.js's onFilesChanged to call when this tab is the active one
  // and an agent write may have changed the page it's showing. navigate()
  // itself already no-ops correctly if the tab isn't currently open
  // (iframeEl null), so no extra guard needed here.
  function reload() {
    navigate(urlInputEl.value);
  }

  return { openTab, getCurrentSourcePath, reload };
}
