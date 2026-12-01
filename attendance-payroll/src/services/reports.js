'use strict';
/**
 * Report engine: each builder returns { title, columns, rows, subtitle, employeeProfile? }.
 * The same data feeds the JSON preview, the Excel renderer and the PDF renderer.
 * Column types: text | int | money | hours (value stored in minutes) | minutes
 */
const fs = require('fs');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { query } = require('../db');
const { bad } = require('../utils/http');
const { getSettings } = require('./settings');
const { listAttendance, getEmployeeAttendanceProfile } = require('./attendance');
const { getRun } = require('./payroll');
const { fmtMoney } = require('../utils/money');
const { fmtMin, todayIn, dow } = require('../utils/time');

const C = (key, header, type = 'text', width = 1, extra = {}) => ({ key, header, type, width, ...extra });
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatStatusDisplay(rawStatus, { holidayName, offDayReason, leaveType, offDayWork } = {}) {
  const s = String(rawStatus || '').toLowerCase();
  if (s === 'holiday') return holidayName ? `Holiday - ${holidayName}` : 'Holiday';
  if (s === 'weekend') return offDayReason ? `Off Day - ${offDayReason}` : 'Weekly Off';
  if (s === 'leave') return leaveType ? `Leave (${leaveType})` : 'On Leave';
  if (s === 'unpaid_leave') return 'Unpaid Leave';
  if (s === 'half_day') return 'Half Day';
  if (s === 'present') return offDayWork ? 'Present (Off Day)' : 'Present';
  if (s === 'late') return 'Late';
  if (s === 'absent') return 'Absent';
  if (s === 'scheduled') return 'Scheduled';
  return s ? s.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase()) : '—';
}

function buildEmployeeRowsFromProfile(profile) {
  const emp = profile.employee;
  return (profile.dailyHistory || []).map((r, idx) => {
    let outDisplay = r.checkOut || '—';
    if (r.missingCheckout && r.checkIn && r.checkIn !== '—') {
      outDisplay = 'Missing Checkout';
    }
    return {
      sl: idx + 1,
      work_date: r.date,
      day_name: (r.dayName || '').slice(0, 3) || DAY_SHORT[dow(r.date)],
      employee_code: emp.employeeCode,
      name: emp.name,
      department: emp.department,
      device_name: r.device || 'ZK-uFace 800',
      shift_name: `${r.shiftName} (${r.scheduledStart}-${r.scheduledEnd})`,
      check_in_local: r.checkIn || '—',
      check_out_local: outDisplay,
      worked_minutes: r.workedMinutes || 0,
      late_minutes: r.lateMinutes || 0,
      early_out_minutes: r.earlyOutMinutes || 0,
      overtime_minutes: r.overtimeMinutes || 0,
      raw_status: r.status,
      holiday_name: r.holidayName || null,
      status: formatStatusDisplay(r.status, {
        holidayName: r.holidayName,
        offDayReason: r.offDayReason,
        leaveType: r.leaveType,
        offDayWork: r.offDayWork,
      }),
    };
  });
}

const BUILDERS = {
  attendance: {
    title: 'Daily Attendance Report',
    async build({ from, to, userId, department, status, deviceSn }) {
      // Single-employee full chronological report (includes all dates 1..N, Holidays, Off Days, Absent, Present)
      if (userId && !deviceSn && !status) {
        const profile = await getEmployeeAttendanceProfile(userId, { filterType: 'custom', from, to });
        const rows = buildEmployeeRowsFromProfile(profile);
        return {
          title: 'Employee Attendance Report',
          subtitle: `${profile.employee.name} (${profile.employee.employeeCode}) · ${from} to ${to}`,
          employeeProfile: profile,
          columns: [
            C('sl', 'SL', 'int', 0.45, { align: 'center' }),
            C('work_date', 'Date', 'text', 0.95),
            C('day_name', 'Day', 'text', 0.55),
            C('shift_name', 'Shift Schedule', 'text', 1.55),
            C('check_in_local', 'In Time', 'text', 0.85),
            C('check_out_local', 'Out Time', 'text', 1.0),
            C('worked_minutes', 'Worked (h)', 'hours', 0.8, { sum: true }),
            C('late_minutes', 'Late (m)', 'int', 0.65, { sum: true }),
            C('early_out_minutes', 'Early (m)', 'int', 0.65, { sum: true }),
            C('overtime_minutes', 'OT (h)', 'hours', 0.7, { sum: true }),
            C('status', 'Status / Holiday', 'text', 1.65),
          ],
          rows,
        };
      }

      const { timezone } = await getSettings();
      const today = todayIn(timezone);

      let rawRows = await listAttendance({ from, to, userId, department, status, deviceSn, sortOrder: 'asc' });

      // Include upcoming holidays within [from, to] even if date > today so Holiday dates appear in PDF/Excel
      if (to > today && !userId && (!status || status === 'holiday')) {
        const { rows: futureHolidays } = await query(
          `SELECT date::text AS date, name FROM holidays WHERE date > $1 AND date <= $2 AND date >= $3 ORDER BY date ASC`,
          [today, to, from]
        );
        if (futureHolidays.length) {
          const uParams = [];
          let uWhere = 'u.active = true';
          if (department) { uParams.push(department); uWhere += ` AND u.department = $${uParams.length}`; }
          const { rows: activeUsers } = await query(
            `SELECT u.id AS user_id, u.name, u.employee_code, u.department, s.name AS shift_name,
                    COALESCE(d.name, u.primary_device_sn, 'ZK-uFace 800') AS device_name
               FROM users u
               LEFT JOIN departments dept ON (dept.id = u.department_id OR LOWER(TRIM(dept.name)) = LOWER(TRIM(u.department)))
               LEFT JOIN shifts s ON s.id = COALESCE(u.shift_id, dept.default_shift_id, (SELECT id FROM shifts ORDER BY id LIMIT 1))
               LEFT JOIN devices d ON UPPER(d.serial_number) = UPPER(COALESCE(u.primary_device_sn, 'RKQ4262500336'))
              WHERE ${uWhere}
              ORDER BY u.employee_code ASC, u.name ASC`,
            uParams
          );
          const existingKeys = new Set(rawRows.map((r) => `${r.user_id}|${r.work_date}`));
          for (const h of futureHolidays) {
            for (const u of activeUsers) {
              if (existingKeys.has(`${u.user_id}|${h.date}`)) continue;
              rawRows.push({
                user_id: u.user_id,
                name: u.name,
                employee_code: u.employee_code,
                department: u.department,
                work_date: h.date,
                status: 'holiday',
                holiday_name: h.name,
                check_in_local: '—',
                check_out_local: '—',
                worked_minutes: 0,
                late_minutes: 0,
                early_out_minutes: 0,
                overtime_minutes: 0,
                shift_name: u.shift_name,
                device_name: u.device_name,
              });
            }
          }
        }
      }

      // Sort strictly chronologically (Day 1 ascending), then Employee Code / Name
      rawRows.sort((a, b) => {
        const dCmp = String(a.work_date).localeCompare(String(b.work_date));
        if (dCmp !== 0) return dCmp;
        const cCmp = String(a.employee_code || '').localeCompare(String(b.employee_code || ''));
        if (cCmp !== 0) return cCmp;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

      const rows = rawRows.map((r, idx) => {
        const hasIn = r.check_in_local && r.check_in_local !== '—';
        const hasOut = r.check_out_local && r.check_out_local !== '—';
        let outDisplay = '—';
        if (hasOut) outDisplay = r.check_out_local;
        else if (hasIn) outDisplay = 'Missing Checkout';
        const rawSt = r.status;
        return {
          ...r,
          sl: idx + 1,
          day_name: DAY_SHORT[dow(r.work_date)] || '',
          check_in_local: r.check_in_local || '—',
          check_out_local: outDisplay,
          raw_status: rawSt,
          status: formatStatusDisplay(rawSt, {
            holidayName: r.holiday_name,
            offDayReason: r.off_day_reason,
            offDayWork: r.off_day_work,
          }),
        };
      });

      return {
        columns: [
          C('sl', 'SL', 'int', 0.45, { align: 'center' }),
          C('work_date', 'Date', 'text', 0.9),
          C('day_name', 'Day', 'text', 0.5),
          C('employee_code', 'Code', 'text', 0.72),
          C('name', 'Employee', 'text', 1.5),
          C('department', 'Department', 'text', 1.05),
          C('shift_name', 'Shift', 'text', 1.15),
          C('check_in_local', 'In Time', 'text', 0.72),
          C('check_out_local', 'Out Time', 'text', 0.95),
          C('worked_minutes', 'Worked (h)', 'hours', 0.75, { sum: true }),
          C('late_minutes', 'Late (m)', 'int', 0.65, { sum: true }),
          C('overtime_minutes', 'OT (h)', 'hours', 0.65, { sum: true }),
          C('status', 'Status / Holiday', 'text', 1.35),
        ],
        rows,
      };
    },
  },
  summary: {
    title: 'Employee Attendance Summary',
    async build({ from, to, userId, department }) {
      const params = [from, to];
      let where = `a.work_date BETWEEN $1 AND $2`;
      if (userId) { params.push(userId); where += ` AND a.user_id = $${params.length}`; }
      if (department) { params.push(department); where += ` AND u.department = $${params.length}`; }
      const { rows } = await query(
        `SELECT u.employee_code, u.name, u.department,
                COUNT(*) FILTER (WHERE a.status IN ('present','late','half_day'))::int AS present,
                COUNT(*) FILTER (WHERE a.late_minutes > 0)::int AS late_count,
                COALESCE(SUM(a.late_minutes), 0)::int AS late_minutes,
                COUNT(*) FILTER (WHERE a.early_out_minutes > 0)::int AS early_count,
                COUNT(*) FILTER (WHERE a.status = 'half_day')::int AS half_days,
                COUNT(*) FILTER (WHERE a.status IN ('leave','unpaid_leave'))::int AS leave_days,
                COUNT(*) FILTER (WHERE a.status = 'holiday')::int AS holidays,
                COUNT(*) FILTER (WHERE a.status = 'weekend')::int AS off_days,
                COUNT(*) FILTER (WHERE a.status = 'absent')::int AS absent,
                COALESCE(SUM(a.worked_minutes), 0)::int AS worked_minutes,
                COALESCE(SUM(a.overtime_minutes), 0)::int AS overtime_minutes
           FROM attendance a JOIN users u ON u.id = a.user_id WHERE ${where}
          GROUP BY u.id ORDER BY u.employee_code ASC, u.name ASC`, params);
      const indexed = rows.map((r, i) => ({ sl: i + 1, ...r }));
      return {
        columns: [
          C('sl', 'SL', 'int', 0.45, { align: 'center' }),
          C('employee_code', 'Code', 'text', 0.75),
          C('name', 'Employee', 'text', 1.6),
          C('department', 'Department', 'text', 1.15),
          C('present', 'Present', 'int', 0.65, { sum: true }),
          C('late_count', 'Late', 'int', 0.55, { sum: true }),
          C('late_minutes', 'Late (m)', 'int', 0.75, { sum: true }),
          C('leave_days', 'Leave', 'int', 0.55, { sum: true }),
          C('holidays', 'Holidays', 'int', 0.65, { sum: true }),
          C('off_days', 'Off Days', 'int', 0.65, { sum: true }),
          C('absent', 'Absent', 'int', 0.6, { sum: true }),
          C('worked_minutes', 'Worked (h)', 'hours', 0.85, { sum: true }),
          C('overtime_minutes', 'OT (h)', 'hours', 0.75, { sum: true }),
        ],
        rows: indexed,
      };
    },
  },
  overtime: {
    title: 'Overtime Report',
    async build({ from, to, userId, department }) {
      const params = [from, to];
      let where = `a.work_date BETWEEN $1 AND $2 AND a.overtime_minutes > 0`;
      if (userId) { params.push(userId); where += ` AND a.user_id = $${params.length}`; }
      if (department) { params.push(department); where += ` AND u.department = $${params.length}`; }
      const { rows } = await query(
        `SELECT u.employee_code, u.name, u.department,
                COUNT(*)::int AS days,
                COALESCE(SUM(a.overtime_minutes) FILTER (WHERE NOT a.off_day_work), 0)::int AS regular_minutes,
                COALESCE(SUM(a.overtime_minutes) FILTER (WHERE a.off_day_work), 0)::int AS off_day_minutes,
                SUM(a.overtime_minutes)::int AS total_minutes
           FROM attendance a JOIN users u ON u.id = a.user_id WHERE ${where}
          GROUP BY u.id ORDER BY SUM(a.overtime_minutes) DESC`, params);
      const indexed = rows.map((r, i) => ({ sl: i + 1, ...r }));
      return {
        columns: [
          C('sl', 'SL', 'int', 0.45, { align: 'center' }),
          C('employee_code', 'Code', 'text', 0.8), C('name', 'Employee', 'text', 1.8), C('department', 'Department', 'text', 1.3),
          C('days', 'Days with OT', 'int', 0.95, { sum: true }), C('regular_minutes', 'Regular OT (h)', 'hours', 1.1, { sum: true }),
          C('off_day_minutes', 'Off-day OT (h)', 'hours', 1.1, { sum: true }), C('total_minutes', 'Total OT (h)', 'hours', 1.1, { sum: true })],
        rows: indexed,
      };
    },
  },
  leave: {
    title: 'Leave Requests Report',
    async build({ from, to, userId, department, status }) {
      const params = [from, to];
      let where = 'lr.start_date <= $2 AND lr.end_date >= $1';
      if (userId) { params.push(userId); where += ` AND lr.user_id = $${params.length}`; }
      if (department) { params.push(department); where += ` AND u.department = $${params.length}`; }
      if (status) { params.push(status); where += ` AND lr.status = $${params.length}`; }
      const { rows } = await query(
        `SELECT u.employee_code, u.name, u.department, lt.name AS type, lr.start_date::text AS start_date, lr.end_date::text AS end_date,
                lr.days, lr.status, COALESCE(rv.name, '') AS reviewer, lr.reason
           FROM leave_requests lr JOIN users u ON u.id = lr.user_id JOIN leave_types lt ON lt.id = lr.leave_type_id
           LEFT JOIN users rv ON rv.id = lr.reviewed_by WHERE ${where} ORDER BY lr.start_date ASC, u.name ASC`, params);
      const indexed = rows.map((r, i) => ({ sl: i + 1, ...r }));
      return {
        columns: [
          C('sl', 'SL', 'int', 0.45, { align: 'center' }),
          C('employee_code', 'Code', 'text', 0.75), C('name', 'Employee', 'text', 1.5), C('department', 'Department', 'text', 1.15),
          C('type', 'Type', 'text', 1.05), C('start_date', 'From', 'text', 0.95), C('end_date', 'To', 'text', 0.95), C('days', 'Days', 'int', 0.55, { sum: true }),
          C('status', 'Status', 'text', 0.85), C('reviewer', 'Reviewed by', 'text', 1.15), C('reason', 'Reason', 'text', 1.6)],
        rows: indexed,
      };
    },
  },
  payroll: {
    title: 'Payroll Register',
    async build({ month }) {
      if (!month) throw bad('Choose a payroll month');
      const data = await getRun(month);
      if (!data) throw bad(`No payroll has been generated for ${month}`);
      const indexed = (data.slips || []).map((r, i) => ({ sl: i + 1, ...r }));
      return {
        subtitle: `${month} · ${data.run.status}${data.run.partial ? ' (partial month)' : ''}`,
        columns: [
          C('sl', 'SL', 'int', 0.45, { align: 'center' }),
          C('employee_code', 'Code', 'text', 0.75), C('name', 'Employee', 'text', 1.65), C('department', 'Department', 'text', 1.15),
          C('base_pay', 'Base pay', 'money', 1, { sum: true }), C('allowances', 'Allowances', 'money', 0.95, { sum: true }),
          C('overtime_pay', 'Overtime', 'money', 0.9, { sum: true }), C('bonus', 'Bonus', 'money', 0.85, { sum: true }),
          C('gross', 'Gross', 'money', 1.05, { sum: true }), C('absence_deduction', 'Absence', 'money', 0.85, { sum: true }),
          C('late_deduction', 'Late', 'money', 0.8, { sum: true }), C('pf_deduction', 'PF', 'money', 0.75, { sum: true }),
          C('tax_deduction', 'Tax', 'money', 0.75, { sum: true }), C('other_deduction', 'Other', 'money', 0.75, { sum: true }),
          C('net_pay', 'Net pay', 'money', 1.05, { sum: true })],
        rows: indexed,
      };
    },
  },
};

const REPORT_TYPES = Object.entries(BUILDERS).map(([key, b]) => ({ key, title: b.title }));

async function buildReport(type, params) {
  const b = BUILDERS[type];
  if (!b) throw bad(`Unknown report type "${type}"`);
  const report = await b.build(params);
  // Custom column selection: ?columns=name,gross,net_pay (order preserved)
  if (params.columns) {
    const keys = String(params.columns).split(',').map((s) => s.trim()).filter(Boolean);
    const byKey = new Map(report.columns.map((c) => [c.key, c]));
    const unknown = keys.filter((k) => !byKey.has(k));
    if (unknown.length) throw bad(`Unknown column(s): ${unknown.join(', ')}`);
    if (keys.length) report.columns = keys.map((k) => byKey.get(k));
  }
  report.title = report.title || b.title;
  report.type = type;
  report.totals = {};
  for (const c of report.columns) if (c.sum) report.totals[c.key] = report.rows.reduce((t, r) => t + (Number(r[c.key]) || 0), 0);
  return report;
}

async function buildEmployeeAttendanceReport({ userId, filterType = 'monthly', date, month, from, to, year }) {
  const profile = await getEmployeeAttendanceProfile(userId, { filterType, date, month, from, to, year });
  const rows = buildEmployeeRowsFromProfile(profile);
  const columns = [
    C('sl', 'SL', 'int', 0.45, { align: 'center' }),
    C('work_date', 'Date', 'text', 0.95),
    C('day_name', 'Day', 'text', 0.55),
    C('shift_name', 'Shift Schedule', 'text', 1.55),
    C('check_in_local', 'In Time', 'text', 0.85),
    C('check_out_local', 'Out Time', 'text', 1.0),
    C('worked_minutes', 'Worked (h)', 'hours', 0.8, { sum: true }),
    C('late_minutes', 'Late (m)', 'int', 0.65, { sum: true }),
    C('early_out_minutes', 'Early (m)', 'int', 0.65, { sum: true }),
    C('overtime_minutes', 'OT (h)', 'hours', 0.7, { sum: true }),
    C('status', 'Status / Holiday', 'text', 1.65),
  ];
  const totals = {};
  for (const c of columns) if (c.sum) totals[c.key] = rows.reduce((t, r) => t + (Number(r[c.key]) || 0), 0);

  return {
    type: 'employee-attendance',
    title: 'Employee Attendance Report',
    subtitle: `${profile.employee.name} (${profile.employee.employeeCode}) · ${profile.period.from} to ${profile.period.to}`,
    employeeProfile: profile,
    columns,
    rows,
    totals,
  };
}

const rawValue = (c, v) => (c.type === 'hours' ? Math.round(((Number(v) || 0) / 60) * 100) / 100 : v ?? '');
function textValue(c, v) {
  if (v === null || v === undefined || v === '') return '';
  if (c.type === 'money') return fmtMoney(v);
  if (c.type === 'hours') return (Math.round(((Number(v) || 0) / 60) * 100) / 100).toFixed(2);
  return String(v);
}

function periodLabel(p) {
  if (p.month) return `Month: ${p.month}`;
  if (p.from && p.to && p.from === p.to) return `Date: ${p.from}`;
  return `Period: ${p.from} to ${p.to}`;
}

function statusTheme(rawStatus, statusText = '') {
  const s = String(rawStatus || statusText || '').toLowerCase();
  if (s.includes('holiday')) {
    return { rowBg: 'EEF2FF', rowHex: '#EEF2FF', pillBg: '#E0E7FF', fg: '#3730A3', argbFg: 'FF3730A3', label: 'holiday' };
  }
  if (s.includes('absent')) {
    return { rowBg: 'FEF2F2', rowHex: '#FEF2F2', pillBg: '#FEE2E2', fg: '#B91C1C', argbFg: 'FFB91C1C', label: 'absent' };
  }
  if (s.includes('late')) {
    return { rowBg: 'FFFBEB', rowHex: '#FFFBEB', pillBg: '#FEF3C7', fg: '#B45309', argbFg: 'FFB45309', label: 'late' };
  }
  if (s.includes('half')) {
    return { rowBg: 'FFF7ED', rowHex: '#FFF7ED', pillBg: '#FFEDD5', fg: '#C2410C', argbFg: 'FFC2410C', label: 'half_day' };
  }
  if (s.includes('leave')) {
    return { rowBg: 'FAF5FF', rowHex: '#FAF5FF', pillBg: '#F3E8FF', fg: '#6B21A8', argbFg: 'FF6B21A8', label: 'leave' };
  }
  if (s.includes('weekend') || s.includes('weekly off') || s.includes('off day')) {
    if (s.includes('present')) {
      return { rowBg: 'ECFDF5', rowHex: '#ECFDF5', pillBg: '#DCFCE7', fg: '#15803D', argbFg: 'FF15803D', label: 'present' };
    }
    return { rowBg: 'F1F5F9', rowHex: '#F1F5F9', pillBg: '#E2E8F0', fg: '#475569', argbFg: 'FF475569', label: 'weekend' };
  }
  if (s.includes('scheduled')) {
    return { rowBg: 'F8FAFC', rowHex: '#F8FAFC', pillBg: '#F1F5F9', fg: '#64748B', argbFg: 'FF64748B', label: 'scheduled' };
  }
  if (s.includes('present')) {
    return { rowBg: null, rowHex: null, pillBg: '#DCFCE7', fg: '#15803D', argbFg: 'FF15803D', label: 'present' };
  }
  return { rowBg: null, rowHex: null, pillBg: '#F1F5F9', fg: '#0F172A', argbFg: 'FF0F172A', label: 'other' };
}

async function toXlsx(report, params = {}) {
  const companyName = 'JEANS MANUFACTURING COMPANY LTD.';
  const wb = new ExcelJS.Workbook();
  wb.creator = companyName;
  wb.created = new Date();
  const n = report.columns.length;
  const ep = report.employeeProfile || null;
  const headerRowNum = ep ? 8 : 6;
  const ws = wb.addWorksheet(report.title.slice(0, 31), {
    views: [{ state: 'frozen', ySplit: headerRowNum }],
    pageSetup: { paperSize: 9, orientation: n > 6 ? 'landscape' : 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });

  // Row 1: Top Company Header Banner
  ws.mergeCells(1, 1, 1, n);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = companyName;
  titleCell.font = { name: 'Calibri', bold: true, size: 16, color: { argb: 'FFFFFFFF' } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2942' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
  ws.getRow(1).height = 32;

  // Row 2: Stylish Subtitle Accent Bar
  ws.mergeCells(2, 1, 2, n);
  const subCell = ws.getCell(2, 1);
  subCell.value = String(report.title || 'ATTENDANCE REPORT').toUpperCase();
  subCell.font = { name: 'Calibri', bold: true, size: 11, color: { argb: 'FFE0F2FE' } };
  subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0369A1' } };
  subCell.alignment = { vertical: 'middle', horizontal: 'center' };
  ws.getRow(2).height = 22;

  // Row 3: Meta Info Strip
  ws.mergeCells(3, 1, 3, n);
  const metaCell = ws.getCell(3, 1);
  const termLabel = params.deviceSn ? `Terminal: ${params.deviceSn === 'RKQ4262500336' ? 'ZK-uFace 800' : params.deviceSn === 'VDE2251500160' ? 'SenseFace 7A' : params.deviceSn}` : 'Authoritative Terminal: ZK-uFace 800';
  const dhakaTime = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short', year: 'numeric' });
  metaCell.value = [
    report.subtitle || periodLabel(params),
    params.department ? `Department: ${params.department}` : null,
    termLabel,
    `Total Rows: ${report.rows.length}`,
    `Generated: ${dhakaTime} (BDT)`,
  ].filter(Boolean).join('   |   ');
  metaCell.font = { name: 'Calibri', bold: true, size: 9.5, color: { argb: 'FF334155' } };
  metaCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  metaCell.alignment = { vertical: 'middle', horizontal: 'center' };
  ws.getRow(3).height = 21;

  if (ep) {
    const e = ep.employee;
    const s = ep.summary;

    // Row 4: Employee Identity Band
    ws.mergeCells(4, 1, 4, n);
    const empBand = ws.getCell(4, 1);
    empBand.value = `Employee: ${e.name}   |   ID: ${e.employeeCode}   |   PIN: ${e.biometricPin}   |   Dept: ${e.department} (${e.designation})   |   Shift: ${e.shiftName} (${e.shiftStart} – ${e.shiftEnd})`;
    empBand.font = { name: 'Calibri', bold: true, size: 10, color: { argb: 'FF0F172A' } };
    empBand.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
    empBand.alignment = { vertical: 'middle', horizontal: 'center' };
    ws.getRow(4).height = 22;

    // Row 5-6: KPI Summary Strip
    ws.mergeCells(5, 1, 5, n);
    const kpiTitle = ws.getCell(5, 1);
    kpiTitle.value = `ATTENDANCE KPI SUMMARY — Working Days: ${s.totalWorkingDays}  |  Present: ${s.presentDays}  |  On-Time: ${s.onTimeDays}  |  Late: ${s.lateDays} (${s.totalLateMinutes}m)  |  Absent: ${s.absentDays}  |  Holidays: ${s.holidayDays}  |  Weekly/Off Days: ${s.weekendDays}  |  Leave: ${s.leaveDays}  |  Worked: ${s.totalWorkingHours} hrs  |  OT: ${s.totalOvertimeHours} hrs  |  Rate: ${s.attendancePercentage}%`;
    kpiTitle.font = { name: 'Calibri', bold: true, size: 10, color: { argb: 'FF1E3A8A' } };
    kpiTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
    kpiTitle.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    kpiTitle.border = { top: { style: 'thin', color: { argb: 'FFCBD5E1' } }, bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } };
    ws.getRow(5).height = 28;

    ws.getRow(6).height = 6;
    ws.getRow(7).height = 4;
  } else {
    // Row 4: Quick status counts for multi-employee reports
    const counts = { present: 0, late: 0, absent: 0, holiday: 0, weekend: 0, leave: 0 };
    for (const r of report.rows) {
      const k = statusTheme(r.raw_status, r.status).label;
      if (counts[k] !== undefined) counts[k]++;
    }
    ws.mergeCells(4, 1, 4, n);
    const statBand = ws.getCell(4, 1);
    statBand.value = `Summary — Present: ${counts.present}   |   Late: ${counts.late}   |   Absent: ${counts.absent}   |   Holidays: ${counts.holiday}   |   Weekly/Off Days: ${counts.weekend}   |   Leave: ${counts.leave}`;
    statBand.font = { name: 'Calibri', bold: true, size: 9.5, color: { argb: 'FF0F2942' } };
    statBand.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
    statBand.alignment = { vertical: 'middle', horizontal: 'center' };
    ws.getRow(4).height = 21;
    ws.getRow(5).height = 7;
  }

  // Table Column Headers
  const header = ws.getRow(headerRowNum);
  report.columns.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.value = c.header;
    cell.font = { name: 'Calibri', bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = {
      vertical: 'middle',
      horizontal: c.align || (['int', 'money', 'hours'].includes(c.type) ? 'right' : 'center'),
      wrapText: true,
    };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF0F172A' } },
      bottom: { style: 'medium', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } },
    };
    ws.getColumn(i + 1).width = Math.max(c.key === 'sl' ? 7 : 12, Math.round(c.width * 15));
    if (c.type === 'money') ws.getColumn(i + 1).numFmt = '#,##0.00';
    if (c.type === 'hours') ws.getColumn(i + 1).numFmt = '0.00';
  });
  header.height = 26;

  // Data Rows (Chronological from Day 1)
  report.rows.forEach((r, rIdx) => {
    const rowValues = report.columns.map((c) => {
      const v = r[c.key];
      if (c.key === 'check_out_local' && (!v || v === '—' || v === 'On Duty') && r.check_in_local && r.check_in_local !== '—') {
        return 'Missing Checkout';
      }
      return rawValue(c, v);
    });
    const row = ws.addRow(rowValues);
    row.height = 21;
    const theme = statusTheme(r.raw_status, r.status);
    const defaultZebra = rIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';
    const rowBgArgb = theme.rowBg ? `FF${theme.rowBg}` : defaultZebra;

    report.columns.forEach((c, cIdx) => {
      const cell = row.getCell(cIdx + 1);
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowBgArgb } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
      cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF0F172A' } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: c.align || (['int', 'money', 'hours'].includes(c.type) ? 'right' : (['work_date', 'day_name', 'employee_code', 'check_in_local', 'check_out_local'].includes(c.key) ? 'center' : 'left')),
      };

      if (c.key === 'sl') {
        cell.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: 'FF64748B' } };
      } else if (c.key === 'check_in_local' && cell.value && cell.value !== '—') {
        cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF15803D' }, bold: true };
      } else if (c.key === 'check_out_local') {
        if (cell.value === 'Missing Checkout') {
          cell.font = { name: 'Calibri', size: 9.5, color: { argb: 'FFB91C1C' }, bold: true };
        } else if (cell.value && cell.value !== '—') {
          cell.font = { name: 'Calibri', size: 10, color: { argb: 'FFDC2626' }, bold: true };
        }
      } else if (c.key === 'worked_minutes' || c.type === 'hours') {
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0F172A' } };
      } else if (c.key === 'status') {
        cell.font = { name: 'Calibri', size: 10, color: { argb: theme.argbFg }, bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${theme.pillBg.slice(1)}` } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      }
    });
  });

  // Summary Total Row
  if (report.rows.length) {
    const totalRow = ws.addRow(report.columns.map((c, i) => (i === 0 ? 'Total' : c.sum ? rawValue(c, report.totals[c.key]) : '')));
    totalRow.height = 24;
    totalRow.eachCell((cell, colNumber) => {
      const col = report.columns[colNumber - 1];
      cell.font = { name: 'Calibri', bold: true, size: 10.5, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2942' } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: col?.align || (['int', 'money', 'hours'].includes(col?.type) ? 'right' : 'center'),
      };
      cell.border = {
        top: { style: 'medium', color: { argb: 'FF0284C7' } },
        bottom: { style: 'double', color: { argb: 'FF0F172A' } },
      };
    });
    ws.autoFilter = { from: { row: headerRowNum, column: 1 }, to: { row: headerRowNum + report.rows.length, column: n } };
  }
  return wb.xlsx.writeBuffer();
}

function registerFonts(doc) {
  const regular = process.env.PDF_FONT;
  const bold = process.env.PDF_FONT_BOLD || regular;
  if (regular && fs.existsSync(regular)) {
    doc.registerFont('Body', regular);
    doc.registerFont('Body-Bold', bold && fs.existsSync(bold) ? bold : regular);
    return { regular: 'Body', bold: 'Body-Bold' };
  }
  return { regular: 'Helvetica', bold: 'Helvetica-Bold' };
}

/** Stream a modern, executive paginated PDF into `res`. */
async function toPdf(report, params = {}, res) {
  const ep = report.employeeProfile || null;
  const singlePageEmp = Boolean(ep && report.rows.length <= 32);
  const landscape = ep ? false : report.columns.length > 6;

  const doc = new PDFDocument({
    size: 'A4',
    layout: landscape ? 'landscape' : 'portrait',
    margins: singlePageEmp
      ? { top: 18, bottom: 18, left: 20, right: 20 }
      : { top: 24, bottom: 24, left: 26, right: 26 },
    bufferPages: true,
    info: { Title: report.title, Author: 'Jeans Manufacturing Company Ltd.' },
  });
  const f = registerFonts(doc);
  doc.pipe(res);

  const left = doc.page.margins.left;
  const usable = doc.page.width - left - doc.page.margins.right;

  // Compact Portrait column weights when rendering Single-Page Employee Attendance Sheet
  const effectiveCols = singlePageEmp
    ? report.columns.map((c) => {
        if (c.key === 'sl') return { ...c, width: 0.4 };
        if (c.key === 'work_date') return { ...c, width: 1.0 };
        if (c.key === 'day_name') return { ...c, width: 0.55 };
        if (c.key === 'shift_name') return { ...c, header: 'Shift', width: 1.25 };
        if (c.key === 'check_in_local') return { ...c, width: 0.9 };
        if (c.key === 'check_out_local') return { ...c, width: 0.98 };
        if (c.key === 'worked_minutes') return { ...c, header: 'Work(h)', width: 0.72 };
        if (c.key === 'late_minutes') return { ...c, header: 'Late', width: 0.58 };
        if (c.key === 'early_out_minutes') return { ...c, header: 'Early', width: 0.58 };
        if (c.key === 'overtime_minutes') return { ...c, header: 'OT(h)', width: 0.62 };
        if (c.key === 'status') return { ...c, width: 1.55 };
        return c;
      })
    : report.columns;

  const totalWeight = effectiveCols.reduce((t, c) => t + c.width, 0);
  const cols = effectiveCols.map((c) => ({ ...c, w: (c.width / totalWeight) * usable }));
  const fontSize = singlePageEmp ? 7.4 : (cols.length > 11 ? 7.2 : cols.length > 8 ? 8 : 8.5);
  const INK = '#0F172A';
  const MUTED = '#475569';

  const drawHeaderCard = () => {
    const startY = singlePageEmp ? 18 : 22;
    const bannerH = singlePageEmp ? 40 : 48;
    // Executive Navy Header Banner
    doc.roundedRect(left, startY, usable, bannerH, 5).fill('#0F2942');
    doc.rect(left, startY, 5, bannerH).fill('#0284C7');

    doc.font(f.bold).fontSize(singlePageEmp ? 13 : 15).fillColor('#FFFFFF')
      .text('JEANS MANUFACTURING COMPANY LTD.', left + 12, startY + (singlePageEmp ? 6 : 8), { width: usable * 0.62, lineBreak: false });
    doc.font(f.bold).fontSize(singlePageEmp ? 8.5 : 9.5).fillColor('#38BDF8')
      .text(String(report.title || 'ATTENDANCE REPORT').toUpperCase(), left + 12, startY + (singlePageEmp ? 23 : 28), { width: usable * 0.62, lineBreak: false });

    // Right side Period & Print badge
    const dhakaTime = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short', year: 'numeric' });
    const periodText = ep
      ? `${ep.period.from}  to  ${ep.period.to}`
      : (report.subtitle || periodLabel(params));
    doc.font(f.bold).fontSize(singlePageEmp ? 8.5 : 9).fillColor('#FFFFFF')
      .text(periodText, left + usable - 220, startY + (singlePageEmp ? 7 : 10), { width: 208, align: 'right', lineBreak: false });
    doc.font(f.regular).fontSize(7.2).fillColor('#CBD5E1')
      .text(`Printed: ${dhakaTime} · Days: ${report.rows.length}`, left + usable - 220, startY + (singlePageEmp ? 22 : 26), { width: 208, align: 'right', lineBreak: false });

    let y = startY + bannerH + (singlePageEmp ? 6 : 8);

    if (ep) {
      const e = ep.employee;
      const s = ep.summary;
      const empCardH = singlePageEmp ? 32 : 38;

      // Employee Identity Card
      doc.roundedRect(left, y, usable, empCardH, 4).fillAndStroke('#F8FAFC', '#CBD5E1');
      doc.font(f.bold).fontSize(singlePageEmp ? 9.5 : 10.5).fillColor(INK)
        .text(`${e.name}`, left + 10, y + (singlePageEmp ? 5 : 6), { width: usable * 0.45, lineBreak: false });
      doc.font(f.regular).fontSize(singlePageEmp ? 7.3 : 8).fillColor(MUTED)
        .text(`ID: ${e.employeeCode}  |  PIN: ${e.biometricPin}  |  Dept: ${e.department} (${e.designation})`, left + 10, y + (singlePageEmp ? 18 : 21), { width: usable * 0.58, lineBreak: false });

      doc.font(f.bold).fontSize(singlePageEmp ? 7.6 : 8.5).fillColor('#0369A1')
        .text(`Shift: ${e.shiftName}`, left + usable * 0.48, y + (singlePageEmp ? 5.5 : 7), { width: usable * 0.50, align: 'right', lineBreak: false });
      doc.font(f.regular).fontSize(singlePageEmp ? 7.2 : 8).fillColor(MUTED)
        .text(`Time: ${e.shiftStart} - ${e.shiftEnd}  |  Joined: ${e.joinDate || '—'}  |  uFace 800`, left + usable * 0.48, y + (singlePageEmp ? 18 : 21), { width: usable * 0.50, align: 'right', lineBreak: false });
      y += empCardH + (singlePageEmp ? 5 : 6);

      // 8 Modern KPI Summary Boxes
      const kpis = [
        { lbl: 'WORK DAYS', val: String(s.totalWorkingDays), bg: '#EFF6FF', brd: '#BFDBFE', fg: '#1D4ED8' },
        { lbl: 'PRESENT', val: String(s.presentDays), bg: '#ECFDF5', brd: '#A7F3D0', fg: '#15803D' },
        { lbl: 'ON TIME', val: String(s.onTimeDays), bg: '#F0FDFA', brd: '#99F6E4', fg: '#0F766E' },
        { lbl: 'LATE', val: `${s.lateDays} (${s.totalLateMinutes}m)`, bg: '#FFFBEB', brd: '#FDE68A', fg: '#B45309' },
        { lbl: 'ABSENT', val: String(s.absentDays), bg: '#FEF2F2', brd: '#FECACA', fg: '#B91C1C' },
        { lbl: 'HOLIDAYS', val: String(s.holidayDays), bg: '#EEF2FF', brd: '#C7D2FE', fg: '#3730A3' },
        { lbl: 'OFF/LEAVE', val: `${s.weekendDays}/${s.leaveDays}`, bg: '#F5F3FF', brd: '#DDD6FE', fg: '#6D28D9' },
        { lbl: 'HRS / OT', val: `${s.totalWorkingHours}h/${s.totalOvertimeHours}h`, bg: '#F1F5F9', brd: '#CBD5E1', fg: '#0F2942' },
      ];
      const gap = singlePageEmp ? 4 : 5;
      const boxH = singlePageEmp ? 27 : 32;
      const boxW = (usable - gap * (kpis.length - 1)) / kpis.length;
      kpis.forEach((k, idx) => {
        const bx = left + idx * (boxW + gap);
        doc.roundedRect(bx, y, boxW, boxH, 4).fillAndStroke(k.bg, k.brd);
        doc.font(f.bold).fontSize(singlePageEmp ? 5.8 : 6.5).fillColor(MUTED)
          .text(k.lbl, bx + 2, y + (singlePageEmp ? 4 : 5), { width: boxW - 4, align: 'center', lineBreak: false });
        doc.font(f.bold).fontSize(singlePageEmp ? 8.2 : 9.5).fillColor(k.fg)
          .text(k.val, bx + 2, y + (singlePageEmp ? 13.5 : 16), { width: boxW - 4, align: 'center', lineBreak: false });
      });
      y += boxH + (singlePageEmp ? 6 : 8);
    } else {
      // Multi-employee metadata & quick summary ribbon
      const counts = { present: 0, late: 0, absent: 0, holiday: 0, weekend: 0, leave: 0 };
      for (const r of report.rows) {
        const k = statusTheme(r.raw_status, r.status).label;
        if (counts[k] !== undefined) counts[k]++;
      }
      const termLabel = params.deviceSn ? `Terminal: ${params.deviceSn === 'RKQ4262500336' ? 'ZK-uFace 800' : params.deviceSn === 'VDE2251500160' ? 'SenseFace 7A' : params.deviceSn}` : 'All Terminals';
      const empLabel = (params.userId && report.rows.length) ? `Employee: ${report.rows[0].name} (${report.rows[0].employee_code || ''})` : null;
      const metaText = [
        empLabel,
        params.department ? `Department: ${params.department}` : 'All Departments',
        termLabel,
        `Present: ${counts.present}  |  Late: ${counts.late}  |  Absent: ${counts.absent}  |  Holidays: ${counts.holiday}  |  Off Days: ${counts.weekend}  |  Leave: ${counts.leave}`,
      ].filter(Boolean).join('   ·   ');

      doc.roundedRect(left, y, usable, 22, 4).fillAndStroke('#F8FAFC', '#CBD5E1');
      doc.font(f.bold).fontSize(7.8).fillColor('#0F2942')
        .text(metaText, left + 10, y + 7, { width: usable - 20, align: 'center', lineBreak: false });
      y += 28;
    }

    return y;
  };

  let y = drawHeaderCard();
  // Dynamically fit 1-31 rows comfortably on 1 single A4 Portrait page when singlePageEmp is true
  const reserveFooterSpace = singlePageEmp ? 82 : 28;
  const maxBodyBottom = doc.page.height - doc.page.margins.bottom - reserveFooterSpace;
  const headerBarH = singlePageEmp ? 18 : fontSize + 14;
  const rowH = singlePageEmp && report.rows.length > 0
    ? Math.min(18.5, Math.max(13.5, Math.floor((maxBodyBottom - y - headerBarH - 6) / report.rows.length * 10) / 10))
    : (fontSize + 10);

  const drawTableHeader = (hy) => {
    doc.roundedRect(left, hy, usable, headerBarH, 3).fill('#0F2942');
    doc.rect(left, hy + headerBarH - 1.5, usable, 1.5).fill('#0284C7');
    let x = left;
    for (const c of cols) {
      const align = c.align || (['int', 'money', 'hours'].includes(c.type) ? 'right' : (['work_date', 'day_name', 'employee_code', 'check_in_local', 'check_out_local', 'status'].includes(c.key) ? 'center' : 'left'));
      doc.font(f.bold).fontSize(fontSize).fillColor('#FFFFFF')
        .text(c.header, x + 3, hy + (headerBarH - fontSize) / 2, { width: c.w - 6, height: fontSize + 2, ellipsis: true, align, lineBreak: false });
      x += c.w;
    }
    return hy + headerBarH + 2;
  };

  const drawCell = (text, c, x, cy, rowData, bold = false) => {
    let color = INK;
    let isBold = bold;
    const align = c.align || (['int', 'money', 'hours'].includes(c.type) ? 'right' : (['work_date', 'day_name', 'employee_code', 'check_in_local', 'check_out_local'].includes(c.key) ? 'center' : 'left'));
    const textY = cy + Math.max(2, (rowH - fontSize) / 2);

    if (c.key === 'sl') {
      color = MUTED;
      isBold = true;
    } else if (c.key === 'check_in_local' && text && text !== '—') {
      color = '#15803D';
      isBold = true;
    } else if (c.key === 'check_out_local') {
      if (text === 'Missing Checkout') {
        color = '#B91C1C';
        isBold = true;
      } else if (text && text !== '—') {
        color = '#DC2626';
        isBold = true;
      }
    } else if (c.key === 'worked_minutes' || c.type === 'hours') {
      isBold = true;
      color = '#0F172A';
    } else if (c.key === 'status' && rowData) {
      const theme = statusTheme(rowData.raw_status, text);
      const padX = 2.5;
      const padY = Math.max(1.8, (rowH - (fontSize + 4)) / 2);
      const pillH = Math.max(10, rowH - padY * 2);
      doc.roundedRect(x + padX, cy + padY, Math.max(18, c.w - padX * 2), pillH, 3).fill(theme.pillBg);
      const pillFont = Math.max(6.4, fontSize - 0.5);
      doc.font(f.bold).fontSize(pillFont).fillColor(theme.fg)
        .text(text, x + padX + 2, cy + (rowH - pillFont) / 2, { width: Math.max(14, c.w - padX * 2 - 4), height: pillFont + 2, ellipsis: true, align: 'center', lineBreak: false });
      return;
    }

    // For compact single-page Portrait, trim long shift prefix if needed (e.g. show "09:30 - 19:00" cleanly)
    let displayTxt = text;
    if (singlePageEmp && c.key === 'shift_name' && text.length > 22) {
      const m = text.match(/\((\d{2}:\d{2}\s*[AP]M\s*[–-]\s*\d{2}:\d{2}\s*[AP]M|\d{2}:\d{2}\s*-\s*\d{2}:\d{2})\)/i);
      if (m) displayTxt = m[1];
    }

    doc.font(isBold ? f.bold : f.regular).fontSize(fontSize).fillColor(color)
      .text(displayTxt, x + 3, textY, { width: c.w - 6, height: fontSize + 2, ellipsis: true, align, lineBreak: false });
  };

  y = drawTableHeader(y);

  const bottom = () => doc.page.height - doc.page.margins.bottom - 24;
  report.rows.forEach((r, i) => {
    if (!singlePageEmp && y + rowH > bottom()) {
      doc.addPage();
      y = drawTableHeader(doc.page.margins.top);
    }

    const theme = statusTheme(r.raw_status, r.status);
    if (theme.rowHex) {
      doc.rect(left, y, usable, rowH).fill(theme.rowHex);
    } else if (i % 2 === 1) {
      doc.rect(left, y, usable, rowH).fill('#F8FAFC');
    }

    // Subtle row bottom border
    doc.moveTo(left, y + rowH).lineTo(left + usable, y + rowH).lineWidth(0.4).strokeColor('#E2E8F0').stroke();

    let x = left;
    for (const c of cols) {
      let val = textValue(c, r[c.key]);
      if (c.key === 'check_out_local' && (!val || val === '—' || val === 'On Duty') && r.check_in_local && r.check_in_local !== '—') {
        val = 'Missing Checkout';
      }
      drawCell(val, c, x, y, r);
      x += c.w;
    }
    y += rowH;
  });

  if (!report.rows.length) {
    doc.font(f.regular).fontSize(10).fillColor(MUTED).text('No records match these filters.', left, y + 14, { lineBreak: false });
  } else {
    if (!singlePageEmp && y + rowH + 42 > bottom()) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    const totH = singlePageEmp ? 18 : rowH + 2;
    doc.roundedRect(left, y + 2, usable, totH, 3).fill('#0F2942');
    let x = left;
    cols.forEach((c, i) => {
      const val = i === 0 ? 'Total' : (c.sum ? textValue(c, report.totals[c.key]) : '');
      const align = c.align || (['int', 'money', 'hours'].includes(c.type) ? 'right' : 'center');
      doc.font(f.bold).fontSize(fontSize).fillColor('#FFFFFF')
        .text(val, x + 3, y + 2 + (totH - fontSize) / 2, { width: c.w - 6, height: fontSize + 2, ellipsis: true, align, lineBreak: false });
      x += c.w;
    });
    y += totH + (singlePageEmp ? 28 : 34);

    // Signature lines (anchored safely above page footer)
    const maxSigY = doc.page.height - doc.page.margins.bottom - 34;
    const sigY = Math.min(y, maxSigY);
    const sigW = singlePageEmp ? 120 : 140;
    const sigLabels = ['Prepared By', 'HR / Admin Officer', 'Authorized Signature'];
    sigLabels.forEach((lbl, idx) => {
      const sx = left + (usable / 3) * idx + (usable / 3 - sigW) / 2;
      doc.moveTo(sx, sigY).lineTo(sx + sigW, sigY).lineWidth(0.7).strokeColor('#94A3B8').stroke();
      doc.font(f.bold).fontSize(7.5).fillColor(MUTED).text(lbl, sx, sigY + 4, { width: sigW, align: 'center', lineBreak: false });
    });
  }

  // Draw page footers with bottom margin temporarily zeroed so PDFKit never spawns blank pages
  const dhakaFoot = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short', year: 'numeric' });
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const savedBottomMargin = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const fy = doc.page.height - 18;
    doc.moveTo(left, fy - 4).lineTo(left + usable, fy - 4).lineWidth(0.5).strokeColor('#CBD5E1').stroke();
    doc.font(f.regular).fontSize(7.2).fillColor(MUTED)
      .text(`Jeans Manufacturing Company Ltd. · ZKTeco Biometric Attendance & Payroll System`, left, fy, { width: usable * 0.65, align: 'left', lineBreak: false });
    doc.font(f.bold).fontSize(7.2).fillColor(MUTED)
      .text(`Page ${i + 1} of ${range.count}   ·   ${dhakaFoot}`, left, fy, { width: usable, align: 'right', lineBreak: false });
    doc.page.margins.bottom = savedBottomMargin;
  }
  doc.end();
}

/** Single payslip as a PDF. */
async function payslipPdf(p, res) {
  const settings = await getSettings();
  const cur = settings.currency;
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Payslip ${p.month} — ${p.name}`, Author: settings.company_name } });
  const f = registerFonts(doc);
  doc.pipe(res);
  const INK = '#0F1B2A', MUTED = '#5B6B7C';
  const left = 48, width = doc.page.width - 96;

  doc.font(f.bold).fontSize(18).fillColor(INK).text(settings.company_name, left, 48);
  doc.font(f.regular).fontSize(11).fillColor(MUTED).text(`Payslip for ${p.month}`);
  if (p.run_status !== 'finalized') doc.fillColor('#B42318').fontSize(9).text('DRAFT — not final until payroll is finalised');
  doc.moveDown(1);

  const kv = (k, v, x, y) => {
    doc.font(f.regular).fontSize(8.5).fillColor(MUTED).text(k, x, y, { width: 200, lineBreak: false });
    doc.font(f.bold).fontSize(10.5).fillColor(INK).text(v || '—', x, y + 11, { width: 200, lineBreak: false });
  };
  const y0 = doc.y;
  kv('Employee', p.name, left, y0); kv('Employee code', p.employee_code, left + 260, y0);
  kv('Department', p.department, left, y0 + 34); kv('Designation', p.designation, left + 260, y0 + 34);
  doc.y = y0 + 78;

  const b = p.breakdown || {};
  const section = (title, items, totalLabel, total) => {
    doc.font(f.bold).fontSize(10).fillColor(INK).text(title, left, doc.y);
    doc.moveTo(left, doc.y + 2).lineTo(left + width, doc.y + 2).lineWidth(0.8).strokeColor(INK).stroke();
    doc.moveDown(0.5);
    for (const [label, amt, note] of items) {
      const y = doc.y;
      doc.font(f.regular).fontSize(9.5).fillColor(INK).text(label, left, y, { width: 260, lineBreak: false });
      if (note) doc.fillColor(MUTED).fontSize(8).text(note, left + 200, y + 1, { width: 190, lineBreak: false });
      doc.font(f.regular).fontSize(9.5).fillColor(INK).text(fmtMoney(amt), left + width - 110, y, { width: 110, align: 'right', lineBreak: false });
      doc.y = y + 16;
    }
    const y = doc.y;
    doc.font(f.bold).fontSize(10).text(totalLabel, left, y, { width: 260, lineBreak: false })
      .text(`${cur} ${fmtMoney(total)}`, left + width - 160, y, { width: 160, align: 'right', lineBreak: false });
    doc.y = y + 28;
  };

  section('Earnings', [
    ['Base pay', p.base_pay, b.workingDaysActual < b.workingDaysFull ? `prorated ${b.workingDaysActual}/${b.workingDaysFull} days` : null],
    ['Allowances', p.allowances],
    ['Overtime', p.overtime_pay, (b.overtimeMinutes || b.offDayOvertimeMinutes) ? `${fmtMin((b.overtimeMinutes || 0) + (b.offDayOvertimeMinutes || 0))} h` : null],
    ['Bonus', p.bonus, b.attendanceBonus ? 'incl. attendance bonus' : null],
  ], 'Gross earnings', p.gross);
  section('Deductions', [
    ['Absence / unpaid leave', p.absence_deduction, `${(b.absentDays || 0) + (b.unpaidLeaveDays || 0) + (b.halfDays || 0) * 0.5} day(s)`],
    ['Late arrivals', p.late_deduction, `${b.lateCount || 0} late, ${b.lateDeductionDays || 0} day(s) deducted`],
    ['Provident fund', p.pf_deduction],
    ['Income tax', p.tax_deduction],
    ['Other deductions', p.other_deduction],
  ], 'Total deductions', p.total_deductions);

  const netY = doc.y;
  doc.rect(left, netY, width, 34).fill(INK);
  doc.font(f.bold).fontSize(12).fillColor('#FFFFFF')
    .text('Net pay', left + 12, netY + 11, { lineBreak: false })
    .text(`${cur} ${fmtMoney(p.net_pay)}`, left + width - 222, netY + 11, { width: 210, align: 'right', lineBreak: false });
  doc.end();
}

module.exports = { REPORT_TYPES, buildReport, buildEmployeeAttendanceReport, toXlsx, toPdf, payslipPdf };
