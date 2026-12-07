'use strict';
// Pipeline produksi otomatis: naskah → suara → gambar → (video AI) → subtitle/BGM/watermark → MP4
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(os.tmpdir(), 'arsip-jobs');
const FAL_IMAGE = process.env.FAL_IMAGE_MODEL || 'fal-ai/flux/schnell';
const FAL_VIDEO = process.env.FAL_VIDEO_MODEL || 'fal-ai/kling-video/v3/turbo/standard/image-to-video';
const BGM_DIR = path.join(__dirname, 'bgm'); // taruh .mp3 bebas royalti di sini (opsional)
const FONT = process.env.SUB_FONT || 'DejaVu Sans';
const EL_BASE = process.env.ELEVEN_BASE || 'https://api.elevenlabs.io';
const FAL_BASE = process.env.FAL_BASE || 'https://queue.fal.run';
const TX = 0.4;      // durasi transisi antar adegan (detik)
const LEAD = 0.25;   // suara mulai sedikit setelah adegan tampil
const JOBS = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const even = n => Math.round(n / 2) * 2;

/* ---------- util ---------- */
function run(cmd, args, opts = {}, onErrLine) {
  return new Promise((ok, no) => {
    const p = spawn(cmd, args, opts); let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => { err = (err + d).slice(-3000); onErrLine && onErrLine(String(d)); });
    p.on('error', e => no(e.code === 'ENOENT' ? new Error(`${cmd} tidak ditemukan di server`) : e));
    p.on('close', c => c === 0 ? ok(out) : no(new Error(`${cmd} gagal: ${err.split('\n').filter(Boolean).slice(-3).join(' | ')}`)));
  });
}
const probe = async f => parseFloat(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]));
async function pool(tasks, limit) {
  let i = 0; const res = [];
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => { while (i < tasks.length) { const k = i++; res[k] = await tasks[k](); } }));
  return res;
}
const extractJSON = t => { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a < 0 || b < a) throw new Error('LLM tidak mengembalikan JSON'); return JSON.parse(t.slice(a, b + 1)); };

/* ---------- LLM ---------- */
async function llmCall({ provider = 'openai', apiKey, baseUrl, model, system, prompt, maxTokens = 16000 }) {
  if (!apiKey) throw new Error('LLM API key kosong');
  if (provider === 'anthropic') {
    const r = await fetch((baseUrl || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: model || 'claude-sonnet-4-5', max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] })
    });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'Anthropic error ' + r.status);
    return j.content.map(c => c.text || '').join('');
  }
  const r = await fetch((baseUrl || 'https://api.openai.com/v1') + '/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: model || 'gpt-4o-mini', messages: [{ role: 'system', content: system || '' }, { role: 'user', content: prompt }] })
  });
  const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'LLM error ' + r.status);
  return j.choices[0].message.content;
}

const ENV_NAMES = ['alam terbuka/pedesaan (hutan, sawah, gunung, desa tradisional)', 'perkotaan/pemukiman (suburban, downtown, fasilitas publik, industri)', 'fantasi/magis (kastil, dunia roh, menara penyihir)', 'fiksi ilmiah/luar angkasa (stasiun luar angkasa, kota futuristik, laboratorium)'];

async function makeScript(o, llm) {
  const prem = o.quality === 'premium';
  const n = Math.max(4, Math.min(prem ? 30 : 40, Math.round(o.dur / (prem ? 5 : (o.dur <= 60 ? 6 : 10)))));
  const wps = Math.max(8, Math.round(o.dur / n * 2.3));
  const system = 'Kamu penulis naskah video misteri / kasus nyata / sejarah tersembunyi untuk TikTok, Reels, dan YouTube, sekaligus art director. Balas HANYA JSON valid tanpa teks lain.';
  const prompt = `Topik: "${o.title}"
Bahasa narasi: ${o.lang}${o.lang === 'Sunda' || o.lang === 'Jawa' ? ' (bahasa daerah yang natural)' : ''}
Target durasi: ${o.dur} detik → buat tepat ${n} adegan, tiap adegan narasi ±${wps} kata.
Gaya visual: ${o.styleName || 'sinematik'}
Tokoh utama (jenis): ${o.characterType || 'detektif'}
Latar utama: ${ENV_NAMES[o.env] || ENV_NAMES[0]}
Rasio: ${o.ratio}

Aturan naskah: adegan 1 = hook kuat; akhiri dengan pertanyaan/cliffhanger; tetap faktual, tandai bagian spekulasi, jangan mengarang fakta nyata atau memfitnah orang sungguhan.
Aturan visual: "character" = deskripsi visual 1-2 tokoh dalam bahasa Inggris (wajah, rambut, pakaian, warna) yang dipakai SAMA di semua adegan. "visual" per adegan = prompt gambar bahasa Inggris, 1-2 kalimat: aksi, latar, sudut kamera, cahaya. Jangan menaruh teks/huruf dalam gambar.

Format persis:
{"character":"...","scenes":[{"spk":"NARATOR","text":"...","visual":"...","env":0}],"seo":{"title":"...","description":"... (lengkap, beberapa paragraf, ada disclaimer konten AI)","hashtags":["#..."]}}
"env": 0 alam, 1 perkotaan, 2 fantasi, 3 sci-fi. "spk": NARATOR / SAKSI / DETEKTIF.`;
  const o2 = extractJSON(await llmCall({ ...llm, system, prompt }));
  if (!Array.isArray(o2.scenes) || !o2.scenes.length) throw new Error('LLM tidak menghasilkan adegan');
  return {
    character: String(o2.character || ''),
    scenes: o2.scenes.slice(0, 60).map(s => ({ spk: ['NARATOR', 'SAKSI', 'DETEKTIF'].includes(s.spk) ? s.spk : 'NARATOR', text: String(s.text || '').trim(), visual: String(s.visual || ''), env: [0, 1, 2, 3].includes(+s.env) ? +s.env : (o.env || 0) })).filter(s => s.text),
    seo: o2.seo ? { title: String(o2.seo.title || ''), description: String(o2.seo.description || ''), hashtags: Array.isArray(o2.seo.hashtags) ? o2.seo.hashtags.join(' ') : String(o2.seo.hashtags || '') } : null
  };
}

/* ---------- fal.ai ---------- */
async function fal(model, input, key) {
  const H = { Authorization: 'Key ' + key, 'Content-Type': 'application/json' };
  const sub = await fetch(FAL_BASE + '/' + model, { method: 'POST', headers: H, body: JSON.stringify(input) });
  const j = await sub.json().catch(() => ({}));
  if (!sub.ok) throw new Error('fal.ai: ' + (typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail || j) || sub.status));
  const t0 = Date.now();
  for (;;) {
    await sleep(2500);
    if (Date.now() - t0 > 12 * 60e3) throw new Error('fal.ai timeout');
    const s = await fetch(j.status_url, { headers: H }).then(r => r.json()).catch(() => null);
    if (!s) continue;
    if (s.status === 'COMPLETED') {
      if (s.error) throw new Error('fal.ai: ' + s.error);
      const r = await fetch(j.response_url, { headers: H }); const out = await r.json();
      if (!r.ok) throw new Error('fal.ai: ' + JSON.stringify(out.detail || out));
      return out;
    }
  }
}
async function download(url, file) {
  const r = await fetch(url); if (!r.ok) throw new Error('Gagal mengunduh media ' + r.status);
  await fsp.writeFile(file, Buffer.from(await r.arrayBuffer()));
}

/* ---------- ElevenLabs (dengan timestamp per huruf) ---------- */
async function tts(text, v, file) {
  const body = JSON.stringify({ text, model_id: 'eleven_multilingual_v2', voice_settings: { stability: v.stability, similarity_boost: .75, style: v.style } });
  const r = await fetch(`${EL_BASE}/v1/text-to-speech/${encodeURIComponent(v.id)}/with-timestamps?output_format=mp3_44100_128`, { method: 'POST', headers: { 'xi-api-key': v.key, 'content-type': 'application/json' }, body });
  if (!r.ok) { let m = ''; try { const e = await r.json(); m = e.detail?.message || JSON.stringify(e.detail || e); } catch {} throw new Error('ElevenLabs: ' + (m || r.status)); }
  const j = await r.json();
  await fsp.writeFile(file, Buffer.from(j.audio_base64, 'base64'));
  return j.alignment || j.normalized_alignment || null;
}
function wordsFrom(al, text, dur) {
  const W = [];
  if (al && al.characters && al.character_start_times_seconds) {
    let cur = '', st = 0, en = 0;
    al.characters.forEach((ch, i) => {
      if (/\s/.test(ch)) { if (cur) { W.push({ w: cur, s: st, e: en }); cur = ''; } }
      else { if (!cur) st = al.character_start_times_seconds[i]; cur += ch; en = al.character_end_times_seconds[i]; }
    });
    if (cur) W.push({ w: cur, s: st, e: en });
    if (W.length) return W;
  }
  const ws = text.split(/\s+/).filter(Boolean), tot = ws.reduce((a, w) => a + w.length + 1, 0); let t = 0;
  return ws.map(w => { const d = (w.length + 1) / tot * dur; const x = { w, s: t, e: t + d }; t += d; return x; });
}

/* ---------- ASS (subtitle per kata + label pembicara + watermark) ---------- */
const ts = t => { t = Math.max(0, t); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60; return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`; };
const esc = s => String(s).replace(/[{}\\]/g, '').replace(/\n/g, ' ');
function buildASS(o, scenes, starts, W, H, T) {
  const fs = Math.round(Math.min(W, H) * (W < H ? .075 : .09)), x = W / 2, y = Math.round(H * (o.subpos || .8)), k = Math.max(1, Math.min(3, o.subwords || 2));
  const out = [`[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nWrapStyle: 0\n\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\nStyle: Sub,${FONT},${fs},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,${Math.round(fs * .13)},0,5,60,60,60,1\n\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text`];
  scenes.forEach((s, i) => {
    const t0 = starts[i] + LEAD, end = starts[i] + s.d;
    out.push(`Dialogue: 0,${ts(starts[i] + .1)},${ts(end)},Sub,,0,0,0,,{\\an5\\pos(${x},${y - Math.round(fs * 1.0)})\\fs${Math.round(fs * .4)}\\b1\\1c&HFFA63A&\\bord${Math.round(fs * .07)}\\fad(150,0)}${esc(s.spk)}`);
    for (let c = 0; c < s.words.length; c += k) {
      const ch = s.words.slice(c, c + k), a = t0 + ch[0].s, nxt = s.words[c + k];
      const b = nxt ? t0 + nxt.s : t0 + ch[ch.length - 1].e + .25;
      out.push(`Dialogue: 1,${ts(a)},${ts(Math.max(b, a + .15))},Sub,,0,0,0,,{\\an5\\pos(${x},${y})\\fad(40,0)}${esc(ch.map(w => w.w).join(' ').toUpperCase())}`);
    }
  });
  const wm = o.wm || {};
  if (wm.text) {
    const m = Math.round(Math.min(W, H) * .04), p = wm.pos || 'tl', an = { tl: 7, tr: 9, bl: 1, br: 3 }[p] || 7;
    const px = p[1] === 'l' ? m : W - m, py = p[0] === 't' ? m : H - m, al = Math.round(255 * (1 - Math.min(1, Math.max(.1, (wm.opacity ?? .6)))));
    out.push(`Dialogue: 2,${ts(0)},${ts(T + 1)},Sub,,0,0,0,,{\\an${an}\\pos(${px},${py})\\fs${Math.round(Math.min(W, H) * .034)}\\b1\\alpha&H${al.toString(16).padStart(2, '0').toUpperCase()}&\\bord2}${esc(wm.text)}`);
  }
  return out.join('\n') + '\n';
}

/* ---------- pekerjaan ---------- */
function setStep(job, step, pct) { job.step = step; job.progress = Math.max(job.progress, Math.min(99, Math.round(pct))); job.log.push(step); }

async function runJob(job) {
  const { o, scenes, keys, dir } = job;
  const [W, H] = o.ratio === '16:9' ? [1920, 1080] : [1080, 1920];
  const n = scenes.length, prem = o.quality === 'premium';
  const ffo = { cwd: dir };
  const iSize = o.ratio === '16:9' ? { width: 1344, height: 768 } : { width: 768, height: 1344 };

  // 1. SUARA
  for (let i = 0; i < n; i++) {
    const s = scenes[i]; setStep(job, `Suara narasi ${i + 1}/${n}`, 1 + i / n * 19);
    const al = await tts(s.text, { key: keys.el, id: o.voice.id, stability: o.voice.stability, style: o.voice.style }, path.join(dir, `v${i}.mp3`));
    s.audio = `v${i}.mp3`; s.adur = await probe(path.join(dir, s.audio)); s.words = wordsFrom(al, s.text, s.adur);
    s.d = Math.max(2.5, s.adur + LEAD + .45);
  }
  const starts = []; let acc = 0; scenes.forEach(s => { starts.push(acc); acc += s.d; }); const T = acc;

  // 2. GAMBAR
  let done = 0;
  await pool(scenes.map((s, i) => async () => {
    const prompt = `${o.styleName ? o.styleName + ' style, ' : ''}${o.character ? o.character + '. ' : ''}${s.visual || s.text}. Cinematic, moody lighting, detailed, no text, no letters, no watermark.`;
    const out = await fal(FAL_IMAGE, { prompt, image_size: iSize, num_images: 1, enable_safety_checker: true }, keys.fal);
    const u = out.images?.[0]?.url; if (!u) throw new Error('fal.ai tidak mengembalikan gambar untuk adegan ' + (i + 1));
    s.imgUrl = u; s.img = `img${i}.jpg`; await download(u, path.join(dir, s.img));
    setStep(job, `Gambar AI ${++done}/${n}`, 20 + done / n * 30);
  }), 3);

  // 3. VIDEO AI (premium)
  if (prem) {
    done = 0;
    await pool(scenes.map((s, i) => async () => {
      try {
        const dur = Math.max(3, Math.min(15, Math.ceil(s.d + TX)));
        const out = await fal(FAL_VIDEO, { image_url: s.imgUrl, prompt: `${s.visual || ''}. Subtle natural character motion, blinking, breathing, slight camera movement, cinematic.`, duration: String(dur) }, keys.fal);
        const u = out.video?.url; if (!u) throw new Error('tidak ada video');
        s.clip = `clip${i}.mp4`; await download(u, path.join(dir, s.clip));
      } catch (e) { job.log.push(`Adegan ${i + 1}: video AI gagal (${e.message}), pakai animasi gambar`); }
      setStep(job, `Video AI ${++done}/${n}`, 50 + done / n * 30);
    }), 3);
  }

  // 4. SEGMEN PER ADEGAN
  const wI = even(W * 1.5), hI = even(H * 1.5), segs = [];
  for (let i = 0; i < n; i++) {
    setStep(job, `Menyusun adegan ${i + 1}/${n}`, 80 + i / n * 8);
    const s = scenes[i], L = s.d + (i < n - 1 ? TX : 0), F = Math.round(L * 30), seg = `seg${i}.mp4`;
    const enc = ['-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-an', seg];
    if (s.clip) {
      await run('ffmpeg', ['-y', '-stream_loop', '-1', '-i', s.clip, '-t', L.toFixed(3), '-vf', `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=30,vignette=PI/4,format=yuv420p`, ...enc], ffo);
    } else {
      const m = i % 3, z = m === 0 ? `z='1+0.22*on/${F}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'` : m === 1 ? `z='1.22-0.22*on/${F}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'` : `z='1.2':x='(iw-iw/zoom)*on/${F}':y='ih/2-(ih/zoom/2)'`;
      await run('ffmpeg', ['-y', '-i', s.img, '-vf', `scale=${wI}:${hI}:force_original_aspect_ratio=increase,crop=${wI}:${hI},zoompan=${z}:d=${F}:s=${W}x${H}:fps=30,vignette=PI/4,format=yuv420p`, '-frames:v', String(F), ...enc], ffo);
    }
    segs.push(seg);
  }

  // 5. MIX AKHIR
  setStep(job, 'Menggabungkan video, suara, musik, subtitle', 89);
  await fsp.writeFile(path.join(dir, 'sub.ass'), buildASS(o, scenes, starts, W, H, T));
  let bgmFile = null;
  if (o.bgm) {
    let user = []; try { user = fs.readdirSync(BGM_DIR).filter(f => /\.(mp3|wav|m4a|ogg)$/i.test(f)); } catch {}
    if (user.length) { bgmFile = path.join(BGM_DIR, user[Math.floor(Math.random() * user.length)]); }
    else {
      bgmFile = 'bgm.wav'; const L = Math.ceil(T + 3);
      await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `sine=f=55:d=${L}`, '-f', 'lavfi', '-i', `sine=f=82.41:d=${L}`, '-f', 'lavfi', '-i', `sine=f=110.5:d=${L}`, '-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=0.05:d=${L}:r=44100`,
        '-filter_complex', '[0][1][2][3]amix=inputs=4:normalize=0,lowpass=f=500,tremolo=f=0.15:d=0.6,aecho=0.8:0.6:700:0.4,volume=2.5[b]', '-map', '[b]', '-ar', '44100', bgmFile], ffo);
    }
  }
  const inp = [], fc = []; let last = '0:v';
  segs.forEach(f => inp.push('-i', f));
  const TR = ['fade', 'fadeblack', 'slideleft', 'smoothleft', 'circleopen'];
  for (let k = 1; k < n; k++) { fc.push(`[${last}][${k}:v]xfade=transition=${TR[k % TR.length]}:duration=${TX}:offset=${starts[k].toFixed(3)}[x${k}]`); last = `x${k}`; }
  fc.push(`[${last}]ass=sub.ass[vout]`);
  scenes.forEach((s, i) => { inp.push('-i', s.audio); fc.push(`[${n + i}:a]aresample=44100,adelay=${Math.round((starts[i] + LEAD) * 1000)}:all=1[d${i}]`); });
  fc.push(n === 1 ? '[d0]anull[voice]' : `${scenes.map((_, i) => `[d${i}]`).join('')}amix=inputs=${n}:normalize=0:duration=longest[voice]`);
  if (bgmFile) {
    inp.push('-stream_loop', '-1', '-i', bgmFile);
    const bi = 2 * n, fo = Math.max(0, T - 2);
    if (o.duck) {
      fc.push(`[${bi}:a]aresample=44100,volume=0.30,atrim=0:${T.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=in:d=2,afade=t=out:st=${fo.toFixed(2)}:d=2[b]`);
      fc.push('[voice]asplit=2[vs][vm]', '[b][vs]sidechaincompress=threshold=0.02:ratio=10:attack=30:release=600[bd]', '[bd][vm]amix=inputs=2:normalize=0[aout]');
    } else {
      fc.push(`[${bi}:a]aresample=44100,volume=0.10,atrim=0:${T.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=in:d=2,afade=t=out:st=${fo.toFixed(2)}:d=2[b]`, '[voice][b]amix=inputs=2:normalize=0[aout]');
    }
  } else fc.push('[voice]anull[aout]');
  await run('ffmpeg', ['-y', '-nostats', '-progress', 'pipe:2', ...inp, '-filter_complex', fc.join(';'), '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', T.toFixed(2), 'final.mp4'], ffo,
    line => { const m = /out_time_ms=(\d+)/.exec(line); if (m) job.progress = Math.max(job.progress, Math.min(99, 89 + Math.round(parseInt(m[1]) / 1e6 / T * 10))); });
  job.video = path.join(dir, 'final.mp4'); job.duration = T;
}

function startJob({ o, scenes, keys }) {
  for (const j of JOBS.values()) if (j.status === 'running') throw Object.assign(new Error('Server sedang memproses video lain. Coba lagi setelah selesai.'), { code: 429 });
  if (!keys.el) throw new Error('ElevenLabs API key kosong');
  if (!keys.fal) throw new Error('fal.ai API key kosong');
  if (!o.voice?.id) throw new Error('Voice ID kosong');
  if (!Array.isArray(scenes) || !scenes.length || scenes.length > 60) throw new Error('Adegan kosong atau terlalu banyak (maks 60)');
  const id = crypto.randomBytes(6).toString('hex'), dir = path.join(ROOT, id); fs.mkdirSync(dir, { recursive: true });
  const job = { id, dir, o, keys, scenes: scenes.map(s => ({ text: String(s.text).slice(0, 2000), spk: String(s.spk || 'NARATOR'), visual: String(s.visual || ''), env: +s.env || 0 })), status: 'running', step: 'Mulai', progress: 0, log: [], created: Date.now() };
  JOBS.set(id, job);
  runJob(job).then(() => { job.status = 'done'; job.progress = 100; job.step = 'Selesai'; job.keys = null; })
    .catch(e => { job.status = 'error'; job.error = e.message; job.keys = null; });
  return id;
}
const pub = j => ({ id: j.id, status: j.status, step: j.step, progress: j.progress, log: j.log.slice(-12), error: j.error || null, duration: j.duration || null });
const getJob = id => JOBS.get(id);
// bersihkan job lama (3 jam)
setInterval(() => { for (const [id, j] of JOBS) if (j.status !== 'running' && Date.now() - j.created > 3 * 3600e3) { fs.rm(j.dir, { recursive: true, force: true }, () => {}); JOBS.delete(id); } }, 10 * 60e3).unref();

module.exports = { llmCall, makeScript, startJob, getJob, pub, extractJSON };
