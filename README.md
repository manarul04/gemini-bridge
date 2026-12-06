# gemini-bridge

Bridge lokal antara **akun Gemini chat** (`gemini.google.com`) dan **OpenBot / CLI** (termasuk OpenCode, skrip, atau terminal): membuat gambar secara *headless* lewat jalur belakang tanpa API key dan tanpa menyentuh UI Gemini.

- **Satu sesi login** tersimpan di `profile/` dan dipakai bersama oleh semua pintu (MCP, HTTP, CLI).
- **Browser default OS**: otomatis mengikuti browser default Windows (Chrome / Edge / Brave — berbasis Chromium).
- **Warm browser + idle timeout**: di mode `mcp` dan `serve`, browser tetap siap pakai agar request berikutnya lebih cepat, lalu otomatis ditutup setelah menganggur (`browserIdleMs`, default 3 menit).
- **Temporary Chat** (`temporaryChat: true`): otomatis mencoba masuk ke *Temporary Chat* sebelum mengirim prompt agar sidebar Gemini tidak penuh.
- **Fail-fast**: jika Gemini menolak prompt atau hanya membalas teks tanpa gambar, job langsung berhenti dengan pesan balasannya tanpa menunggu timeout penuh.

---

## 1. Instalasi Cepat

Prasyarat: **Node.js** (disarankan versi LTS) dan browser berbasis Chromium (Chrome / Edge / Brave).

```bash
git clone https://github.com/manarul04/gemini-bridge
cd gemini-bridge
npm install
node bridge.mjs login
```

Atau di Windows cukup jalankan **`setup.bat`** (menjalankan `npm install` → jendela `login` Google → 1 gambar tes).

Saat `node bridge.mjs login`, jendela browser akan terbuka. Login ke akun Google yang memiliki akses Gemini, lalu tunggu/tutup setelah masuk ke `gemini.google.com/app`. Sesi tersimpan di `profile/` dan tidak perlu diulang kecuali sesi kedaluwarsa.

Tes pertama dari terminal:
```bash
node bridge.mjs gen "Ilustrasi panda merah minum kopi di kafe, digital art" --aspect 16:9 --out tes.png
```
Hasil tersimpan di folder `images/`.

---

## 2. Pasang di OpenBot (Wajib)

Agar agent OpenBot bisa memanggil `generate_image`, `status`, dan `login` langsung di chat:

### A. Daftarkan MCP Server `gemini-bridge`
Di OpenBot (Pengaturan MCP / via agent dengan `openbot.save_mcp_server`), daftarkan server `stdio` berikut:
- **Name:** `gemini-bridge`
- **Transport:** `stdio`
- **Command:** `node` (atau path penuh `node.exe`)
- **Args:** `["<PATH_KE_FOLDER>/gemini-bridge/bridge.mjs", "mcp"]`
- **Working Directory:** `<PATH_KE_FOLDER>/gemini-bridge`
- **Enabled:** `true`

Tool MCP yang otomatis tersedia:
- `generate_image` (`prompt`, opsional `aspect` seperti `"1:1"`/`"16:9"`, opsional `filename`)
- `status` (cek antrean, status browser, dan gambar terakhir)
- `login` (buka jendela login Google jika sesi kedaluwarsa / `NEED_LOGIN`)

> **Catatan:** OpenBot otomatis menjalankan `bridge.mjs mcp` saat dibutuhkan (termasuk setelah restart PC) dan sekaligus membuka HTTP API lokal di port `8787`.

### B. Pasang Skill `gemini-image` (Disarankan)
Pasang skill `gemini-image` ke agent OpenBot (misalnya lewat `openbot.create_skill` atau salin ke `.agents/skills/gemini-image/SKILL.md` di workspace agent) agar agent tahu urutan pemanggilan MCP dan cara menangani galat (`NEED_LOGIN`, `NO_IMAGE`, `PROFILE_LOCKED`):

```markdown
---
name: gemini-image
description: Buat gambar lewat gemini-bridge lokal memakai tool MCP generate_image, CLI, atau HTTP API.
---

# gemini-image

Folder bridge: `<PATH_KE_FOLDER>/gemini-bridge`

1. Utamakan tool MCP `generate_image` (`prompt`, `aspect?`, `filename?`).
2. Alternatif terminal: `node bridge.mjs gen "prompt" [--aspect 16:9] [--out nama.png]`.
3. Alternatif HTTP: `POST http://127.0.0.1:8787/generate` `{prompt, aspect?, filename?}`.
4. Jika `NEED_LOGIN`, panggil `login` sekali lalu ulangi. Jika `NO_IMAGE`/`NO_INPUT`, cek `logs/fail-*.png` dan perbaiki selector di `gemini-adapter.mjs`.
5. Lampirkan file gambar hasil `Saved: <path>` ke chat.
```

---

## 3. Pakai di CLI & OpenCode

### A. Langsung dari Terminal / Skrip CLI
```bash
node <PATH_KE_FOLDER>/gemini-bridge/bridge.mjs gen "prompt gambar" --aspect 1:1 --out output.png
```

Daftar perintah lengkap:

| Perintah | Fungsi |
| --- | --- |
| `node bridge.mjs gen "prompt" [--aspect 16:9] [--out nama.png]` | Buat satu gambar dari terminal |
| `node bridge.mjs login` | Buka jendela browser untuk login Google sekali |
| `node bridge.mjs status` | Cek status bridge & browser |
| `node bridge.mjs serve [--port 8787]` | Jalankan HTTP API saja |
| `node bridge.mjs mcp [--port 8787] [--no-http]` | Jalankan server MCP (stdio) + HTTP API |

### B. Pasang sebagai MCP di OpenCode (`opencode.json`)
Tambahkan ke file konfigurasi `opencode.json` (global `~/.config/opencode/opencode.json` atau per-proyek):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "gemini-bridge": {
      "type": "local",
      "command": ["node", "C:/path/to/gemini-bridge/bridge.mjs", "mcp", "--no-http"],
      "enabled": true
    }
  }
}
```
*(Pakai `--no-http` bila OpenBot sudah memakai port `8787`, atau biarkan tanpa `--no-http` agar bisa berbagi antrean lewat HTTP.)*

### C. HTTP API (saat `serve` atau `mcp` aktif)
- `GET /health` — status antrean, browser, dan gambar terakhir.
- `GET /probe` — status login halaman Gemini (`in` / `signin` / `unknown`) + alasannya.
- `POST /generate` `{ "prompt": "...", "aspect": "16:9", "filename": "..." }` — balasan `{ "ok": true, "path": "..." }`.
- `POST /login` — buka jendela login Google.

---

## 4. Konfigurasi (`config.json`)

| Key | Default | Keterangan |
| --- | --- | --- |
| `url` | `https://gemini.google.com/app` | URL Gemini Web |
| `port` | `8787` | Port HTTP API lokal |
| `headless` | `true` | Jalankan browser tanpa jendela |
| `browserIdleMs` | `180000` | Tutup browser otomatis setelah idle (ms) pada mode `mcp`/`serve` |
| `temporaryChat` | `true` | Coba aktifkan *Temporary Chat* sebelum kirim prompt |
| `navTimeoutMs` | `60000` | Timeout navigasi halaman (ms) |
| `settleMs` | `3500` | Batas tunggu awal halaman siap (ms) |
| `genTimeoutMs` | `180000` | Batas tunggu generasi gambar (ms) |
| `loginWaitMs` | `1800000` | Batas tunggu jendela `login` (ms) |
| `browserPath` | *(kosong)* | Opsional: paksa path `chrome.exe` / `msedge.exe` / `brave.exe` |

Override lewat environment variable: `BRIDGE_BROWSER_PATH`, `BRIDGE_PORT`, `BRIDGE_HEADFUL=1`.

---

## 5. Diagnosis & Batasan

- **Gambar hasil:** `images/` (format `<waktu>_<slug>.png|jpg|webp`).
- **Screenshot error:** `logs/fail-*.png` (otomatis disimpan saat gagal menemukan input/gambar).
- **Perubahan DOM Google:** jika Google mengubah tampilan, selector hanya perlu disesuaikan di `gemini-adapter.mjs`.
- **Profil terpisah:** folder `profile/` terpisah dari profil browser harian agar tidak bentrok kunci file Windows dan enkripsi cookie.
- **File yang tidak ikut repo (`.gitignore`):** `node_modules/`, `profile/`, `images/`, `logs/`.
