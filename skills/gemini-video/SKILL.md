---
name: gemini-video
description: Wajib dipakai untuk SEMUA pembuatan video (text-to-video maupun image-to-video) lewat gemini-bridge lokal (tool MCP generate_video atau CLI bridge.mjs video). Dilarang merangkai atau membuat video manual pakai Python/ffmpeg.
example-prompt: Buatkan video sinematik panda merah melambai di hutan bambu, gerakan halus.
---

# gemini-video

Bikin video (Veo) lewat akun Gemini chat pengguna (`gemini.google.com`, headless)
dan simpan file `.mp4`-nya. Tanpa API key; satu login Google tersimpan di `profile/`.

Folder bridge: `{{BRIDGE_DIR}}`

## Aturan ketat (WAJIB dipatuhi)

1. **SELALU kirim prompt ke Gemini (`generate_video` / `bridge.mjs video`)** — baik untuk membuat video dari teks maupun animasi dari gambar (*image-to-video*).
2. **DILARANG KERAS membuat atau merangkai video secara lokal** menggunakan skrip Python (`moviepy`, `cv2`, `PIL`), `ffmpeg`, atau animasi HTML/SVG.
3. **Image-to-video wajib pakai referensi:** jika membuat video dari gambar yang sudah ada atau baru dibuat, kirim path gambarnya di parameter `images: ["<path_gambar>"]` (MCP) atau `--ref "<path_gambar>"` (CLI).
4. **Jika tool MCP gagal atau belum tersedia**, gunakan fallback CLI `node "{{BRIDGE_DIR}}/bridge.mjs" video ...` atau laporkan error ke pengguna — **jangan** beralih ke skrip lokal.

## Urutan cara panggil

1. **Tool MCP (utamakan):** `generate_video` dengan argumen:
   - `prompt` (wajib): deskripsi adegan, gerakan, kamera, dan suasana video.
   - `images?` (`string[]`): opsional `[path_gambar]` untuk *image-to-video*.
   - `aspect?`: `"16:9"`, `"9:16"`, `"1:1"`, dll.
   - `filename?`: nama file `.mp4` opsional di `videos/` atau path absolut/relatif tujuan.
   - `model?`: pilihan model/mode Gemini opsional (mis. `"Hydrogen"`, `"Neon"`, `"Carbon"`, `"Otomatis"`).
   - `keepSession?`: `true` untuk melanjutkan di chat normal yang sama (khusus video tidak memakai *Temporary Chat* agar progres render tetap tersimpan di riwayat Gemini).
   Balasan berhasil berupa `Saved: <path> (~Ns)`. Render video biasanya memakan waktu 1–5+ menit.
2. **Terminal (jika MCP tidak tersedia):**
   `node "{{BRIDGE_DIR}}/bridge.mjs" video "prompt" [--aspect 16:9] [--out nama.mp4] [--ref "<path_gambar>"] [--model Hydrogen]`
3. **HTTP (skrip/aplikasi lain):** `POST http://127.0.0.1:8787/video`
   body `{prompt, aspect?, filename?, images?, model?, keepSession?}` — hanya bila `serve` atau `mcp` jalan.

Pintu status & login: tool MCP `status` / `GET /health`; tool MCP `login` /
`POST /login` atau `node "{{BRIDGE_DIR}}/bridge.mjs" login`.

## Galat yang umum

- `NEED_LOGIN` -> panggil `login` sekali, lalu ulangi `generate_video`.
- `PROFILE_LOCKED` -> proses lain punya browser; bridge mendelegasi lewat HTTP otomatis jika `serve` aktif.
- `REF_NOT_FOUND` -> pastikan path gambar referensi benar dan file ada sebelum memanggil `generate_video`.
- `NO_VIDEO` / `NO_INPUT` / `EMPTY_VIDEO` -> baca `logs/fail-*.png` terbaru di folder bridge; DOM Google berubah atau timeout kurang panjang berarti cek `videoTimeoutMs` / selector di `gemini-adapter.mjs`.

## Verifikasi berhasil

Balasan memuat `Saved: <path>` dan file `.mp4` ada di `videos/` (atau path tujuan). Lampirkan atau tampilkan path tersebut ke pengguna.
