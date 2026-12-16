import { analyze } from './ml.js';

self.onmessage = (event) => {
  const { id, symbol, bars, fundamentals, prior } = event.data || {};
  try {
    const result = analyze(bars, fundamentals, prior);
    self.postMessage({ id, symbol, ok: true, result });
  } catch (error) {
    self.postMessage({ id, symbol, ok: false, error: String(error && error.message || error) });
  }
};
