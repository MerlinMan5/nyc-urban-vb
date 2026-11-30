// Real end-to-end check of the prefs storage: GitHub read, GitHub write, PREFS_KEY.
// The bot calls this once a day and records the result in state.json ("health").
import { checkHealth } from '../lib/store.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const h = await checkHealth();
  return res.status(h.ok ? 200 : 503).json(h);
}
