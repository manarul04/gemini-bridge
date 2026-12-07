---
description: Buat atau edit gambar via gemini-bridge MCP (wajib kirim ke Gemini, dilarang edit manual pakai Python/PIL)
---

Permintaan gambar/edit: $ARGUMENTS

ATURAN WAJIB:
- DILARANG mengedit, menggambar, atau menambah teks pada gambar secara lokal memakai Python (`PIL`/`Pillow`), ImageMagick, `ffmpeg`, atau HTML/SVG. Pengecualian: pembersihan background magenta (`#FF00FF`) jadi PNG transparan lewat `--transparent` / `transparent: true` / `clear-bg` milik gemini-bridge.
- Semua pembuatan gambar baru maupun pengeditan (termasuk tambah teks/judul/revisi) WAJIB dikirim ke Gemini melalui `generate_image` (atau CLI `bridge.mjs gen`).
- Jika ini adalah edit/revisi dari gambar yang baru dibuat di percakapan ini (atau dari file gambar yang disebut pengguna), WAJIB sertakan path gambar sebelumnya tersebut di parameter `images: ["<path_sebelumnya>"]` (atau `--ref "<path_sebelumnya>"` di CLI).
- Jika pengguna minta gambar transparan (ikon/stiker/sprite/aset), pakai `transparent: true` (atau `--transparent` di CLI). Jika tidak tersedia, minta Gemini menggambar di atas background magenta solid `#FF00FF` polos (tanpa bayangan/gradasi), lalu bersihkan dengan tool MCP `clear_background` atau `bridge.mjs clear-bg "<path_gambar>"`.

Langkah:
1. Panggil tool MCP `generate_image` dari `gemini-bridge` dengan `prompt` lengkap (isi `images: ["<path_sebelumnya>"]` jika mengedit gambar sebelumnya, serta `aspect` / `model` / `transparent: true` jika disebut).
2. Jika tool MCP belum tersedia, jalankan lewat bash:
   `node "{{BRIDGE_DIR}}/bridge.mjs" gen "$ARGUMENTS"` (tambahkan `--ref "<path_sebelumnya>"` bila mengedit gambar sebelumnya, `--transparent` bila minta transparan).
3. Untuk gambar berlatar magenta yang sudah ada: panggil tool MCP `clear_background` (`{input, filename?}`) atau `node "{{BRIDGE_DIR}}/bridge.mjs" clear-bg "<path_gambar>" [--out "<path_output>"]`.
4. Jika muncul `NEED_LOGIN`, panggil `login` lalu ulangi generate.
5. Laporkan dan ingat path file hasil `Saved: <path>` untuk revisi berikutnya.
