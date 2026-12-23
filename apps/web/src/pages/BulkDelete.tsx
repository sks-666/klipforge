import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiFetch } from '../lib/api';

export type DeletionItem = { id: string; title: string };
type Preview = { bytes: number; files: number };
type Result = { deleted: number; estimatedBytes: number };

export function formatDiskSpace(bytes: number) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1000) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function useDeletionSelection() {
  const [ids, setIds] = useState<string[]>([]);
  return {
    ids,
    toggle: (id: string) => setIds(current =>
      current.includes(id) ? current.filter(selected => selected !== id) : [...current, id]),
    selectVisible: (visibleIds: string[]) => setIds(current => [...new Set([...current, ...visibleIds])]),
    clear: () => setIds([]),
  };
}

export function DeletionToolbar({ count, visibleCount, onSelectVisible, onClear, onReview }: {
  count: number;
  visibleCount: number;
  onSelectVisible: () => void;
  onClear: () => void;
  onReview: () => void;
}) {
  if (!visibleCount && !count) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      {visibleCount > 0 && <button type="button" className="py-2 font-semibold hover:underline" onClick={onSelectVisible}>Select visible</button>}
      {count > 0 && <>
        <span role="status">{count} selected</span>
        <button type="button" className="py-2 hover:underline" onClick={onClear}>Clear selection</button>
        <button type="button" className="rounded-xl bg-rose-700 px-3 py-2 font-semibold text-white" onClick={onReview}>
          Review deletion
        </button>
      </>}
    </div>
  );
}

export function BulkDeleteDialog({ scope, items, onClose, onDeleted }: {
  scope: 'projects' | 'live';
  items: DeletionItem[];
  onClose: () => void;
  onDeleted: (result: Result) => void;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const endpoint = '/api/v1/bulk-delete/' + scope;
  const body = JSON.stringify({ ids: items.map(item => item.id) });

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<Preview>(endpoint + '/preview', { method: 'POST', body, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setPreview(result); })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [endpoint, body, attempt]);

  async function confirm() {
    if (!preview || busy) return;
    setBusy(true);
    try {
      onDeleted(await apiFetch<Result>(endpoint + '/confirm', { method: 'POST', body }, 0));
    } catch (error) {
      setPreview(null);
      setError((error as Error).message);
      setBusy(false);
    }
  }

  const noun = scope === 'live' ? 'live clip' : 'project';
  const label = `${items.length} ${noun}${items.length === 1 ? '' : 's'}`;
  return createPortal(
    <dialog
      ref={dialog => { if (dialog && !dialog.open) dialog.showModal(); }}
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
      aria-label="Review permanent deletion"
      className="m-auto max-h-[90dvh] w-[min(92vw,480px)] space-y-4 overflow-y-auto rounded-2xl bg-white p-5 text-zinc-900 backdrop:bg-black/60 dark:bg-zinc-900 dark:text-white"
    >
      <h2 className="text-lg font-bold">Permanently delete {label}?</h2>
      <ul className="max-h-40 list-disc overflow-y-auto break-words pl-5 text-sm">
        {items.map(item => <li key={item.id}>{item.title}</li>)}
      </ul>
      {preview ? (
        <p role="status" className="rounded-xl bg-zinc-100 p-3 text-sm dark:bg-zinc-800">
          <strong>{formatDiskSpace(preview.bytes)}</strong> estimated space to free across {preview.files} local {preview.files === 1 ? 'file' : 'files'}.
        </p>
      ) : error ? (
        <div role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          {error}{' '}
          <button type="button" className="underline" onClick={() => { setError(''); setAttempt(current => current + 1); }}>
            Recalculate
          </button>
        </div>
      ) : (
        <p role="status" className="text-sm">Calculating disk space…</p>
      )}
      <p className="text-sm">
        {scope === 'live' ? 'The selected clips and their linked projects will be removed.' : 'The selected projects and their clips will be removed.'} This can’t be undone.
      </p>
      <div className="flex flex-wrap justify-end gap-3 text-sm font-semibold">
        <button type="button" autoFocus disabled={busy} onClick={onClose} className="px-4 py-3">Cancel</button>
        <button type="button" disabled={!preview || busy} onClick={confirm}
          className="rounded-xl bg-rose-700 px-4 py-3 text-white disabled:opacity-50">
          {busy ? 'Deleting…' : 'Delete permanently'}
        </button>
      </div>
    </dialog>, document.body,
  );
}
