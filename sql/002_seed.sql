-- AXSYS — example seed data (runs only on a fresh database volume)
-- Run AFTER 001_schema.sql. Gives a new install one admin, a few departments and
-- schedules, and one example C3-400 controller with four doors so the UI has
-- something to show. Edit or delete the example board in the UI, or replace this
-- file with your own site seed before the first `docker compose up`.
--
-- Door numbers are the physical relays (1-4 per controller).

USE axsys;

-- ── System users (bcrypt of 'password' — CHANGE IMMEDIATELY after first login)
INSERT INTO sys_users (username, password, full_name, role, email) VALUES
  ('admin', '$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi', 'System Admin', 'Admin', 'admin@example.com');

-- ── Departments (name · uid prefix for new people · ZK department number) ──
INSERT INTO departments (name, prefix, zk_number) VALUES
  ('Main Building', 'MB',  1),
  ('Staff',         'STF', 2),
  ('Contractors',   'CON', 3);

-- ── Schedules ──
INSERT INTO schedules (name, description, color, days) VALUES
  ('24 / 7', 'Unrestricted access', 'emerald',
   '{"Mon":{"enabled":true,"start":"00:00","end":"23:59"},"Tue":{"enabled":true,"start":"00:00","end":"23:59"},"Wed":{"enabled":true,"start":"00:00","end":"23:59"},"Thu":{"enabled":true,"start":"00:00","end":"23:59"},"Fri":{"enabled":true,"start":"00:00","end":"23:59"},"Sat":{"enabled":true,"start":"00:00","end":"23:59"},"Sun":{"enabled":true,"start":"00:00","end":"23:59"}}'),
  ('Business Hours', 'Mon–Fri 08:00–18:00', 'indigo',
   '{"Mon":{"enabled":true,"start":"08:00","end":"18:00"},"Tue":{"enabled":true,"start":"08:00","end":"18:00"},"Wed":{"enabled":true,"start":"08:00","end":"18:00"},"Thu":{"enabled":true,"start":"08:00","end":"18:00"},"Fri":{"enabled":true,"start":"08:00","end":"18:00"},"Sat":{"enabled":false,"start":"08:00","end":"18:00"},"Sun":{"enabled":false,"start":"08:00","end":"18:00"}}'),
  ('Extended Hours', 'Mon–Fri 06:00–22:00', 'sky',
   '{"Mon":{"enabled":true,"start":"06:00","end":"22:00"},"Tue":{"enabled":true,"start":"06:00","end":"22:00"},"Wed":{"enabled":true,"start":"06:00","end":"22:00"},"Thu":{"enabled":true,"start":"06:00","end":"22:00"},"Fri":{"enabled":true,"start":"06:00","end":"22:00"},"Sat":{"enabled":false,"start":"06:00","end":"22:00"},"Sun":{"enabled":false,"start":"06:00","end":"22:00"}}'),
  ('Contractor Hours', 'Daily 06:00–18:00', 'rose',
   '{"Mon":{"enabled":true,"start":"06:00","end":"18:00"},"Tue":{"enabled":true,"start":"06:00","end":"18:00"},"Wed":{"enabled":true,"start":"06:00","end":"18:00"},"Thu":{"enabled":true,"start":"06:00","end":"18:00"},"Fri":{"enabled":true,"start":"06:00","end":"18:00"},"Sat":{"enabled":true,"start":"06:00","end":"18:00"},"Sun":{"enabled":true,"start":"06:00","end":"18:00"}}');

-- ── Devices ──
-- Name, IP and serial MUST match the CONTROLLERS entry in .env (Name:IP:Port:Serial).
-- The serial is printed on the board sticker; this one is a placeholder.
INSERT INTO devices (name, ip, type, door_count, status, serial_number) VALUES
  ('Example Board', '192.168.1.201', 'C3-400', 4, 'offline', 'DGD0000000000000000');

-- ── Doors (device_id, then door_number = relay 1-4) ──
INSERT INTO doors (name, device_id, door_number) VALUES
  ('Front Door',   1, 1),
  ('Back Door',    1, 2),
  ('Car Park Gate', 1, 3),
  ('Plant Room',   1, 4);

-- ── Readers (one per door; adjust IPs/direction in the UI as needed) ──
INSERT INTO readers (name, device_id, door_id, reader_num, ip, direction) VALUES
  ('Front Door Reader',    1, 1, 1, NULL, 'in'),
  ('Back Door Reader',     1, 2, 2, NULL, 'in'),
  ('Car Park Gate Reader', 1, 3, 3, NULL, 'in'),
  ('Plant Room Reader',    1, 4, 4, NULL, 'in');

-- ── Wiegand formats ──
INSERT INTO wiegand_formats (name, bit_count, facility_bits, card_bits, is_default) VALUES
  ('26-bit Wiegand', 26, 0, 26, 1),
  ('34-bit Wiegand', 34, 0, 34, 0);

-- ── App parameters ──
INSERT INTO app_settings (setting_key, setting_value) VALUES
  ('duplicate_card_policy', 'reject'),
  ('wiegand_format_id', '1');
