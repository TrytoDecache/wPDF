/* =========================================================================
   app.js — UI wiring: tabs, theme toggle and the three tool controllers.
   Depends on window.PDFKit.utils and window.PDFKit.engine
   ========================================================================= */
(function () {
  'use strict';

  const {
    $, $$, parseRanges, formatRanges, safeName, toast, Progress, Downloader, createFileList, wirePdfDropzone,
  } = PDFKit.utils;
  const engine = PDFKit.engine;

  /* ------------------------------ shared plumbing ----------------------------- */

  // Runs a task with the primary button disabled and consistent error handling.
  function makeRunner(button, progress, cancelButton) {
    let busy = false;
    let abortController = null;
    cancelButton.addEventListener('click', () => {
      if (abortController && !abortController.aborted) {
        abortController.abort();
        cancelButton.disabled = true;
        progress.reset('Cancelling…');
      }
    });
    return async function run(task) {
      if (busy) return;
      busy = true;
      abortController = new AbortController();
      button.disabled = true;
      button.classList.add('disabled');
      cancelButton.disabled = false;
      try {
        await task(abortController.signal);
      } catch (err) {
        console.error(err);
        if (err.name === 'AbortError') {
          progress.reset('Cancelled');
          toast('Operation cancelled.');
        } else {
          progress.reset('Error');
          toast(err.message || String(err), 'error');
        }
      } finally {
        busy = false;
        button.disabled = false;
        button.classList.remove('disabled');
        cancelButton.disabled = true;
        abortController = null;
      }
    };
  }

  const skippedNote = (skipped) => (skipped.length ? ` (skipped: ${skipped.join(', ')})` : '');
  const percent = (done, total) => (total ? (done / total) * 100 : 0);

  /* ---------------------------------- tabs ----------------------------------- */

  function initTabs() {
    const tabs = $$('.tab');
    const select = (name) => {
      tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
      $$('.tool').forEach((p) => (p.hidden = p.id !== 'tab-' + name));
      try { localStorage.setItem('pdfkit-tab', name); } catch (_) {}
    };
    tabs.forEach((t) => t.addEventListener('click', () => select(t.dataset.tab)));
    let saved = null;
    try { saved = localStorage.getItem('pdfkit-tab'); } catch (_) {}
    if (saved && tabs.some((t) => t.dataset.tab === saved)) select(saved);
  }

  /* ---------------------------------- theme ---------------------------------- */

  function initTheme() {
    const btn = $('#themeBtn');
    const modes = ['dark', 'light', 'auto'];
    let mode = 'dark';
    try { mode = localStorage.getItem('pdfkit-theme') || 'auto'; } catch (_) {}

    const apply = () => {
      if (mode === 'auto') delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = mode;
      btn.title = 'Theme: ' + mode;
      btn.textContent = { auto: '◐', light: '☀', dark: '☾' }[mode];
      try { localStorage.setItem('pdfkit-theme', mode); } catch (_) {}
    };
    btn.addEventListener('click', () => {
      mode = modes[(modes.indexOf(mode) + 1) % modes.length];
      apply();
    });
    apply();
  }

  /* ------------------------------ merge & invert ------------------------------ */

  function initMerge() {
    const progress = new Progress($('#mergeProgress'));
    const downloader = new Downloader($('#mergeDownload'));
    const btn = $('#mergeBtn');
    const run = makeRunner(btn, progress, $('#mergeCancelBtn'));
    const invert = $('#invert');
    const quality = $('#quality');

    const list = createFileList({
      input: $('#mergeInput'),
      list: $('#mergeList'),
      summary: $('#mergeSummary'),
      onChange: () => { progress.reset(); downloader.clear(); },
    });

    invert.addEventListener('change', () => { quality.disabled = !invert.checked; });

    btn.addEventListener('click', () => run(async (signal) => {
      const files = list.files();
      if (!files.length) return toast('Please add some PDF files first.');

      downloader.clear();
      const outputBaseName = safeName($('#mergeName').value, 'merged_pdf');
      const onProgress = (done, total, msg) => progress.set(percent(done, total), msg);

      if (invert.checked) {
        const result = await engine.mergePdfFilesWithInvertedColors(files, {
          scale: parseFloat(quality.value) || 2.2,
          onProgress,
          signal,
        });
        downloader.set(result.bytes, outputBaseName + '_inverted.pdf');
        progress.set(100, `Merged & inverted ${result.fileCount}/${files.length} files${skippedNote(result.skipped)}`);
      } else {
        const result = await engine.mergePdfFiles(files, { onProgress, signal });
        downloader.set(result.bytes, outputBaseName + '.pdf');
        progress.set(100, `Merged ${result.fileCount}/${files.length} files${skippedNote(result.skipped)}`);
      }
    }));
  }

  /* ------------------------------------ N-up ---------------------------------- */

  function initNUp() {
    const PRESETS = { 10: [5, 2], 9: [3, 3], 6: [3, 2], 4: [2, 2] };
    const progress = new Progress($('#nupProgress'));
    const downloader = new Downloader($('#nupDownload'));
    const btn = $('#nupBtn');
    const run = makeRunner(btn, progress, $('#nupCancelBtn'));

    const rows = $('#rows'), cols = $('#cols'), perSheet = $('#perSheet');
    const dpi = $('#dpi'), group = $('#presetGroup');
    const int = (el, fallback = 1) => Math.max(1, parseInt(el.value, 10) || fallback);

    const list = createFileList({
      input: $('#nupInput'),
      list: $('#nupList'),
      summary: $('#nupSummary'),
      onChange: () => { progress.reset(); downloader.clear(); },
    });

    const setActive = (value) =>
      $$('.segment', group).forEach((b) => b.classList.toggle('active', b.dataset.value === String(value)));

    group.addEventListener('click', (ev) => {
      const b = ev.target.closest('.segment');
      if (!b) return;
      setActive(b.dataset.value);
      if (b.dataset.value === 'custom') return;
      const n = parseInt(b.dataset.value, 10);
      [rows.value, cols.value] = PRESETS[n];
      perSheet.value = n;
    });

    const syncPerSheet = () => { perSheet.value = int(rows) * int(cols); setActive('custom'); };
    rows.addEventListener('input', syncPerSheet);
    cols.addEventListener('input', syncPerSheet);
    perSheet.addEventListener('input', () => {
      const n = int(perSheet);
      let c = Math.floor(Math.sqrt(n));
      let r = Math.ceil(n / c);
      while (r * c < n) { c++; r = Math.ceil(n / c); }
      rows.value = r;
      cols.value = c;
      setActive('custom');
    });

    dpi.addEventListener('input', () => { $('#dpiValue').textContent = dpi.value; });

    btn.addEventListener('click', () => run(async (signal) => {
      const files = list.files();
      if (!files.length) return toast('Add PDF files first.');

      downloader.clear();
      const result = await engine.composePdfFilesNUp(files, {
        rows: int(rows),
        cols: int(cols),
        paper: $('#paper').value,
        orientation: $('#orientation').value,
        outerMM: Math.max(0, parseFloat($('#outer').value) || 0),
        innerMM: Math.max(0, parseFloat($('#inner').value) || 0),
        showBorder: $('#border').checked,
        dpi: Math.max(72, parseInt(dpi.value, 10) || 150),
      }, {
        onProgress: (done, total, msg) => progress.set(percent(done, total), msg),
        signal,
      });

      downloader.set(result.bytes, safeName($('#nupName').value, 'nup_output') + '_composed.pdf');
      progress.set(100, `Done — composed ${result.pageCount} pages onto ${result.sheetCount} sheet(s)${skippedNote(result.skipped)}`);
    }));
  }

  /* ----------------------------------- remove --------------------------------- */

  function initRemove() {
    const progress = new Progress($('#removeProgress'));
    const downloader = new Downloader($('#removeDownload'));
    const btn = $('#removeBtn');
    const run = makeRunner(btn, progress, $('#removeCancelBtn'));
    const grid = $('#pages');
    const range = $('#range');
    const summary = $('#removeSummary');

    let file = null;
    let pdf = null;
    let removed = new Set();
    let observer = null;
    let loadToken = 0; // invalidates in-flight thumbnail renders when a new file is chosen

    const cards = () => Array.from(grid.children);

    // syncField=false while the user is typing, so we never rewrite their text mid-edit
    function setSelected(next, syncField = true) {
      removed = next;
      if (syncField) range.value = formatRanges(removed);
      cards().forEach((el, i) => {
        const on = removed.has(i + 1);
        el.classList.toggle('del', on);
        el.setAttribute('aria-checked', String(on));
      });
      if (pdf) progress.set(0, `${removed.size} of ${pdf.numPages} pages selected for deletion.`);
    }

    function toggle(n) {
      const next = new Set(removed);
      next.has(n) ? next.delete(n) : next.add(n);
      setSelected(next);
    }

    async function loadFile(f) {
      const token = ++loadToken;
      observer?.disconnect();
      if (pdf) { pdf.destroy(); pdf = null; }
      grid.replaceChildren();
      removed = new Set();
      downloader.clear();
      file = f;
      summary.textContent = f.name;
      progress.reset('Loading PDF…');

      try {
        const pdfDocument = await engine.openPdfDocument(f);
        if (token !== loadToken) { pdfDocument.destroy(); return; }
        pdf = pdfDocument;

        // Lazy thumbnails: only pages near the viewport are rendered, one at a
        // time — big PDFs open instantly instead of rendering every page up front.
        let queue = Promise.resolve();
        observer = new IntersectionObserver((entries) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            observer.unobserve(entry.target);
            const n = Number(entry.target.dataset.page);
            const canvas = entry.target.querySelector('canvas');
            queue = queue
              .then(() => token === loadToken && engine.renderPdfPageThumbnail(pdfDocument, n, canvas))
              .catch((err) => console.error('Thumbnail failed for page', n, err));
          });
        }, { rootMargin: '300px' });

        for (let n = 1; n <= pdfDocument.numPages; n++) {
          const card = document.createElement('div');
          card.className = 'page-thumb';
          card.dataset.page = String(n);
          card.tabIndex = 0;
          card.setAttribute('role', 'checkbox');
          card.setAttribute('aria-checked', 'false');
          card.setAttribute('aria-label', 'Page ' + n);

          const box = document.createElement('div');
          box.className = 'thumb-box';
          box.append(document.createElement('canvas'));
          const label = document.createElement('span');
          label.className = 'label';
          label.textContent = 'Page ' + n;
          card.append(box, label);

          card.addEventListener('click', () => toggle(n));
          card.addEventListener('keydown', (e) => {
            if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(n); }
          });
          grid.append(card);
          observer.observe(card);
        }
        progress.reset(`${pdfDocument.numPages} pages · Click pages or enter a range to delete.`);
      } catch (err) {
        console.error(err);
        progress.reset('Could not open PDF');
        toast('Could not open PDF: ' + (err.message || err), 'error');
      }
    }

    $('#removeInput').addEventListener('change', (ev) => {
      const f = ev.target.files[0];
      ev.target.value = '';
      if (f) loadFile(f);
    });
    wirePdfDropzone($('#removeDropzone'), (files) => loadFile(files[0]), false);

    // Typing: mark pages live, leave the text alone.
    range.addEventListener('input', () => {
      if (pdf) {
        try {
          setSelected(parseRanges(range.value, pdf.numPages), false);
          range.removeAttribute('aria-invalid');
        } catch (err) {
          range.setAttribute('aria-invalid', 'true');
        }
      }
    });
    // Tidy up the text (e.g. "4,2,3" -> "2-4") when leaving the field or pressing the button.
    const normalize = () => {
      if (!pdf) return;
      try {
        setSelected(parseRanges(range.value, pdf.numPages));
        range.removeAttribute('aria-invalid');
      } catch (err) {
        range.setAttribute('aria-invalid', 'true');
        toast(err.message, 'error');
      }
    };
    range.addEventListener('blur', normalize);
    range.addEventListener('keydown', (e) => { if (e.key === 'Enter') normalize(); });
    $('#applyRange').addEventListener('click', normalize);
    $('#clearSel').addEventListener('click', () => { if (pdf) setSelected(new Set()); else range.value = ''; });

    btn.addEventListener('click', () => run(async (signal) => {
      if (!file || !pdf) return toast('Select a PDF first.');
      if (!removed.size) return toast('Select pages to delete.');
      if (removed.size === pdf.numPages) return toast('You cannot delete every page.', 'error');

      progress.set(30, 'Creating PDF…');
      const result = await engine.removePdfPages(file, removed, { signal });
      downloader.set(result.bytes, file.name.replace(/\.pdf$/i, '') + '_removed.pdf');
      progress.set(100, `PDF downloaded — ${result.remaining} pages remain.`);
    }));
  }

  /* ----------------------------------- boot ----------------------------------- */

  function boot() {
    initTheme();
    initTabs();
    initMerge();
    initNUp();
    initRemove();
  }

  // Scripts are `defer`red, so the DOM is ready; this guards other embeddings.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
