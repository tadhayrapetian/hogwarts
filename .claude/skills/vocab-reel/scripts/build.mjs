#!/usr/bin/env node
// vocab-reel builder: lesson.json -> 1080x1920 mp4
//   node build.mjs lesson.json                  full render
//   node build.mjs lesson.json --still 12,40.5  composite PNG stills (output-time seconds)
//   node build.mjs lesson.json --from 10 --to 30 preview a range
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FPS = 30, W = 1080, H = 1920;

const args = process.argv.slice(2);
if (!args[0]) { console.error('usage: node build.mjs lesson.json [--still t1,t2] [--from s --to s] [--out file]'); process.exit(1); }
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const lessonPath = path.resolve(args[0]);
const baseDir = path.dirname(lessonPath);
const lesson = JSON.parse(fs.readFileSync(lessonPath, 'utf8'));
const work = path.join(baseDir, '.vocab-reel');
fs.mkdirSync(work, { recursive: true });
const rel = (p) => path.isAbsolute(p) ? p : path.join(baseDir, p);

function run(cmd, a) {
  const r = spawnSync(cmd, a, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) { console.error(r.stderr.slice(-3000)); throw new Error(`${cmd} failed`); }
  return r.stdout;
}
const probe = (f) => JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));
const hasAudio = (f) => probe(f).streams.some((s) => s.codec_type === 'audio');
const duration = (f) => parseFloat(probe(f).format.duration);

// ---------- timeline: talk segments + inserted clips ----------
const talk = rel(lesson.talk);
let outT = 0;
const segs = lesson.timeline.map((s, i) => {
  if (s.talk) { const [a, b] = s.talk; const seg = { kind: 'talk', src: talk, in: a, out: b ?? duration(talk), start: outT }; seg.end = outT + seg.out - seg.in; outT = seg.end; return seg; }
  const src = rel(s.clip); const a = s.in ?? 0, b = s.out ?? duration(src);
  const seg = { kind: 'clip', src, in: a, out: b, start: outT, end: outT + b - a, label: s.label, caption: s.caption,
    highlightAt: s.highlightAt != null ? outT + s.highlightAt : undefined, volume: s.volume ?? 1 };
  outT = seg.end; return seg;
});
const total = outT;
// talk-source time -> output time
function mapT(t) {
  for (const s of segs) if (s.kind === 'talk' && t >= s.in - 1e-6 && t < s.out) return s.start + (t - s.in);
  const next = segs.find((s) => s.kind === 'talk' && s.in > t);
  return next ? next.start : total;
}

// ---------- transcript sync ----------
let TW = [];
if (lesson.transcript && fs.existsSync(rel(lesson.transcript))) {
  for (const seg of JSON.parse(fs.readFileSync(rel(lesson.transcript), 'utf8'))) for (const w of seg.w) TW.push({ s: w[0], e: w[1], w: norm(w[2]) });
}
function norm(s) { return String(s).toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9']/g, ''); }
function tokens(text) { return text.replace(/\*\*|\*|\[\[|\]\]|==/g, '').split(/\s+/).filter(Boolean); }
function findWord(word, after) {
  const n = norm(word); const w = TW.find((x) => x.s >= after - 0.3 && (x.w === n || x.w.replace(/'s$/, '') === n));
  if (!w) throw new Error(`"${word}" not found in transcript after ${after}s`); return w;
}
function syncWords(text, at) {
  if (!TW.length) throw new Error('sync:true needs "transcript"');
  let i = TW.findIndex((x) => x.s >= at - 0.3); if (i < 0) i = TW.length;
  const out = []; let prev = at;
  for (const tk of tokens(text)) {
    const n = norm(tk); let hit = -1;
    if (n) for (let j = i; j < Math.min(TW.length, i + 8); j++) if (TW[j].w === n) { hit = j; break; }
    if (hit >= 0) { prev = TW[hit].s; i = hit + 1; } else prev = prev + 0.12;
    out.push(prev);
  }
  return out;
}
// resolve "say" (word spoken) and "sync" (per-word times) in talk time, then map everything to output time
const TIME_KEYS = new Set(['at', 'until', 'highlightAt', 'checkAt', 'splitAt', 'textAt', 'ipaAt', 'labelAt']);
function resolve(o, pageAt) {
  if (Array.isArray(o)) return o.forEach((x) => resolve(x, pageAt));
  if (!o || typeof o !== 'object') return;
  if (o.say && o.at == null) o.at = findWord(o.say, o.after ?? pageAt).s;
  if (o.checkSay && o.checkAt == null) o.checkAt = findWord(o.checkSay, o.after ?? pageAt).s;
  if (o.hlSay && o.highlightAt == null) o.highlightAt = findWord(o.hlSay, o.after ?? pageAt).s;
  if (o.sync && o.text && !o.words) { const st = o.textAt ?? o.at; o.words = syncWords(o.text, st); if (o.textAt == null && o.kind === 'example') o.textAt = o.words[0]; }
  for (const k of Object.keys(o)) { const v = o[k]; if (v && typeof v === 'object') resolve(v, o.at ?? pageAt); }
}
function mapAll(o) {
  if (Array.isArray(o)) return o.forEach(mapAll);
  if (!o || typeof o !== 'object') return;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (TIME_KEYS.has(k) && typeof v === 'number') o[k] = mapT(v);
    else if (k === 'words' && Array.isArray(v)) o[k] = v.map(mapT);
    else if (k === 'karaoke' && Array.isArray(v)) o[k] = v.map((p) => p.map(mapT));
    else if ((k === 'image') && typeof v === 'string' && !/^(https?|data|file):/.test(v)) o[k] = pathToFileURL(rel(v)).href;
    else if (v && typeof v === 'object') mapAll(v);
  }
}
const pages = structuredClone(lesson.pages);
for (const p of pages) resolve(p, p.at);
mapAll(pages);
const overlayLesson = {
  steps: lesson.steps ?? 5,
  end: lesson.end != null ? mapT(lesson.end) : total,
  pages,
  clips: segs.filter((s) => s.kind === 'clip').map((s) => ({ start: s.start, end: s.end, label: s.label, caption: s.caption, highlightAt: s.highlightAt })),
};
fs.writeFileSync(path.join(work, 'resolved.json'), JSON.stringify({ total, segs, overlayLesson }, null, 1));

// ---------- base video ----------
function buildBase() {
  const list = [];
  const key = JSON.stringify(segs.map((s) => [s.src, s.in, s.out, fs.statSync(s.src).mtimeMs, s.volume]));
  const baseOut = path.join(work, 'base.mp4'), keyFile = path.join(work, 'base.key');
  if (fs.existsSync(baseOut) && fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key) return baseOut;
  segs.forEach((s, i) => {
    const f = path.join(work, `seg${String(i).padStart(3, '0')}.mp4`); list.push(`file '${f}'`);
    const a = ['-y', '-loglevel', 'error', '-ss', String(s.in), '-to', String(s.out), '-i', s.src];
    const audio = hasAudio(s.src);
    if (!audio) a.push('-f', 'lavfi', '-t', String(s.out - s.in), '-i', 'anullsrc=r=44100:cl=stereo');
    const cover = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`;
    const v = s.kind === 'talk'
      ? `[0:v]${cover},fps=${FPS},format=yuv420p[v]`
      : `[0:v]split[a][b];[a]${cover},gblur=sigma=45,eq=brightness=-0.20:saturation=0.85[bg];[b]scale=1000:-2,setsar=1[fg];[bg][fg]overlay=40:352,fps=${FPS},format=yuv420p[v]`;
    const af = `${audio ? '[0:a]' : '[1:a]'}aresample=44100,aformat=channel_layouts=stereo,volume=${s.volume ?? 1}[a]`;
    a.push('-filter_complex', `${v};${af}`, '-map', '[v]', '-map', '[a]', '-t', String(s.out - s.in),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', f);
    console.log(`segment ${i + 1}/${segs.length} (${s.kind})`); run('ffmpeg', a);
  });
  fs.writeFileSync(path.join(work, 'list.txt'), list.join('\n'));
  run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(work, 'list.txt'), '-c', 'copy', baseOut]);
  fs.writeFileSync(keyFile, key);
  return baseOut;
}

// ---------- overlay renderer ----------
async function openOverlay() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { ({ chromium } = await import('playwright')); }
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.error('overlay error:', e.message));
  await page.goto(pathToFileURL(path.join(HERE, 'overlay.html')).href);
  await page.evaluate((l) => window.setup(l), overlayLesson);
  return { browser, page };
}

async function main() {
  const base = buildBase();
  const { browser, page } = await openOverlay();
  try {
    const stills = opt('--still');
    if (stills) {
      for (const ts of stills.split(',').map(Number)) {
        for (let t = Math.max(0, ts - 1.5); t < ts; t += 1 / FPS) await page.evaluate((x) => window.renderFrame(x), t); // warm up tweens
        await page.evaluate((x) => window.renderFrame(x), ts);
        const ov = path.join(work, `ov_${ts}.png`), bf = path.join(work, `bf_${ts}.png`);
        await page.screenshot({ path: ov, omitBackground: true });
        run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(ts), '-i', base, '-frames:v', '1', bf]);
        const out = path.join(baseDir, `still_${ts}.png`);
        run('ffmpeg', ['-y', '-loglevel', 'error', '-i', bf, '-i', ov, '-filter_complex', 'overlay=0:0', out]);
        console.log(out);
      }
      return;
    }
    const from = parseFloat(opt('--from') ?? '0'), to = Math.min(total, parseFloat(opt('--to') ?? String(total)));
    const out = path.resolve(opt('--out') ?? (opt('--from') ? path.join(baseDir, 'preview.mp4') : rel(lesson.output ?? 'out.mp4')));
    const n = Math.round((to - from) * FPS);
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(from), '-t', String(to - from), '-i', base,
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'png', '-i', '-',
      '-filter_complex', '[0:v][1:v]overlay=0:0:format=auto,format=yuv420p[v]', '-map', '[v]', '-map', '0:a',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out],
    { stdio: ['pipe', 'inherit', 'inherit'] });
    const done = new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg exit ' + c)))));
    for (let t = Math.max(0, from - 1.5); t < from; t += 1 / FPS) await page.evaluate((x) => window.renderFrame(x), t);
    let lastSig = null, lastBuf = null, t0 = Date.now();
    for (let f = 0; f < n; f++) {
      const sig = await page.evaluate((x) => window.renderFrame(x), from + f / FPS);
      if (sig !== lastSig) { lastBuf = await page.screenshot({ omitBackground: true }); lastSig = sig; }
      if (!ff.stdin.write(lastBuf)) await new Promise((r) => ff.stdin.once('drain', r));
      if (f % 150 === 0) console.log(`frame ${f}/${n}  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    }
    ff.stdin.end(); await done;
    console.log(out);
  } finally { await browser.close(); }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
