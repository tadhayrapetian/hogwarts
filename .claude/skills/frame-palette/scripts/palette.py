"""Pick montage colours from the video itself: outfit, background, accessories -> a matching and a contrasting palette.
python3 palette.py video.mp4 out_dir [--outfit x0,y0,x1,y1] [--frames 8]
Writes out_dir/palette.json (themes for pulse-montage and vocab-reel) and out_dir/palette.png (swatches to show Tad)."""
import sys, os, json, subprocess, colorsys, argparse
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ap = argparse.ArgumentParser()
ap.add_argument('video'); ap.add_argument('out')
ap.add_argument('--outfit', default='0.22,0.46,0.78,0.92', help='outfit box as fractions of the frame (default: chest area of a talking head)')
ap.add_argument('--frames', type=int, default=8)
a = ap.parse_args(); os.makedirs(a.out, exist_ok=True)

dur = float(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', a.video], capture_output=True, text=True).stdout)
frames = []
for k in range(a.frames):
    t = dur * (k + .5) / a.frames
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{t:.2f}', '-i', a.video, '-frames:v', '1', '-vf', 'scale=270:480', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True).stdout
    if len(raw) == 270 * 480 * 3: frames.append(np.frombuffer(raw, np.uint8).reshape(480, 270, 3))
F = np.stack(frames).astype(np.float32) / 255


def kmeans(X, k, it=25, seed=1):
    rng = np.random.default_rng(seed); C = X[rng.choice(len(X), k, replace=False)]
    for _ in range(it):
        d = ((X[:, None, :] - C[None]) ** 2).sum(-1); L = d.argmin(1)
        C = np.array([X[L == j].mean(0) if (L == j).any() else C[j] for j in range(k)])
    share = np.bincount(L, minlength=k) / len(X); o = share.argsort()[::-1]
    return C[o], share[o]


hls = lambda c: tuple(float(v) for v in colorsys.rgb_to_hls(*np.clip(c, 0, 1)))
hexc = lambda c: '#%02X%02X%02X' % tuple(int(round(v * 255)) for v in np.clip(c, 0, 1))
def mk(h, l, s): return np.array(colorsys.hls_to_rgb(h % 1, min(max(l, 0), 1), min(max(s, 0), 1)))
def lum(c): c = np.where(c <= .03928, c / 12.92, ((c + .055) / 1.055) ** 2.4); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]
def ratio(a, b): la, lb = sorted([lum(a), lum(b)]); return float((lb + .05) / (la + .05))

x0, y0, x1, y1 = [float(v) for v in a.outfit.split(',')]
H, Wd = F.shape[1:3]
outfit_px = F[:, int(y0 * H):int(y1 * H), int(x0 * Wd):int(x1 * Wd)].reshape(-1, 3)
scene_px = F.reshape(-1, 3)
oc, osh = kmeans(outfit_px[::3], 4)
sc, ssh = kmeans(scene_px[::7], 8)

# outfit = the biggest outfit cluster that is not near-black shadow, unless the outfit really is black
cand = [i for i in range(len(oc)) if hls(oc[i])[1] > .12] or [0]
outfit = oc[cand[0]]
oh, ol, os_ = hls(outfit)
# accessories / accents = small but saturated clusters in the scene (jewellery, nails, props)
acc = [sc[i] for i in range(len(sc)) if ssh[i] < .08 and hls(sc[i])[2] > .35 and .2 < hls(sc[i])[1] < .85]
bg = sc[0]
neutral = os_ < .07  # muted colours (grey-blue, sage, taupe) still have a hue worth using
warm_default = 25 / 360  # Tad's favourite warm brown when the outfit gives no hue

def theme(h_accent, h_plate, name, why):
    plate = mk(h_plate, .11, .28); stripe = mk(h_plate, .34, .22)
    accent = mk(h_accent, .70, .48); latte = mk(h_accent, .62, .26); cream = mk(h_plate, .94, .35)
    # the accent sits on dark plates and on the outfit: keep it readable on both
    for _ in range(20):
        if ratio(accent, plate) >= 6 and ratio(accent, outfit) >= 1.6: break
        accent = mk(h_accent, hls(accent)[1] + (.03 if lum(outfit) < .35 else -.03), hls(accent)[2])
    soft = mk(h_accent, .78, .30); hl = mk(h_accent, .86, .40)
    return dict(name=name, why=why, swatches=dict(plate=hexc(plate), stripe=hexc(stripe), accent=hexc(accent), latte=hexc(latte), cream=hexc(cream)),
                pulse=dict(esp=hexc(plate), mocha=hexc(stripe), caramel=hexc(accent), latte=hexc(latte), cream=hexc(cream)),
                vocab={'rust': hexc(mk(h_accent, .40, .42)), 'rust-soft': hexc(soft), 'peach': hexc(hl)},
                accent_vs_outfit=round(ratio(accent, outfit), 2), accent_vs_plate=round(ratio(accent, plate), 2))

if neutral:
    match = theme(warm_default, warm_default, 'match', 'outfit is neutral, so the warm brown base carries it')
    contrast = theme(hls(acc[0])[0] if acc else warm_default + .5, warm_default, 'contrast', 'accent taken from an accessory / the most saturated detail')
else:
    match = theme(oh, oh, 'match', 'same hue as the outfit, deeper plates and a lighter accent')
    contrast = theme(oh + .5, oh + .5, 'contrast', 'complementary hue to the outfit, so type pops on the clothes')
# type lies over the chest, so a coloured outfit asks for the contrasting palette; a neutral one for the matching
pick = 'contrast' if not neutral else 'match'
res = dict(outfit=hexc(outfit), outfit_hls=[round(oh * 360), round(ol, 2), round(os_, 2)], background=hexc(bg),
           accessories=[hexc(c) for c in acc[:4]], scene=[hexc(c) for c in sc], recommended=pick, match=match, contrast=contrast)
json.dump(res, open(os.path.join(a.out, 'palette.json'), 'w'), indent=1)

# swatch sheet
img = Image.new('RGB', (1080, 1080), '#F4EFE8'); d = ImageDraw.Draw(img)
fp = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
f1 = ImageFont.truetype(fp, 30) if os.path.exists(fp) else ImageFont.load_default(); f2 = ImageFont.truetype(fp, 22) if os.path.exists(fp) else f1
th = Image.fromarray(frames[len(frames) // 2]).resize((270, 480)); img.paste(th, (40, 40))
d.rectangle([40 + x0 * 270, 40 + y0 * 480, 40 + x1 * 270, 40 + y1 * 480], outline='#ffffff', width=3)
def row(y, title, cols):
    d.text((350, y), title, fill='#2A1C15', font=f1)
    for i, c in enumerate(cols): d.rounded_rectangle([350 + i * 136, y + 44, 470 + i * 136, y + 124], 16, fill=c); d.text((356 + i * 136, y + 130), c, fill='#2A1C15', font=f2)
row(40, 'Outfit · background · accessories', [res['outfit'], res['background']] + res['accessories'][:3])
for k, (key, t) in enumerate((('match', match), ('contrast', contrast))):
    mark = '  ← recommended' if key == pick else ''
    row(240 + k * 200, f'{key.upper()}{mark}', list(t['swatches'].values()))
# preview of type on the outfit colour
for k, t in enumerate((match, contrast)):
    y = 700 + k * 170; s = t['swatches']
    d.rounded_rectangle([40, y, 1040, y + 140], 24, fill=res['outfit'])
    d.text((70, y + 20), 'key phrase', fill=s['accent'], font=ImageFont.truetype(fp, 56) if os.path.exists(fp) else f1)
    d.rounded_rectangle([520, y + 36, 1010, y + 108], 36, fill=s['plate']); d.text((560, y + 52), 'caption text', fill=s['cream'], font=f1)
img.save(os.path.join(a.out, 'palette.png'))
print(json.dumps({k: res[k] for k in ('outfit', 'background', 'accessories', 'recommended')}, ensure_ascii=False))
