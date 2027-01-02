'use strict';
// A board's own network address: read it, and change it. Used by the adapter for a board it is
// connected to, and by the board setup helper (boardSetup.js) for one it is not.
//
// The board stores a new address at once but keeps answering on the old one until it is restarted
// (confirmed on a C3-400, AC Ver 5.4.3.2001, 2027-01-02).

const ID_PARAMS = ['~SerialNumber', '~DeviceName', 'FirmVer', 'LockCount', 'IPAddress', 'GATEIPAddress', 'NetMask'];

const ipToInt = ip => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m || m.slice(1).some(n => Number(n) > 255 || (n.length > 1 && n[0] === '0'))) return null;
  return m.slice(1).reduce((a, n) => a * 256 + Number(n), 0);
};
const intToIp = n => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.');
// '255.255.255.0' → 24; null if it is not a mask.
const maskBits = mask => {
  const n = ipToInt(mask);
  if (n == null) return null;
  const bits = n.toString(2).padStart(32, '0');
  return /^1+0+$/.test(bits) ? bits.indexOf('0') : null;
};
const sameNet = (a, b, bits) => Math.floor(ipToInt(a) / 2 ** (32 - bits)) === Math.floor(ipToInt(b) / 2 ** (32 - bits));
const isPrivate = ip => ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].some(c => { const [n, b] = c.split('/'); return ipToInt(ip) != null && sameNet(ip, n, Number(b)); });

// Why { ip, mask, gateway } can't be a board's address, or null when it can.
function addressProblem({ ip, mask, gateway }) {
  if (!isPrivate(ip)) return `${ip || 'The new address'} is not a private network address`;
  const bits = maskBits(mask);
  if (bits == null || bits < 16 || bits > 30) return `${mask || 'The subnet mask'} is not a usable subnet mask`;
  if (ipToInt(gateway) == null || !sameNet(ip, gateway, bits)) return `The gateway ${gateway || ''} is not on the same network as ${ip}`;
  if (gateway === ip) return 'The board and the gateway can\'t have the same address';
  const host = ipToInt(ip) % 2 ** (32 - bits);
  if (host === 0 || host === 2 ** (32 - bits) - 1) return `${ip} is not an address a board can have`;
  return null;
}

// Who the connected board is, from the board itself.
async function readIdentity(board) {
  const p = await board.readParams(ID_PARAMS);
  if (!p['~SerialNumber']) throw new Error('the board did not give its serial number');
  return { serial: p['~SerialNumber'], model: p['~DeviceName'] || null, firmware: p.FirmVer || null, doors: Number(p.LockCount) || null,
    ip: p.IPAddress || null, gateway: p.GATEIPAddress || null, mask: p.NetMask || null };
}

// Store a new address on the connected board, but only if it is the board with this serial.
// Resolves once the board reads back the new values; it uses them after a restart.
async function changeAddress(board, { serial, ip, mask, gateway }) {
  const problem = addressProblem({ ip, mask, gateway });
  if (problem) throw new Error(problem);
  const before = await readIdentity(board);
  if (!serial || before.serial !== serial) throw new Error(`this is board ${before.serial}, not ${serial || 'the one chosen'}: nothing was changed`);
  if (!await board.setDoorOptions({ IPAddress: ip, GATEIPAddress: gateway, NetMask: mask })) throw new Error('the board refused the new address');
  const after = await readIdentity(board);
  if (after.ip !== ip || after.gateway !== gateway || after.mask !== mask) throw new Error(`the board still has ${after.ip} stored: the new address did not take`);
  return { before, after };
}

module.exports = { readIdentity, changeAddress, addressProblem, ipToInt, intToIp, maskBits, sameNet, isPrivate };
