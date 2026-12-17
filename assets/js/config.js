/*
  Finanx site configuration.

  ZAI_KEY lets every visitor use the assistant with one shared key. Paste the
  key between the quotes below to turn model answers on for everyone.

  Anything placed here ships inside the public bundle, so treat it as public:
  anyone who opens the site can read it. Use a dedicated key with the free
  model only, and rotate it if it leaks.
*/
export const ZAI_KEY = '';

/* Model is fixed to the free Z.AI tier. */
export const ZAI_MODEL = 'glm-4.7-flash';
