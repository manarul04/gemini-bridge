---
description: Buat atau edit gambar via gemini-bridge MCP (wajib kirim ke Gemini, dilarang edit manual pakai Python/PIL)
---

Permintaan gambar/edit: $ARGUMENTS

ATURAN WAJIB:
- DILARANG mengedit, menggambar, atau menambah teks pada gambar secara lokal memakai Python (`PIL`/`Pillow`), ImageMagick, `ffmpeg`, atau HTML/SVG.
- Semua pembuatan gambar baru maupun pengeditan (termasuk tambah teks/judul/revisi) WAJIB dikirim ke Gemini melalui `generate_image` (atau CLI `bridge.mjs gen`).
- Jika ini adalah edit/revisi dari gambar yang baru dibuat di percakapan ini (atau dari file gambar yang disebut pengguna), WAJIB sertakan path gambar sebelumnya tersebut di parameter `images: ["<path_sebelumnya>"]` (atau `--ref "<path_sebelumnya>"` di CLI).

Langkah:
1. Panggil tool MCP `generate_image` dari `gemini-bridge` dengan `prompt` lengkap (isi `images: ["<path_sebelumnya>"]` jika mengedit gambar sebelumnya, serta `aspect` / `model` jika disebut).
2. Jika tool MCP belum tersedia, jalankan lewat bash:
   `node "{{BRIDGE_DIR}}/bridge.mjs" gen "$ARGUMENTS"` (tambahkan `--ref "<path_sebelumnya>"` bila mengedit gambar sebelumnya).
3. Jika muncul `NEED_LOGIN`, panggil `login` lalu ulangi generate.
4. Laporkan dan ingat path file hasil `Saved: <path>` untuk revisi berikutnya.
