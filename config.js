// Online sync settings for Neshy Trading.
// The publishable (anon) key is designed to be public: the database only lets the
// signed-in shop account read or write (see supabase-setup.sql).
// NEVER put the secret / service_role key or the database password here.
window.NESHY_SYNC = {
  url: "https://udpzyqqmdsijzrqxmffm.supabase.co",
  anonKey: "sb_publishable_uz_KNyAnSnwGobZJDlPIsA_Ufx7zxPg",
  // false = Neshy only (today). true = one system for many shops (see MULTISHOP.md).
  multiShop: false
};
