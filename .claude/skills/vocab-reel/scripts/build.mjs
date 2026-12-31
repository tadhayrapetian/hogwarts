#!/usr/bin/env node
// vocab-reel builder: lesson.json -> 1080x1920 mp4
//   node build.mjs lesson.json                  full render
//   node build.mjs lesson.json --still 12,40.5  composite PNG stills (output-time seconds)
//   node build.mjs lesson.json --from 10 --to 30 preview a range
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { FPS, W, H, run, prepare, buildBase } from './lib.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
if (!args[0]) { console.error('usage: node build.mjs lesson.json [--still t1,t2] [--from s --to s] [--out file]'); process.exit(1); }
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const lessonPath = path.resolve(args[0]);
const baseDir = path.dirname(lessonPath);
const lesson = JSON.parse(fs.readFileSync(lessonPath, 'utf8'));
const work = path.join(baseDir, '.vocab-reel');
fs.mkdirSync(work, { recursive: true });
const rel = (p) => path.isAbsolute(p) ? p : path.join(baseDir, p);

const { segs, total, overlayLesson } = prepare(lesson, baseDir);
fs.writeFileSync(path.join(work, 'resolved.json'), JSON.stringify({ total, segs, overlayLesson }, null, 1));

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
  const base = buildBase(segs, work);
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
