'use strict';
// The issuer key that signs phone certificates (docs/BLE-READER.md).
//   node scripts/mobile-issuer.js                   make a new key: prints the .env line and the reader commands
//   node scripts/mobile-issuer.js issuer_private.pem   use a key made by rf-wiegand-bridge tools/ble/issue.py init
// Put the MOBILE_ISSUER_KEY line in .env (never in git) and restart the API. Changing the key later
// means every phone must enrol again and every reader needs the new `issuer` command.
const fs = require('fs');
const crypto = require('crypto');
const mc = require('../lib/mobileCred');

const file = process.argv[2];
const key = file ? crypto.createPrivateKey(fs.readFileSync(file)) : mc.newIssuerKey();
const line = mc.issuerKeyLine(key);
mc.parseIssuerKey(line);   // refuses anything that is not P-256

console.log('# Add to .env (keep it secret; back it up):');
console.log(`MOBILE_ISSUER_KEY=${line}\n`);
console.log('# Then on each reader\'s serial console:');
console.log(`issuer ${mc.publicRaw(key).toString('hex')}`);
console.log(`site ${mc.config().siteId}`);
