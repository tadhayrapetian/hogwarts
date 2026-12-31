"""PULSE montage toolkit: audio-reactive captions, punch-ins and shutters in a warm brown palette.
Usage: see example_pulse.py. Needs ffmpeg, node/npm, python numpy+scipy. Renders with HyperFrames + GSAP,
the same engine as the BLITZ / ORBIT / AMBER presets."""
import subprocess, base64, os, glob, json, re, shutil, unicodedata
import numpy as np, scipy.io.wavfile as W

HERE = os.path.dirname(os.path.abspath(__file__))
SND_DIRS = [os.path.join(HERE, '..', 'assets', 'sounds')] + glob.glob(os.path.expanduser('~/.claude/plugins/**/montage-presets/sounds'), recursive=True)
SR = 48000
# level of each sound relative to the voice; Tad finds loud transitions annoying, keep these low
GAIN = dict(woosh=.13, ui_pop=.12, click_single=.09, ping_riser=.09)
# warm, modern brown palette: espresso plates, mocha stripes, caramel accent, cream type
THEME = dict(esp='#2A1C15', mocha='#8B6650', caramel='#E2B48A', latte='#C9A487', cream='#F6ECDF')


def sh(*a, **k): return subprocess.run(a, check=True, **k)
def esc(s): return s.replace('&', '&amp;').replace('<', '&lt;')
def md(s): return re.sub(r'\*([^*]+)\*', r'<b>\1</b>', esc(s))
def norm(s): return re.sub(r"[^\w']", '', unicodedata.normalize('NFC', s.lower()))


class Pulse:
    def __init__(s, src, transcript, talk_end=None, hold=5.0, hold_at=None, cover_y=1268, pill_min=860, work='pulse_work', theme=None, hy_pos='under', fonts=None, card=True):
        """src = clip; transcript = words json (vocab-reel/scripts/transcribe.py); hold = blurred freeze at the end (s);
        cover_y = centre line of the caption pill (put it on captions burned into the source to hide them)"""
        s.src, s.w, s.cy, s.pill_min = os.path.abspath(src), os.path.abspath(work), cover_y, pill_min
        s.th = {**THEME, **(theme or {})}
        # hy_pos: 'under' = translation right under the big word (default), 'above' = tag above it
        # fonts: {'hy_big': 'Contrast.otf', 'hy_text': 'MontserratArm.ttf'} — Armenian display font for titles, text font for translations
        s.card = card  # key words + translation as their own full-screen frame on a blurred, tinted copy of the shot
        s.hy_pos, s.fonts = hy_pos, {k: os.path.abspath(v) for k, v in (fonts or {}).items()}
        dflt = os.path.join(HERE, '..', 'assets', 'fonts', 'TadArmenian-Contrast.otf')  # Tad's Armenian display font
        if 'hy_big' not in s.fonts and os.path.exists(dflt): s.fonts['hy_big'] = os.path.abspath(dflt)
        dur = float(sh('ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', s.src, capture_output=True, text=True).stdout)
        s.T = min(talk_end or dur, dur); s.hold = hold; s.hold_at = hold_at if hold_at is not None else s.T - 1; s.D = s.T + hold
        s.TW = [dict(s=a, e=b, text=w.strip()) for seg in json.load(open(transcript)) for a, b, w in seg['w'] if a < s.T]
        s.B, s.J, s.k, s.slots, s.S, s.sect_at = [], [], 0, [], [], []
        os.makedirs(s.w + '/p/d', exist_ok=True)
        x = np.frombuffer(sh('ffmpeg', '-v', 'error', '-t', str(s.T), '-i', s.src, '-vn', '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-', capture_output=True).stdout, np.float32).copy()
        x *= .12 / max(1e-6, np.sqrt((x ** 2).mean()))
        s.A = np.zeros((int(s.D * SR) + 3 * SR, 2), np.float32); s.A[:len(x)] += x[:, None]
        # loudness every 0.1 s, 0..1 (drives the pill, the progress line and the waveforms)
        hop = SR // 10; n = len(x) // hop
        r = np.sqrt((x[:n * hop].reshape(n, hop) ** 2).mean(1)); s.rms = np.clip(r / max(1e-6, np.percentile(r, 95)), 0, 1)

    # ---------- helpers ----------
    def j(s, x): s.J.append(x)
    def _id(s): s.k += 1; return f'e{s.k}'
    def loud(s, t): i = int(t * 10); return float(s.rms[i]) if 0 <= i < len(s.rms) else 0.
    def snd(s, name, t, g=1):
        f = next(p for d in SND_DIRS for p in [os.path.join(d, name + '.wav')] if os.path.exists(p))
        sr, y = W.read(f); y = y.astype(np.float32) / 32768
        if y.ndim == 1: y = np.stack([y, y], 1)
        i = max(0, int(t * SR)); y = y * GAIN[name] * g; e = min(len(s.A), i + len(y)); s.A[i:e] += y[:e - i]
    def find(s, phrase, after=0):
        """[start of first word, end of last word] of a phrase as it is spoken (fillers 'like' are skipped)"""
        toks = [norm(t) for t in phrase.split() if norm(t)]
        for i, w in enumerate(s.TW):
            if w['s'] < after - .3: continue
            j, ok = i, True
            for tk in toks:
                while j < len(s.TW) and norm(s.TW[j]['text']) == 'like' and tk != 'like': j += 1
                if j >= len(s.TW) or norm(s.TW[j]['text']).removesuffix("'s") != tk.removesuffix("'s"): ok = False; break
                j += 1
            if ok: return s.TW[i]['s'], s.TW[j - 1]['e']
        raise ValueError(f'"{phrase}" not found after {after}s')

    # ---------- captions: auto from the transcript ----------
    def captions(s, gap=.6, max_words=4, max_chars=24, size=58):
        ch, cur = [], []
        for i, w in enumerate(s.TW):
            if cur and (w['s'] - s.TW[i - 1]['e'] > gap or len(cur) >= max_words or len(' '.join(x['text'] for x in cur)) + len(w['text']) > max_chars): ch.append(cur); cur = []
            cur.append(w)
            if re.search(r'[.,?!։՝]$', w['text']): ch.append(cur); cur = []
        if cur: ch.append(cur)
        for n, c in enumerate(ch):
            a = c[0]['s'] - .05; b = ch[n + 1][0]['s'] - .05 if n + 1 < len(ch) else min(s.T, c[-1]['e'] + .8)
            i = s._id(); s.B.append(f'<div class="ch" id="{i}" style="top:{s.cy}px;font-size:{size}px">' + ''.join(f'<span>{esc(w["text"])}</span>' for w in c) + '</div>')
            s.j(f'tl.set("#{i}",{{opacity:1}},{a:.3f}).set("#{i}",{{opacity:0}},{b:.3f});')
            for k, w in enumerate(c):
                q = f'#{i} span:nth-child({k + 1})'; nxt = c[k + 1]['s'] if k + 1 < len(c) else w['e'] + .15
                s.j(f'tl.fromTo("{q}",{{opacity:0,y:18,scale:.55}},{{opacity:1,y:0,scale:1,duration:.22,ease:"back.out(2.2)"}},{w["s"]:.3f})'
                    f'.set("{q}",{{color:"var(--caramel)"}},{w["s"]:.3f}).set("{q}",{{color:"var(--cream)"}},{max(nxt, w["s"] + .05):.3f});')

    # ---------- moments ----------
    def _punch(s, t, z):
        s.j(f'tl.to("#Z",{{scale:{z},duration:.09,ease:"power2.out"}},{t:.3f}).to("#Z",{{scale:1,duration:1.4,ease:"power2.out"}},{t + .09:.3f});')
        s.j(f'tl.fromTo("#F",{{opacity:.26}},{{opacity:0,duration:.16,ease:"power1.out"}},{t:.3f});')

    def _slot(s, at, end, hy, inner, under='', gap=6, stress=False):
        i = s._id(); top = s.cy - (405 if s.hy_pos == 'above' else 392)
        tag = f'<div class="tag">{md(hy)}</div>' if hy else ''
        if s.hy_pos == 'above':
            body = (f'<div class="tag" style="margin-bottom:{gap}px">{md(hy)}</div>' if hy else '<div class="tag" style="visibility:hidden">.</div>') + f'<div class="bigbox">{inner}</div>{under}'
        else:  # word on top, its meaning right under it, then the waveform / IPA
            body = f'<div class="bigbox">{inner}</div>' + (f'{under}<div class="tagu">{tag}</div>' if stress else f'<div class="tagu">{tag}</div>{under}')
        if s.card:
            body = f'<div class="kbg"></div><div class="kin"><div class="bigbox">{inner}</div>' + (under if stress else '') + (f'<div class="kt">{md(hy)}</div>' if hy else '') + '</div>'
            s.B.append(f'<div class="slot kc" id="{i}">{body}</div>')
            s.j(f'tl.set("#{i}",{{opacity:1}},{at:.3f})'
                f'.fromTo("#{i} .kbg",{{opacity:0}},{{opacity:1,duration:.16,ease:"power2.out"}},{at:.3f})'
                f'.fromTo("#{i} .bigbox",{{opacity:0,scale:1.5,filter:"blur(14px)"}},{{opacity:1,scale:1,filter:"blur(0px)",duration:.2,ease:"power3.out"}},{at:.3f})'
                f'.fromTo("#{i} .kt",{{opacity:0,y:24}},{{opacity:1,y:0,duration:.28,ease:"power3.out"}},{at + .14:.3f})'
                f'.to("#{i} .kin",{{scale:1.04,duration:{max(.3, end - at):.3f},ease:"none"}},{at:.3f})'
                f'.to("#{i}",{{opacity:0,duration:.18,ease:"power2.in"}},{end:.3f});')
            return i
        s.B.append(f'<div class="slot" id="{i}" style="top:{top}px">{body}</div>')
        s.j(f'tl.set("#{i}",{{opacity:1,y:0,filter:"blur(0px)"}},{at:.3f})'
            f'.fromTo("#{i} .bigbox",{{opacity:0,scale:1.5,filter:"blur(14px)"}},{{opacity:1,scale:1,filter:"blur(0px)",duration:.18,ease:"power3.out"}},{at:.3f})'
            f'.fromTo("#{i} .tag",{{opacity:0,y:{20 if s.hy_pos == "above" else -14}}},{{opacity:1,y:0,duration:.25,ease:"power2.out"}},{at + .12:.3f})'
            f'.to("#{i}",{{opacity:0,y:-24,filter:"blur(10px)",duration:.2,ease:"power2.in"}},{end:.3f});')
        return i

    def key(s, say, hy='', big=None, after=0, hold=2.0):
        """a key phrase slams in big with its Armenian meaning under it"""
        a, b = s.find(say, after); s.slots.append([a, b, hold, 'key', dict(say=say, hy=hy, big=big or say)])

    def stress(s, say, syl, stress, ipa, hy='', after=0, hold=2.2):
        """syllables, the stressed one jumps up on the beat, IPA below"""
        a, b = s.find(say, after); s.slots.append([a, b, hold, 'stress', dict(syl=syl, stress=stress, ipa=ipa, hy=hy)])

    def _emit_slots(s):
        s.slots.sort(key=lambda x: x[0])
        for n, (a, b, hold, kind, o) in enumerate(s.slots):
            end = max(b + .9, a + hold)
            if n + 1 < len(s.slots): end = min(end, s.slots[n + 1][0] - .05)
            for sa in s.sect_at:
                if a < sa - .3 < end: end = sa - .32
            if kind == 'key':
                txt = o['big']; fs = int(min(210 if s.card else 168, 960 / max(1, .40 * len(txt))))
                i = s._slot(a, end, o['hy'], f'<div class="big" style="font-size:{fs}px">{esc(txt)}</div>')
                s._punch(a, 1.1); s.snd('ui_pop', a)
            else:
                txt = ''.join(o['syl']); fs = int(min(176, 930 / max(1, .42 * len(txt))))
                syl = ''.join(f'<span class="syl">{esc(x)}</span>' for x in o['syl'])
                i = s._slot(a, end, o['hy'], f'<div class="big" style="font-size:{fs}px">{syl}</div>', f'<div class="ipa">{esc(o["ipa"])}</div>', gap=34, stress=True)
                beat = a + .3
                s.j(f'tl.to("#{i} .syl:nth-child({o["stress"] + 1})",{{y:-30,scale:1.12,color:"var(--caramel)",duration:.22,ease:"back.out(2)"}},{beat:.3f})'
                    f'.to("#{i} .syl:not(:nth-child({o["stress"] + 1}))",{{opacity:.6,duration:.22}},{beat:.3f})'
                    f'.fromTo("#{i} .ipa",{{opacity:0,y:10}},{{opacity:1,y:0,duration:.25}},{beat:.3f});')
                s._punch(a, 1.06); s.snd('click_single', beat)

    # ---------- shutters between parts ----------
    def section(s, at, num, label, sub='', intro=False):
        """8 stripes (espresso / mocha) slide in from alternating sides, part title, stripes slide out; put `at` in a pause"""
        i = s._id(); n = 8; h = 1920 / n
        bands = ''.join(f'<div class="band {"m" if k % 2 else ""}" style="top:{k * h - 1:.0f}px;height:{h + 2:.0f}px;transform:translateX({(1 if k % 2 else -1) * 1100}px)"></div>' for k in range(n))
        s.sect_at.append(at); s.S.append(f'<div class="sect" id="{i}">{bands}<div class="st"><div class="n">{esc(num)}</div><div class="l">{esc(label)}</div>' + (f'<div class="s">{esc(sub)}</div>' if sub else '') + '</div></div>')
        for k in range(n):
            d = 1 if k % 2 else -1; q = f'#{i} .band:nth-child({k + 1})'
            if intro: s.j(f'tl.set("{q}",{{x:0}},0);')
            else: s.j(f'tl.fromTo("{q}",{{x:{d * 1100}}},{{x:0,duration:.26,ease:"power3.inOut"}},{at - .3 + k * .018:.3f});')
            s.j(f'tl.fromTo("{q}",{{x:0}},{{x:{-d * 1100},duration:.26,ease:"power3.in"}},{at + .38 + k * .018:.3f});')
        if intro: s.j(f'tl.set("#{i} .st",{{opacity:1}},0);')
        else: s.j(f'tl.fromTo("#{i} .st",{{opacity:0,scale:1.1,filter:"blur(8px)"}},{{opacity:1,scale:1,filter:"blur(0px)",duration:.22,ease:"power2.out"}},{at - .12:.3f});')
        s.j(f'tl.fromTo("#{i} .st",{{opacity:1,filter:"blur(0px)"}},{{opacity:0,filter:"blur(8px)",duration:.14}},{at + .34:.3f});')
        if not intro: s.snd('woosh', at - .32)

    # ---------- final screen ----------
    def recap(s, title, items, cta, delay=.15):
        """items = [(english, armenian)]; runs on the blurred freeze"""
        t0 = s.T + delay; i = s._id()
        s.B.append(f'<div class="rc" id="{i}"><div class="t">{esc(title)}</div>' + ''.join(f'<div class="it"><span class="ck">✓</span><span><span class="en">{esc(e)}</span><span class="hy">{esc(a)}</span></span></div>' for e, a in items) + f'<div class="cta">{esc(cta)}</div></div>')
        s.j(f'tl.set("#{i}",{{opacity:1}},{t0:.3f}).fromTo("#{i} .t",{{opacity:0,x:-60}},{{opacity:1,x:0,duration:.35,ease:"power3.out"}},{t0:.3f});')
        for k in range(len(items)):
            t = t0 + .35 + k * .32
            s.j(f'tl.fromTo("#{i} .it:nth-of-type({k + 2})",{{opacity:0,x:80}},{{opacity:1,x:0,duration:.3,ease:"power3.out"}},{t:.3f})'
                f'.fromTo("#{i} .it:nth-of-type({k + 2}) .ck",{{scale:0}},{{scale:1,duration:.3,ease:"back.out(2.5)"}},{t + .2:.3f});')
        t = t0 + .45 + len(items) * .32
        s.j(f'tl.fromTo("#{i} .cta",{{opacity:0,scale:.6}},{{opacity:1,scale:1,duration:.4,ease:"back.out(1.8)"}},{t:.3f});')
        s.snd('ping_riser', t0)

    def outro(s, photo=None, title='ՀԱՎԱՆԵՑԻ՞Ր', sub='Հետևիր, որպեսզի բաց չթողնես նոր և\nօգտակար գրառումները', after=4.6):
        """Tad's end card (his layout, brown palette): cream screen, round portrait, title, short line, follow line + heart,
        four boxes Like / Comment / Share / Save that get "tapped" one by one. Runs on the freeze `after` s past speech; hold >= after + 4."""
        photo = photo or os.path.join(HERE, '..', 'assets', 'tad.png')
        t0 = s.T + after; i = s._id(); ext = os.path.splitext(photo)[1].lower().strip('.').replace('jpg', 'jpeg')
        src = f"data:image/{ext};base64,{base64.b64encode(open(photo, 'rb').read()).decode()}"
        ic = dict(
            Like='<path d="M12 21.4 10.5 20C5.2 15.3 1.7 12.1 1.7 8.1 1.7 4.9 4.2 2.4 7.4 2.4c1.8 0 3.5.8 4.6 2.2 1.1-1.4 2.8-2.2 4.6-2.2 3.2 0 5.7 2.5 5.7 5.7 0 4-3.5 7.2-8.8 11.9z"/>',
            Comment='<path d="M3 3h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-5 4v-4H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/>',
            Share='<path d="M22 2 2 10.5l7.5 3L12.5 21z"/>',
            Save='<path d="M6 2h12a1 1 0 0 1 1 1v19l-7-5-7 5V3a1 1 0 0 1 1-1z"/>')
        heart = f'<svg class="ht" viewBox="0 0 24 22">{ic["Like"]}</svg>'
        boxes = ''.join(f'<div class="bx"><svg class="ic" viewBox="0 0 24 24">{v}</svg><span>{k}</span></div>' for k, v in ic.items())
        s.B.append(f'<div class="oc" id="{i}"><div class="bgc"></div><div class="in"><div class="ring"><svg class="rs" viewBox="0 0 100 100"><circle cx="50" cy="50" r="48"/></svg><img src="{src}"></div>'
                   f'<div class="ti">{"".join(f"<span>{esc(ch)}</span>" for ch in title)}</div><div class="ln"></div>'
                   f'<div class="sb">{esc(sub).replace(chr(10), "<br>")} {heart}</div><div class="bxs">{boxes}</div></div></div>')
        J = [f'tl.set(["#{i} .ti span","#{i} .sb","#{i} .bx","#{i} .ring img"],{{opacity:0}},0).set("#{i} .ln",{{scaleX:0}},0).set("#{i} .ht",{{scale:0}},0).set("#{i} .rs circle",{{strokeDashoffset:302}},0)',
             f'.set("#{i}",{{opacity:1}},{t0:.3f})',
             f'.fromTo("#{i}",{{clipPath:"circle(0% at 50% 34%)"}},{{clipPath:"circle(120% at 50% 34%)",duration:.6,ease:"power3.inOut"}},{t0:.3f})',
             f'.fromTo("#{i} .ring img",{{scale:.2,opacity:0,rotation:-25}},{{scale:1,opacity:1,rotation:0,duration:.55,ease:"back.out(1.8)"}},{t0 + .35:.3f})',
             f'.fromTo("#{i} .rs circle",{{strokeDashoffset:302}},{{strokeDashoffset:0,duration:.7,ease:"power2.inOut"}},{t0 + .45:.3f})',
             f'.fromTo("#{i} .ti span",{{opacity:0,y:-90,scale:1.8,filter:"blur(10px)"}},{{opacity:1,y:0,scale:1,filter:"blur(0px)",duration:.32,ease:"back.out(2.2)",stagger:.045}},{t0 + .8:.3f})',
             f'.fromTo("#{i} .ln",{{scaleX:0}},{{scaleX:1,duration:.35,ease:"power3.out"}},{t0 + 1.3:.3f})',
             f'.fromTo("#{i} .sb",{{opacity:0,y:30}},{{opacity:1,y:0,duration:.35,ease:"power3.out"}},{t0 + 1.4:.3f})',
             f'.fromTo("#{i} .ht",{{scale:0}},{{scale:1,duration:.4,ease:"back.out(3)"}},{t0 + 1.7:.3f})',
             f'.fromTo("#{i} .bx",{{opacity:0,y:120,rotation:(k)=>[-8,5,-4,7][k]}},{{opacity:1,y:0,rotation:0,duration:.45,ease:"back.out(1.6)",stagger:.09}},{t0 + 1.75:.3f})']
        for k in range(4):  # each button gets tapped: press, icon bursts, box fills
            t = t0 + 2.55 + k * .38
            n = f'#{i} .bx:nth-child({k + 1})'
            J.append(f'.to("{n}",{{scale:.9,duration:.08,ease:"power2.in"}},{t:.3f}).to("{n}",{{scale:1,backgroundColor:"rgba(139,102,80,.16)",borderColor:"var(--mocha)",duration:.3,ease:"back.out(3)"}},{t + .08:.3f})'
                     f'.fromTo("{n} .ic",{{scale:1}},{{scale:1.45,duration:.14,yoyo:true,repeat:1,ease:"power2.out"}},{t + .05:.3f})')
            s.snd('click_single', t)
        J.append(f'.to("#{i} .ht",{{scale:1.3,duration:.18,yoyo:true,repeat:5,ease:"sine.inOut"}},{t0 + 4.2:.3f})'
                 f'.to("#{i} .in",{{scale:1.03,duration:2.5,ease:"sine.inOut"}},{t0 + 1.8:.3f});')
        s.j(''.join(J))
        s.snd('woosh', t0); s.snd('ui_pop', t0 + .4); s.snd('ui_pop', t0 + 1.75)

    # ---------- build ----------
    def build(s, out, render=True):
        w = s.w; s._emit_slots()
        # caption pill breathes with the voice, the progress line grows and thickens with it
        for k in range(int(s.T * 10)):
            r = s.loud(k / 10)
            s.j(f'tl.to("#pill",{{scaleX:{1 + r * .035:.4f},duration:.1,ease:"none"}},{k / 10:.1f}).to("#bar",{{scaleY:{1 + r * 1.6:.3f},duration:.1,ease:"none"}},{k / 10:.1f});')
        s.j(f'tl.fromTo("#barw",{{scaleX:0}},{{scaleX:1,duration:{s.D:.3f},ease:"none"}},0).set("#pill",{{opacity:0}},{s.T:.3f});')
        if not glob.glob(w + '/f/*/package'):
            os.makedirs(w + '/f', exist_ok=True)
            for p in ('@fontsource/instrument-serif', '@fontsource-variable/inter-tight', '@fontsource-variable/noto-sans-armenian', '@fontsource-variable/noto-serif-armenian', 'gsap'):
                a = sh('npm', 'pack', p, '--silent', cwd=w + '/f', capture_output=True, text=True).stdout.split()[-1]; d = f'{w}/f/x_{a[:-4]}'; os.makedirs(d, exist_ok=True); sh('tar', 'xzf', f'{w}/f/{a}', '-C', d)
        g = lambda p: glob.glob(w + '/f/*/package/' + p)[0]; b = lambda p: base64.b64encode(open(g(p), 'rb').read()).decode()
        shutil.copy(g('dist/gsap.min.js'), w + '/p/d/')
        cover = 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,setsar=1'
        grade = 'eq=contrast=1.05:saturation=.86:brightness=-.01,colorbalance=rs=.05:gs=.015:bs=-.05:rm=.04:bm=-.04'
        sh('ffmpeg', '-y', '-v', 'error', '-t', str(s.T), '-i', s.src, '-ss', str(s.hold_at), '-i', s.src, '-filter_complex',
           f'[0:v]fps=30,{cover},{grade}[a];[1:v]{cover},trim=end_frame=1,{grade},gblur=sigma=34,eq=brightness=-.25:saturation=.7,tpad=stop_mode=clone:stop_duration={s.hold},fps=30,trim=duration={s.hold}[b];[a][b]concat=n=2:v=1,format=yuv420p[v]',
           '-map', '[v]', '-an', '-c:v', 'libx264', '-crf', '14', '-g', '15', '-pix_fmt', 'yuv420p', w + '/p/base.mp4')
        F = lambda n, p, x='': f"@font-face{{font-family:{n};{x}src:url(data:font/woff2;base64,{b(p)})}}"
        th = s.th; oy = s.cy / 19.2
        ff = lambda n, path: f"@font-face{{font-family:{n};font-weight:100 900;src:url(data:font/{'otf' if path.lower().endswith('otf') else 'ttf'};base64,{base64.b64encode(open(path, 'rb').read()).decode()})}}"
        HYB = 'HYB,' if 'hy_big' in s.fonts else ''; HYT = 'HYT,' if 'hy_text' in s.fonts else ''
        extra = (ff('HYB', s.fonts['hy_big']) if HYB else '') + (ff('HYT', s.fonts['hy_text']) if HYT else '')
        # Montserrat (Tad's text font) for captions and the Latin part of every line; it has no Armenian, which falls back to the Armenian fonts
        MSW = dict(Regular=400, Medium=500, SemiBold=600, Bold=700, ExtraBold=800, Black=900)
        for wn, wv in MSW.items():
            fpth = os.path.join(HERE, '..', 'assets', 'fonts', f'Montserrat-{wn}.ttf')
            if os.path.exists(fpth): extra += f"@font-face{{font-family:MS;font-weight:{wv};src:url(data:font/ttf;base64,{base64.b64encode(open(fpth, 'rb').read()).decode()})}}"
        css = (extra + F('IS', 'files/instrument-serif-latin-400-italic.woff2', 'font-style:italic;') + F('ISR', 'files/instrument-serif-latin-400-normal.woff2')
               + F('IT', 'files/inter-tight-latin-wght-normal.woff2', 'font-weight:100 900;') + F('IT', 'files/inter-tight-latin-ext-wght-normal.woff2', 'font-weight:100 900;unicode-range:U+0100-024F,U+0250-02AF,U+1E00-1EFF;')
               + F('NA', 'files/noto-sans-armenian-armenian-wght-normal.woff2', 'font-weight:100 900;') + F('NSA', 'files/noto-serif-armenian-armenian-wght-normal.woff2', 'font-weight:100 900;')
               + f''':root{{--esp:{th['esp']};--mocha:{th['mocha']};--caramel:{th['caramel']};--latte:{th['latte']};--cream:{th['cream']}}}
*{{box-sizing:border-box}}body{{margin:0}}#root{{position:relative;width:1080px;height:1920px;overflow:hidden;background:var(--esp);font-family:IT,NA,sans-serif;color:var(--cream)}}
#V{{position:absolute;inset:0;overflow:hidden}}#Z{{position:absolute;inset:0;transform-origin:50% {oy:.2f}%}}#Z video{{position:absolute;inset:0;width:1080px;height:1920px}}
#G{{position:absolute;inset:0;background:radial-gradient(120% 80% at 50% 38%,transparent 55%,rgba(42,28,21,.55)),linear-gradient(180deg,rgba(42,28,21,.30),transparent 22%,transparent 70%,rgba(42,28,21,.35))}}
#F{{position:absolute;inset:0;background:var(--cream);opacity:0}}
#bart{{position:absolute;left:60px;top:116px;width:960px;height:6px;border-radius:6px;background:rgba(246,236,223,.22)}}#barw{{position:absolute;left:60px;top:116px;width:960px;height:6px;transform-origin:left center}}#bar{{width:100%;height:100%;border-radius:6px;background:linear-gradient(90deg,var(--latte),var(--caramel))}}
#pill{{position:absolute;left:540px;top:{s.cy - 62}px;width:{s.pill_min}px;margin-left:-{s.pill_min // 2}px;height:124px;border-radius:62px;background:var(--esp);box-shadow:0 14px 40px rgba(30,18,12,.45),inset 0 0 0 2px rgba(226,180,138,.18)}}
.ch{{position:absolute;left:0;width:1080px;text-align:center;transform:translateY(-50%);font-family:MS,{HYT}NA,IT,sans-serif;font-weight:700;white-space:nowrap;opacity:0;letter-spacing:-.01em}}.ch span{{display:inline-block;margin:0 .13em;opacity:0;color:var(--cream)}}
.slot{{position:absolute;left:0;width:1080px;text-align:center;opacity:0}}
.tag{{display:inline-block;font-family:MS,{HYT}NA,IT;font-weight:700;font-size:42px;background:var(--esp);color:var(--cream);padding:8px 26px 12px;border-radius:14px;margin-bottom:6px}}.tag b{{color:var(--caramel);font-weight:800}}
.tagu{{margin-top:6px;min-height:58px}}.tagu .tag{{margin:0;font-size:40px;padding:6px 22px 10px;background:rgba(42,28,21,.82)}}
.bigbox{{height:182px;display:flex;align-items:flex-end;justify-content:center}}
.big{{font-family:IS,NSA,serif;font-style:italic;color:var(--caramel);line-height:1;white-space:nowrap;text-shadow:0 6px 30px rgba(30,18,12,.55);letter-spacing:-.01em}}.syl{{display:inline-block;margin:0 .03em;color:var(--cream)}}
.kc{{top:0;height:1920px;z-index:1}}#pill,.ch{{z-index:2}}.kbg{{position:absolute;inset:0;backdrop-filter:blur(30px) saturate(.6) brightness(.6);-webkit-backdrop-filter:blur(30px) saturate(.6) brightness(.6);background:radial-gradient(90% 60% at 50% 40%,rgba(139,102,80,.35),rgba(42,28,21,.82))}}
.kin{{position:absolute;left:0;width:1080px;top:640px;text-align:center}}.kc .bigbox{{height:auto}}.kc .big{{text-shadow:0 8px 40px rgba(20,12,8,.6)}}
.kt{{display:inline-block;margin-top:34px;padding:0 60px;font-family:MS,{HYT}NA;font-weight:700;font-size:54px;line-height:1.3;color:var(--cream);max-width:960px}}.kt b{{color:var(--caramel);font-weight:800}}
.ipa{{font-family:IT,"DejaVu Sans",sans-serif;font-size:50px;color:var(--cream);margin-top:12px;text-shadow:0 2px 14px rgba(30,18,12,.7)}}
.sect{{position:absolute;inset:0;pointer-events:none}}.band{{position:absolute;left:0;width:1080px;background:var(--esp)}}.band.m{{background:var(--mocha)}}
.st{{position:absolute;left:0;width:1080px;top:960px;transform:translateY(-50%);text-align:center;opacity:0}}.st .n{{font-family:IS;font-style:italic;color:var(--caramel);font-size:92px;line-height:1}}
.st .l{{font-family:{HYB}NSA,ISR,serif;font-weight:700;font-size:104px;line-height:1.15;margin-top:4px}}.st .s{{font-family:MS,IT;font-weight:600;font-size:36px;color:rgba(246,236,223,.75);margin-top:16px;letter-spacing:.16em;text-transform:uppercase}}
.rc{{position:absolute;inset:0;padding:380px 92px 0;opacity:0}}.rc .t{{font-family:{HYB}NSA,serif;font-weight:700;font-size:92px;color:var(--caramel);margin-bottom:44px}}
.rc .it{{display:flex;align-items:baseline;margin:0 0 24px}}.rc .ck{{display:inline-block;width:60px;flex:none;font-weight:800;font-size:54px;color:var(--caramel)}}
.rc .en{{display:block;font-family:IS,serif;font-style:italic;font-size:84px;line-height:1}}.rc .hy{{display:block;font-family:MS,{HYT}NA;font-weight:700;font-size:40px;color:rgba(246,236,223,.9);margin-top:6px}}
.oc{{position:absolute;inset:0;opacity:0}}.oc .bgc{{position:absolute;inset:0;background:var(--paper,#EFE3D3);background-image:radial-gradient(rgba(110,80,55,.09) 1px,transparent 1.5px),radial-gradient(rgba(255,255,255,.5) 1px,transparent 1.5px);background-size:6px 6px,9px 9px;background-position:0 0,2px 4px}}
.oc .in{{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding-bottom:40px}}
.oc .ring{{position:relative;width:440px;height:440px}}.oc .rs{{position:absolute;inset:-14px;width:468px;height:468px;transform:rotate(-90deg)}}.oc .rs circle{{fill:none;stroke:var(--mocha);stroke-width:2.6;stroke-dasharray:302;stroke-linecap:round}}
.oc .ring img{{width:100%;height:100%;border-radius:50%;object-fit:cover;display:block;box-shadow:0 0 0 8px #F6ECDF}}
.oc .ti{{margin-top:80px;white-space:nowrap;font-family:{HYB}NSA,serif;font-weight:900;font-size:118px;line-height:1;color:var(--esp)}}.oc .ti span{{display:inline-block}}
.oc .ln{{margin-top:40px;width:140px;height:5px;border-radius:3px;background:var(--mocha)}}
.oc .sb{{margin-top:40px;font-family:NA,MS;font-weight:700;font-size:44px;line-height:1.45;color:var(--esp);text-align:center}}.oc .ht{{width:44px;height:40px;fill:var(--mocha);display:inline-block;vertical-align:-4px}}
.oc .bxs{{margin-top:80px;display:flex;gap:18px}}.oc .bx{{width:225px;height:128px;border:2.5px solid rgba(42,28,21,.75);border-radius:6px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px}}
.oc .bx .ic{{width:40px;height:40px;fill:var(--mocha)}}.oc .bx span{{font-family:IS,serif;font-style:italic;font-size:46px;line-height:1;color:var(--esp)}}
.rc .cta{{display:inline-block;margin-top:40px;background:var(--caramel);color:var(--esp);font-family:MS,{HYT}NA,IT;font-weight:800;font-size:40px;padding:18px 36px 22px;border-radius:60px;white-space:nowrap}}''')
        nl = '\n'
        H = f'''<!doctype html><html><head><meta charset="utf-8"><script src="d/gsap.min.js"></script><style>{css}</style></head><body><div id="root" data-composition-id="root" data-width="1080" data-height="1920" data-start="0" data-duration="{s.D:.3f}" data-fps="30">
<div id="V"><div id="Z"><video id="v" src="base.mp4" muted playsinline data-start="0" data-duration="{s.D:.3f}" data-track-index="0"></video></div><div id="G"></div></div>
<div id="bart"></div><div id="barw"><div id="bar"></div></div><div id="pill"></div>
{nl.join(s.B)}
{nl.join(s.S)}
<div id="F"></div></div><script>
const tl=gsap.timeline({{paused:true,defaults:{{immediateRender:false}}}});
{nl.join(s.J)}
window.__timelines=window.__timelines||{{}};window.__timelines.root=tl;</script></body></html>'''
        open(w + '/p/index.html', 'w').write(H)
        A = np.tanh(s.A[:int(s.D * SR)]); n = int(.1 * SR); A[-n:] *= np.linspace(1, 0, n)[:, None]; W.write(w + '/a.wav', SR, (A * 32000).astype(np.int16))
        if not render: return
        if not os.path.exists(w + '/node_modules/hyperframes'): sh('npm', 'i', '--silent', '--prefix', w, 'hyperframes')
        sh('npx', 'hyperframes', 'render', 'p', '-o', w + '/v.mp4', '-w', '2', cwd=w, env={**os.environ, 'HYPERFRAMES_NO_TELEMETRY': '1'}, stdout=subprocess.DEVNULL)
        sh('ffmpeg', '-v', 'error', '-y', '-i', w + '/v.mp4', '-i', w + '/a.wav', '-map', '0:v', '-map', '1:a', '-af', 'loudnorm=I=-14:TP=-1.5', '-ar', '48000', '-c:v', 'libx264', '-crf', '18',
           '-maxrate', '12M', '-bufsize', '24M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', out)

    def still(s, times, prefix='pulse_still'):
        """quick check frames with HyperFrames' own renderer: renders the composition and grabs frames at times (s)"""
        out = s.w + '/v.mp4'
        for t in times: sh('ffmpeg', '-v', 'error', '-y', '-ss', str(t), '-i', out, '-frames:v', '1', f'{prefix}_{t}.png')
