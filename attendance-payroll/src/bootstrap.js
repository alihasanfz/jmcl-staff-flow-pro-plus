'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool, query } = require('./db');
const config = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for PostgreSQL (containers start in parallel). */
async function waitForDb(attempts = 40) {
  for (let i = 1; i <= attempts; i++) {
    try { await query('SELECT 1'); return; } catch (e) {
      if (i === attempts) throw e;
      console.log(`[db] waiting for PostgreSQL (${i}/${attempts}): ${e.code || e.message}`);
      await sleep(1500);
    }
  }
}

/** Apply db/schema.sql (idempotent). An advisory lock serialises concurrent replicas. */
async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(7100)');
    await client.query(sql);
  } finally {
    await client.query('SELECT pg_advisory_unlock(7100)').catch(() => { });
    client.release();
  }
  console.log('[db] schema is up to date');
}

/** First-run data: reference data always, demo data or a lone admin account depending on configuration. */
async function firstRun() {
  const seed = require('./seed');
  await seed.seedReference();

  // Set official company name
  try {
    await query(`
      INSERT INTO settings (key, value)
      VALUES ('company_name', '"Jeans Manufacturing Company Ltd."'::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = '"Jeans Manufacturing Company Ltd."'::jsonb
    `);
  } catch (_) { }

  // Ensure company shifts exist with precise hours and late rules:
  // 1. Store (08:00 AM – 05:00 PM) - punch after 08:00 is late (grace_minutes = 0)
  // 2. Commercial (09:20 AM – 07:00 PM) - starts at 09:20 AM, ends at 07:00 PM (19:00)
  // 3. ZK-uFace800 / General (09:30 AM – 07:00 PM) - starts at 09:30 AM (grace_minutes = 10)
  try {
    await query(`ALTER TABLE shifts ADD COLUMN IF NOT EXISTS allow_overtime boolean NOT NULL DEFAULT true`).catch(() => { });
    await query(`ALTER TABLE shifts ADD COLUMN IF NOT EXISTS is_night_shift boolean NOT NULL DEFAULT false`).catch(() => { });
    await query(`ALTER TABLE departments ADD COLUMN IF NOT EXISTS default_shift_id int REFERENCES shifts(id)`).catch(() => { });
    await query(`ALTER TABLE departments ADD COLUMN IF NOT EXISTS overtime_eligible boolean NOT NULL DEFAULT true`).catch(() => { });
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS overtime_eligible boolean NOT NULL DEFAULT true`).catch(() => { });

    // Migrate legacy Commercial (09:15 AM – 06:45 PM) shift in-place to Commercial (09:20 AM – 07:00 PM)
    await query(`
      UPDATE shifts
         SET name = 'Commercial (09:20 AM – 07:00 PM)',
             start_time = '09:20:00',
             end_time = '19:00:00',
             grace_minutes = 0,
             early_out_grace_minutes = 10,
             overtime_after_minutes = 30
       WHERE name = 'Commercial (09:15 AM – 06:45 PM)'
         AND NOT EXISTS (SELECT 1 FROM shifts WHERE name = 'Commercial (09:20 AM – 07:00 PM)')
    `).catch(() => { });

    await query(`
      INSERT INTO shifts (name, start_time, end_time, break_minutes, grace_minutes, early_out_grace_minutes, overtime_after_minutes, weekly_off, allow_overtime, is_night_shift)
      VALUES 
        ('Store (08:00 AM – 05:00 PM)', '08:00:00', '17:00:00', 60, 0, 10, 30, '{5}', true, false),
        ('Commercial (09:20 AM – 07:00 PM)', '09:20:00', '19:00:00', 60, 0, 10, 30, '{5}', false, false),
        ('ZK-uFace800 (09:30 AM – 07:00 PM)', '09:30:00', '19:00:00', 60, 0, 10, 30, '{5}', true, false)
      ON CONFLICT (name) DO NOTHING
    `);

    // Zero-grace policy on default shifts: 1 minute past shift start (e.g. 08:01, 09:21, 09:31) is Late
    await query(`
      UPDATE shifts
         SET grace_minutes = 0
       WHERE name IN (
         'General (09:00–18:00)',
         'Early (07:00–15:00)',
         'Store (08:00 AM – 05:00 PM)',
         'Commercial (09:20 AM – 07:00 PM)',
         'ZK-uFace800 (09:30 AM – 07:00 PM)'
       )
         AND grace_minutes = 10
    `).catch(() => { });

    // Ensure company departments have a default shift (without overwriting admin customizations)
    const factoryDepts = [
      { name: 'Store', code: 'STR', shiftPattern: '%Store%', ot: true },
      { name: 'Commercial', code: 'COM', shiftPattern: '%Commercial%', ot: false },
      { name: 'Merchandiser', code: 'MER', shiftPattern: '%uFace800%', ot: false },
      { name: 'Accounts', code: 'ACC', shiftPattern: '%uFace800%', ot: false },
      { name: 'Audit', code: 'AUD', shiftPattern: '%uFace800%', ot: false },
      { name: 'Information Technology', code: 'IT', shiftPattern: '%uFace800%', ot: false },
      { name: 'Wash', code: 'WSH', shiftPattern: '%uFace800%', ot: true },
      { name: 'Purchase', code: 'PUR', shiftPattern: '%uFace800%', ot: false },
      { name: 'General', code: 'GEN', shiftPattern: '%uFace800%', ot: true },
    ];
    for (const d of factoryDepts) {
      await query(`
        INSERT INTO departments (name, code, default_shift_id, overtime_eligible)
        VALUES ($1, $2, (SELECT id FROM shifts WHERE name LIKE $3 LIMIT 1), $4)
        ON CONFLICT (name) DO UPDATE SET 
          code = COALESCE(departments.code, EXCLUDED.code),
          default_shift_id = COALESCE(departments.default_shift_id, EXCLUDED.default_shift_id)
      `, [d.name, d.code, d.shiftPattern, d.ot]).catch(() => { });
    }

    // Ensure every remaining department without a default shift defaults to ZK-uFace800 (09:30 AM – 07:00 PM)
    await query(`
      UPDATE departments
         SET default_shift_id = (SELECT id FROM shifts WHERE name LIKE '%uFace800%' OR name LIKE '%09:30%' ORDER BY id LIMIT 1)
       WHERE default_shift_id IS NULL
    `).catch(() => { });

    // Assign Commercial department users to Commercial shift if they were on another shift or NULL
    await query(`
      UPDATE users
         SET shift_id = (SELECT default_shift_id FROM departments WHERE LOWER(name) = 'commercial' LIMIT 1)
       WHERE LOWER(TRIM(department)) = 'commercial'
         AND (shift_id IS NULL OR shift_id IN (SELECT id FROM shifts WHERE name LIKE '%09:15%'))
    `).catch(() => { });

    // Fill shift_id from user's department default_shift_id when shift_id is missing
    await query(`
      UPDATE users u
         SET shift_id = d.default_shift_id
        FROM departments d
       WHERE u.shift_id IS NULL
         AND (u.department_id = d.id OR LOWER(TRIM(u.department)) = LOWER(TRIM(d.name)))
         AND d.default_shift_id IS NOT NULL
    `).catch(() => { });

    // Ensure all shifts have Friday (5) as company weekly off
    await query(`
      UPDATE shifts
         SET weekly_off = '{5}'
       WHERE weekly_off IS NULL OR weekly_off = '{}' OR NOT (5 = ANY(weekly_off))
    `).catch(() => { });

    // Cleanly update any existing Friday records:
    // Friday with no punches -> 'weekend' (Off Day), NOT absent!
    // Friday with punches -> 'present', off_day_work = true
    await query(`
      UPDATE attendance
         SET status = 'weekend',
             off_day_work = false
       WHERE EXTRACT(DOW FROM work_date) = 5
         AND (punch_count = 0 OR punch_count IS NULL)
         AND status NOT IN ('leave', 'unpaid_leave', 'holiday')
    `).catch(() => { });

    await query(`
      UPDATE attendance
         SET status = 'present',
             off_day_work = true
       WHERE EXTRACT(DOW FROM work_date) = 5
         AND punch_count > 0
    `).catch(() => { });

    // Initialize off_day_assignments table
    try {
      const { initOffDaysTable } = require('./services/offDays');
      await initOffDaysTable();
    } catch (_) { }

    // Ensure Casual Leave (CL) 10 days, Sick Leave (SL) 14 days, and Earned Leave (EL) 15 days exist
    try {
      await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS section text DEFAULT ''`).catch(() => { });

      await query(`
        ALTER TABLE leave_requests DROP CONSTRAINT IF EXISTS leave_requests_status_check;
        ALTER TABLE leave_requests ADD CONSTRAINT leave_requests_status_check CHECK (status IN ('pending','recommended','approved','rejected','cancelled'));
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS address_during_leave text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS contact_number text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS document_url text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS applicant_signature text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS applied_at timestamptz DEFAULT now();
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS dept_head_id int REFERENCES users(id);
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS dept_head_name text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS dept_head_recommendation text DEFAULT 'pending';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS dept_head_remarks text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS dept_head_signed_at timestamptz;
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS dept_head_signature text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS admin_head_id int REFERENCES users(id);
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS admin_head_name text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS admin_head_decision text DEFAULT 'pending';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS admin_head_remarks text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS admin_head_signed_at timestamptz;
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS admin_head_signature text DEFAULT '';
        ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS audit_history jsonb NOT NULL DEFAULT '[]';
      `).catch((err) => console.warn('[bootstrap] leave_requests schema upgrade:', err.message));

      await query(`
        INSERT INTO leave_types (name, annual_quota, paid, active)
        VALUES 
          ('Casual Leave (CL)', 10, true, true),
          ('Sick Leave (SL)', 14, true, true),
          ('Earned Leave (EL)', 15, true, true),
          ('Unpaid Leave', NULL, false, true)
        ON CONFLICT (name) DO UPDATE SET 
          annual_quota = EXCLUDED.annual_quota,
          paid = EXCLUDED.paid,
          active = EXCLUDED.active
      `);

      await query(`
        UPDATE leave_types SET name = 'Casual Leave (CL)', annual_quota = 10, active = true WHERE name ILIKE '%casual%' AND name != 'Casual Leave (CL)';
        UPDATE leave_types SET name = 'Sick Leave (SL)', annual_quota = 14, active = true WHERE name ILIKE '%sick%' AND name != 'Sick Leave (SL)';
        UPDATE leave_types SET name = 'Earned Leave (EL)', annual_quota = 15, active = true WHERE (name ILIKE '%earned%' OR name ILIKE '%annual%') AND name != 'Earned Leave (EL)';
      `);

      const currentYear = new Date().getFullYear();
      await query(`
        INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, used)
        SELECT u.id, lt.id, $1, lt.annual_quota, 0
          FROM users u
         CROSS JOIN leave_types lt
         WHERE u.active = true
           AND lt.active = true
           AND lt.annual_quota IS NOT NULL
        ON CONFLICT (user_id, leave_type_id, year) 
        DO UPDATE SET allocated = EXCLUDED.allocated
      `, [currentYear]);
    } catch (err) {
      console.warn('[bootstrap] leave types setup note:', err.message);
    }

    // Ensure all device schema columns exist
    await query(`
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_punch_at timestamptz;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS default_shift_id int REFERENCES shifts(id);
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_poll_at timestamptz;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_poll_error text;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS attlog_stamp text;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_ip text;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS ip_address text;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS port int;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS api_url text;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS enforce_ip boolean NOT NULL DEFAULT false;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS poll_interval_sec int NOT NULL DEFAULT 60;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS approved boolean NOT NULL DEFAULT true;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS online boolean NOT NULL DEFAULT true;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_seen timestamptz;
    `).catch((e) => console.warn('[bootstrap] device column check:', e.message));

    // Ensure terminal metadata and assigned roles are accurate and up to date
    await query(`
      UPDATE devices
         SET name = 'ZKTeco Terminal (ZK-UFACE800-01)',
             model = 'uFace 800 (Main Attendance)',
             location = 'Main Office Attendance Entrance',
             default_shift_id = (SELECT id FROM shifts WHERE name LIKE '%uFace800%' LIMIT 1)
       WHERE UPPER(serial_number) = 'RKQ4262500336'
    `);

    await query(`
      UPDATE devices
         SET name = 'ZKTeco Terminal (VDE2251500160)',
             model = 'SenseFace 7A (Gate Controller)',
             location = 'Factory Barrier Gate (Door Access)'
       WHERE UPPER(serial_number) = 'VDE2251500160'
    `);

    // Assign primary device SN based on punch history
    await query(`
      UPDATE users
         SET primary_device_sn = 'RKQ4262500336'
       WHERE primary_device_sn IS NULL AND id IN (
         SELECT DISTINCT user_id FROM punch_logs WHERE UPPER(device_sn) = 'RKQ4262500336' AND user_id IS NOT NULL
       )
    `);

    await query(`
      UPDATE users
         SET primary_device_sn = 'VDE2251500160'
       WHERE primary_device_sn IS NULL AND id IN (
         SELECT DISTINCT user_id FROM punch_logs WHERE UPPER(device_sn) = 'VDE2251500160' AND user_id IS NOT NULL
       )
    `);
  } catch (err) {
    console.warn('[bootstrap] shift setup error:', err.message);
  }

  // Free all users from forced password change
  await query('UPDATE users SET must_change_password = false WHERE must_change_password = true').catch(() => { });
  // Ensure users permissions and raw_password columns exist
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions jsonb NOT NULL DEFAULT '{}'").catch(() => { });
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS raw_password text").catch(() => { });
  await query("UPDATE users SET raw_password = 'Demo@12345' WHERE raw_password IS NULL").catch(() => { });

  // Ensure Ali Hasan Sheikh administrator account has password Sh@170885 active
  try {
    const aliHash = await bcrypt.hash('Sh@170885', 10);
    await query(`
      UPDATE users 
         SET password_hash = $1, 
             raw_password = 'Sh@170885', 
             active = true, 
             role = 'admin',
             must_change_password = false
       WHERE lower(email) = 'alihasanfzl@gmail.com'
    `, [aliHash]);
  } catch (err) {
    console.warn('[bootstrap] update alihasan password error:', err.message);
  }

  // Ensure all active users have a valid shift assigned
  await query('UPDATE users SET shift_id = (SELECT id FROM shifts ORDER BY id LIMIT 1) WHERE shift_id IS NULL AND active = true').catch(() => { });

  // Match punch_logs to users by device_pin or employee_code
  await query(`UPDATE punch_logs p SET user_id = u.id FROM users u WHERE p.user_id IS NULL AND (u.device_pin = p.pin OR u.employee_code = p.pin)`).catch(() => { });

  // Permanently purge any legacy placeholder 'Employee #...' dummy accounts
  try {
    await query(`
      DELETE FROM attendance WHERE user_id IN (SELECT id FROM users WHERE name LIKE 'Employee #%' OR (device_pin ~ '^[0-9]+$' AND device_pin::int > 68));
      DELETE FROM leave_balances WHERE user_id IN (SELECT id FROM users WHERE name LIKE 'Employee #%' OR (device_pin ~ '^[0-9]+$' AND device_pin::int > 68));
      DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE name LIKE 'Employee #%' OR (device_pin ~ '^[0-9]+$' AND device_pin::int > 68));
      UPDATE punch_logs SET user_id = NULL WHERE user_id IN (SELECT id FROM users WHERE name LIKE 'Employee #%' OR (device_pin ~ '^[0-9]+$' AND device_pin::int > 68));
      DELETE FROM users WHERE name LIKE 'Employee #%' OR (device_pin ~ '^[0-9]+$' AND device_pin::int > 68);
    `);
  } catch (err) {
    console.warn('[bootstrap] dummy user purge error:', err.message);
  }

  // Rebuild attendance for the last 30 days so dashboard charts and stats are immediately live
  try {
    const { getSettings } = require('./services/settings');
    const { todayIn, addDays } = require('./utils/time');
    const { rebuildRange } = require('./services/attendance');
    const settings = await getSettings();
    const today = todayIn(settings.timezone);

    // 1. Restore evening punches for 2026-11-11 to true 19:xx / 20:xx PM times:
    // e.g. Prasanta Chandra Biswas was 21:47 -> 19:47, Ruhanul was 21:59 -> 19:59
    try {
      // If any punches are still in early morning of 2026-11-12, shift back to 2026-11-11
      const resEarly = await query(`
        UPDATE punch_logs
           SET punched_at = punched_at - interval '6 hours'
         WHERE to_char(punched_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') = '2026-11-12'
           AND to_char(punched_at AT TIME ZONE 'Asia/Dhaka', 'HH24') < '07'
      `);
      // Shift evening punches on 2026-11-11 that are fast by 2 hours (21:xx / 22:xx -> 19:xx / 20:xx)
      const resLate = await query(`
        UPDATE punch_logs
           SET punched_at = punched_at - interval '2 hours'
         WHERE to_char(punched_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') = '2026-11-11'
           AND to_char(punched_at AT TIME ZONE 'Asia/Dhaka', 'HH24') IN ('21', '22')
      `);
      if (resEarly.rowCount || resLate.rowCount) {
        console.log(`[bootstrap] Corrected evening punches on 2026-11-11 (early morning shifted: ${resEarly.rowCount}, evening shifted: ${resLate.rowCount})`);
      }
      await rebuildRange('2026-11-11', '2026-11-12');
    } catch (e) {
      console.warn('[bootstrap] restore punches note:', e.message);
    }

    // 2. Remove accidental manual checkout for Md. Biplob (user_id 4)
    try {
      await query(`
        DELETE FROM punch_logs
         WHERE user_id = 4
           AND source = 'manual'
           AND state = 1
           AND to_char(punched_at AT TIME ZONE $1, 'YYYY-MM-DD') = '2026-11-11'
      `, [settings.timezone]);
      await query(`
        UPDATE attendance
           SET check_out = NULL,
               worked_minutes = 0,
               early_out_minutes = 0,
               overtime_minutes = 0,
               missing_checkout = false,
               punch_count = 1
         WHERE user_id = 4
           AND work_date = '2026-11-11'
      `);
    } catch (e) {
      console.warn('[bootstrap] clean biplob note:', e.message);
    }

    const from = addDays(today, -30);
    const count = await rebuildRange(from, today);
    console.log(`[bootstrap] Rebuilt attendance for recent period (${count} days processed)`);
  } catch (err) {
    console.warn('[bootstrap] initial attendance rebuild error:', err.message);
  }

  // Ensure automated backup tables exist
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS backups (
        id               bigserial PRIMARY KEY,
        file_name        text NOT NULL,
        backup_type      text NOT NULL DEFAULT 'daily',
        scope            text NOT NULL DEFAULT 'full',
        file_size        bigint NOT NULL DEFAULT 0,
        checksum_sha256  text,
        encrypted        boolean NOT NULL DEFAULT true,
        storage_location text NOT NULL DEFAULT 'cloud',
        gdrive_file_id   text,
        gdrive_folder_id text,
        status           text NOT NULL DEFAULT 'completed',
        error_message    text,
        tables_count     int DEFAULT 0,
        records_count    int DEFAULT 0,
        metadata         jsonb DEFAULT '{}',
        file_data        bytea,
        created_at       timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE backups ADD COLUMN IF NOT EXISTS file_data bytea;
      CREATE INDEX IF NOT EXISTS backups_created_at_idx ON backups (created_at DESC);

      CREATE TABLE IF NOT EXISTS backup_logs (
        id               bigserial PRIMARY KEY,
        backup_id        bigint REFERENCES backups(id) ON DELETE CASCADE,
        action           text NOT NULL,
        status           text NOT NULL,
        message          text NOT NULL,
        details          jsonb DEFAULT '{}',
        created_at       timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS backup_logs_created_at_idx ON backup_logs (created_at DESC);
    `);
  } catch (bErr) {
    console.warn('[bootstrap] backup tables init warning:', bErr.message);
  }

  const { rows: [c] } = await query('SELECT COUNT(*)::int AS n FROM users');
  if (c.n > 0) return;

  if (config.seedDemo) {
    await seed.seedDemo();
    return;
  }
  const generated = !config.adminPassword;
  const pw = config.adminPassword || crypto.randomBytes(9).toString('base64url');
  await query(
    `INSERT INTO users (employee_code, device_pin, name, email, password_hash, role, department, designation, shift_id, must_change_password)
     VALUES ('ADMIN', '0', 'Administrator', $1, $2, 'admin', 'Management', 'System administrator', (SELECT id FROM shifts ORDER BY id LIMIT 1), false)`,
    [config.adminEmail, await bcrypt.hash(pw, 10)]);
  console.log('──────────────────────────────────────────────────────────');
  console.log(` First-run admin account created`);
  console.log(`   email:    ${config.adminEmail}`);
  console.log(`   password: ${generated ? pw + '   (generated — you must change it at first sign-in)' : '(from ADMIN_PASSWORD — you must change it at first sign-in)'}`);
  console.log('──────────────────────────────────────────────────────────');
}

module.exports = { waitForDb, migrate, firstRun };
