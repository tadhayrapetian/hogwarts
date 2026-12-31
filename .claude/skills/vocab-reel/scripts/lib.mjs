// Shared lesson preparation: timeline, transcript sync, talk-time -> output-time mapping.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const FPS = 30, W = 1080, H = 1920;

export function run(cmd, a) {
  const r = spawnSync(cmd, a, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) { console.error(r.stderr.slice(-3000)); throw new Error(`${cmd} failed`); }
  return r.stdout;
}
export const probe = (f) => JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));
export const hasAudio = (f) => probe(f).streams.some((s) => s.codec_type === 'audio');
const durCache = new Map();
export const duration = (f) => { if (!durCache.has(f)) durCache.set(f, parseFloat(probe(f).format.duration)); return durCache.get(f); };

// any script (Latin, Armenian, Cyrillic...): lowercase letters/digits/apostrophes only
export function norm(s) { return String(s).toLowerCase().normalize('NFC').replace(/[’'՚]/g, "'").replace(/[^\p{L}\p{N}']/gu, ''); }
function tokens(text) { return text.replace(/\*\*|\*|\[\[|\]\]|==/g, '').split(/\s+/).filter(Boolean); }
// 0..1 similarity (Levenshtein): recognition of non-English speech is rarely letter-perfect
export function similar(a, b) {
  if (a === b) return 1; if (!a || !b) return 0;
  const m = a.length, n = b.length; let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return 1 - prev[n] / Math.max(m, n);
}
const MATCH = 0.6;

const TIME_KEYS = new Set(['at', 'until', 'highlightAt', 'checkAt', 'splitAt', 'textAt', 'ipaAt', 'labelAt']);

// lesson (as in lesson.json) -> { segs, total, overlayLesson } ready for overlay.html
export function prepare(lessonIn, baseDir, { imageUrl } = {}) {
  const lesson = structuredClone(lessonIn);
  const rel = (p) => path.isAbsolute(p) ? p : path.join(baseDir, p);
  const toUrl = imageUrl ?? ((p) => pathToFileURL(rel(p)).href);

  const talk = rel(lesson.talk);
  let outT = 0, lastTalk = 0;
  const segs = lesson.timeline.map((s) => {
    if (s.hold != null) { // freeze frame of talk at s.hold for s.dur seconds; its page times continue talk time after the previous talk segment
      const seg = { kind: 'hold', src: talk, at: s.hold, in: lastTalk, out: lastTalk + s.dur, start: outT }; seg.end = outT + s.dur; outT = seg.end; lastTalk = seg.out; return seg; }
    if (s.talk) { const [a, b] = s.talk; const seg = { kind: 'talk', src: talk, in: a, out: b ?? duration(talk), start: outT }; seg.end = outT + seg.out - seg.in; outT = seg.end; lastTalk = seg.out; return seg; }
    const src = rel(s.clip); const a = s.in ?? 0, b = s.out ?? duration(src);
    const seg = { kind: 'clip', src, in: a, out: b, start: outT, end: outT + b - a, label: s.label, caption: s.caption,
      highlightAt: s.highlightAt != null ? outT + s.highlightAt : undefined, volume: s.volume ?? 1 };
    outT = seg.end; return seg;
  });
  const total = outT;
  const mapT = (t) => {
    for (const s of segs) if ((s.kind === 'talk' || s.kind === 'hold') && t >= s.in - 1e-6 && t < s.out) return s.start + (t - s.in);
    const next = segs.find((s) => s.kind === 'talk' && s.in > t);
    return next ? next.start : total;
  };

  const TW = [];
  if (lesson.transcript && fs.existsSync(rel(lesson.transcript)))
    for (const seg of JSON.parse(fs.readFileSync(rel(lesson.transcript), 'utf8'))) for (const w of seg.w) TW.push({ s: w[0], e: w[1], w: norm(w[2]) });
  const findWord = (word, after) => {
    const n = norm(word);
    const w = TW.find((x) => x.s >= after - 0.3 && (x.w === n || x.w.replace(/'s$/, '') === n))
      ?? TW.find((x) => x.s >= after - 0.3 && similar(x.w, n) >= MATCH);
    if (!w) throw new Error(`"${word}" not found in transcript after ${after}s`); return w;
  };
  const syncWords = (text, at) => {
    if (!TW.length) throw new Error('sync:true needs "transcript"');
    let i = TW.findIndex((x) => x.s >= at - 0.3); if (i < 0) i = TW.length;
    const out = []; let prev = at;
    for (const tk of tokens(text)) {
      const n = norm(tk); let hit = -1;
      if (n) { let best = MATCH;
        for (let j = i; j < Math.min(TW.length, i + 8); j++) { const sc = similar(TW[j].w, n) - (j - i) * 0.02; if (sc >= best) { best = sc; hit = j; } if (sc >= 1) break; } }
      if (hit >= 0) { prev = TW[hit].s; i = hit + 1; } else prev = prev + 0.12;
      out.push(prev);
    }
    return out;
  };
  const resolve = (o, pageAt) => {
    if (Array.isArray(o)) return o.forEach((x) => resolve(x, pageAt));
    if (!o || typeof o !== 'object') return;
    if (o.say && o.at == null) o.at = findWord(o.say, o.after ?? pageAt).s;
    if (o.checkSay && o.checkAt == null) o.checkAt = findWord(o.checkSay, o.after ?? pageAt).s;
    if (o.hlSay && o.highlightAt == null) o.highlightAt = findWord(o.hlSay, o.after ?? pageAt).s;
    if (o.sync && o.text && !o.words) { const st = o.textAt ?? o.at; o.words = syncWords(o.text, st); if (o.textAt == null && o.kind === 'example') o.textAt = o.words[0]; }
    for (const k of Object.keys(o)) { const v = o[k]; if (v && typeof v === 'object') resolve(v, o.at ?? pageAt); }
  };
  const mapAll = (o) => {
    if (Array.isArray(o)) return o.forEach(mapAll);
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (TIME_KEYS.has(k) && typeof v === 'number') o[k] = mapT(v);
      else if (k === 'words' && Array.isArray(v)) o[k] = v.map(mapT);
      else if (k === 'karaoke' && Array.isArray(v)) o[k] = v.map((p) => p.map(mapT));
      else if (k === 'image' && typeof v === 'string' && !/^(https?|data|file):/.test(v)) o[k] = toUrl(v);
      else if (v && typeof v === 'object') mapAll(v);
    }
  };
  const pages = lesson.pages;
  for (const p of pages) resolve(p, p.at);
  mapAll(pages);
  const overlayLesson = {
    steps: lesson.steps ?? 5,
    end: lesson.end != null ? mapT(lesson.end) : total,
    cardTop: lesson.cardTop,
    popIn: lesson.popIn,
    theme: lesson.theme,
    pages,
    clips: segs.filter((s) => s.kind === 'clip').map((s) => ({ start: s.start, end: s.end, label: s.label, caption: s.caption, highlightAt: s.highlightAt })),
  };
  return { segs, total, overlayLesson, mapT };
}

// base video = talk segments + clips, normalized to 1080x1920/30fps/44.1k stereo; cached by content key
export function buildBase(segs, work, log = console.log) {
  const list = [];
  const key = JSON.stringify(segs.map((s) => [s.kind, s.src, s.in, s.out, s.at, fs.statSync(s.src).mtimeMs, s.volume]));
  const baseOut = path.join(work, 'base.mp4'), keyFile = path.join(work, 'base.key');
  if (fs.existsSync(baseOut) && fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key) return baseOut;
  segs.forEach((s, i) => {
    const f = path.join(work, `seg${String(i).padStart(3, '0')}.mp4`); list.push(`file '${f}'`);
    const cover = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`;
    if (s.kind === 'hold') {
      const d = String(s.out - s.in);
      run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(s.at), '-i', s.src, '-f', 'lavfi', '-t', d, '-i', 'anullsrc=r=44100:cl=stereo',
        '-filter_complex', `[0:v]${cover},trim=end_frame=1,gblur=sigma=30,eq=brightness=-0.12,tpad=stop_mode=clone:stop_duration=${d},fps=${FPS},format=yuv420p[v]`,
        '-map', '[v]', '-map', '1:a', '-t', d, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', f]);
      log(`segment ${i + 1}/${segs.length} (hold)`); return;
    }
    const a = ['-y', '-loglevel', 'error', '-ss', String(s.in), '-to', String(s.out), '-i', s.src];
    const audio = hasAudio(s.src);
    if (!audio) a.push('-f', 'lavfi', '-t', String(s.out - s.in), '-i', 'anullsrc=r=44100:cl=stereo');
    const v = s.kind === 'talk'
      ? `[0:v]${cover},fps=${FPS},format=yuv420p[v]`
      : `[0:v]split[a][b];[a]${cover},gblur=sigma=45,eq=brightness=-0.20:saturation=0.85[bg];[b]scale=1000:-2,setsar=1[fg];[bg][fg]overlay=40:352,fps=${FPS},format=yuv420p[v]`;
    const af = `${audio ? '[0:a]' : '[1:a]'}aresample=44100,aformat=channel_layouts=stereo,volume=${s.volume ?? 1}[a]`;
    a.push('-filter_complex', `${v};${af}`, '-map', '[v]', '-map', '[a]', '-t', String(s.out - s.in),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', f);
    log(`segment ${i + 1}/${segs.length} (${s.kind})`); run('ffmpeg', a);
  });
  fs.writeFileSync(path.join(work, 'list.txt'), list.join('\n'));
  run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(work, 'list.txt'), '-c', 'copy', baseOut]);
  fs.writeFileSync(keyFile, key);
  return baseOut;
}
