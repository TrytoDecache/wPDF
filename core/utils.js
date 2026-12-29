/* =========================================================================
   utils.js — small, dependency-free helpers and reusable UI components.
   Exposes everything on window.PDFKit.utils
   ========================================================================= */
(function (global) {
  'use strict';

  const PDFKit = (global.PDFKit = global.PDFKit || {});

  /* ------------------------------ DOM / misc ------------------------------ */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const uid = () => Math.random().toString(36).slice(2, 9);
  const mmToPt = (mm) => (mm * 72) / 25.4;
  const nextTick = () => new Promise((r) => setTimeout(r, 0));

  function humanFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + units[i];
  }

  // Safe output base name: strips ".pdf", illegal characters, whitespace.
  function safeName(value, fallback) {
    const cleaned = (value || '')
      .trim()
      .replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|]+/g, '')
      .replace(/\s+/g, '_');
    return cleaned || fallback;
  }

  // Non-blocking canvas -> JPEG bytes (toBlob avoids toDataURL's sync base64).
  function canvasToJpegBytes(canvas, quality = 0.9) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        async (blob) => {
          if (!blob) return reject(new Error('Canvas encoding failed'));
          resolve(new Uint8Array(await blob.arrayBuffer()));
        },
        'image/jpeg',
        quality
      );
    });
  }

  // "2-4, 7" -> Set{2,3,4,7}. Invalid or out-of-range input is rejected.
  function parseRanges(text, max) {
    const normalizedText = (text || '').trim();
    const out = new Set();
    if (!normalizedText) return out;
    if (!Number.isInteger(max) || max < 1) throw new Error('The PDF page count is invalid.');
    if (!/^\d+(?:\s*-\s*\d+)?(?:\s*,\s*\d+(?:\s*-\s*\d+)?)*$/.test(normalizedText)) {
      throw new Error('Use a page range such as 2-4, 7.');
    }
    for (const part of normalizedText.split(',')) {
      const match = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      if (!match) throw new Error('Use a page range such as 2-4, 7.');
      const first = Number(match[1]);
      const last = match[2] === undefined ? first : Number(match[2]);
      if (first < 1 || last < 1 || first > max || last > max) {
        throw new Error(`Page numbers must be between 1 and ${max}.`);
      }
      const lo = Math.min(first, last);
      const hi = Math.max(first, last);
      for (let pageNumber = lo; pageNumber <= hi; pageNumber++) out.add(pageNumber);
    }
    return out;
  }

  // Set{1,2,3,7,9,10} -> "1-3, 7, 9-10" (consecutive pages collapse into ranges)
  function formatRanges(set) {
    const nums = [...set].sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
      parts.push(j > i ? `${nums[i]}-${nums[j]}` : String(nums[i]));
      i = j + 1;
    }
    return parts.join(', ');
  }

  /* -------------------------------- Snackbar ------------------------------- */
  let toastTimer = null;
  function toast(message, type = 'info') {
    const el = $('#snackbar');
    el.textContent = message;
    el.classList.toggle('error', type === 'error');
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), type === 'error' ? 6000 : 3500);
  }

  /* -------------------------------- Progress ------------------------------- */
  // Wraps a  .progress-block  containing  .linear-progress-fill  and  .status-text
  class Progress {
    constructor(root) {
      this.fill = $('.linear-progress-fill', root);
      this.percentText = $('.progress-percent', root);
      this.statusText = $('.progress-label', root) || $('.status-text', root);
    }
    set(percent, status) {
      const boundedPercent = Math.max(0, Math.min(100, percent));
      this.fill.style.width = boundedPercent + '%';
      if (this.percentText) this.percentText.textContent = Math.round(boundedPercent) + '%';
      if (status !== undefined) this.statusText.textContent = status;
    }
    reset(status = 'Idle') {
      this.set(0, status);
    }
  }

  /* ------------------------------- Downloader ------------------------------ */
  // Owns one <a download> element and its object URL (revokes old ones).
  class Downloader {
    constructor(anchor) {
      this.anchor = anchor;
      this.url = null;
    }
    set(bytes, filename) {
      this.clear();
      this.url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      this.anchor.href = this.url;
      this.anchor.download = filename;
      this.anchor.classList.remove('disabled');
      this.anchor.click();
    }
    clear() {
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = null;
      this.anchor.removeAttribute('href');
      this.anchor.classList.add('disabled');
    }
  }

  /* -------------------------------- File list ------------------------------ */
  function wirePdfDropzone(dropzone, onFiles, multiple = true) {
    if (!dropzone) return;
    dropzone.addEventListener('dragover', (event) => {
      if (!Array.from(event.dataTransfer.types).includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      dropzone.classList.add('drag-over');
    });
    dropzone.addEventListener('dragleave', (event) => {
      if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove('drag-over');
    });
    dropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      dropzone.classList.remove('drag-over');
      const droppedFiles = Array.from(event.dataTransfer.files || []);
      const pdfFiles = droppedFiles.filter((file) =>
        file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
      );
      if (pdfFiles.length !== droppedFiles.length) toast('Only PDF files can be added.', 'error');
      if (!multiple && pdfFiles.length > 1) toast('Choose one PDF file. Using the first valid PDF.');
      if (pdfFiles.length) onFiles(multiple ? pdfFiles : pdfFiles.slice(0, 1));
    });
  }

  // Multi-file picker with drag-and-drop reorder / remove. File names are inserted with
  // textContent (never innerHTML) so odd file names can't inject markup.
  function createFileList({ input, list, summary, onChange }) {
    let items = []; // { id, file }
    let draggedItemId = null;
    let touchPointerId = null;
    let touchDragHandle = null;
    let touchDropTargetId = null;
    let touchDropAfter = false;
    summary.setAttribute('aria-live', 'polite');

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function iconButton(label, glyph, handler) {
      const b = el('button', 'icon-btn', glyph);
      b.type = 'button';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.addEventListener('click', handler);
      return b;
    }

    function moveItem(fromIndex, toIndex) {
      if (fromIndex < 0 || toIndex < 0 || fromIndex >= items.length || toIndex >= items.length ||
          fromIndex === toIndex) return;
      const [movedItem] = items.splice(fromIndex, 1);
      items.splice(toIndex, 0, movedItem);
      render();
    }

    function clearDropIndicators() {
      list.querySelectorAll('.drop-before, .drop-after').forEach((item) => {
        item.classList.remove('drop-before', 'drop-after');
      });
    }

    function finishDrag() {
      clearDropIndicators();
      list.querySelectorAll('.dragging').forEach((item) => item.classList.remove('dragging'));
      draggedItemId = null;
    }

    function updateTouchDropTarget(event) {
      if (event.pointerId !== touchPointerId) return;
      event.preventDefault();
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.file-item');
      if (!target || !list.contains(target) || target.dataset.itemId === draggedItemId) {
        clearDropIndicators();
        touchDropTargetId = null;
        return;
      }
      clearDropIndicators();
      touchDropAfter = event.clientY > target.getBoundingClientRect().top + target.offsetHeight / 2;
      target.classList.add(touchDropAfter ? 'drop-after' : 'drop-before');
      touchDropTargetId = target.dataset.itemId;
    }

    function finishTouchReorder(event, shouldMove) {
      if (event.pointerId !== touchPointerId) return;
      const fromIndex = items.findIndex((entry) => entry.id === draggedItemId);
      const targetIndex = items.findIndex((entry) => entry.id === touchDropTargetId);
      let insertionIndex = targetIndex + (touchDropAfter ? 1 : 0);
      if (fromIndex < insertionIndex) insertionIndex--;
      document.removeEventListener('pointermove', updateTouchDropTarget);
      document.removeEventListener('pointerup', onTouchPointerUp);
      document.removeEventListener('pointercancel', onTouchPointerCancel);
      if (touchDragHandle) touchDragHandle.draggable = true;
      touchDragHandle = null;
      touchPointerId = null;
      touchDropTargetId = null;
      finishDrag();
      if (shouldMove && fromIndex >= 0 && targetIndex >= 0) moveItem(fromIndex, insertionIndex);
    }

    function onTouchPointerUp(event) {
      finishTouchReorder(event, true);
    }

    function onTouchPointerCancel(event) {
      finishTouchReorder(event, false);
    }

    function render(notify = true) {
      list.replaceChildren();
      summary.textContent = items.length
        ? `${items.length} file${items.length > 1 ? 's' : ''} selected`
        : 'No files selected';

      if (!items.length) {
        list.append(el('li', 'file-list-empty', 'No files yet — add PDFs to get started.'));
      }

      items.forEach((item, idx) => {
        const li = el('li', 'file-item');
        li.dataset.itemId = item.id;
        const meta = el('div', 'file-meta');
        const name = el('div', 'name', item.file.name);
        name.title = item.file.name;
        meta.append(name, el('div', 'size', humanFileSize(item.file.size)));

        const actions = el('div', 'file-actions');
        const dragHandle = iconButton(
          `Reorder ${item.file.name}. Use Up or Down to move it.`,
          '⠿',
          () => {}
        );
        dragHandle.classList.add('drag-handle');
        dragHandle.draggable = true;
        dragHandle.dataset.itemId = item.id;
        dragHandle.addEventListener('keydown', (event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          const currentIndex = items.findIndex((entry) => entry.id === item.id);
          const nextIndex = currentIndex + (event.key === 'ArrowUp' ? -1 : 1);
          if (nextIndex < 0 || nextIndex >= items.length) return;
          moveItem(currentIndex, nextIndex);
          summary.textContent = `${items.length} files selected. ${item.file.name} moved to position ${nextIndex + 1}.`;
          list.querySelector(`[data-item-id="${item.id}"].drag-handle`)?.focus();
        });
        dragHandle.addEventListener('dragstart', (event) => {
          draggedItemId = item.id;
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', item.id);
          li.classList.add('dragging');
        });
        dragHandle.addEventListener('dragend', finishDrag);
        dragHandle.addEventListener('pointerdown', (event) => {
          if (event.pointerType !== 'touch') return;
          event.preventDefault();
          touchPointerId = event.pointerId;
          touchDragHandle = dragHandle;
          draggedItemId = item.id;
          dragHandle.draggable = false;
          li.classList.add('dragging');
          document.addEventListener('pointermove', updateTouchDropTarget, { passive: false });
          document.addEventListener('pointerup', onTouchPointerUp);
          document.addEventListener('pointercancel', onTouchPointerCancel);
        });

        li.addEventListener('dragover', (event) => {
          event.preventDefault();
          if (!draggedItemId || draggedItemId === item.id) return;
          clearDropIndicators();
          const insertAfter = event.clientY > li.getBoundingClientRect().top + li.offsetHeight / 2;
          li.classList.add(insertAfter ? 'drop-after' : 'drop-before');
          event.dataTransfer.dropEffect = 'move';
        });
        li.addEventListener('drop', (event) => {
          event.preventDefault();
          const fromIndex = items.findIndex((entry) => entry.id === draggedItemId);
          const targetIndex = items.findIndex((entry) => entry.id === item.id);
          if (fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) {
            finishDrag();
            return;
          }
          const insertAfter = event.clientY > li.getBoundingClientRect().top + li.offsetHeight / 2;
          let insertionIndex = targetIndex + (insertAfter ? 1 : 0);
          if (fromIndex < insertionIndex) insertionIndex--;
          finishDrag();
          moveItem(fromIndex, insertionIndex);
        });

        actions.append(
          dragHandle,
          iconButton('Remove', '✕', () => {
            items.splice(idx, 1);
            render();
          })
        );

        li.append(el('div', 'file-index', String(idx + 1)), meta, actions);
        list.append(li);
      });

      if (notify && onChange) onChange(items.map((i) => i.file));
    }

    const appendFiles = (files) => {
      files.forEach((file) => items.push({ id: uid(), file }));
      render();
    };

    input.addEventListener('change', () => {
      appendFiles(Array.from(input.files || []));
      input.value = '';
    });

    wirePdfDropzone(input.closest('.dropzone'), appendFiles);
    render(false);
    return { files: () => items.map((i) => i.file) };
  }

  PDFKit.utils = {
    $, $$, uid, mmToPt, nextTick, humanFileSize, safeName,
    canvasToJpegBytes, parseRanges, formatRanges, toast, Progress, Downloader, createFileList, wirePdfDropzone,
  };
})(window);
