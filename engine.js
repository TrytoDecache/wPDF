/* =========================================================================
   engine.js — all PDF processing (no DOM access).
   Exposes window.PDFKit.engine:
     mergePdfFiles(files, { onProgress, signal })
     mergePdfFilesWithInvertedColors(files, { scale, onProgress, signal })
     composePdfFilesNUp(files, options, { onProgress, signal })
     removePdfPages(file, pagesToRemove:Set<1-based>, { signal })
     openPdfDocument(file) / renderPdfPageThumbnail(document, pageNumber, canvas, cssWidth)
   onProgress signature: (done, total, message)
   Every function returns / resolves plain data; the UI layer decides what
   to show. Needs: pdfjsLib (pdf.js 3.x) and PDFLib (pdf-lib 1.17).
   ========================================================================= */
(function (global) {
  'use strict';

  const PDFKit = (global.PDFKit = global.PDFKit || {});
  const { mmToPt, nextTick, canvasToJpegBytes } = PDFKit.utils;

  const PAPER_MM = { A4: [210, 297], Letter: [215.9, 279.4] };
  const MAX_CANVAS_SIDE = 6000;
  const MAX_CANVAS_PIXELS = 24_000_000;
  const JPEG_QUALITY = 0.9;
  const noop = () => {};
  const AbortError = () => {
    const error = new Error('Operation cancelled.');
    error.name = 'AbortError';
    return error;
  };

  let workerReady = false;
  function ensurePdfJsWorker() {
    if (workerReady) return;
    pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
    workerReady = true;
  }

  /* ------------------------------ shared helpers ----------------------------- */

  async function openPdfDocument(file) {
    ensurePdfJsWorker();
    // slice(0): pdf.js transfers the buffer to its worker, so give it a copy
    return pdfjsLib.getDocument({ data: (await file.arrayBuffer()).slice(0) }).promise;
  }

  // Open every file with pdf.js; unreadable files are skipped, not fatal.
  async function openAllPdfDocuments(files) {
    const docs = [];
    const skipped = [];
    for (const file of files) {
      try {
        const pdfDocument = await openPdfDocument(file);
        docs.push({ doc: pdfDocument, name: file.name, numPages: pdfDocument.numPages });
      } catch (err) {
        console.error(`Skipping "${file.name}":`, err);
        skipped.push(file.name);
      }
    }
    const totalPages = docs.reduce((sum, d) => sum + d.numPages, 0);
    if (!totalPages) {
      destroyAll(docs);
      throw new Error('None of the selected files could be read as valid PDFs.');
    }
    return { docs, skipped, totalPages };
  }

  const destroyAll = (docs) => docs.forEach((d) => d.doc.destroy());

  // One canvas reused for the entire run (alpha:false = faster, opaque).
  function createRenderSurface() {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: false });
    return {
      canvas,
      ctx,
      async render(page, scale, signal) {
        if (signal?.aborted) throw AbortError();
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.round(viewport.width));
        const height = Math.max(1, Math.round(viewport.height));
        if (width > MAX_CANVAS_SIDE || height > MAX_CANVAS_SIDE ||
            width * height > MAX_CANVAS_PIXELS) {
          throw new Error(`A PDF page is too large to render safely (${width} × ${height}px).`);
        }
        canvas.width = width;
        canvas.height = height;
        // Explicit white page background: PDFs without one would otherwise
        // come out black in JPEG (and wrong after inversion).
        await page.render({
          canvasContext: ctx,
          viewport,
          background: '#ffffff',
        }).promise;
        if (signal?.aborted) throw AbortError();
      },
      release() {
        canvas.width = 0;
        canvas.height = 0;
      },
    };
  }

  const clampScale = (scale, baseWidth, baseHeight) => {
    const sideLimit = MAX_CANVAS_SIDE / Math.max(baseWidth, baseHeight);
    const pixelLimit = Math.sqrt(MAX_CANVAS_PIXELS / (baseWidth * baseHeight));
    return Math.max(0.01, Math.min(scale, sideLimit, pixelLimit));
  };

  /* ---------------------------------- merge ---------------------------------- */

  async function mergePdfFiles(files, { onProgress = noop, signal } = {}) {
    const { PDFDocument } = PDFLib;
    const outputDocument = await PDFDocument.create();
    const skipped = [];
    let done = 0;

    onProgress(0, files.length, 'Merging…');
    for (const file of files) {
      if (signal?.aborted) throw AbortError();
      try {
        const sourceDocument = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
        const copiedPages = await outputDocument.copyPages(sourceDocument, sourceDocument.getPageIndices());
        copiedPages.forEach((page) => outputDocument.addPage(page));
        if (done === 0) {
          try {
            if (sourceDocument.getTitle()) outputDocument.setTitle(sourceDocument.getTitle());
            if (sourceDocument.getAuthor()) outputDocument.setAuthor(sourceDocument.getAuthor());
            if (sourceDocument.getSubject()) outputDocument.setSubject(sourceDocument.getSubject());
            if (sourceDocument.getKeywords()) {
              outputDocument.setKeywords(
                sourceDocument.getKeywords()
                  .split(/[,;]/)
                  .map((keyword) => keyword.trim())
                  .filter(Boolean)
              );
            }
            if (sourceDocument.getCreator()) outputDocument.setCreator(sourceDocument.getCreator());
            if (sourceDocument.getProducer()) outputDocument.setProducer(sourceDocument.getProducer());
          } catch (metadataError) {
            console.warn(`Could not copy metadata from "${file.name}":`, metadataError);
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        console.error(`Skipping "${file.name}":`, err);
        skipped.push(file.name);
      }
      onProgress(++done, files.length, `Merging: ${done}/${files.length}`);
    }

    if (!outputDocument.getPageCount()) throw new Error('None of the selected files could be read as valid PDFs.');
    return {
      bytes: await outputDocument.save(),
      skipped,
      fileCount: files.length - skipped.length,
      pageCount: outputDocument.getPageCount(),
    };
  }

  /* ------------------------------ merge + invert ------------------------------ */

  async function mergePdfFilesWithInvertedColors(files, { scale = 2.2, onProgress = noop, signal } = {}) {
    const { PDFDocument } = PDFLib;
    onProgress(0, 1, 'Loading PDFs…');
    const { docs: openedDocuments, skipped, totalPages } = await openAllPdfDocuments(files);
    const outputDocument = await PDFDocument.create();
    const surface = createRenderSurface();
    const { canvas, ctx } = surface;
    let done = 0;

    try {
      onProgress(0, totalPages, 'Rendering & inverting pages…');
      for (const { doc: pdfDocument, name, numPages } of openedDocuments) {
        for (let p = 1; p <= numPages; p++) {
          if (signal?.aborted) throw AbortError();
          let page = null;
          try {
            page = await pdfDocument.getPage(p);
            const baseViewport = page.getViewport({ scale: 1 });
            await surface.render(page, clampScale(scale, baseViewport.width, baseViewport.height), signal);

            // GPU-composited inversion: "difference" against white flips every
            // channel in one pass (no per-pixel JS loop).
            ctx.globalCompositeOperation = 'difference';
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.globalCompositeOperation = 'source-over';

            const imageBytes = await canvasToJpegBytes(canvas, JPEG_QUALITY);
            const image = await outputDocument.embedJpg(imageBytes);
            outputDocument.addPage([baseViewport.width, baseViewport.height]).drawImage(image, {
              x: 0,
              y: 0,
              width: baseViewport.width,
              height: baseViewport.height,
            });
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            console.error(`Skipping page ${p} from "${name}":`, err);
            if (!skipped.includes(`${name} (page ${p})`)) skipped.push(`${name} (page ${p})`);
          } finally {
            if (page) page.cleanup();
          }
          done++;
          onProgress(done, totalPages, `Processed ${done}/${totalPages} — ${name}`);
          await nextTick();
        }
      }
    } finally {
      surface.release();
      destroyAll(openedDocuments);
    }

    if (!outputDocument.getPageCount()) {
      throw new Error('No pages could be rendered. The selected PDFs may be damaged or unsupported.');
    }
    return {
      bytes: await outputDocument.save(),
      skipped,
      fileCount: openedDocuments.length,
      pageCount: outputDocument.getPageCount(),
    };
  }

  /* ----------------------------------- N-up ---------------------------------- */

  function sheetGeometry({ paper, orientation, outerMM, innerMM, rows, cols }) {
    const [pw, ph] = PAPER_MM[paper];
    const [wMM, hMM] = orientation === 'landscape' ? [ph, pw] : [pw, ph];
    const sheetW = mmToPt(wMM);
    const sheetH = mmToPt(hMM);
    const outer = mmToPt(outerMM);
    const inner = mmToPt(innerMM);
    const cellW = (sheetW - 2 * outer - (cols - 1) * inner) / cols;
    const cellH = (sheetH - 2 * outer - (rows - 1) * inner) / rows;
    return { sheetW, sheetH, outer, inner, cellW, cellH };
  }

  async function composePdfFilesNUp(files, options, { onProgress = noop, signal } = {}) {
    const { PDFDocument, rgb } = PDFLib;
    const { rows, cols, dpi, showBorder } = options;
    if (!PAPER_MM[options.paper]) throw new Error('Unsupported paper size.');
    if (!['portrait', 'landscape'].includes(options.orientation)) throw new Error('Unsupported orientation.');
    if (!Number.isInteger(rows) || rows < 1 || !Number.isInteger(cols) || cols < 1) {
      throw new Error('Rows and columns must be positive whole numbers.');
    }
    if (!Number.isFinite(dpi) || dpi < 72 || dpi > 600) {
      throw new Error('DPI must be between 72 and 600.');
    }
    const perSheet = rows * cols;
    const geo = sheetGeometry(options);
    if (geo.cellW <= 0 || geo.cellH <= 0) {
      throw new Error('Margins are too large for this layout — reduce margins or rows/columns.');
    }

    onProgress(0, 1, 'Loading documents…');
    const { docs: openedDocuments, skipped, totalPages } = await openAllPdfDocuments(files);
    const outputDocument = await PDFDocument.create();
    const surface = createRenderSurface();
    let outputSheet = null;
    let placedPageCount = 0;

    try {
      onProgress(0, totalPages, 'Rendering & composing sheets…');
      for (const { doc: pdfDocument, name, numPages } of openedDocuments) {
        for (let p = 1; p <= numPages; p++) {
          if (signal?.aborted) throw AbortError();
          let page = null;
          try {
            page = await pdfDocument.getPage(p);
            const baseViewport = page.getViewport({ scale: 1 });

            // Size the page will occupy on the sheet (points), preserving aspect.
            const fitScale = Math.min(geo.cellW / baseViewport.width, geo.cellH / baseViewport.height);
            const drawWidth = baseViewport.width * fitScale;
            const drawHeight = baseViewport.height * fitScale;
            await surface.render(
              page,
              clampScale(fitScale * (dpi / 72), baseViewport.width, baseViewport.height),
              signal
            );

            const slot = placedPageCount % perSheet;
            if (slot === 0) outputSheet = outputDocument.addPage([geo.sheetW, geo.sheetH]);

            const row = Math.floor(slot / cols);
            const column = slot % cols;
            const cellX = geo.outer + column * (geo.cellW + geo.inner);
            const cellYBottom =
              geo.sheetH - geo.outer - row * (geo.cellH + geo.inner) - geo.cellH;

            const imageBytes = await canvasToJpegBytes(surface.canvas, JPEG_QUALITY);
            const image = await outputDocument.embedJpg(imageBytes);
            outputSheet.drawImage(image, {
              x: cellX + (geo.cellW - drawWidth) / 2,
              y: cellYBottom + (geo.cellH - drawHeight) / 2,
              width: drawWidth,
              height: drawHeight,
            });

            if (showBorder) {
              outputSheet.drawRectangle({
                x: cellX,
                y: cellYBottom,
                width: geo.cellW,
                height: geo.cellH,
                borderColor: rgb(0.78, 0.78, 0.78),
                borderWidth: 0.75,
              });
            }
            placedPageCount++;
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            console.error(`Skipping page ${p} from "${name}":`, err);
            if (!skipped.includes(`${name} (page ${p})`)) skipped.push(`${name} (page ${p})`);
          } finally {
            if (page) page.cleanup();
          }
          onProgress(placedPageCount, totalPages, `Placed ${placedPageCount}/${totalPages} pages — ${name}`);
          await nextTick();
        }
      }
    } finally {
      surface.release();
      destroyAll(openedDocuments);
    }

    if (!placedPageCount) {
      throw new Error('No pages could be rendered. The selected PDFs may be damaged or unsupported.');
    }
    return {
      bytes: await outputDocument.save(),
      skipped,
      pageCount: placedPageCount,
      sheetCount: outputDocument.getPageCount(),
    };
  }

  /* ------------------------------- remove pages ------------------------------ */

  async function removePdfPages(file, pagesToRemove, { signal } = {}) {
    const { PDFDocument } = PDFLib;
    if (!(pagesToRemove instanceof Set)) throw new Error('Pages to remove must be provided as a Set.');
    const sourceDocument = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
    const pageCount = sourceDocument.getPageCount();
    if (!pagesToRemove.size) throw new Error('Select pages to delete.');
    if (pagesToRemove.size >= pageCount) throw new Error('You cannot delete every page.');
    for (const pageNumber of pagesToRemove) {
      if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pageCount) {
        throw new Error(`Invalid page number: ${pageNumber}`);
      }
    }
    if (signal?.aborted) throw AbortError();
    // Remove from the end so earlier indices stay valid; edits the original
    // document in place, which preserves metadata/bookmarks where possible.
    [...pagesToRemove].sort((a, b) => b - a).forEach((pageNumber) => {
      sourceDocument.removePage(pageNumber - 1);
    });
    return { bytes: await sourceDocument.save(), remaining: sourceDocument.getPageCount() };
  }

  /* ------------------------------- thumbnails -------------------------------- */

  async function renderPdfPageThumbnail(document, pageNumber, canvas, cssWidth = 220) {
    const page = await document.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1 });
    const dpr = Math.min(global.devicePixelRatio || 1, 2);
    const renderScale = Math.min(1, cssWidth / baseViewport.width) * dpr;
    const viewport = page.getViewport({ scale: renderScale });
    const width = Math.round(viewport.width);
    const height = Math.round(viewport.height);
    if (width > MAX_CANVAS_SIDE || height > MAX_CANVAS_SIDE ||
        width * height > MAX_CANVAS_PIXELS) {
      throw new Error('Thumbnail dimensions exceed the memory safety limit.');
    }
    canvas.width = width;
    canvas.height = height;
    try {
      await page.render({
        canvasContext: canvas.getContext('2d'),
        viewport,
        background: '#ffffff',
      }).promise;
    } finally {
      page.cleanup();
    }
  }

  PDFKit.engine = {
    mergePdfFiles,
    mergePdfFilesWithInvertedColors,
    composePdfFilesNUp,
    removePdfPages,
    openPdfDocument,
    renderPdfPageThumbnail,
  };
})(window);
