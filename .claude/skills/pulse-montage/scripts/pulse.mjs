#!/usr/bin/env node
// PULSE builder: node pulse.mjs reel.json [--still t1,t2,...] [--out file.mp4]
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let chromium; try { ({ chromium } = require('playwright')); } catch { ({ chromium } = await import('playwright')); }

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FPS = 30, W = 1080, H = 1920;
const args = process.argv.slice(2);
const specPath = path.resolve(args[0]);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const baseDir = path.dirname(specPath);
const rel = (p) => path.isAbsolute(p) ? p : path.join(baseDir, p);
const work = path.join(baseDir, '.pulse'); fs.mkdirSync(work, { recursive: true });
const run = (cmd, a) => { const r = spawnSync(cmd, a, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 30 }); if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`); return r.stdout; };
const video = rel(spec.video);
const dur = +String(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video])).trim();
const talkEnd = spec.talkEnd ?? dur;

// ---- transcript (vocab-reel format: [{w:[[s,e,word],...]}]) ----
const norm = (s) => s.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}']/gu, '');
const TW = []; for (const seg of JSON.parse(fs.readFileSync(rel(spec.transcript), 'utf8'))) for (const [s, e, w] of seg.w) if (s < talkEnd) TW.push({ s, e, text: w.trim() });

// captions: 1-4 words, break on punctuation, pauses and length
const chunks = []; let cur = [];
const flush = () => { if (cur.length) chunks.push(cur); cur = []; };
TW.forEach((w, i) => {
  const prev = TW[i - 1];
  if (cur.length && (w.s - prev.e > (spec.gap ?? 0.6) || cur.length >= (spec.maxWords ?? 4) || cur.map((x) => x.text).join(' ').length + w.text.length > (spec.maxChars ?? 24))) flush();
  cur.push(w); if (/[.,?!]$/.test(w.text)) flush();
});
flush();
const C = chunks.map((c, i) => ({ start: c[0].s - 0.05, end: i + 1 < chunks.length ? chunks[i + 1][0].s - 0.05 : Math.min(talkEnd, c.at(-1).e + 0.8),
  words: c.map((w) => ({ t: w.s, e: w.e, text: w.text })) }));

// find a phrase in the transcript: returns [start of first word, end of last word]
const findPhrase = (phrase, after = 0) => {
  const toks = phrase.split(/\s+/).map(norm).filter(Boolean);
  for (let i = 0; i < TW.length; i++) {
    if (TW[i].s < after - 0.3) continue;
    let j = i, ok = true;
    for (const tk of toks) { while (j < TW.length && norm(TW[j].text) === 'like' && tk !== 'like') j++; if (j >= TW.length || norm(TW[j].text).replace(/'s$/, '') !== tk.replace(/'s$/, '') && norm(TW[j].text) !== tk) { ok = false; break; } j++; }
    if (ok) return [TW[i].s, TW[j - 1].e];
  }
  throw new Error(`"${phrase}" not found in transcript after ${after}s`);
};

// ---- loudness per frame (0..1) ----
const pcm = run('ffmpeg', ['-v', 'error', '-i', video, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
const smp = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 4));
const hold = spec.hold ? spec.hold.dur : 0;
const total = talkEnd + hold;
const nF = Math.ceil(total * FPS);
const rms = new Array(nF).fill(0);
for (let f = 0; f < nF; f++) { const a = Math.floor(f / FPS * 48000), b = Math.min(smp.length, a + 1600); let s = 0; for (let i = a; i < b; i++) s += smp[i] * smp[i]; rms[f] = b > a && f / FPS < talkEnd ? Math.sqrt(s / (b - a)) : 0; }
const ref = [...rms].sort((x, y) => x - y)[Math.floor(rms.length * 0.95)] || 1;
for (let f = 0; f < nF; f++) rms[f] = +Math.min(1, rms[f] / ref).toFixed(3);

// ---- slots: key phrases (big word) and stress (syllables) ----
const slots = (spec.moments ?? []).map((m) => {
  const [a, b] = m.at != null ? [m.at, m.at + 0.6] : findPhrase(m.say, m.after ?? 0);
  return { kind: m.kind ?? 'key', big: m.big ?? m.say, hy: m.hy, at: a, end: Math.max(b + 0.9, a + (m.hold ?? 2.0)), wa: a, wb: b,
    syl: m.syl, stress: m.stress, ipa: m.ipa, beat: m.beat, flash: m.flash, maxSize: m.maxSize };
}).sort((x, y) => x.at - y.at);
for (let i = 0; i + 1 < slots.length; i++) slots[i].end = Math.min(slots[i].end, slots[i + 1].at - 0.05);

const data = { chunks: C, slots, sections: spec.sections ?? [], rms, total, talkEnd, coverY: spec.coverY ?? 1268, pillMin: spec.pillMin ?? 860,
  recap: spec.recap ? { ...spec.recap, at: talkEnd + (spec.recap.delay ?? 0.15) } : null };

// ---- base video: graded footage with punch-ins on every moment, then an optional blurred freeze ----
const punches = slots.map((k) => `${k.kind === 'stress' ? 0.06 : 0.1}*gte(t,${k.at.toFixed(2)})*exp(-(t-${k.at.toFixed(2)})*2.4)`);
const Z = `1+${spec.drift ?? 0.025}*t/${talkEnd.toFixed(2)}${punches.length ? '+' + punches.join('+') : ''}`;
const Zt = Z.replace(/\bt\b/g, 'it');
const cover = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`;
const grade = spec.grade ?? 'eq=contrast=1.06:saturation=0.9:brightness=-0.01';
// zoom is anchored on the caption line, so captions burned into the source stay under the pill
const focusY = spec.focusY ?? (spec.coverY ?? 1268) / H;
const talkMp4 = path.join(work, 'talk.mp4');
const key = JSON.stringify(['zp1', video, fs.statSync(video).mtimeMs, Z, grade, focusY, talkEnd, hold, spec.hold?.at]);
const keyFile = path.join(work, 'base.key'), baseMp4 = path.join(work, 'base.mp4');
if (!(fs.existsSync(baseMp4) && fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key)) {
  console.log('base: footage');
  run('ffmpeg', ['-y', '-v', 'error', '-i', video, '-t', String(talkEnd), '-vf',
    `fps=${FPS},${cover},${grade},zoompan=z='${Zt}':x='iw/2-iw/zoom/2':y='(ih-ih/zoom)*${focusY}':d=1:s=${W}x${H}:fps=${FPS},format=yuv420p`,
    '-af', 'aresample=44100,aformat=channel_layouts=stereo', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', talkMp4]);
  let src = talkMp4;
  if (hold) {
    console.log('base: freeze');
    const holdMp4 = path.join(work, 'hold.mp4');
    run('ffmpeg', ['-y', '-v', 'error', '-ss', String(spec.hold.at ?? talkEnd - 1), '-i', video, '-f', 'lavfi', '-t', String(hold), '-i', 'anullsrc=r=44100:cl=stereo',
      '-filter_complex', `[0:v]${cover},trim=end_frame=1,gblur=sigma=34,eq=brightness=-0.28:saturation=0.6,tpad=stop_mode=clone:stop_duration=${hold},fps=${FPS},format=yuv420p[v]`,
      '-map', '[v]', '-map', '1:a', '-t', String(hold), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', holdMp4]);
    fs.writeFileSync(path.join(work, 'list.txt'), `file '${talkMp4}'\nfile '${holdMp4}'\n`);
    run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(work, 'list.txt'), '-c', 'copy', baseMp4]);
  } else fs.copyFileSync(talkMp4, baseMp4);
  fs.writeFileSync(keyFile, key);
}

// ---- overlay ----
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: W, height: H } });
await page.goto(pathToFileURL(path.join(HERE, 'pulse.html')).href);
await page.evaluate((d) => window.setup(d), data);
const frameAt = async (t) => { await page.evaluate((x) => window.renderFrame(x), t); return page.screenshot({ omitBackground: true, type: 'png' }); };

const stills = opt('--still');
if (stills) {
  for (const t of stills.split(',').map(Number)) {
    const ov = path.join(work, `ov_${t}.png`); fs.writeFileSync(ov, await frameAt(t));
    const out = path.join(baseDir, `pulse_still_${t}.png`);
    run('ffmpeg', ['-y', '-v', 'error', '-ss', String(t), '-i', baseMp4, '-i', ov, '-filter_complex', '[0:v][1:v]overlay=0:0', '-frames:v', '1', out]);
    console.log(out);
  }
  await browser.close(); process.exit(0);
}

// sounds: whoosh on section shutters, pop on key hits, click on stress beats, riser on the recap
const SND = path.join(HERE, '..', 'assets', 'sounds');
const fx = [];
for (const s of data.sections) fx.push(['woosh.wav', Math.max(0, s.at - 0.32), 0.22]);
for (const k of slots) fx.push(k.kind === 'stress' ? ['click_single.wav', k.beat ?? k.at + 0.35, 0.3] : ['ui_pop.wav', k.at, 0.28]);
if (data.recap) fx.push(['ping_riser.wav', data.recap.at, 0.2]);
const gain = spec.sfxGain ?? 1;
const out = rel(opt('--out') ?? spec.output ?? 'pulse.mp4');
const fa = ['-y', '-v', 'error', '-i', baseMp4, '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-'];
fx.forEach(([f]) => fa.push('-i', path.join(SND, f)));
let fc = '[0:v][1:v]overlay=0:0:format=auto,format=yuv420p[v]';
const amix = ['[0:a]'];
fx.forEach(([, at, v], i) => { fc += `;[${i + 2}:a]aresample=44100,aformat=channel_layouts=stereo,volume=${(v * gain).toFixed(3)},adelay=${Math.round(at * 1000)}|${Math.round(at * 1000)}[f${i}]`; amix.push(`[f${i}]`); });
fc += `;${amix.join('')}amix=inputs=${amix.length}:normalize=0:duration=first[a]`;
fa.push('-filter_complex', fc, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', total.toFixed(3), out);
const ff = spawn('ffmpeg', fa, { stdio: ['pipe', 'inherit', 'inherit'] });
const t0 = Date.now();
for (let f = 0; f < nF; f++) {
  const buf = await frameAt(f / FPS);
  if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
  if (f % 150 === 0) console.log(`frame ${f}/${nF} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
ff.stdin.end();
await new Promise((r) => ff.on('close', r));
await browser.close();
console.log(out);
