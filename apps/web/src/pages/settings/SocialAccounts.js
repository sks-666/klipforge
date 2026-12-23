import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React, { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api';
import { useAppStore } from '../../store/useAppStore';
import { usePlannerStore } from '../../store/usePlannerStore';
import { AccountsDrawer, connectAccount } from '../../components/planner/AccountsDrawer';
import { PlatformIcon } from '../../components/planner/platforms';
const providers = [
    { id: 'youtube', name: 'YouTube', portal: 'https://console.cloud.google.com/apis/credentials', instructions: 'Enable YouTube Data API v3. Create a Web application OAuth client with upload and read-only access.' },
    { id: 'tiktok', name: 'TikTok', portal: 'https://developers.tiktok.com/apps/', instructions: 'Enable Login Kit for Web and Content Posting API with Direct Post. Request user.info.basic and video.publish.' },
    { id: 'facebook', name: 'Facebook Pages', portal: 'https://developers.facebook.com/', instructions: 'Enable Facebook Login. Request pages_show_list, pages_read_engagement and pages_manage_posts.' }
];
export function SocialAccounts() {
    const ws = useAppStore(s => s.activeWorkspace?.id);
    const { accounts, loadAccounts, drawerOpen, setDrawerOpen } = usePlannerStore();
    const [setup, setSetup] = useState({});
    const [error, setError] = useState('');
    const [busy, setBusy] = useState('');
    async function refresh() {
        setError('');
        try {
            const [details] = await Promise.all([apiFetch('/api/v1/planner/setup'), loadAccounts()]);
            setSetup(details);
        }
        catch {
            setError('Could not check account setup. Try refreshing.');
        }
    }
    useEffect(() => { setSetup({}); void refresh(); }, [ws]);
    return _jsxs("div", { className: "space-y-4 min-w-0", children: [_jsx("h2", { className: "text-xl font-bold", children: "Social accounts" }), _jsx("p", { className: "text-sm text-zinc-500", children: "Connect a channel for publishing. Signing in never posts a video." }), setup.youtube && !setup.youtube.personal && _jsxs("div", { className: "rounded-xl p-4 bg-amber-50 text-amber-900 text-sm", children: ["This workspace uses a shared demo login. Use a personal KlipForge workspace before connecting real accounts. Your existing projects stay in the demo workspace.", _jsxs("div", { className: "flex gap-4 mt-2 font-semibold", children: [_jsx("button", { onClick: () => { useAppStore.getState().logout(); location.assign("/register"); }, children: "Sign out and register" }), _jsx("button", { onClick: () => { useAppStore.getState().logout(); location.assign("/login"); }, children: "Switch login" })] })] }), providers.map(({ id, name, portal, instructions }) => {
                const data = setup[id];
                const linked = accounts.filter(a => a.platform === id && a.mode === 'live');
                const local = data?.callback?.startsWith('http://localhost');
                const needsMac = local && !['localhost', '127.0.0.1'].includes(location.hostname);
                const callback = data?.callback || 'https://YOUR-DOMAIN/api/v1/planner/oauth/' + (id === 'facebook' ? 'meta' : id) + '/callback';
                return _jsxs("section", { className: "p-4 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl space-y-3", children: [_jsxs("div", { className: "flex flex-wrap gap-3 items-center justify-between", children: [_jsxs("div", { className: "flex items-center gap-3", children: [_jsx(PlatformIcon, { platform: id, size: 32 }), _jsxs("div", { children: [_jsx("h3", { className: "font-bold text-sm", children: name }), _jsx("p", { className: "text-xs text-zinc-500", children: !data ? 'Checking…' : !data.configured ? 'App credentials needed' : !data.callback ? 'HTTPS callback needed' : !data.secure ? 'Server keys needed' : !data.personal ? 'Personal workspace needed' : needsMac ? 'Open on Mac' : 'Ready to connect' })] })] }), _jsx("button", { className: "rounded-xl px-4 py-2.5 text-sm bg-[#5b3bb5] text-white disabled:opacity-50", disabled: !data?.ready || !!busy || needsMac, onClick: async () => { setBusy(id); setError(''); try {
                                        await connectAccount(id, 'live');
                                        await refresh();
                                    }
                                    catch (e) {
                                        setError(e.message);
                                    }
                                    finally {
                                        setBusy('');
                                    } }, children: busy === id ? 'Connecting…' : 'Connect ' + name })] }), linked.map(a => _jsxs("p", { className: "text-sm", children: [a.page || a.username, " \u00B7 ", a.status] }, a.id)), _jsxs("details", { className: "text-sm", children: [_jsx("summary", { className: "font-semibold cursor-pointer py-1", children: "Setup instructions" }), _jsx("p", { className: "my-2", children: instructions }), _jsx("p", { children: local ? 'For Mac sign-in, open KlipForge at localhost on the Mac. For phone sign-in, configure HTTPS.' : !data?.callback ? 'Replace YOUR-DOMAIN with the HTTPS callback host.' : 'Register this exact callback URL.' }), _jsx("code", { className: "block break-all rounded-lg bg-zinc-100 dark:bg-zinc-800 p-3 text-xs my-2", children: callback }), _jsx("a", { className: "text-violet-600 font-semibold", href: portal, target: "_blank", rel: "noopener noreferrer", children: "Open developer console \u2197" })] })] }, id);
            }), _jsx("p", { className: "text-sm text-zinc-500", children: "Enter app credentials on your Mac using the KlipForge setup assistant. Keep secrets off the shared network." }), _jsxs("div", { className: "flex gap-4 flex-wrap text-sm font-semibold", children: [_jsx("button", { onClick: () => void refresh(), children: "Refresh status" }), _jsx("button", { onClick: () => setDrawerOpen(true), children: "Manage connections" }), _jsx("a", { href: "/workspace?tab=publish", children: "Open Publish" })] }), error && _jsx("p", { role: "alert", children: error }), drawerOpen && _jsx(AccountsDrawer, {})] });
}
