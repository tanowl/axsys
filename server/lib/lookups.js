'use strict';
// Common single-row lookups shared by routes and libs.
const query = (...a) => require('../db').query(...a);

// A devices row by id, or null. `cols` limits the columns (a fixed list from code, never user input).
async function loadDevice(id, cols = 'id, name, ip, type') {
  return (await query(`SELECT ${cols} FROM devices WHERE id = ?`, [id]))[0] || null;
}

// A doors row by id with its controller as device_name / device_ip / device_type, or null.
// The controller fields are null for a door that has none (lib/drivers forDoor → null).
async function loadDoor(id) {
  return (await query(
    `SELECT d.*, dev.name AS device_name, dev.ip AS device_ip, dev.type AS device_type
       FROM doors d LEFT JOIN devices dev ON dev.id = d.device_id WHERE d.id = ?`, [id]))[0] || null;
}

module.exports = { loadDevice, loadDoor };
