// A board whose address was changed but which has not been saved as an AXSYS device yet (Board setup,
// step 4). Kept in this browser, so leaving the page doesn't lose it: { serial, ip, mac, doors }.
const KEY = 'axsys_board_setup';
export const loadPending = () => {
  try { const p = JSON.parse(localStorage.getItem(KEY)); return p && p.serial && p.ip ? p : null; } catch (_) { return null; }
};
export const savePending = p => {
  try { if (p) localStorage.setItem(KEY, JSON.stringify(p)); else localStorage.removeItem(KEY); } catch (_) { /* reminder only */ }
};
