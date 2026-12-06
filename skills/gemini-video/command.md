---
description: Buat video via gemini-bridge MCP (wajib kirim ke Gemini, dilarang merangkai video manual pakai Python/ffmpeg)
---

Permintaan video: $ARGUMENTS

ATURAN WAJIB:
- DILARANG membuat atau merangkai video secara lokal memakai Python (`moviepy`, `cv2`, `PIL`), `ffmpeg`, atau HTML/SVG.
- Semua pembuatan video (text-to-video maupun image-to-video) WAJIB dikirim ke Gemini melalui `generate_video` (atau CLI `bridge.mjs video`).
- Jika membuat video dari gambar yang ada di percakapan ini, WAJIB sertakan path gambar tersebut di parameter `images: ["<path_gambar>"]` (atau `--ref "<path_gambar>"` di CLI).

Langkah:
1. Panggil tool MCP `generate_video` dari `gemini-bridge` dengan `prompt` lengkap (isi `images: ["<path_gambar>"]` jika image-to-video, serta `aspect` / `model` jika disebut).
2. Jika tool MCP belum tersedia, jalankan lewat bash:
   `node "{{BRIDGE_DIR}}/bridge.mjs" video "$ARGUMENTS"` (tambahkan `--ref "<path_gambar>"` bila image-to-video).
3. Jika muncul `NEED_LOGIN`, panggil `login` lalu ulangi `generate_video`.
4. Laporkan path file `.mp4` hasil `Saved: <path>` ke pengguna.
