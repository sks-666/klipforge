import { jsxs as _jsxs, jsx as _jsx, Fragment as _Fragment } from "react/jsx-runtime";
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
const formats = [
    ['auto', 'Auto AI', 'Send up to eight gameplay frames per clip to OpenAI GPT-4.1 mini to choose a format and write a setup and punchline. Uses your API credits.', '', ''],
    ['pov', 'POV', 'Punch in as the perspective changes.', 'POV: You said “one more game”', 'The sun is coming up'],
    ['reaction', 'Freeze & replay', 'Hold the key frame, then replay the lead-in in slow motion.', 'Watch closely', 'EXCUSE ME?'],
    ['versus', 'A versus B', 'Compare two consecutive parts with a VS card.', 'My teammate', 'Me on the same map'],
    ['expectation', 'Expectation vs reality', 'Slow down the second half for the reveal.', 'The plan', 'How it actually went'],
    ['ranking', 'Top 3', 'Count down three equal sections in their original order.', 'Ranking our worst decisions', 'We have a winner'],
    ['challenge', 'Challenge', 'Speed up the setup and zoom in on the final attempt.', 'One life. No backup.', 'Did that count?'],
    ['loop', 'Payoff first', 'Open on the reveal and circle back to the setup.', 'How did I get here?', 'It started with a shortcut…'],
    ['custom', 'Custom captions', 'Write your own setup and punchline over the original action.', '', ''],
    ['classic', 'Classic highlights', 'Original automatic goal and gunfight edit with effects.', '', ''],
];
export function MemePicker({ batch, close, apply }) {
    const [choice, choose] = useState(formats[0]);
    const [hook, setHook] = useState(choice[3]);
    const [punch, setPunch] = useState(choice[4]);
    const [moment, setMoment] = useState(60);
    const [format, name, description] = choice;
    const classic = format === 'classic';
    return createPortal(_jsx("dialog", { ref: el => { if (el && !el.open)
            el.showModal(); }, onCancel: close, onKeyDown: event => event.stopPropagation(), "aria-label": "Meme formats", className: "m-auto w-[min(94vw,540px)] max-h-[90dvh] overflow-y-auto rounded-2xl bg-zinc-900 text-white backdrop:bg-black/70", children: _jsxs("form", { className: "space-y-4 p-5 text-sm", onSubmit: event => {
                event.preventDefault();
                close();
                void apply({ format, hook, punch, moment });
            }, children: [_jsxs("h2", { className: "text-lg font-bold", children: ["Meme it", batch ? ' — all clips' : ''] }), _jsx("div", { className: "grid grid-cols-2 gap-2", children: formats.map(item => _jsx("button", { type: "button", "aria-pressed": choice === item, className: 'rounded-xl px-3 py-2.5 text-left font-semibold ' + (choice === item ? 'bg-violet-600' : 'bg-zinc-800 hover:bg-zinc-700'), onClick: () => { choose(item); setHook(item[3]); setPunch(item[4]); }, children: item[1] }, item[0])) }), _jsx("p", { className: "text-zinc-300", children: description }), !classic && format !== 'auto' && _jsxs(_Fragment, { children: [_jsxs("label", { className: "block", children: ["Opening caption", _jsx("input", { className: "mt-1 w-full rounded-lg bg-zinc-800 p-3", maxLength: 90, value: hook, onChange: e => setHook(e.target.value) })] }), _jsxs("label", { className: "block", children: ["Punchline", _jsx("input", { className: "mt-1 w-full rounded-lg bg-zinc-800 p-3", maxLength: 90, value: punch, onChange: e => setPunch(e.target.value) })] }), format !== 'ranking' && _jsxs("label", { className: "block", children: ["Key moment \u00B7 ", moment, "% into each clip", _jsx("input", { type: "range", className: "mt-2 w-full accent-violet-500", min: 10, max: 90, value: moment, onChange: e => setMoment(Number(e.target.value)) })] })] }), _jsx("p", { className: "text-xs text-zinc-300", children: batch
                        ? 'This replaces the timelines and exports of eligible clips with a new edit for each.'
                        : 'Builds a new edit from the original clip. Use Undo to return to your previous edit.' }), _jsxs("div", { className: "flex flex-wrap justify-end gap-2", children: [_jsx("button", { type: "button", className: "p-3", onClick: close, children: "Cancel" }), _jsx("button", { className: "rounded-xl bg-violet-600 px-4 py-3 font-bold disabled:opacity-40", disabled: format === 'custom' && !hook.trim() && !punch.trim(), children: batch ? 'Apply & export all' : format === 'auto' ? 'Create automatically' : 'Apply ' + name })] })] }) }), document.body);
}
