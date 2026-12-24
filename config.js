// Online sync settings for Neshy Trading.
// Fill in the shop's Supabase project URL and its *anon / publishable* key.
// The anon key is designed to be public: the database only lets signed-in shop
// accounts read or write (see supabase-setup.sql). NEVER put the service_role key here.
window.NESHY_SYNC = {
  url: "",      // e.g. "https://abcdefghijk.supabase.co"
  anonKey: ""   // e.g. "eyJhbGciOi..." or "sb_publishable_..."
};
