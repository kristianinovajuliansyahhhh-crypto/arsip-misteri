# ARsip MISTERI – studio video AI otomatis

Dua cara memakai:

## A. Cloud (disarankan, bisa dari HP)
Pasang di server dengan FFmpeg (Dockerfile + render.yaml sudah disiapkan). Buka link server dari HP:
1. Settings: isi ElevenLabs key + Voice ID, LLM key, fal.ai key, dan password aplikasi.
2. Langkah 1-4 untuk judul, gaya, karakter, subtitle, watermark. Langkah 2: buat naskah, edit teks dan prompt visual.
3. Langkah 5: pilih Hemat/Premium → Mulai Produksi → unduh MP4 + salin paket SEO.

Hemat   = gambar AI (fal-ai/flux/schnell) + zoom/pan + transisi.
Premium = gambar AI → video AI (fal-ai/kling-video/... image-to-video). Jauh lebih mahal.
Model bisa diganti: env FAL_IMAGE_MODEL, FAL_VIDEO_MODEL.

## B. Lokal
    node server.js   # butuh Node 18+ dan FFmpeg; buka http://localhost:3000

## Env
- PORT (default 3000)
- APP_PASSWORD (sangat disarankan di server publik)
- FAL_IMAGE_MODEL, FAL_VIDEO_MODEL, SUB_FONT

## Keamanan & biaya
- API key dikirim dari browser per-permintaan, hanya ada di memori server selama job, tidak ditulis ke disk.
- Satu job berjalan satu per satu. File hasil dihapus otomatis setelah 3 jam: unduh segera.
- Biaya ElevenLabs & fal.ai ditagihkan ke akun Anda. Coba 30 detik dulu.
- Musik: opsional, buat folder bgm/ berisi file bebas royalti. Jika tidak ada, server membuat drone misteri sendiri.
