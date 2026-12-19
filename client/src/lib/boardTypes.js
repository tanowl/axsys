// Controller models and what each can do, as the server defines them (server/lib/boardTypes.js,
// served at GET /api/devices/types). Screens ask this instead of comparing type strings, so a new
// model shows up in the pickers and gets the right buttons without touching the UI.
//
//   const bt = useBoardTypes();
//   bt.supports(dev.type, 'replace')     - show the Replace board button?
//   bt.isZk(dev.type)                    - a ZKTeco C3 board?
//   bt.offered(currentType)              - models for the Type dropdown
//   bt.ready                             - false until the list has loaded
import { useEffect, useState } from 'react';
import { devices as devApi } from '../api.js';

let cache = null;
let inflight = null;

export function loadBoardTypes() {
  if (cache) return Promise.resolve(cache);
  if (!inflight) {
    inflight = devApi.types()
      .then(list => { cache = Array.isArray(list) ? list : []; return cache; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

const norm = t => String(t == null ? '' : t).trim().toUpperCase();

export function boardTypeHelpers(list) {
  const byType = new Map((list || []).map(t => [t.type, t]));
  const info = type => byType.get(norm(type)) || null;
  const supports = (type, feature) => !!info(type)?.features.includes(feature);
  return {
    ready: !!list,
    list: list || [],
    info,
    supports,
    isZk: type => info(type)?.family === 'zkteco',
    // Supported models, plus the device's own model when editing one AXSYS no longer offers.
    offered: (current = null) => (list || []).filter(t => t.supported || t.type === norm(current)),
    // Devices whose model has a feature, plus the device `keepId` (the one already assigned
    // when editing) so an older link to another model stays visible instead of vanishing.
    withFeature: (devices, feature, keepId = null) => {
      const all = devices || [];
      const out = all.filter(d => supports(d.type, feature));
      if (keepId && !out.some(d => Number(d.id) === Number(keepId))) {
        const cur = all.find(d => Number(d.id) === Number(keepId));
        if (cur) out.push(cur);
      }
      return out;
    },
  };
}

export function useBoardTypes() {
  const [list, setList] = useState(cache);
  useEffect(() => {
    if (!cache) loadBoardTypes().then(setList).catch(() => {});
  }, []);
  return boardTypeHelpers(list);
}
