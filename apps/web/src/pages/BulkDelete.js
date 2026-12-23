import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiFetch } from '../lib/api';
export function formatDiskSpace(bytes) {
    if (bytes >= 1e9)
        return `${(bytes / 1e9).toFixed(2)} GB`;
    if (bytes >= 1e6)
        return `${(bytes / 1e6).toFixed(1)} MB`;
    if (bytes >= 1000)
        return `${(bytes / 1000).toFixed(1)} KB`;
    return `${bytes} B`;
}
export function useDeletionSelection() {
    const [ids, setIds] = useState([]);
    return {
        ids,
        toggle: (id) => setIds(current => current.includes(id) ? current.filter(selected => selected !== id) : [...current, id]),
        selectVisible: (visibleIds) => setIds(current => [...new Set([...current, ...visibleIds])]),
        clear: () => setIds([]),
    };
}
export function DeletionToolbar({ count, visibleCount, onSelectVisible, onClear, onReview }) {
    if (!visibleCount && !count)
        return null;
    return (_jsxs("div", { className: "flex flex-wrap items-center gap-x-4 gap-y-2 text-sm", children: [visibleCount > 0 && _jsx("button", { type: "button", className: "py-2 font-semibold hover:underline", onClick: onSelectVisible, children: "Select visible" }), count > 0 && _jsxs(_Fragment, { children: [_jsxs("span", { role: "status", children: [count, " selected"] }), _jsx("button", { type: "button", className: "py-2 hover:underline", onClick: onClear, children: "Clear selection" }), _jsx("button", { type: "button", className: "rounded-xl bg-rose-700 px-3 py-2 font-semibold text-white", onClick: onReview, children: "Review deletion" })] })] }));
}
export function BulkDeleteDialog({ scope, items, onClose, onDeleted }) {
    const [preview, setPreview] = useState(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const endpoint = '/api/v1/bulk-delete/' + scope;
    const body = JSON.stringify({ ids: items.map(item => item.id) });
    useEffect(() => {
        const controller = new AbortController();
        apiFetch(endpoint + '/preview', { method: 'POST', body, signal: controller.signal })
            .then(result => { if (!controller.signal.aborted)
            setPreview(result); })
            .catch(error => { if (!controller.signal.aborted)
            setError(error.message); });
        return () => controller.abort();
    }, [endpoint, body, attempt]);
    async function confirm() {
        if (!preview || busy)
            return;
        setBusy(true);
        try {
            onDeleted(await apiFetch(endpoint + '/confirm', { method: 'POST', body }, 0));
        }
        catch (error) {
            setPreview(null);
            setError(error.message);
            setBusy(false);
        }
    }
    const noun = scope === 'live' ? 'live clip' : 'project';
    const label = `${items.length} ${noun}${items.length === 1 ? '' : 's'}`;
    return createPortal(_jsxs("dialog", { ref: dialog => { if (dialog && !dialog.open)
            dialog.showModal(); }, onCancel: event => { event.preventDefault(); if (!busy)
            onClose(); }, "aria-label": "Review permanent deletion", className: "m-auto max-h-[90dvh] w-[min(92vw,480px)] space-y-4 overflow-y-auto rounded-2xl bg-white p-5 text-zinc-900 backdrop:bg-black/60 dark:bg-zinc-900 dark:text-white", children: [_jsxs("h2", { className: "text-lg font-bold", children: ["Permanently delete ", label, "?"] }), _jsx("ul", { className: "max-h-40 list-disc overflow-y-auto break-words pl-5 text-sm", children: items.map(item => _jsx("li", { children: item.title }, item.id)) }), preview ? (_jsxs("p", { role: "status", className: "rounded-xl bg-zinc-100 p-3 text-sm dark:bg-zinc-800", children: [_jsx("strong", { children: formatDiskSpace(preview.bytes) }), " estimated space to free across ", preview.files, " local ", preview.files === 1 ? 'file' : 'files', "."] })) : error ? (_jsxs("div", { role: "alert", className: "text-sm text-rose-700 dark:text-rose-300", children: [error, ' ', _jsx("button", { type: "button", className: "underline", onClick: () => { setError(''); setAttempt(current => current + 1); }, children: "Recalculate" })] })) : (_jsx("p", { role: "status", className: "text-sm", children: "Calculating disk space\u2026" })), _jsxs("p", { className: "text-sm", children: [scope === 'live' ? 'The selected clips and their linked projects will be removed.' : 'The selected projects and their clips will be removed.', " This can\u2019t be undone."] }), _jsxs("div", { className: "flex flex-wrap justify-end gap-3 text-sm font-semibold", children: [_jsx("button", { type: "button", autoFocus: true, disabled: busy, onClick: onClose, className: "px-4 py-3", children: "Cancel" }), _jsx("button", { type: "button", disabled: !preview || busy, onClick: confirm, className: "rounded-xl bg-rose-700 px-4 py-3 text-white disabled:opacity-50", children: busy ? 'Deleting…' : 'Delete permanently' })] })] }), document.body);
}
