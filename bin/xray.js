#!/usr/bin/env node
'use strict';

/*
 * claude-token-xray — see where your Claude Code tokens actually go.
 *
 * Reads the session transcripts Claude Code already writes to
 * ~/.claude/projects/<project>/<session>.jsonl, deduplicates streamed
 * API messages, and reports: token/cost breakdown, cache health,
 * wasted tokens (re-reads, oversized tool outputs, cache expiries),
 * and fixes ranked by estimated savings.
 *
 * 100% local. Nothing is sent anywhere.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

// ---------------------------------------------------------------------------
// Pricing (USD per 1M tokens). Cache read = 0.1x input, cache write (5m) = 1.25x,
// cache write (1h) = 2x. Prefix-matched against the model id; longest match wins.
// Snapshot date in PRICING_DATE — unknown models fall back to sonnet-tier and
// are flagged as estimated in the report.
// ---------------------------------------------------------------------------
const PRICING_DATE = '2026-06';
const PRICING = [
  { prefix: 'claude-fable-5',  input: 10.0, output: 50.0 },
  { prefix: 'claude-mythos-5', input: 10.0, output: 50.0 },
  { prefix: 'claude-opus-4',   input: 5.0,  output: 25.0 },
  { prefix: 'claude-opus',     input: 5.0,  output: 25.0 },
  { prefix: 'claude-sonnet',   input: 3.0,  output: 15.0 },
  { prefix: 'claude-haiku',    input: 1.0,  output: 5.0  },
];
const FALLBACK_PRICE = { input: 3.0, output: 15.0 };
const CACHE_READ_MULT = 0.1;
const CACHE_WRITE_5M_MULT = 1.25;
const CACHE_WRITE_1H_MULT = 2.0;

const CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute prompt cache TTL
const LARGE_RESULT_CHARS = 25_000;  // tool results above this are flagged
const CHARS_PER_TOKEN = 4;          // rough estimate for content not covered by usage

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = { days: 30, dir: null, project: null, json: false, color: process.stdout.isTTY, top: 5 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--days') args.days = Number(argv[++i]);
    else if (a === '--dir') args.dir = argv[++i];
    else if (a === '--project') args.project = argv[++i];
    else if (a === '--top') args.top = Number(argv[++i]);
    else if (a === '--json') args.json = true;
    else if (a === '--no-color') args.color = false;
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
    else { console.error(`Unknown option: ${a}\n`); printHelp(); process.exit(1); }
  }
  if (!Number.isFinite(args.days) || args.days <= 0) { console.error('--days must be a positive number'); process.exit(1); }
  return args;
}

function printHelp() {
  console.log(`claude-token-xray — see where your Claude Code tokens actually go

Usage: npx claude-token-xray [options]

Options:
  --days <n>       Analyze the last n days (default: 30)
  --project <str>  Only projects whose name contains <str>
  --dir <path>     Transcript directory (default: ~/.claude/projects)
  --top <n>        Show top n sessions / waste items (default: 5)
  --json           Machine-readable output
  --no-color       Disable ANSI colors
  -h, --help       Show this help

Everything runs locally. No data leaves your machine.`);
}

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------
let C = {};
function initColors(enabled) {
  const wrap = (code) => enabled ? (s) => `\x1b[${code}m${s}\x1b[0m` : (s) => s;
  C = {
    bold: wrap('1'), dim: wrap('2'), red: wrap('31'), green: wrap('32'),
    yellow: wrap('33'), cyan: wrap('36'), magenta: wrap('35'),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function priceFor(model) {
  let best = null;
  for (const p of PRICING) {
    if (model.startsWith(p.prefix) && (!best || p.prefix.length > best.prefix.length)) best = p;
  }
  return best || { ...FALLBACK_PRICE, estimated: true };
}

function fmtTok(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

function fmtUsd(n) {
  return '$' + (n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3));
}

function pct(part, whole) {
  return whole > 0 ? ((100 * part) / whole).toFixed(1) + '%' : '0%';
}

const IMAGE_TOKENS_MAX = 1600; // per-image ceiling; base64 length is not the billed size

// Returns a char-equivalent length (tokens ~ chars / CHARS_PER_TOKEN).
// Image blocks are counted at the image-token ceiling instead of their
// base64 length, which would overstate them ~20x.
function contentLength(content) {
  if (content == null) return 0;
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let chars = 0;
    for (const b of content) {
      if (b && typeof b === 'object' && b.type === 'image') chars += IMAGE_TOKENS_MAX * CHARS_PER_TOKEN;
      else if (b && typeof b === 'object' && typeof b.text === 'string') chars += b.text.length;
      else { try { chars += JSON.stringify(b).length; } catch { /* skip */ } }
    }
    return chars;
  }
  try { return JSON.stringify(content).length; } catch { return 0; }
}

function shortPath(p, max = 58) {
  if (!p) return '?';
  const home = os.homedir();
  let s = p.startsWith(home) ? '~' + p.slice(home.length) : p;
  if (s.length > max) s = '…' + s.slice(s.length - max + 1);
  return s;
}

// ---------------------------------------------------------------------------
// Transcript parsing — one pass per file, streaming line by line.
//
// Streamed API responses write multiple lines with the same message.id and
// cumulative usage; only the LAST line per id carries the final numbers, so
// usage is keyed by (session, message.id) and overwritten as lines arrive.
// ---------------------------------------------------------------------------
async function analyzeFile(filePath, project, cutoffMs, agg) {
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  const sessionKey = project + '/' + path.basename(filePath, '.jsonl');
  // per-session state
  const usageById = new Map();      // message.id -> {usage, model, ts}
  const readCounts = new Map();     // file_path -> count
  const toolUseMeta = new Map();    // tool_use id -> {name, file}
  let prevTs = null;
  let apiCallSeen = false;
  let inWindow = false;
  let firstTs = null, lastTs = null;

  for await (const line of rl) {
    if (!line || line[0] !== '{') continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }

    const ts = d.timestamp ? Date.parse(d.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      if (ts < cutoffMs) { prevTs = ts; continue; }
      inWindow = true;
      if (firstTs === null) firstTs = ts;
      lastTs = ts;
    }

    const msg = d.message;
    if (!msg || typeof msg !== 'object') { if (Number.isFinite(ts)) prevTs = ts; continue; }

    // --- usage (assistant API messages) ---
    const u = msg.usage;
    const model = msg.model || '';
    if (u && model && model !== '<synthetic>') {
      const id = msg.id || `${sessionKey}:${ts}`;
      const cacheRead = u.cache_read_input_tokens || 0;
      let cacheWrite5m = 0, cacheWrite1h = 0;
      if (u.cache_creation && typeof u.cache_creation === 'object') {
        cacheWrite5m = u.cache_creation.ephemeral_5m_input_tokens || 0;
        cacheWrite1h = u.cache_creation.ephemeral_1h_input_tokens || 0;
      }
      const cacheWriteTotal = u.cache_creation_input_tokens || (cacheWrite5m + cacheWrite1h);
      if (!cacheWrite5m && !cacheWrite1h) cacheWrite5m = cacheWriteTotal;

      const rec = {
        model,
        input: u.input_tokens || 0,
        output: u.output_tokens || 0,
        cacheRead, cacheWrite5m, cacheWrite1h,
        ts: Number.isFinite(ts) ? ts : null,
        gapMs: prevTs !== null && Number.isFinite(ts) ? ts - prevTs : null,
        firstOfSession: !apiCallSeen && !usageById.has(id),
      };
      usageById.set(id, rec); // overwrite: last streamed line wins
      apiCallSeen = true;
    }

    // --- content blocks ---
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use') {
          const file = b.input && (b.input.file_path || b.input.path || b.input.notebook_path);
          toolUseMeta.set(b.id, { name: b.name || '?', file: file || null });
          if (b.name === 'Read' && file) {
            readCounts.set(file, (readCounts.get(file) || 0) + 1);
          }
        } else if (b.type === 'tool_result') {
          const meta = toolUseMeta.get(b.tool_use_id) || { name: '?', file: null };
          const len = contentLength(b.content);
          const toolAgg = agg.toolOutput.get(meta.name) || { chars: 0, calls: 0 };
          toolAgg.chars += len; toolAgg.calls += 1;
          agg.toolOutput.set(meta.name, toolAgg);
          if (meta.name === 'Read' && meta.file) {
            // record real file size for re-read waste estimation
            const cur = agg.readSizes.get(meta.file) || 0;
            if (len > cur) agg.readSizes.set(meta.file, len);
          }
          if (len > LARGE_RESULT_CHARS) {
            agg.largeResults.push({ session: sessionKey, tool: meta.name, file: meta.file, chars: len });
          }
        }
      }
    }

    if (Number.isFinite(ts)) prevTs = ts;
  }

  if (!inWindow || usageById.size === 0) return;

  // fold deduped usage into aggregates
  const sess = { key: sessionKey, project, calls: 0, tokens: 0, cost: 0, cacheRead: 0, firstTs, lastTs };
  for (const rec of usageById.values()) {
    const price = priceFor(rec.model);
    if (price.estimated) agg.unknownModels.add(rec.model);
    const cost =
      (rec.input * price.input +
        rec.cacheRead * price.input * CACHE_READ_MULT +
        rec.cacheWrite5m * price.input * CACHE_WRITE_5M_MULT +
        rec.cacheWrite1h * price.input * CACHE_WRITE_1H_MULT +
        rec.output * price.output) / 1e6;

    const m = agg.byModel.get(rec.model) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 };
    m.input += rec.input; m.output += rec.output; m.cacheRead += rec.cacheRead;
    m.cacheWrite += rec.cacheWrite5m + rec.cacheWrite1h; m.cost += cost; m.calls += 1;
    agg.byModel.set(rec.model, m);

    sess.calls += 1;
    sess.tokens += rec.input + rec.output + rec.cacheRead + rec.cacheWrite5m + rec.cacheWrite1h;
    sess.cacheRead += rec.cacheRead;
    sess.cost += cost;

    // cache-expiry detection: mid-session call with no cache read but a big
    // cache write, after an idle gap longer than the TTL
    if (!rec.firstOfSession && rec.cacheRead === 0 && (rec.cacheWrite5m + rec.cacheWrite1h) > 10_000 &&
        rec.gapMs !== null && rec.gapMs > CACHE_TTL_MS) {
      const rewritten = rec.cacheWrite5m + rec.cacheWrite1h;
      const wastedUsd = rewritten * price.input * (CACHE_WRITE_5M_MULT - CACHE_READ_MULT) / 1e6;
      agg.cacheExpiries.push({ session: sessionKey, gapMin: Math.round(rec.gapMs / 60000), tokens: rewritten, usd: wastedUsd });
    }
  }
  agg.sessions.push(sess);

  const proj = agg.byProject.get(project) || { tokens: 0, cost: 0, sessions: 0 };
  proj.tokens += sess.tokens; proj.cost += sess.cost; proj.sessions += 1;
  agg.byProject.set(project, proj);

  // re-reads within this session
  for (const [file, count] of readCounts) {
    if (count > 1) {
      const cur = agg.reReads.get(file) || { extraReads: 0, sessions: 0 };
      cur.extraReads += count - 1; cur.sessions += 1;
      agg.reReads.set(file, cur);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv);
  initColors(args.color && !args.json);

  const root = args.dir || path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(root)) {
    console.error(`No transcript directory found at ${root}. Is Claude Code installed?`);
    process.exit(1);
  }

  const cutoffMs = Date.now() - args.days * 86_400_000;
  const agg = {
    byModel: new Map(), byProject: new Map(), sessions: [],
    reReads: new Map(), readSizes: new Map(),
    largeResults: [], cacheExpiries: [],
    toolOutput: new Map(), unknownModels: new Set(),
  };

  const projects = fs.readdirSync(root).filter((d) => {
    if (args.project && !d.toLowerCase().includes(args.project.toLowerCase())) return false;
    try { return fs.statSync(path.join(root, d)).isDirectory(); } catch { return false; }
  });

  let fileCount = 0;
  for (const proj of projects) {
    const dir = path.join(root, proj);
    let files;
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const fp = path.join(dir, f);
      try {
        // cheap skip: file untouched since before the window
        if (fs.statSync(fp).mtimeMs < cutoffMs) continue;
        await analyzeFile(fp, proj, cutoffMs, agg);
        fileCount++;
      } catch { /* unreadable file — skip */ }
    }
  }

  const report = buildReport(agg, args, fileCount);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report, args);
}

function buildReport(agg, args, fileCount) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 };
  const models = [];
  for (const [model, m] of agg.byModel) {
    totals.input += m.input; totals.output += m.output;
    totals.cacheRead += m.cacheRead; totals.cacheWrite += m.cacheWrite;
    totals.cost += m.cost; totals.calls += m.calls;
    models.push({ model, ...m });
  }
  models.sort((a, b) => b.cost - a.cost);
  totals.tokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;

  const projects = [...agg.byProject.entries()]
    .map(([name, p]) => ({ name: name.replace(/^-Users-[^-]+-/, ''), ...p }))
    .sort((a, b) => b.cost - a.cost);

  const sessions = agg.sessions.sort((a, b) => b.cost - a.cost).slice(0, args.top);

  // waste: re-reads with real sizes
  const reReads = [...agg.reReads.entries()].map(([file, r]) => {
    const chars = agg.readSizes.get(file) || 0;
    const tokens = Math.round((chars / CHARS_PER_TOKEN) * r.extraReads);
    return { file, extraReads: r.extraReads, sessions: r.sessions, wastedTokens: tokens };
  }).sort((a, b) => b.wastedTokens - a.wastedTokens);
  const reReadTokens = reReads.reduce((s, r) => s + r.wastedTokens, 0);

  const largeResults = agg.largeResults.sort((a, b) => b.chars - a.chars);
  const largeTokens = largeResults.reduce((s, r) => s + Math.round(r.chars / CHARS_PER_TOKEN), 0);

  const expiries = agg.cacheExpiries.sort((a, b) => b.usd - a.usd);
  const expiryUsd = expiries.reduce((s, e) => s + e.usd, 0);
  const expiryTokens = expiries.reduce((s, e) => s + e.tokens, 0);

  const toolOutput = [...agg.toolOutput.entries()]
    .map(([tool, t]) => ({ tool, calls: t.calls, tokens: Math.round(t.chars / CHARS_PER_TOKEN) }))
    .sort((a, b) => b.tokens - a.tokens);

  // ranked fixes
  const fixes = [];
  if (reReadTokens > 5000) fixes.push({
    savings: reReadTokens,
    text: `${reReads.length} file(s) re-read in the same session (${fmtTok(reReadTokens)} tokens of duplicate content). Top offender: ${shortPath(reReads[0].file, 46)}. Frequently needed files belong in CLAUDE.md so they load once, cached.`,
  });
  if (largeTokens > 20_000) fixes.push({
    savings: largeTokens,
    text: `${largeResults.length} tool output(s) over ${fmtTok(LARGE_RESULT_CHARS / CHARS_PER_TOKEN)} tokens each (${fmtTok(largeTokens)} total). Pipe long commands through head/tail/grep, and read big files with offset/limit instead of whole.`,
  });
  if (expiries.length > 0) fixes.push({
    savings: expiryTokens,
    text: `${expiries.length} cache expiries from idle gaps > 5 min — the full context was re-written at 1.25x price (~${fmtUsd(expiryUsd)} wasted). Answer permission prompts promptly, or batch work to avoid long pauses mid-session.`,
  });
  const bashOut = toolOutput.find((t) => t.tool === 'Bash');
  if (bashOut && bashOut.tokens > 100_000) fixes.push({
    savings: Math.round(bashOut.tokens * 0.3),
    text: `Bash produced ${fmtTok(bashOut.tokens)} tokens of output across ${bashOut.calls} calls. Quiet flags (npm --silent, pytest -q, git --oneline) typically cut this by a third.`,
  });
  fixes.sort((a, b) => b.savings - a.savings);

  return {
    meta: { days: args.days, files: fileCount, sessions: agg.sessions.length, pricingDate: PRICING_DATE, unknownModels: [...agg.unknownModels] },
    totals, models, projects, topSessions: sessions,
    waste: {
      reReads: reReads.slice(0, args.top), reReadTokens,
      largeResults: largeResults.slice(0, args.top), largeTokens,
      cacheExpiries: expiries.slice(0, args.top), cacheExpiryUsd: expiryUsd,
      toolOutput: toolOutput.slice(0, 8),
    },
    fixes,
  };
}

// ---------------------------------------------------------------------------
// Terminal report
// ---------------------------------------------------------------------------
function printReport(r, args) {
  const t = r.totals;
  const line = C.dim('─'.repeat(64));

  console.log('');
  console.log(C.bold(C.cyan('  CLAUDE TOKEN X-RAY')) + C.dim(`  last ${r.meta.days} days · ${r.meta.sessions} sessions · ${r.meta.files} transcripts`));
  console.log(line);

  if (t.calls === 0) {
    console.log('  No API activity found in this window.');
    console.log(line + '\n');
    return;
  }

  // totals
  console.log(C.bold(`  Total: ${fmtTok(t.tokens)} tokens · ${fmtUsd(t.cost)} · ${t.calls.toLocaleString()} API calls`));
  const rows = [
    ['cache reads', t.cacheRead, C.green],
    ['cache writes', t.cacheWrite, C.yellow],
    ['uncached input', t.input, C.yellow],
    ['output', t.output, C.magenta],
  ];
  for (const [label, v, color] of rows) {
    console.log(`  ${color('▪')} ${label.padEnd(15)} ${fmtTok(v).padStart(8)}  ${C.dim(pct(v, t.tokens).padStart(6))}`);
  }
  const hitRate = t.cacheRead + t.cacheWrite + t.input > 0
    ? (100 * t.cacheRead) / (t.cacheRead + t.cacheWrite + t.input) : 0;
  const hitColor = hitRate > 85 ? C.green : hitRate > 60 ? C.yellow : C.red;
  console.log(`  cache hit rate: ${hitColor(hitRate.toFixed(1) + '%')}`);

  // models
  console.log('\n' + C.bold('  BY MODEL'));
  for (const m of r.models.slice(0, 5)) {
    console.log(`  ${m.model.padEnd(26)} ${fmtTok(m.input + m.output + m.cacheRead + m.cacheWrite).padStart(8)}  ${fmtUsd(m.cost).padStart(8)}`);
  }
  if (r.meta.unknownModels.length) {
    console.log(C.dim(`  (pricing unknown for: ${r.meta.unknownModels.join(', ')} — sonnet-tier assumed)`));
  }

  // projects
  console.log('\n' + C.bold('  BY PROJECT'));
  for (const p of r.projects.slice(0, args.top)) {
    console.log(`  ${shortPath(p.name, 38).padEnd(40)} ${String(p.sessions).padStart(3)} sess  ${fmtTok(p.tokens).padStart(8)}  ${fmtUsd(p.cost).padStart(8)}`);
  }

  // waste
  const w = r.waste;
  const hasWaste = w.reReads.length || w.largeResults.length || w.cacheExpiries.length;
  if (hasWaste) {
    console.log('\n' + C.bold(C.yellow('  ⚠ WASTE DETECTED')));
    if (w.reReads.length) {
      console.log(`  Re-read files (same session): ${C.yellow(fmtTok(w.reReadTokens) + ' duplicate tokens')}`);
      for (const rr of w.reReads) {
        console.log(C.dim(`    ${shortPath(rr.file)}  ×${rr.extraReads + rr.sessions} reads, ~${fmtTok(rr.wastedTokens)} tok wasted`));
      }
    }
    if (w.largeResults.length) {
      console.log(`  Oversized tool outputs: ${C.yellow(fmtTok(w.largeTokens) + ' tokens')}`);
      for (const lr of w.largeResults) {
        console.log(C.dim(`    ${lr.tool.padEnd(8)} ${shortPath(lr.file || lr.session, 44)}  ~${fmtTok(Math.round(lr.chars / CHARS_PER_TOKEN))} tok`));
      }
    }
    if (w.cacheExpiries.length) {
      console.log(`  Cache expiries (idle > 5 min): ${C.yellow(w.cacheExpiries.length + '× — ' + fmtUsd(w.cacheExpiryUsd) + ' wasted')}`);
      for (const e of w.cacheExpiries) {
        console.log(C.dim(`    ${e.session.slice(0, 50)}  idle ${e.gapMin} min → ${fmtTok(e.tokens)} tok re-cached`));
      }
    }
  }

  // tool output profile
  if (w.toolOutput.length) {
    console.log('\n' + C.bold('  TOOL OUTPUT (context tokens fed back per tool)'));
    for (const to of w.toolOutput) {
      console.log(`  ${to.tool.padEnd(18)} ${String(to.calls).padStart(5)} calls  ~${fmtTok(to.tokens).padStart(8)} tok`);
    }
  }

  // fixes
  if (r.fixes.length) {
    console.log('\n' + C.bold(C.green('  FIXES (ranked by estimated savings)')));
    r.fixes.forEach((f, i) => {
      const wrapped = wrapText(f.text, 58);
      console.log(`  ${C.green(String(i + 1) + '.')} ${C.bold('~' + fmtTok(f.savings) + ' tok')} — ${wrapped[0]}`);
      for (const l of wrapped.slice(1)) console.log(`     ${l}`);
    });
  } else {
    console.log('\n' + C.green('  ✓ No significant waste detected. Nice.'));
  }

  console.log('\n' + line);
  console.log(C.dim(`  Prices: ${PRICING_DATE} snapshot · cache read 0.1x, write 1.25x · all analysis local`));
  console.log('');
}

function wrapText(text, width) {
  const words = text.split(' ');
  const lines = [];
  let cur = '';
  for (const word of words) {
    if (cur && (cur + ' ' + word).length > width) { lines.push(cur); cur = word; }
    else cur = cur ? cur + ' ' + word : word;
  }
  if (cur) lines.push(cur);
  return lines;
}

main().catch((e) => { console.error('claude-token-xray failed:', e.message); process.exit(1); });
