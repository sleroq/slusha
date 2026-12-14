admin-only = Perintah ini hanya untuk admin chat.
settings-button = Pengaturan
optout-done = Anda telah menonaktifkan pengiriman pesan baru Anda ke AI di chat ini.
optin-done = Anda telah mengaktifkan kembali pengiriman pesan Anda di chat ini.
budget-not-configured = tidak diatur
budget-status = Sisa batas mingguan:
    Anda: { $user }
    Chat: { $chat }
budget-user-exhausted = Batas mingguan Anda telah habis. Gunakan /budget untuk memeriksa status.
budget-chat-exhausted = Batas mingguan chat ini telah habis. Gunakan /budget untuk memeriksa status.
character-unavailable = Pemilihan karakter tidak tersedia.
character-none-found = Tidak ada karakter ditemukan.
character-search-error = Tidak dapat mencari di Chub.ai.
character-default-active = Karakter default aktif.
character-set-usage = Gunakan /character set <id>.
character-selected = Karakter dipilih: { $name }
character-select-error = Tidak dapat memilih karakter tersebut.
character-current = Karakter: { $name }
    Cari karakter di Chub.ai.
character-search-button = Cari
character-return-default = Kembali ke default
character-restore-button = Pulihkan { $name }
character-inline-help-title = Buka pencarian karakter dari sebuah chat
character-inline-help-text = Gunakan /character untuk mencari.
character-inline-header-title = Cari di Chub.ai
character-inline-header-text = Cari karakter di Chub.ai. Tambahkan /nsfw untuk hasil NSFW.
character-inline-header-desc = Tambahkan /nsfw untuk hasil NSFW
character-inline-error-title = Pencarian gagal
character-inline-empty-title = Tidak ada karakter ditemukan
character-inline-empty-text = Coba pencarian lain.
character-inline-next-title = Halaman berikutnya
character-inline-next-text = Lanjutkan pencarian di Chub.ai.
character-set-button = Pilih karakter
character-invalid-action = Tindakan tidak valid.
character-chat-not-found = Chat tidak ditemukan.
character-admin-only = Hanya admin chat yang dapat mengganti karakter.
character-default-selected = Karakter default dipilih.
character-user-restored-default = { $user } mengembalikan karakter default.
character-user-selected = { $user } memilih { $name }.
character-change-failed = Tidak dapat mengganti karakter.
language-usage = Gunakan /language ru, en, uk, pt, hi, atau id.
language-set = Bahasa: { $locale }
shell-admin-only = Hanya admin Slusha yang dapat mengubah pengaturan shell.
shell-usage = Gunakan /shell on atau /shell off.
shell-set = Shell: { $mode }.
hatemode-on = Hatemode aktif.
hatemode-off = Hatemode nonaktif.
lobotomy-confirm = Kirim /lobotomy confirm untuk mereset sesi dan menghapus file workspace chat.
lobotomy-reset-failed = Tidak dapat menghapus file workspace; sesi tidak direset.
session-reset = Sesi direset.
reply-failed = Tidak dapat membuat balasan. Silakan coba lagi.
reply-training-denied = OpenCode Go memblokir model ini karena model tersebut dilatih dengan data permintaan. Pilih model yang tidak ditandai sebagai pelatihan di pengaturan.
trace-usage = Balas salah satu pesan saya dengan /trace.
trace-missing = Tidak ada trace yang tercatat untuk balasan itu.
trace-unavailable = Tautan Langfuse tidak tersedia saat ini.
trace-pending = Menunggu trace muncul di Langfuse…
trace-timeout = Trace belum muncul di Langfuse. Coba /trace lagi nanti.
help = Perintah:
    /start — sapaan dan pengaturan (di chat pribadi)
    /help — tampilkan bantuan ini
    /character — lihat, cari, atau ganti karakter
    /budget — cek sisa batas mingguan
    /optout — berhenti mengirim pesan baru Anda ke AI di chat ini
    /optin — izinkan kembali pesan baru Anda

    Perintah admin:
    /language <ru|en|uk|pt|hi|id> — atur bahasa chat
    /hatemode — aktif/nonaktifkan hatemode
    /shell <on|off> — aktif/nonaktifkan shell (khusus admin Slusha)
    /forget — mulai konteks percakapan baru
    /lobotomy confirm — reset konteks dan hapus file workspace
business-connected = Slusha sekarang terhubung ke akun Telegram Business Anda dan akan membalas atas nama Anda di chat yang dipilih.

    Apa yang disimpan dan alasannya:
    • Pesan, suntingan, dan metadata lampiran di chat tersebut disimpan di basis data Slusha untuk menjaga konteks percakapan, mencari riwayat chat, dan menjalankan pengingat.
    • Setiap chat memiliki sesi dan ruang kerja sandbox terpisah (file dan catatan seperti ~/memory.md) serta menggunakan pengaturan chat pribadi Anda (model, prompt, karakter, bahasa).
    • Pesan dikirim ke penyedia model AI yang dikonfigurasi untuk menghasilkan balasan.
    • Pesan yang dihapus akan dihapus dari konteks aktif dan riwayat yang tersimpan.
    • Pelaporan trace (Langfuse) dinonaktifkan untuk chat bisnis — percakapan ini tidak dikirim ke Langfuse.

    Anda dapat membatasi chat atau memutuskan bot kapan saja di Pengaturan Telegram → Telegram Business → Chatbots.
business-connected-no-reply = Slusha terhubung ke akun Telegram Business Anda, tetapi izin membalas saat ini nonaktif, sehingga bot tidak akan membalas sampai Anda mengaktifkannya.

    Apa yang disimpan dan alasannya:
    • Pesan, suntingan, dan metadata lampiran di chat yang dipilih disimpan di basis data Slusha untuk menjaga konteks percakapan, mencari riwayat chat, dan menjalankan pengingat.
    • Setiap chat memiliki sesi dan ruang kerja sandbox terpisah (file dan catatan seperti ~/memory.md) serta menggunakan pengaturan chat pribadi Anda (model, prompt, karakter, bahasa).
    • Pesan dikirim ke penyedia model AI yang dikonfigurasi saat membalas.
    • Pesan yang dihapus akan dihapus dari konteks aktif dan riwayat yang tersimpan.
    • Pelaporan trace (Langfuse) dinonaktifkan untuk chat bisnis — percakapan ini tidak dikirim ke Langfuse.

    Anda dapat mengubah izin, membatasi chat, atau memutuskan bot kapan saja di Pengaturan Telegram → Telegram Business → Chatbots.
business-reply-enabled = Izin membalas kini aktif. Slusha akan menjawab atas nama Anda di chat Telegram Business yang dipilih.
business-reply-disabled = Izin membalas dinonaktifkan. Slusha tidak akan membalas di chat Telegram Business Anda sampai Anda mengaktifkannya kembali.
business-disconnected = Slusha telah diputuskan dari akun Telegram Business Anda dan tidak akan lagi membalas atas nama Anda.
