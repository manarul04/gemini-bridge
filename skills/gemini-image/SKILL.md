---
name: gemini-image
description: Wajib dipakai untuk SEMUA pembuatan dan pengeditan gambar (buat baru, tambah teks/judul, ubah gaya, revisi gambar sebelumnya) lewat gemini-bridge lokal (tool MCP generate_image atau CLI bridge.mjs). Dilarang mengedit atau menggambar manual pakai Python/PIL/SVG.
example-prompt: Buatkan gambar ilustrasi red panda membaca buku di tengah hujan, gaya digital art.
---

# gemini-image

Bikin atau edit gambar lewat akun Gemini chat pengguna (`gemini.google.com`, headless)
dan simpan filenya. Tanpa API key; satu login Google tersimpan di `profile/`.

Folder bridge: `{{BRIDGE_DIR}}`

## Aturan ketat (WAJIB dipatuhi)

1. **SELALU kirim prompt ke Gemini (`generate_image` / `bridge.mjs gen`)** — baik untuk membuat gambar baru **maupun** mengedit gambar (menambah teks/judul/logo, mengubah warna, mengganti objek, memotong/rekomposisi, atau membuat variasi).
2. **DILARANG KERAS mengedit atau menggambar secara lokal** menggunakan skrip Python (`PIL`/`Pillow`, `matplotlib`, `cv2`), ImageMagick, `ffmpeg`, HTML/SVG/Canvas, atau library grafis apa pun. Jangan pernah mengakali tugas edit gambar dengan overlay teks via kode. **Pengecualian:** pembersihan background magenta (`#FF00FF`) secara lokal untuk menghasilkan PNG transparan lewat mekanisme `gemini-bridge` (`--transparent` / `transparent: true` / `clear-bg`).
3. **Edit / revisi gambar sebelumnya wajib pakai referensi:** selalu ingat path file gambar yang baru saja dibuat atau diberikan pengguna (`Saved: <path>`), lalu kirimkan path tersebut sebagai referensi di parameter `images: ["<path_sebelumnya>"]` (MCP) atau `--ref "<path_sebelumnya>"` (CLI) bersama prompt instruksi editnya.
4. **Jika tool MCP gagal atau belum tersedia**, gunakan fallback CLI `node "{{BRIDGE_DIR}}/bridge.mjs" gen ...` atau laporkan error ke pengguna — **jangan** beralih ke skrip Python/PIL.

## Urutan cara panggil

1. **Tool MCP (utamakan):** `generate_image` dengan argumen:
   - `prompt` (wajib): deskripsi lengkap gambar baru atau instruksi edit.
   - `images?` (`string[]`): wajib diisi `[path_gambar_sebelumnya]` saat mengedit/merevisi gambar yang sudah ada.
   - `aspect?`: `"1:1"`, `"16:9"`, `"9:16"`, dll.
   - `filename?`: nama file output opsional di `images/` atau path absolut/relatif tujuan.
   - `model?`: pilihan model/mode Gemini opsional (mis. `"Hydrogen"`, `"Neon"`, `"Carbon"`, `"Otomatis"`).
   - `keepSession?`: `true` untuk melanjutkan revisi berantai di *Temporary Chat* yang sama.
   - `transparent?` (`boolean`): `true` untuk hasil PNG transparan — bridge menambahkan instruksi latar `#FF00FF` solid lalu membersihkan background magenta di lokal.
   Balasan berhasil berupa `Saved: <path> (~Ns)`.
2. **Terminal (jika MCP tidak tersedia):**
   `node "{{BRIDGE_DIR}}/bridge.mjs" gen "prompt" [--aspect 16:9] [--out nama.png] [--ref "<path_gambar>"] [--model Hydrogen] [--keep-session] [--transparent]`
3. **HTTP (skrip/aplikasi lain):** `POST http://127.0.0.1:8787/generate`
   body `{prompt, aspect?, filename?, images?, model?, keepSession?, transparent?}` — hanya bila `serve` atau `mcp` jalan.

Hapus background magenta (`#FF00FF`) pada gambar yang sudah ada: tool MCP
`clear_background` (`{input, filename?}`), CLI `node "{{BRIDGE_DIR}}/bridge.mjs" clear-bg "<path_gambar>" [--out "<path_output>"]`,
atau `POST http://127.0.0.1:8787/clear-bg` body `{input, filename?}`.

Pintu status & login: tool MCP `status` / `GET /health`; tool MCP `login` /
`POST /login` atau `node "{{BRIDGE_DIR}}/bridge.mjs" login` (buka jendela headful sekali untuk
sign-in Google; sesi tersimpan, tidak perlu ulang).

## Gambar Transparan (Background Magenta + Clear Local)

Gemini tidak menghasilkan alpha transparan langsung. Untuk permintaan gambar/ikon/sprite/stiker/aset game transparan, gambar di atas background magenta solid (`#FF00FF`) lalu hapus background-nya secara lokal menjadi RGBA PNG.

**Cara 1 (utamakan / otomatis):** set `transparent: true` di `generate_image` (MCP) atau tambahkan `--transparent` di `bridge.mjs gen`. Bridge otomatis menambahkan instruksi latar `#FF00FF` solid tanpa bayangan/gradasi, lalu membersihkan background magenta di lokal dan menyimpan PNG transparan.

**Cara 2 (manual 2 langkah):** jika MCP aktif belum mendukung `transparent`, atau untuk membersihkan file berlatar magenta yang sudah ada:
1. Kirim prompt ke Gemini agar menggambar objek di atas latar belakang magenta solid polos (`#FF00FF`, tanpa bayangan/gradasi/checkerboard).
2. Bersihkan background magenta secara lokal (salah satu pintu): tool MCP `clear_background` (`{input, filename?}`), CLI `node "{{BRIDGE_DIR}}/bridge.mjs" clear-bg "<path_gambar>" [--out "<path_output>"]`, atau HTTP `POST http://127.0.0.1:8787/clear-bg` body `{input, filename?}`.

## Galat yang umum

- `NEED_LOGIN` -> panggil `login` sekali, lalu ulangi generate.
- `PROFILE_LOCKED` -> proses lain punya browser; bridge mendelegasi lewat HTTP otomatis, tidak perlu aksi.
- `REF_NOT_FOUND` -> pastikan path gambar referensi benar dan file ada sebelum memanggil `generate_image`.
- `NO_IMAGE` / `NO_INPUT` / `UPLOAD_FAILED` -> baca `logs/fail-*.png` terbaru di folder bridge; DOM Google berubah berarti selector diperbaiki di `gemini-adapter.mjs` (jangan beralih ke Python/PIL).

## Verifikasi berhasil

Balasan memuat `Saved: <path>` dan file ada di `images/`. Catat path tersebut untuk dipakai lagi sebagai `images` jika pengguna meminta revisi berikutnya, lalu lampirkan atau tampilkan path-nya ke pengguna.
