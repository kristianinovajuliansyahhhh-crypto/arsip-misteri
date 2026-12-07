// ARsip MISTERI – backend ringan (tanpa dependensi, Node 18+)
// Jalankan:  node server.js   → buka http://localhost:3000
// Butuh FFmpeg terpasang di PATH untuk /api/transcode.
// API key TIDAK disimpan di server: dikirim browser per-request lalu diteruskan.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const MAX_UPLOAD = 1024 * 1024 * 1024; // 1 GB

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req, limit = 5e6) => new Promise((ok, no) => {
  const a = []; let n = 0;
  req.on('data', c => { n += c.length; if (n > limit) { no(new Error('Body terlalu besar')); req.destroy(); } else a.push(c); });
  req.on('end', () => ok(Buffer.concat(a)));
  req.on('error', no);
});
const readJSON = async req => JSON.parse((await readBody(req)).toString() || '{}');

/* ---------- LLM proxy: OpenAI-compatible & Anthropic ---------- */
async function handleLLM(req, res) {
  const { provider = 'openai', apiKey, baseUrl, model, prompt, system } = await readJSON(req);
  if (!apiKey) return send(res, 400, { error: 'LLM API key kosong' });
  let text;
  if (provider === 'anthropic') {
    const r = await fetch((baseUrl || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: model || 'claude-sonnet-4-5', max_tokens: 8000, system, messages: [{ role: 'user', content: prompt }] })
    });
    const j = await r.json();
    if (!r.ok) return send(res, r.status, { error: j.error?.message || 'Anthropic error' });
    text = j.content?.map(c => c.text || '').join('');
  } else { // OpenAI-compatible (OpenAI, OpenRouter, Groq, Together, DeepSeek, Ollama, dll.)
    const r = await fetch((baseUrl || 'https://api.openai.com/v1') + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: model || 'gpt-4o-mini', messages: [{ role: 'system', content: system || '' }, { role: 'user', content: prompt }] })
    });
    const j = await r.json();
    if (!r.ok) return send(res, r.status, { error: j.error?.message || 'LLM error' });
    text = j.choices?.[0]?.message?.content;
  }
  send(res, 200, { text });
}

/* ---------- ElevenLabs TTS proxy ---------- */
async function handleTTS(req, res) {
  const { apiKey, voiceId, text, modelId, stability, style } = await readJSON(req);
  if (!apiKey) return send(res, 400, { error: 'ElevenLabs API key kosong' });
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: modelId || 'eleven_multilingual_v2', voice_settings: { stability: stability ?? .5, similarity_boost: .75, style: style ?? .3 } })
  });
  if (!r.ok) { let m = ''; try { m = (await r.json()).detail?.message } catch {} return send(res, r.status, { error: m || 'ElevenLabs error ' + r.status }); }
  res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
  res.end(Buffer.from(await r.arrayBuffer()));
}

/* ---------- FFmpeg: WebM (dari browser) → MP4 1080p ---------- */
async function handleTranscode(req, res, url) {
  const portrait = url.searchParams.get('ratio') !== '16:9';
  const [W, H] = portrait ? [1080, 1920] : [1920, 1080];
  const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const inFile = path.join(os.tmpdir(), `arsip-${id}.webm`), outFile = path.join(os.tmpdir(), `arsip-${id}.mp4`);
  try {
    // stream upload ke disk
    await new Promise((ok, no) => {
      let n = 0; const ws = fs.createWriteStream(inFile);
      req.on('data', c => { n += c.length; if (n > MAX_UPLOAD) { no(new Error('File terlalu besar')); req.destroy(); } });
      req.pipe(ws); ws.on('finish', ok); ws.on('error', no); req.on('error', no);
    });
    const args = ['-y', '-i', inFile,
      '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,fps=30,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '44100',
      '-movflags', '+faststart', outFile];
    const ff = spawn('ffmpeg', args);
    let err = ''; ff.stderr.on('data', d => err = (err + d).slice(-2000));
    const code = await new Promise((ok, no) => { ff.on('close', ok); ff.on('error', no); });
    if (code !== 0) throw new Error('FFmpeg gagal: ' + err.split('\n').slice(-4).join(' '));
    const st = fs.statSync(outFile);
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': st.size, 'Content-Disposition': 'attachment; filename="arsip-misteri.mp4"' });
    fs.createReadStream(outFile).pipe(res).on('close', () => { fs.rm(inFile, () => {}); fs.rm(outFile, () => {}); });
  } catch (e) {
    fs.rm(inFile, () => {}); fs.rm(outFile, () => {});
    if (e.code === 'ENOENT') e = new Error('FFmpeg tidak ditemukan. Pasang FFmpeg dan pastikan ada di PATH.');
    if (!res.headersSent) send(res, 500, { error: e.message }); else res.end();
  }
}

const pipeline = require('./pipeline');
const PASSWORD = process.env.APP_PASSWORD || '';
const authed = req => {
  if (!PASSWORD) return true;
  const a = Buffer.from(String(req.headers['x-app-password'] || '')), b = Buffer.from(PASSWORD);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
};

async function handleScript(req, res) {
  const { opts, llm } = await readJSON(req);
  if (!opts?.title) return send(res, 400, { error: 'Judul kosong' });
  send(res, 200, await pipeline.makeScript(opts, llm || {}));
}
async function handleJobStart(req, res) {
  const b = await readJSON(req);
  try { send(res, 200, { id: pipeline.startJob({ o: b.opts || {}, scenes: b.scenes, keys: b.keys || {} }) }); }
  catch (e) { send(res, e.code === 429 ? 429 : 400, { error: e.message }); }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      const ff = await new Promise(ok => { const p = spawn('ffmpeg', ['-version']); p.on('error', () => ok(false)); p.on('close', c => ok(c === 0)); });
      return send(res, 200, { ok: true, ffmpeg: ff, cloud: ff, auth: !!PASSWORD });
    }
    if (url.pathname.startsWith('/api/') && !authed(req)) return send(res, 401, { error: 'Password aplikasi salah atau kosong (isi di Settings)' });
    if (req.method === 'POST' && url.pathname === '/api/script') return await handleScript(req, res);
    if (req.method === 'POST' && url.pathname === '/api/jobs') return await handleJobStart(req, res);
    const jm = /^\/api\/jobs\/([a-f0-9]+)(\/video)?$/.exec(url.pathname);
    if (req.method === 'GET' && jm) {
      const job = pipeline.getJob(jm[1]); if (!job) return send(res, 404, { error: 'Job tidak ditemukan (mungkin sudah dihapus)' });
      if (!jm[2]) return send(res, 200, pipeline.pub(job));
      if (job.status !== 'done') return send(res, 409, { error: 'Video belum siap' });
      const st = fs.statSync(job.video);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': st.size, 'Content-Disposition': 'attachment; filename="arsip-misteri.mp4"' });
      return fs.createReadStream(job.video).pipe(res);
    }
    if (req.method === 'POST' && url.pathname === '/api/llm') return await handleLLM(req, res);
    if (req.method === 'POST' && url.pathname === '/api/tts') return await handleTTS(req, res);
    if (req.method === 'POST' && url.pathname === '/api/transcode') return await handleTranscode(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) { if (!res.headersSent) send(res, 500, { error: e.message }); else res.end(); }
}).listen(PORT, () => console.log(`ARsip MISTERI berjalan di http://localhost:${PORT}`));
