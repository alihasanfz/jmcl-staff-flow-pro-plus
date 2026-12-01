// Department Management: Full CRUD with Auto In-Time & Out-Time Schedules
import { get, post, put, del } from '../api.js';
import { html, setHTML, $, $$, esc, icon, badge, toast, modal, confirmDialog } from '../ui.js';
import { t } from '../i18n.js';

function fmt12h(hhmm) {
  if (!hhmm) return '—';
  const [hStr, mStr] = String(hhmm).split(':');
  let h = parseInt(hStr, 10) || 0;
  const m = String(parseInt(mStr, 10) || 0).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${String(h).padStart(2, '0')}:${m} ${ampm}`;
}

export async function render(view) {
  setHTML(view, html`
    <div class="stack">
      <div class="row between" style="flex-wrap:wrap; gap:10px;">
        <div>
          <h2>${t('departments')}</h2>
          <p class="muted">Configure automatic In-Time, Out-Time, grace period, and overtime rules per department. Employees follow their department schedule automatically.</p>
        </div>
        <div class="row" style="gap:8px;">
          <button class="btn" id="sync-all-depts" title="Sync every department's shift timing to all its employees">${icon('clock')} Sync All Employees</button>
          <button class="btn primary" id="add-dept">${icon('plus')} ${t('add')} ${t('department')}</button>
        </div>
      </div>

      <div class="panel">
        <header>
          <div class="search-input-wrap">
            ${icon('search')}
            <input type="text" id="dept-search" placeholder="${t('search')} ${t('departments')}...">
          </div>
          <span class="small muted" id="dept-count"></span>
        </header>
        <div class="body flush">
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Department</th>
                  <th>Auto In-Time</th>
                  <th>Auto Out-Time</th>
                  <th>Grace &amp; Break</th>
                  <th>Overtime</th>
                  <th>Employees</th>
                  <th class="r">${t('actions')}</th>
                </tr>
              </thead>
              <tbody id="dept-tbody">
                <tr><td colspan="7" class="empty">${t('loading')}</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  `);

  let departments = [];
  let shifts = [];

  async function load() {
    try {
      const [res, sRes] = await Promise.all([
        get('/departments'),
        get('/org/shifts').catch(() => ({ shifts: [] })),
      ]);
      departments = res.departments || [];
      shifts = sRes.shifts || [];
      renderTable();
    } catch (e) {
      setHTML($('#dept-tbody'), html`<tr><td colspan="7" class="empty notice bad">${e.message}</td></tr>`);
    }
  }

  function renderTable() {
    const q = ($('#dept-search')?.value || '').toLowerCase().trim();
    const filtered = departments.filter((d) =>
      !q || d.name.toLowerCase().includes(q) || (d.code && d.code.toLowerCase().includes(q))
    );

    $('#dept-count').textContent = `${filtered.length} department(s)`;

    const tbody = $('#dept-tbody');
    if (!filtered.length) {
      setHTML(tbody, html`<tr><td colspan="7" class="empty">${t('noData')}</td></tr>`);
      return;
    }

    setHTML(tbody, html`
      ${filtered.map((d) => {
        const start = d.shift_start || '09:30';
        const end = d.shift_end || '19:00';
        const grace = d.shift_grace ?? 10;
        const brk = d.shift_break ?? 60;
        return html`
          <tr>
            <td>
              <b style="color:var(--text); font-size:14px;">${d.name}</b>
              ${d.code ? html`<span class="badge waiting" style="margin-left:6px; font-size:10px; font-family:monospace;">${d.code}</span>` : ''}
            </td>
            <td>
              <span class="badge" style="background:#dcfce7; color:#15803d; border:1px solid #86efac; font-weight:700; font-family:monospace; white-space:nowrap;">
                🟢 ${fmt12h(start)}
              </span>
            </td>
            <td>
              <span class="badge" style="background:#fee2e2; color:#b91c1c; border:1px solid #fecaca; font-weight:700; font-family:monospace; white-space:nowrap;">
                🔴 ${fmt12h(end)}
              </span>
            </td>
            <td>
              <span class="small muted">${grace}m grace · ${brk}m break</span>
            </td>
            <td>
              <span class="badge ${d.overtime_eligible !== false ? 'present' : 'waiting'}" style="font-weight:600; font-size:11px;">
                ${d.overtime_eligible !== false ? 'OT Eligible' : 'No Overtime'}
              </span>
            </td>
            <td><span class="badge waiting" style="font-weight:600;">${d.employees || d.employee_count || 0} employees</span></td>
            <td class="r">
              <div class="action-btns">
                <button class="action-btn primary" data-edit="${d.id}">${icon('edit')} Set Time / Edit</button>
                <button class="action-btn danger" data-del="${d.id}" data-name="${d.name}">${icon('trash')} ${t('delete')}</button>
              </div>
            </td>
          </tr>
        `;
      })}
    `);

    $$('[data-edit]', tbody).forEach((b) => {
      b.addEventListener('click', () => {
        const d = departments.find((item) => String(item.id) === b.dataset.edit);
        if (d) openDeptModal(d);
      });
    });

    $$('[data-del]', tbody).forEach((b) => {
      b.addEventListener('click', async () => {
        const ok = await confirmDialog(
          `${t('delete')} ${b.dataset.name}?`,
          `Are you sure you want to delete this department? Employees assigned to it will be unlinked.`,
          { danger: true, confirmLabel: t('delete') }
        );
        if (!ok) return;
        try {
          await del(`/departments/${b.dataset.del}`);
          toast(`Department "${b.dataset.name}" deleted`);
          load();
        } catch (ex) {
          toast(ex.message, 'bad');
        }
      });
    });
  }

  function openDeptModal(dept = null) {
    const isEdit = Boolean(dept);
    const defaultStart = dept?.shift_start || (dept?.name?.toLowerCase().includes('commercial') ? '09:20' : dept?.name?.toLowerCase().includes('store') ? '08:00' : '09:30');
    const defaultEnd = dept?.shift_end || (dept?.name?.toLowerCase().includes('store') ? '17:00' : '19:00');
    const defaultGrace = dept?.shift_grace ?? (dept?.name?.toLowerCase().includes('commercial') || dept?.name?.toLowerCase().includes('store') ? 0 : 10);
    const defaultBreak = dept?.shift_break ?? 60;

    modal({
      title: isEdit ? `Department Schedule & Details: ${dept.name}` : `${t('add')} ${t('department')}`,
      submitLabel: 'Save & Sync Employees',
      body: html`
        <div class="form-grid">
          <label>Department Name *
            <input type="text" name="name" required value="${dept?.name || ''}" placeholder="e.g. Store, Commercial, Accounts">
          </label>
          <label>Department Code
            <input type="text" name="code" value="${dept?.code || ''}" placeholder="e.g. STR, COM, ACC">
          </label>

          <div class="wide" style="background:var(--paper-2, #f8fafc); border:1px solid var(--line, #e2e8f0); border-radius:10px; padding:12px 14px;">
            <div class="row between" style="margin-bottom:10px; align-items:center;">
              <b style="font-size:13px; color:var(--text);">⏰ Auto In-Time &amp; Out-Time Schedule</b>
              <select id="dept-preset-shift" style="width:auto; font-size:12px; padding:4px 8px;">
                <option value="">Load Preset Shift...</option>
                ${shifts.map((s) => html`
                  <option value="${s.id}" data-start="${s.start_time}" data-end="${s.end_time}" data-grace="${s.grace_minutes}" data-break="${s.break_minutes}" data-ot="${s.allow_overtime !== false ? '1' : '0'}">
                    ${s.name} (${s.start_time} – ${s.end_time})
                  </option>
                `)}
              </select>
            </div>
            <div class="form-grid" style="grid-template-columns: 1fr 1fr; gap:12px;">
              <label style="font-weight:700; color:#15803d;">
                Auto In-Time (Start) *
                <input type="time" name="inTime" required value="${defaultStart}" style="font-size:15px; font-weight:700;">
              </label>
              <label style="font-weight:700; color:#b91c1c;">
                Auto Out-Time (End) *
                <input type="time" name="outTime" required value="${defaultEnd}" style="font-size:15px; font-weight:700;">
              </label>
              <label>
                Late Grace (Minutes)
                <input type="number" name="graceMinutes" min="0" max="120" value="${defaultGrace}">
              </label>
              <label>
                Break Duration (Minutes)
                <input type="number" name="breakMinutes" min="0" max="240" value="${defaultBreak}">
              </label>
            </div>
            <span class="hint" style="display:block; margin-top:6px;">
              Saves this department's dedicated schedule automatically and updates all employees in this department.
            </span>
          </div>

          <label class="wide check" style="margin-top: 2px;">
            <input type="checkbox" name="overtimeEligible" ${dept ? (dept.overtime_eligible !== false ? 'checked' : '') : 'checked'}>
            <span><b>Allow Overtime for this Department</b> (Employees will be tracked for overtime payout)</span>
          </label>
          <label class="wide check">
            <input type="checkbox" name="applyToEmployees" checked>
            <span><b>Auto-Apply to all employees in this department</b> (Instantly update their shift &amp; recalculate attendance)</span>
          </label>
        </div>
      `,
      onOpen: (form) => {
        const presetSel = $('#dept-preset-shift', form);
        if (presetSel) {
          presetSel.addEventListener('change', () => {
            const opt = presetSel.options[presetSel.selectedIndex];
            if (!opt || !opt.value) return;
            form.inTime.value = opt.dataset.start || '09:30';
            form.outTime.value = opt.dataset.end || '19:00';
            form.graceMinutes.value = opt.dataset.grace ?? '10';
            form.breakMinutes.value = opt.dataset.break ?? '60';
            form.overtimeEligible.checked = opt.dataset.ot !== '0';
          });
        }
      },
      onSubmit: async (form, close) => {
        const payload = {
          name: form.name.value.trim(),
          code: form.code.value.trim() || null,
          inTime: form.inTime.value,
          outTime: form.outTime.value,
          graceMinutes: parseInt(form.graceMinutes.value, 10) || 0,
          breakMinutes: parseInt(form.breakMinutes.value, 10) || 0,
          overtimeEligible: form.overtimeEligible.checked,
          applyToEmployees: form.applyToEmployees.checked,
        };
        if (isEdit) {
          const r = await put(`/departments/${dept.id}`, payload);
          toast(`Department "${payload.name}" (${fmt12h(payload.inTime)} – ${fmt12h(payload.outTime)}) updated & ${r.updatedEmployees ?? 0} employee(s) synced!`);
        } else {
          await post('/departments', payload);
          toast(`Department "${payload.name}" created with auto schedule!`);
        }
        close();
        load();
      },
    });
  }

  $('#sync-all-depts')?.addEventListener('click', async () => {
    try {
      const r = await post('/departments/sync-all', {});
      toast(`Synced ${r.departmentsSynced} department(s) across ${r.updatedEmployees} employee(s)!`);
      load();
    } catch (e) {
      toast(e.message, 'bad');
    }
  });
  $('#add-dept')?.addEventListener('click', () => openDeptModal());
  $('#dept-search')?.addEventListener('input', renderTable);

  load();
}

