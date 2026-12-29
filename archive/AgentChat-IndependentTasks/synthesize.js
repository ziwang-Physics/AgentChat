#!/usr/bin/env node
/**
 * synthesize.js — Generate solutions.md from clean/ + tasks_extracted.json + plan.json.
 */
'use strict';

const fs = require('fs');
const path = require('path');

function usage(msg) {
    if (msg) process.stderr.write(`[synth] ${msg}\n`);
    process.stderr.write('usage: node synthesize.js --clean=DIR --meta=JSON --plan=JSON [--out=FILE]\n');
    process.exit(64);
}

const argv = process.argv.slice(2);
let cleanDir = null, metaFile = null, planFile = null, outFile = 'solutions.md';
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--clean=')) cleanDir = path.resolve(a.slice(8));
    else if (a === '--clean' && argv[i + 1]) cleanDir = path.resolve(argv[++i]);
    else if (a.startsWith('--meta=')) metaFile = path.resolve(a.slice(7));
    else if (a === '--meta' && argv[i + 1]) metaFile = path.resolve(argv[++i]);
    else if (a.startsWith('--plan=')) planFile = path.resolve(a.slice(7));
    else if (a === '--plan' && argv[i + 1]) planFile = path.resolve(argv[++i]);
    else if (a.startsWith('--out=')) outFile = path.resolve(a.slice(6));
    else if (a === '--out' && argv[i + 1]) outFile = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') usage();
}
if (!cleanDir || !metaFile) usage('--clean and --meta are required');
if (!fs.existsSync(cleanDir) || !fs.existsSync(metaFile)) usage('clean dir or meta file not found');

const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
const qidToSubtask = Object.create(null);

if (planFile && fs.existsSync(planFile)) {
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    for (const st of (plan.subtasks || [])) for (const qid of (st.questions || [])) qidToSubtask[qid] = st.id;
} else {
    for (const f of fs.readdirSync(cleanDir).filter(x => x.endsWith('.txt') && x !== 'all_clean.txt')) {
        const sid = f.replace(/\.txt$/, '');
        for (const line of fs.readFileSync(path.join(cleanDir, f), 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*(?:[*_`~>#\-+.\d]*\s*)?\[ANSWER\s+([^\]\s]+)\s*\]/i);
            if (m) qidToSubtask[m[1]] = sid;
        }
    }
}

const subtaskAnswers = Object.create(null);
const allCleanPath = path.join(cleanDir, 'all_clean.txt');
if (fs.existsSync(allCleanPath)) {
    for (const sec of fs.readFileSync(allCleanPath, 'utf8').split(/^=== /m)) {
        const nl = sec.indexOf('\n');
        if (nl < 0) continue;
        const id = sec.slice(0, nl).replace(/=+$/, '').trim(), text = sec.slice(nl + 1).trim();
        if (id && text) subtaskAnswers[id] = text;
    }
} else {
    for (const sid of new Set(Object.values(qidToSubtask))) {
        const f = path.join(cleanDir, `${sid}.txt`);
        if (fs.existsSync(f)) subtaskAnswers[sid] = fs.readFileSync(f, 'utf8').trim();
    }
}

function getAnswerFor(qid) {
    const block = subtaskAnswers[qidToSubtask[qid]];
    if (!block) return null;
    const lines = block.split(/\r?\n/);
    const esc = qid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const anchorRe = new RegExp(`^\\s*(?:[*_\`~>#\\-+.\\d]*\\s*)?\\[ANSWER\\s+${esc}\\s*\\]`, 'i');
    const anyAnchorRe = /^\s*(?:[*_`~>#\-+.\d]*\s*)?\[ANSWER\s+[^\]\s]+\s*\]/i;
    const start = lines.findIndex(l => anchorRe.test(l));
    if (start < 0) return null;
    const body = [lines[start].replace(anchorRe, '')];
    for (let i = start + 1; i < lines.length && !anyAnchorRe.test(lines[i]); i++) body.push(lines[i]);
    return body.join('\n').trim();
}

function stripRestatement(text) {
    return (text || '')
        .replace(/^已深度思考[（(][^)）]*[)）]\s*/g, '')
        .replace(/^(?:This\s+(?:response|task|answer)\s+(?:addresses|clarifies|asks|requires|responds)\b[^.!?]*[.!?]\s*)/i, '')
        .replace(/^(?:The\s+task\s+asks?\s+to\b[^.!?]*[.!?]\s*)/i, '')
        .replace(/^(?:The\s+(?:authors|reviewer|manuscript)\s+[^.!?]*[.!?]\s*)/i, '')
        .replace(/^\s*(?:Task:\s*)?(?:Clarify|The\s+reviewer)\b[^.!?\n]*[.!?\n]\s*/i, '')
        .trim();
}

function extractOneLiner(text, maxLen = 160) {
    if (!text || text.length < 30) return (text || '').slice(0, maxLen);
    const ABBREV = /\b(et al|Fig|Eq|Ref|Phys|Rev|Lett|vs|cf|e\.g|i\.e)\.$/;
    const sents = [];
    let buf = '';
    for (const c of text.split(/(?<=[.!?])\s+/)) {
        buf += (buf ? ' ' : '') + c;
        if (!ABBREV.test(c.trim())) { sents.push(buf); buf = ''; }
    }
    if (buf) sents.push(buf);
    const quant = /\d+(\.\d+)?\s*(eV|cm|nm|%|kcal|meV|fs|ps|K)\b/i;
    const concl = /\b(thus|therefore|hence|overall|consequently|we (find|show|confirm)|in summary)\b/i;
    const pick = (sents.find(s => quant.test(s) && concl.test(s)) || sents.find(s => quant.test(s)) || sents.find(s => concl.test(s)) || sents[sents.length - 1] || '').trim();
    return pick.length > maxLen ? pick.slice(0, maxLen - 1) + '…' : pick;
}

const taskResults = meta.tasks.map(t => {
    const raw = getAnswerFor(t.id);
    if (!raw || raw.length < 20) return { rev: t.reviewer, qid: t.id, topic: t.topic, answerText: null, oneLiner: '⚠ Answer missing' };
    const body = stripRestatement(raw);
    return { rev: t.reviewer, qid: t.id, topic: t.topic, answerText: body, oneLiner: extractOneLiner(body) };
});

const lines = [
    '---',
    'title: "Response to Reviewer Comments"',
    `subtitle: "${meta.meta?.title || 'Manuscript'}"`,
    `author: "Manuscript ID: ${meta.meta?.manuscript_id || 'N/A'}"`,
    `journal: "${meta.meta?.journal || 'Journal'}"`,
    `date: "${new Date().toISOString().slice(0, 10)}"`,
    '---', '', '#outline()', '', '\\newpage', '',
    '# Results Summary', '', '| # | Reviewer | Question | Key Result |', '|---|----------|----------|------------|',
    ...taskResults.map((tr, i) => `| ${i + 1} | R${tr.rev} | ${tr.qid} | ${tr.oneLiner.length > 120 ? tr.oneLiner.slice(0, 117) + '…' : tr.oneLiner} |`),
    '', '\\newpage', '',
];

const byReviewer = Object.create(null);
for (const t of meta.tasks) (byReviewer[t.reviewer || 0] ||= []).push(t);

let num = 0;
for (const rev of Object.keys(byReviewer).sort((a, b) => a - b)) {
    lines.push(`# Reviewer ${rev}`, '');
    for (const t of byReviewer[rev]) {
        num++;
        const tr = taskResults.find(r => r.qid === t.id);
        const topic = (t.topic || 'Question').replace(/^./, c => c.toUpperCase());
        lines.push(`## Problem ${num}: ${topic} (${t.id})`, '', `**Question:** ${t.question.replace(/\n/g, ' ')}`, '');
        if (!tr?.answerText || tr.answerText.length < 20) {
            lines.push('**Solution:**', '', `> ⚠ Answer for ${t.id} is missing — see validation report.`, '', '\\newpage', '');
            continue;
        }
        if (t.author_draft) lines.push(`**Author Notes:** ${t.author_draft.replace(/\n/g, ' ')}`, '');
        lines.push('**Solution:**', '', tr.answerText, '');
        if (tr.oneLiner && tr.oneLiner.length < tr.answerText.length * 0.8) {
            lines.push('**Key Result:**', '', '> ' + tr.oneLiner.replace(/\n/g, '\n> '), '');
        }
        lines.push('\\newpage', '');
    }
}

lines.push('# Summary of All Revisions', '', '| Reviewer | Question | Topic | Status |', '|----------|----------|-------|--------|');
for (const t of meta.tasks) {
    const ok = (getAnswerFor(t.id) || '').length >= 20;
    lines.push(`| R${t.reviewer} | ${t.id} | ${t.topic || 'general'} | ${ok ? '✓ answered' : '⚠ missing'} |`);
}
lines.push('');

fs.writeFileSync(outFile, lines.join('\n'), 'utf8');
const answered = taskResults.filter(r => r.answerText).length;
process.stderr.write(`[synth] ${meta.tasks.length} questions → ${answered} answered → ${outFile}\n`);
