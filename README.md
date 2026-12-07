# gemini-bridge

Bridge lokal antara **akun Gemini chat** (`gemini.google.com`) dan **OpenBot / CLI** (termasuk OpenCode, skrip, atau terminal): membuat gambar secara *headless* lewat jalur belakang tanpa API key dan tanpa menyentuh UI Gemini.

- **Satu sesi login** tersimpan di `profile/` dan dipakai bersama oleh semua pintu (MCP, HTTP, CLI).
- **Browser default OS**: otomatis mengikuti browser default Windows (Chrome / Edge / Brave — berbasis Chromium).
- **Warm browser + idle timeout**: di mode `mcp` dan `serve`, browser tetap siap pakai agar request berikutnya lebih cepat, lalu otomatis ditutup setelah menganggur (`browserIdleMs`, default 3 menit).
- **Temporary Chat untuk gambar** (`temporaryChat: true`): pembuatan gambar otomatis masuk ke *Temporary Chat* agar sidebar Gemini tidak penuh, sedangkan **video (`generate_video`) selalu memakai chat normal** supaya progres render tetap tersimpan di riwayat Gemini dan bisa dipantau langsung.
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
- `generate_image` (`prompt`, opsional `aspect`, `filename` termasuk path absolut/relatif, `images` untuk referensi edit, `model`, `keepSession`, `transparent` untuk PNG transparan)
- `generate_video` (`prompt`, opsional `aspect`, `filename`, `images` untuk *image-to-video*, `model`, `keepSession`)
- `clear_background` (`input`, opsional `filename` untuk membersihkan background magenta `#FF00FF` secara lokal menjadi PNG transparan)
- `status` (cek antrean, status browser, jumlah gambar & video)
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

1. Utamakan tool MCP `generate_image` (`prompt`, `aspect?`, `filename?`, `transparent?`).
2. Alternatif terminal: `node bridge.mjs gen "prompt" [--aspect 16:9] [--out nama.png] [--transparent]`.
3. Alternatif HTTP: `POST http://127.0.0.1:8787/generate` `{prompt, aspect?, filename?, transparent?}`.
4. Gambar transparan (ikon/stiker/sprite): pakai `--transparent` / `transparent: true`, atau prompt latar `#FF00FF` solid lalu `node bridge.mjs clear-bg "<path_gambar>" [--out "<path_output>"]`.
5. Jika `NEED_LOGIN`, panggil `login` sekali lalu ulangi. Jika `NO_IMAGE`/`NO_INPUT`, cek `logs/fail-*.png` dan perbaiki selector di `gemini-adapter.mjs`.
6. Lampirkan file gambar hasil `Saved: <path>` ke chat.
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
| `node bridge.mjs gen "prompt" [--aspect 16:9] [--out nama.png] [--ref img.png] [--model Hydrogen] [--keep-session] [--transparent]` | Buat/edit satu gambar dari terminal (`--transparent` pakai latar `#FF00FF` lalu hapus otomatis) |
| `node bridge.mjs clear-bg <file> [--out <output>]` | Hapus background magenta (`#FF00FF`) menjadi PNG transparan secara lokal |
| `node bridge.mjs video "prompt" [--aspect 16:9] [--out nama.mp4] [--ref img.png] [--model Hydrogen]` | Buat satu video (Veo) dari terminal |
| `node bridge.mjs login` | Buka jendela browser untuk login Google sekali |
| `node bridge.mjs status` | Cek status bridge & browser |
| `node bridge.mjs doctor` | Diagnostik browser, profil login, dan status pasang CLI |
| `node bridge.mjs serve [--port 8787]` | Jalankan HTTP API saja |
| `node bridge.mjs mcp [--port 8787] [--no-http]` | Jalankan server MCP (stdio) + HTTP API |

### B. Pasang Otomatis ke OpenCode & Berbagai CLI via `npm`
Dari folder `gemini-bridge`, jalankan satu perintah:

```bash
npm run install:cli
```

Perintah ini otomatis mendeteksi CLI yang terpasang di komputer Anda lalu memasang **MCP `gemini-bridge`** serta dua skill terpisah (**`gemini-image`** dan **`gemini-video`**):
- **OpenCode** (`~/.config/opencode/opencode.json`, skill `gemini-image` & `gemini-video`, plus slash command **`/gemini-image`** dan **`/gemini-video`** di `~/.config/opencode/commands/`)
- **Claude Code** (`~/.claude.json` + `~/.claude/skills/{gemini-image,gemini-video}/SKILL.md`)
- **Codex CLI** (`~/.codex/config.toml` + `~/.agents/skills/{gemini-image,gemini-video}/SKILL.md`)
- **Cursor** (`~/.cursor/mcp.json` + `~/.cursor/skills/{gemini-image,gemini-video}/SKILL.md`)
- **Gemini CLI** (`~/.gemini/settings.json` + `~/.gemini/skills/{gemini-image,gemini-video}/SKILL.md`)
- **Shared Agent Skills** (`~/.agents/skills/{gemini-image,gemini-video}/SKILL.md`) & **OpenBot Agents** (`~/OpenBot/Agents/*/.agents/skills/{gemini-image,gemini-video}/SKILL.md`)

Opsi tambahan:
```bash
npm run install:cli -- --target opencode,claude   # target tertentu saja
npm run install:cli -- --all                      # paksa pasang ke semua target
npm run install:cli -- --dry-run                  # cek perubahan tanpa menulis file
npm run uninstall:cli                             # lepas MCP + skill
```

Jika ingin konfigurasi manual di `opencode.json`:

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
*(Pakai `--no-http` bila OpenBot sudah memakai port `8787`, atau tambah `--with-http` saat `npm run install:cli` agar berbagi antrean lewat HTTP.)*

### C. HTTP API (saat `serve` atau `mcp` aktif)
- `GET /health` — status antrean, browser, dan gambar terakhir.
- `GET /probe` — status login halaman Gemini (`in` / `signin` / `unknown`) + alasannya.
- `POST /generate` `{ "prompt": "...", "aspect": "16:9", "filename": "...", "images": [...], "model": "...", "keepSession": false, "transparent": false }` — balasan `{ "ok": true, "path": "..." }`. Set `transparent: true` untuk PNG transparan (latar `#FF00FF` + `clear-bg` otomatis).
- `POST /video` `{ "prompt": "...", "aspect": "16:9", "filename": "...", "images": [...], "model": "...", "keepSession": false }` — balasan `{ "ok": true, "path": "..." }`.
- `POST /login` — buka jendela login Google.
- `POST /clear-bg` `{ "input": "...", "filename": "..." }` — hapus background magenta (`#FF00FF`) pada gambar yang sudah ada menjadi PNG transparan; balasan `{ "ok": true, "path": "..." }`.

---

## 4. Konfigurasi (`config.json`)

| Key | Default | Keterangan |
| --- | --- | --- |
| `url` | `https://gemini.google.com/app` | URL Gemini Web |
| `port` | `8787` | Port HTTP API lokal |
| `headless` | `true` | Jalankan browser tanpa jendela |
| `browserIdleMs` | `180000` | Tutup browser otomatis setelah idle (ms) pada mode `mcp`/`serve` |
| `temporaryChat` | `true` | Coba aktifkan *Temporary Chat* untuk gambar (video selalu pakai chat normal) |
| `navTimeoutMs` | `60000` | Timeout navigasi halaman (ms) |
| `settleMs` | `3500` | Batas tunggu awal halaman siap (ms) |
| `genTimeoutMs` | `180000` | Batas tunggu generasi gambar (ms) |
| `loginWaitMs` | `1800000` | Batas tunggu jendela `login` (ms) |
| `browserPath` | *(kosong)* | Opsional: paksa path `chrome.exe` / `msedge.exe` / `brave.exe` |

Override lewat environment variable: `BRIDGE_BROWSER_PATH`, `BRIDGE_PORT`, `BRIDGE_HEADFUL=1`.

---

## 5. Diagnosis & Batasan

- **Self-check:** `npm test` (alias `node check.mjs`) — assert-based check untuk logika ekstraksi DOM dan chroma-key magenta.
- **Gambar hasil:** `images/` (format `<waktu>_<slug>.png|jpg|webp`).
- **Screenshot error:** `logs/fail-*.png` (otomatis disimpan saat gagal menemukan input/gambar).
- **Perubahan DOM Google:** jika Google mengubah tampilan, selector hanya perlu disesuaikan di `gemini-adapter.mjs`.
- **Profil terpisah:** folder `profile/` terpisah dari profil browser harian agar tidak bentrok kunci file Windows dan enkripsi cookie.
- **File yang tidak ikut repo (`.gitignore`):** `node_modules/`, `profile/`, `images/`, `logs/`.
