// One-line summary of a schedule's days, shared by the Schedules and Devices screens.
const SCHED_DAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// Compress a schedule's per-day windows into one line, merging consecutive days
// with identical hours: "Mon–Fri 08:00–18:00 · Sat–Sun closed".
export function summarizeDays(days) {
  const d = days || {};
  const win = day => {
    const v = d[day];
    return v && v.enabled && v.start && v.end ? `${v.start}–${v.end}` : null;
  };
  const parts = [];
  for (let i = 0; i < SCHED_DAY_ORDER.length; ) {
    const w = win(SCHED_DAY_ORDER[i]);
    let j = i;
    while (j + 1 < SCHED_DAY_ORDER.length && win(SCHED_DAY_ORDER[j + 1]) === w) j++;
    const label = j > i ? `${SCHED_DAY_ORDER[i]}–${SCHED_DAY_ORDER[j]}` : SCHED_DAY_ORDER[i];
    parts.push(w ? `${label} ${w}` : `${label} closed`);
    i = j + 1;
  }
  return parts.join(' · ');
}
