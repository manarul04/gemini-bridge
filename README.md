# gemini-bridge

Bridge lokal antara **akun Gemini chat** dan **OpenBot**: bikin gambar dari
jalur belakang (headless), tanpa API key, tanpa sentuh UI Gemini.

Satu login Google di satu profil browser (`profile/`), dipakai semua pintu.
Browser: Chrome / Edge / Brave — mengikuti **browser default** sistem;
Chromium-based saja (playwright-core tidak membawa Firefox/WebKit).
Satu antrean kerja (job queue) supaya permintaan tidak bertabrakan.

## Pintu (semua menuju antrean yang sama)

| Perintah | Fungsi |
| --- | --- |
| `node bridge.mjs gen "prompt" [--aspect 16:9] [--out nama.png]` | satu gambar dari terminal |
| `node bridge.mjs login` | buka jendela, login Google sekali |
| `node bridge.mjs status` | status bridge |
| `node bridge.mjs serve [--port 8787]` | HTTP API saja |
| `node bridge.mjs mcp [--port 8787] [--no-http]` | server MCP (untuk OpenBot) + HTTP API |

HTTP API (kalau `serve` atau `mcp` jalan):

- `GET /health` — status antrean, browser, gambar terakhir.
- `GET /probe` — status login halaman Gemini (`in` / `signin` / `unknown`) + alasannya.
- `POST /generate` `{prompt, aspect?, filename?}` — balasan `{ok, path}`.
- `POST /login` — buka jendela login.

Tool MCP yang muncul di OpenBot: `generate_image`, `login`, `status`.

## Pakai pertama kali

1. `node bridge.mjs login` — jendela Edge terbuka; login Google seperti biasa.
   Sesi tersimpan di `profile/`, tidak perlu ulang.
2. `node bridge.mjs gen "Deskripsi gambar di sini"` — gambar tersimpan di `images/`.

Kalau OpenBot yang dipakai: server MCP `gemini-bridge` sudah terdaftar;
tool `generate_image` otomatis tersedia untuk agen (mulai turn berikutnya).

## Install di PC lain

1. Pasang **Node.js** (nodejs.org, versi LTS).
2. `git clone https://github.com/manarul04/gemini-bridge` — atau salin folder
   ini (termasuk `node_modules/` kalau PCtarget offline).
3. Double-click **`setup.bat`** — menjalankan `npm install`, lalu `login`
   (sekali, sesi tersimpan di `profile/`), lalu satu gambar tes.
   Manual: `npm install` lalu `node bridge.mjs login`.
4. Browser ikut **default Windows** (Chrome/Edge/Brave). Memaksa browser
   tertentu: `browserPath`/`edgePath` di `config.json` atau env
   `BRIDGE_BROWSER_PATH`.
5. Pakai lewat OpenBot di PC itu: daftarkan MCP server `gemini-bridge`
   (command `node <folder>/bridge.mjs mcp`) dan pasang skill `gemini-image`.

`profile/`, `images/`, `logs/`, `node_modules/` tidak ikut repo — folder
dibuat sendiri saat pertama jalan.

## Hasil dan diagnosis

- Gambar: `images/` (nama `<waktu>_<slug>.png|jpg|webp`).
- Screenshot kegagalan: `logs/fail-*.png` — lihat ini kalau selector DOM berubah.

## Konfigurasi

`config.json`: `browserPath`/`edgePath` (opsional — kosong = ikuti browser
default; Chrome/Edge/Brave saja), `url`, `port`, `headless`, `profileDir`,
`imagesDir`, `logsDir`, timeout navigasi/generate/login.
Override environment: `BRIDGE_BROWSER_PATH`, `BRIDGE_PORT`, `BRIDGE_HEADFUL=1`.

## Batasan yang diketahui

- Otomasi halaman web konsumen: perubahan DOM Google bisa memutus selector
  (perbaikan cukup di `gemini-adapter.mjs`). CAPTCHA/anti-bot kadang muncul;
  selesaikan di jendela saat `login`.
- `--aspect` hanya tips yang ditempel ke prompt; model gambar mengikuti
  antarmuka akun (tidak bisa dipilih dari sini).
- Kalau beberapa proses bridge jalan bersamaan: browser ditutup setelah tiap
  job (profil tidak terkunci lama); proses yang terkunci menunggu ulang ~45
  detik; proses tanpa port HTTP mendelegasi job ke pemilik port (otomatis).