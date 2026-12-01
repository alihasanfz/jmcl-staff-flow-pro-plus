'use strict';
const router = require('express').Router();
const { query } = require('../db');
const { wrap, parse, bad, notFound, conflict, forbidden } = require('../utils/http');
const { requireRole, canEdit } = require('../middleware/auth');
const { z, id, time } = require('./schemas');

const manager = (req, res, next) => {
  if (canEdit(req.user, 'departments') || ['super_admin', 'company_admin', 'admin', 'hr_manager', 'hr'].includes(req.user.role)) {
    return next();
  }
  return next(forbidden('Your role cannot access this'));
};

const departmentSchema = z.object({
  name: z.string().trim().min(1).max(80),
  code: z.string().trim().max(20).optional().nullable(),
  headId: id.optional().nullable(),
  description: z.string().trim().max(300).optional().default(''),
  defaultShiftId: id.optional().nullable(),
  inTime: time.optional().nullable(),
  outTime: time.optional().nullable(),
  graceMinutes: z.coerce.number().int().min(0).max(120).optional().default(0),
  earlyOutGraceMinutes: z.coerce.number().int().min(0).max(120).optional().default(10),
  overtimeAfterMinutes: z.coerce.number().int().min(0).max(240).optional().default(30),
  breakMinutes: z.coerce.number().int().min(0).max(240).optional().default(60),
  weeklyOff: z.array(z.number().int().min(0).max(6)).max(6).optional().default([5]),
  overtimeEligible: z.boolean().optional().default(true),
  applyToEmployees: z.boolean().optional().default(true),
});

function fmt12hShort(hhmm) {
  const [hStr, mStr] = String(hhmm).split(':');
  let h = parseInt(hStr, 10) || 0;
  const m = String(parseInt(mStr, 10) || 0).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${String(h).padStart(2, '0')}:${m} ${ampm}`;
}

async function resolveDepartmentShift({ deptId, deptName, existingShiftId, d }) {
  if (!d.inTime || !d.outTime) {
    return d.defaultShiftId || existingShiftId || null;
  }
  const startTime = `${d.inTime.slice(0, 5)}:00`;
  const endTime = `${d.outTime.slice(0, 5)}:00`;
  const isNight = endTime <= startTime;
  const shiftName = `${deptName} (${fmt12hShort(d.inTime)} – ${fmt12hShort(d.outTime)})`;
  const breakMins = d.breakMinutes ?? 60;
  const graceMins = d.graceMinutes ?? 0;
  const earlyMins = d.earlyOutGraceMinutes ?? 10;
  const otAfterMins = d.overtimeAfterMinutes ?? 30;
  const weeklyOff = Array.isArray(d.weeklyOff) && d.weeklyOff.length ? d.weeklyOff : [5];
  const allowOt = d.overtimeEligible !== false;

  // Check if a shift with this exact name already exists
  const { rows: [byName] } = await query('SELECT id FROM shifts WHERE LOWER(name) = LOWER($1) LIMIT 1', [shiftName]);

  // Check if the department already owns a dedicated shift (not shared by any other department)
  let canReuseExisting = false;
  if (existingShiftId && !byName) {
    const { rows: [shared] } = await query(
      'SELECT COUNT(*)::int AS cnt FROM departments WHERE default_shift_id = $1 AND id <> $2',
      [existingShiftId, deptId || 0]
    );
    const { rows: [curShift] } = await query('SELECT name FROM shifts WHERE id = $1', [existingShiftId]);
    if (shared.cnt === 0 && curShift && !curShift.name.includes('uFace800') && !curShift.name.startsWith('General (')) {
      canReuseExisting = true;
    }
  }

  if (canReuseExisting) {
    await query(
      `UPDATE shifts
          SET name = $2, start_time = $3, end_time = $4, break_minutes = $5,
              grace_minutes = $6, early_out_grace_minutes = $7, overtime_after_minutes = $8,
              weekly_off = $9, allow_overtime = $10, is_night_shift = $11
        WHERE id = $1`,
      [existingShiftId, shiftName, startTime, endTime, breakMins, graceMins, earlyMins, otAfterMins, weeklyOff, allowOt, isNight]
    );
    return existingShiftId;
  }

  if (byName) {
    await query(
      `UPDATE shifts
          SET start_time = $2, end_time = $3, break_minutes = $4,
              grace_minutes = $5, early_out_grace_minutes = $6, overtime_after_minutes = $7,
              weekly_off = $8, allow_overtime = $9, is_night_shift = $10
        WHERE id = $1`,
      [byName.id, startTime, endTime, breakMins, graceMins, earlyMins, otAfterMins, weeklyOff, allowOt, isNight]
    );
    return byName.id;
  }

  const { rows: [created] } = await query(
    `INSERT INTO shifts (name, start_time, end_time, break_minutes, grace_minutes, early_out_grace_minutes, overtime_after_minutes, weekly_off, allow_overtime, is_night_shift)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [shiftName, startTime, endTime, breakMins, graceMins, earlyMins, otAfterMins, weeklyOff, allowOt, isNight]
  );
  return created.id;
}

async function syncDepartmentEmployees(deptId, deptName, shiftId, overtimeEligible) {
  if (!shiftId) return 0;
  const { rowCount } = await query(
    `UPDATE users
        SET shift_id = $1,
            department_id = COALESCE(department_id, $3),
            overtime_eligible = $2
      WHERE department_id = $3 OR LOWER(TRIM(department)) = LOWER(TRIM($4))`,
    [shiftId, overtimeEligible !== false, deptId, deptName]
  );
  try {
    const { getSettings } = require('../services/settings');
    const { todayIn, addDays } = require('../utils/time');
    const { rebuildRange } = require('../services/attendance');
    const settings = await getSettings();
    const today = todayIn(settings.timezone);
    const { rows: deptUsers } = await query(
      `SELECT id FROM users WHERE active = true AND (department_id = $1 OR LOWER(TRIM(department)) = LOWER(TRIM($2)))`,
      [deptId, deptName]
    );
    for (const u of deptUsers) {
      await rebuildRange(addDays(today, -30), today, { userId: u.id });
    }
  } catch (_) {}
  return rowCount;
}

router.get('/', wrap(async (req, res) => {
  const { rows } = await query(`
    SELECT d.id, d.name, d.code, d.head_id, d.description, d.created_at,
           d.default_shift_id, COALESCE(d.overtime_eligible, true) AS overtime_eligible,
           s.name AS shift_name,
           to_char(s.start_time, 'HH24:MI') AS shift_start,
           to_char(s.end_time, 'HH24:MI') AS shift_end,
           COALESCE(s.grace_minutes, 10) AS shift_grace,
           COALESCE(s.early_out_grace_minutes, 10) AS shift_early_grace,
           COALESCE(s.overtime_after_minutes, 30) AS shift_ot_after,
           COALESCE(s.break_minutes, 60) AS shift_break,
           COALESCE(s.weekly_off, '{5}') AS shift_weekly_off,
           u.name AS head_name,
           (SELECT COUNT(*)::int FROM users usr WHERE usr.active = true AND (usr.department_id = d.id OR LOWER(TRIM(usr.department)) = LOWER(TRIM(d.name)))) AS employees
      FROM departments d
      LEFT JOIN shifts s ON s.id = d.default_shift_id
      LEFT JOIN users u ON u.id = d.head_id
     ORDER BY d.name
  `);
  res.json({ departments: rows });
}));

router.post('/', manager, wrap(async (req, res) => {
  const d = parse(departmentSchema, req.body);
  const { rows: [existing] } = await query('SELECT id, default_shift_id FROM departments WHERE LOWER(name) = LOWER($1) LIMIT 1', [d.name]);
  const shiftId = await resolveDepartmentShift({
    deptId: existing?.id || null,
    deptName: d.name,
    existingShiftId: existing?.default_shift_id || null,
    d,
  });

  const { rows: [r] } = await query(
    `INSERT INTO departments (name, code, head_id, description, default_shift_id, overtime_eligible)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (name) DO UPDATE SET 
       code = EXCLUDED.code, description = EXCLUDED.description,
       default_shift_id = COALESCE(EXCLUDED.default_shift_id, departments.default_shift_id),
       overtime_eligible = EXCLUDED.overtime_eligible
     RETURNING id`,
    [d.name, d.code || null, d.headId || null, d.description || '', shiftId || null, d.overtimeEligible !== false]
  );
  if (d.applyToEmployees !== false && shiftId) {
    await syncDepartmentEmployees(r.id, d.name, shiftId, d.overtimeEligible !== false);
  }
  await query(`INSERT INTO audit_log (user_id, action, entity, entity_id, detail) VALUES ($1,'create','department',$2,$3::jsonb)`,
    [req.user.id, String(r.id), JSON.stringify({ name: d.name, shiftId, inTime: d.inTime, outTime: d.outTime })]);
  res.status(201).json({ id: r.id, shiftId });
}));

router.put('/:id', manager, wrap(async (req, res) => {
  const did = parse(id, req.params.id);
  const d = parse(departmentSchema, req.body);
  const { rows: [existing] } = await query('SELECT id, name, default_shift_id FROM departments WHERE id = $1', [did]);
  if (!existing) throw notFound('Department not found');

  const shiftId = await resolveDepartmentShift({
    deptId: did,
    deptName: d.name,
    existingShiftId: existing.default_shift_id,
    d,
  });

  await query(
    `UPDATE departments SET name = $2, code = $3, head_id = $4, description = $5, default_shift_id = $6, overtime_eligible = $7 WHERE id = $1`,
    [did, d.name, d.code || null, d.headId || null, d.description || '', shiftId || null, d.overtimeEligible !== false]
  );
  await query(`UPDATE users SET department = $2 WHERE department_id = $1 OR LOWER(TRIM(department)) = LOWER(TRIM($3))`, [did, d.name, existing.name]);

  let updatedEmployees = 0;
  if (d.applyToEmployees !== false && shiftId) {
    updatedEmployees = await syncDepartmentEmployees(did, d.name, shiftId, d.overtimeEligible !== false);
  }
  await query(`INSERT INTO audit_log (user_id, action, entity, entity_id, detail) VALUES ($1,'update','department',$2,$3::jsonb)`,
    [req.user.id, String(did), JSON.stringify({ name: d.name, shiftId, inTime: d.inTime, outTime: d.outTime, updatedEmployees })]);
  res.json({ ok: true, shiftId, updatedEmployees });
}));

router.post('/:id/assign-shift', manager, wrap(async (req, res) => {
  const did = parse(id, req.params.id);
  const shiftId = parse(id, req.body.shiftId);
  const overtimeEligible = req.body.overtimeEligible !== false;
  const { rows: [dept] } = await query('SELECT name FROM departments WHERE id = $1', [did]);
  if (!dept) throw notFound('Department not found');

  await query('UPDATE departments SET default_shift_id = $1, overtime_eligible = $2 WHERE id = $3', [shiftId, overtimeEligible, did]);
  const updatedEmployees = await syncDepartmentEmployees(did, dept.name, shiftId, overtimeEligible);

  res.json({ ok: true, updatedEmployees });
}));

router.post('/sync-all', manager, wrap(async (req, res) => {
  const { rows: depts } = await query('SELECT id, name, default_shift_id, COALESCE(overtime_eligible, true) AS overtime_eligible FROM departments WHERE default_shift_id IS NOT NULL');
  let totalUpdated = 0;
  for (const dept of depts) {
    const { rowCount } = await query(
      `UPDATE users SET shift_id = $1, overtime_eligible = $2 WHERE department_id = $3 OR LOWER(TRIM(department)) = LOWER(TRIM($4))`,
      [dept.default_shift_id, dept.overtime_eligible, dept.id, dept.name]
    );
    totalUpdated += rowCount;
  }
  try {
    const { getSettings } = require('../services/settings');
    const { todayIn, addDays } = require('../utils/time');
    const { rebuildRange } = require('../services/attendance');
    const settings = await getSettings();
    const today = todayIn(settings.timezone);
    await rebuildRange(addDays(today, -30), today);
  } catch (_) {}
  res.json({ ok: true, departmentsSynced: depts.length, updatedEmployees: totalUpdated });
}));

router.delete('/:id', manager, wrap(async (req, res) => {
  const did = parse(id, req.params.id);
  const { rows: [target] } = await query('SELECT name FROM departments WHERE id = $1', [did]);
  if (!target) throw notFound('Department not found');

  await query('UPDATE users SET department_id = NULL WHERE department_id = $1', [did]);
  await query('UPDATE designations SET department_id = NULL WHERE department_id = $1', [did]);
  await query('DELETE FROM departments WHERE id = $1', [did]);
  await query(`INSERT INTO audit_log (user_id, action, entity, entity_id, detail) VALUES ($1,'delete','department',$2,$3::jsonb)`,
    [req.user.id, String(did), JSON.stringify({ name: target.name })]);
  res.json({ ok: true });
}));

module.exports = router;

