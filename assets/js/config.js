/*
  Finanx site configuration.

  ZAI_KEY lets every visitor use the assistant with one shared key. Paste the
  key between the quotes below to turn model answers on for everyone.

  Anything placed here ships inside the public bundle, so treat it as public:
  anyone who opens the site can read it. Use a dedicated key with the free
  model only, and rotate it if it leaks.
*/
export const ZAI_KEY = '3265d2e2777242b3a1ae166fe14b59a9.DyjA48Lno27lQfYf';

/*
  Add more keys to spread the free-tier rate limit. Each request starts at the
  next key in this list and falls back to the others if one is rate limited.
*/
export const ZAI_KEYS = ['4bb269686bdf4e65a50534b40356ca54.PXsKqH7dzIFgcegh','7202faaca13047d69b09e5cf84a24cc5.vCvw7sNDvrvvZhKM','46f18192753b4449838599ea30f21cd7.kaYEDW5TWDz9Bl7Z','21a57e64efb84e1aa7f4360aa215cffc.e0YvnFbzqPMFEEOu','6f5894b5ba76419198ba665ebc77cfaf.szGp32QoQDC7UgsJ','f8b49286aa094246ae996fddd8a8e78d.pEYhp5QYlg0cCqYi','668a4d1b68914a12889640df6f64490e.uZz6ZxXKjvSaepVF'];

/* Model is fixed to the free Z.AI tier. */
export const ZAI_MODEL = 'glm-4.7-flash';

/*
  Supabase project for accounts, cross-device preferences and the broker
  bridge. Only the publishable anon key belongs here; it is designed to be
  public and every table is protected by row level security. Broker secrets
  stay in the Supabase Edge Function and never enter this bundle.
*/
export const SUPABASE_URL = 'https://szhlznktnifbplctblwk.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_scjXRsj8qBWzHctPuSCj2A_WCmQMRyQ';
