# Security Notes

- **Public Z.AI key.** `assets/js/config.js` ships a shared Z.AI key in the public bundle. Anyone can read it. It is meant to be a dedicated, free-model-only key. Rotate it if abused, or replace it in your fork. Prefer your own key in Settings.
- **Your own keys** are in local storage. Any script on the same origin can read them. The app loads no third-party scripts, but treat shared or managed browsers with care and use restricted keys.
- **No secrets in the pipeline.** Workflows use only the built-in `GITHUB_TOKEN`.
- **Content.** News text is HTML-escaped when rendered. Chat output is rendered with escaping and ticker links only.
- **Reporting.** Open a private security advisory on GitHub for anything sensitive.
