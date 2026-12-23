import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import React, { useEffect, useState } from 'react';
import { usePlannerStore } from '../../store/usePlannerStore';
import { useAppStore } from '../../store/useAppStore';
import { PlatformIcon } from './platforms';
import { Composer } from './Composer';
import { AccountsDrawer } from './AccountsDrawer';
export function PublishPanel() {
    const { posts, loadPosts, openComposer, accounts, platforms, drawerOpen, setDrawerOpen, composer, loadAccounts, loadQuota, loadLibrary, loadAutolists } = usePlannerStore();
    const [state, setState] = useState('Loading accounts…');
    useEffect(() => {
        let mounted = true;
        loadAccounts().then(() => { if (mounted)
            setState(''); }).catch(() => { if (mounted)
            setState('Could not load accounts. Refresh to retry.'); });
        void Promise.all([loadPosts(), loadQuota(), loadLibrary(), loadAutolists()]).catch(() => { });
        return () => { mounted = false; };
    }, []);
    return _jsxs(_Fragment, { children: [_jsxs("div", { className: "flex flex-wrap items-center justify-between gap-3", children: [_jsxs("div", { children: [_jsx("h1", { className: "text-2xl font-bold", children: "Publish" }), _jsx("p", { className: "text-sm text-zinc-500 mt-1", children: "Review a finished video, choose accounts and post now or schedule it." })] }), _jsxs("div", { className: "flex flex-wrap gap-2 text-sm font-semibold", children: [_jsx("button", { className: "rounded-xl px-4 py-3 border", onClick: () => useAppStore.getState().setActiveTab('calendar'), children: "View calendar" }), _jsx("a", { className: "rounded-xl px-4 py-3 bg-[#5b3bb5] text-white", href: "/settings/social-accounts", children: "Manage accounts" })] })] }), state ? _jsx("p", { role: "status", children: state }) : _jsx("div", { className: "grid gap-3 sm:grid-cols-3", children: ['youtube', 'tiktok', 'facebook'].map(id => {
                    const platform = platforms.find(p => p.id === id);
                    const live = accounts.filter(a => a.platform === id && a.mode === 'live');
                    const connected = live.filter(a => a.status === 'connected');
                    const label = !platform?.liveConfigured ? 'API setup needed' : connected.length ? connected.map(a => a.page || a.username).join(', ') : live.length ? 'Reconnect account' : 'Connect account';
                    return _jsxs("button", { onClick: () => setDrawerOpen(true), className: "flex items-center gap-3 text-left p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900", children: [_jsx(PlatformIcon, { platform: id, size: 32 }), _jsxs("span", { className: "min-w-0", children: [_jsx("strong", { className: "block text-sm", children: id === 'youtube' ? 'YouTube' : id === 'tiktok' ? 'TikTok' : 'Facebook Pages' }), _jsx("span", { className: "block text-xs mt-1 text-zinc-500 truncate", children: label })] })] }, id);
                }) }), !state && !accounts.some(a => a.mode === 'live' && a.status === 'connected') && _jsx("p", { className: "text-sm text-amber-700 dark:text-amber-300", children: "No live accounts connected. You can prepare drafts. Sandbox posts stay in KlipForge." }), _jsxs("div", { className: "rounded-xl bg-zinc-100 dark:bg-zinc-900 p-4 text-sm space-y-2", children: [_jsx("p", { children: "For manual posting, download the MP4 below and upload it in a new tab." }), _jsxs("div", { className: "flex flex-wrap gap-4 font-semibold text-violet-700 dark:text-violet-300", children: [_jsx("a", { href: "https://studio.youtube.com/", target: "_blank", rel: "noopener noreferrer", children: "YouTube Studio \u2197" }), _jsx("a", { href: "https://www.tiktok.com/tiktokstudio/upload", target: "_blank", rel: "noopener noreferrer", children: "TikTok Studio \u2197" }), _jsx("a", { href: "https://business.facebook.com/", target: "_blank", rel: "noopener noreferrer", children: "Meta Business Suite \u2197" })] })] }), !state && posts.some(p => p.status === 'draft') && _jsxs("section", { className: "space-y-2", children: [_jsx("h2", { className: "font-semibold", children: "Saved drafts" }), posts.filter(p => p.status === 'draft').map(post => _jsxs("button", { onClick: () => openComposer({ post, fromPublish: true }), className: "block w-full truncate text-left text-sm p-3 rounded-xl border", children: ["Resume \u00B7 ", post.title || post.caption || post.clipId || 'Untitled post'] }, post.id))] }), drawerOpen && _jsx(AccountsDrawer, {}), composer?.fromPublish && _jsx(Composer, {}, composer.clipId)] });
}
