// Where the real server lives. Empty string = same origin (the Node server
// serves this folder). On GitHub Pages it points at the hosted API; if that
// is unreachable the page runs the same engine in the browser instead.
export const API_BASE = location.hostname.endsWith('github.io') ? '' : '';
export const PAGES_FALLBACK_TO_SIM = location.hostname.endsWith('github.io');
