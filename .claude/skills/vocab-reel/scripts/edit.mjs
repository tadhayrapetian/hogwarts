#!/usr/bin/env node
// Text editor for a vocab-reel lesson: edit every on-screen text, see the card live, save, render.
//   node edit.mjs lesson.json [--port 4321]   then open http://localhost:4321
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { W, H, prepare } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.dirname(HERE);
const args = process.argv.slice(2);
if (!args[0]) { console.error('usage: node edit.mjs lesson.json [--port 4321]'); process.exit(1); }
const pi = args.indexOf('--port');
const PORT = pi >= 0 ? Number(args[pi + 1]) : 4321;
const lessonPath = path.resolve(args[0]);
const baseDir = path.dirname(lessonPath);
const work = path.join(baseDir, '.vocab-reel');
fs.mkdirSync(path.join(work, 'frames'), { recursive: true });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };

function sendFile(res, root, rel) {
  const f = path.resolve(root, decodeURIComponent(rel));
  if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(f).pipe(res);
}
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((ok, bad) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => { try { ok(JSON.parse(d)); } catch (e) { bad(e); } }); });
const prep = (lesson) => prepare(lesson, baseDir, { imageUrl: (p) => '/project/' + p.split('/').map(encodeURIComponent).join('/') });

// background frame (speaker or clip) at output time t, cached
function frame(t) {
  const lesson = JSON.parse(fs.readFileSync(lessonPath, 'utf8'));
  const { segs } = prep(lesson);
  const s = segs.find((x) => t >= x.start && t < x.end) ?? segs[segs.length - 1];
  const src = s.kind === 'hold' ? s.at : s.in + Math.max(0, t - s.start);
  const out = path.join(work, 'frames', `${path.basename(s.src)}_${src.toFixed(1)}.jpg`);
  if (!fs.existsSync(out)) {
    const cover = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
    const vf = s.kind !== 'clip' ? `${cover},scale=540:960`
      : `split[a][b];[a]${cover},gblur=sigma=45,eq=brightness=-0.20:saturation=0.85[bg];[b]scale=1000:-2[fg];[bg][fg]overlay=40:352,scale=540:960`;
    spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', src.toFixed(2), '-i', s.src, '-frames:v', '1', '-filter_complex', vf, '-q:v', '4', out]);
  }
  return out;
}

let render = { running: false, log: [], out: null, code: null };
function startRender() {
  render = { running: true, log: [], out: null, code: null };
  const p = spawn(process.execPath, [path.join(HERE, 'build.mjs'), lessonPath], { cwd: baseDir });
  const onData = (d) => { for (const l of String(d).split('\n').filter(Boolean)) { render.log.push(l); if (l.endsWith('.mp4')) render.out = l; } render.log = render.log.slice(-30); };
  p.stdout.on('data', onData); p.stderr.on('data', onData);
  p.on('close', (c) => { render.running = false; render.code = c; });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/') return sendFile(res, HERE, 'editor.html');
    if (url.pathname.startsWith('/skill/')) return sendFile(res, SKILL, url.pathname.slice(7));
    if (url.pathname.startsWith('/project/')) return sendFile(res, baseDir, url.pathname.slice(9));
    if (url.pathname === '/api/lesson') return json(res, 200, { lesson: JSON.parse(fs.readFileSync(lessonPath, 'utf8')), file: lessonPath });
    if (url.pathname === '/api/preview' && req.method === 'POST') {
      try { const { total, overlayLesson, segs } = prep(await body(req)); return json(res, 200, { total, overlayLesson, segs: segs.map(({ kind, start, end }) => ({ kind, start, end })) }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (url.pathname === '/api/frame') return sendFile(res, path.dirname(frame(Number(url.searchParams.get('t')) || 0)), path.basename(frame(Number(url.searchParams.get('t')) || 0)));
    if (url.pathname === '/api/save' && req.method === 'POST') {
      const lesson = await body(req);
      prep(lesson); // refuse to save something that would not build
      fs.copyFileSync(lessonPath, lessonPath + '.bak');
      fs.writeFileSync(lessonPath, JSON.stringify(lesson, null, 2) + '\n');
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/render' && req.method === 'POST') { if (!render.running) startRender(); return json(res, 200, render); }
    if (url.pathname === '/api/render') return json(res, 200, render);
    res.writeHead(404); res.end('not found');
  } catch (e) { json(res, 500, { error: e.message }); }
}).listen(PORT, '127.0.0.1', () => console.log(`vocab-reel editor: http://localhost:${PORT}  (${lessonPath})`));
