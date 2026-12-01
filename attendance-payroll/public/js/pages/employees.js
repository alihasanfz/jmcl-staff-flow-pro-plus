import { get, post, patch, put, del, qs } from '../api.js';
import { html, setHTML, $, $$, esc, fmtMoney, fmtDateLong, badge, toast, modal, formValues, confirmDialog, icon } from '../ui.js';
import { t } from '../i18n.js';
import { canEdit } from '../permissions.js';
import { showEmployeeAttendanceProfile } from '../components/employeeAttendanceProfile.js';

export async function render(view, state) {
  // Master administrators can perform destructive actions like delete and reset password
  const isMasterAdmin = ['admin', 'company_admin', 'super_admin'].includes(state.user.role);
  const isAdmin = isMasterAdmin;
  const canViewPw = isMasterAdmin || ['hr_manager', 'hr_executive', 'hr'].includes(state.user.role);

  // Department managers, employees, and staff can NEVER add, edit, or delete employees
  const isRestrictedRole = ['dept_manager', 'employee', 'staff'].includes(state.user.role);

  // Can only edit/add if NOT a restricted role AND has edit permission for employees
  const canEditEmployees = !isRestrictedRole && canEdit(state.user, 'employees') && ['super_admin', 'company_admin', 'admin', 'hr_manager', 'hr_executive', 'hr'].includes(state.user.role);

  // Can only delete if master admin AND has edit rights
  const canDeleteEmployees = isMasterAdmin && canEdit(state.user, 'employees');

  const f = { q: '', department: '', active: 'true' };
  let currentUsers = [];
  
  let shifts = [];
  let departments = [];
  let designations = [];

  try {
    const [sRes, dRes, desRes] = await Promise.all([
      get('/org/shifts').catch(() => ({ shifts: [] })),
      get('/departments').catch(() => ({ departments: [] })),
      get('/designations').catch(() => ({ designations: [] })),
    ]);
    shifts = sRes.shifts || [];
    departments = dRes.departments || [];
    designations = desRes.designations || [];
  } catch { /* ignore */ }

  function formatEmergencyContact(ec) {
    if (!ec) return '';
    if (typeof ec === 'string') {
      if (ec === '[object Object]' || ec.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(ec);
          return formatEmergencyContact(parsed);
        } catch (_) {
          return ec === '[object Object]' ? '' : ec;
        }
      }
      return ec === '[object Object]' ? '' : ec;
    }
    if (typeof ec === 'object') {
      const parts = [ec.contact, ec.name, ec.phone, ec.relationship].filter(Boolean);
      return parts.join(' - ');
    }
    return String(ec);
  }

  const secretDialog = (title, who, pw) => modal({
    title, cancelLabel: t('close'), narrow: true,
    body: html`<p>Share this temporary password with <b>${who}</b> securely. It is shown only once, and they will be prompted to change it at first sign-in:</p><div class="secret">${pw}</div>`,
  });

  const load = async () => {
    const { users } = await get(`/users${qs(f)}`);
    currentUsers = users || [];
    const container = $('#list');
    
    if (!currentUsers.length) {
      setHTML(container, html`<p class="empty">${t('noData')}</p>`);
      return;
    }

    setHTML(container, html`
      <table>
        <thead>
          <tr>
            <th>${t('name')}</th>
            <th>${t('department')} &amp; ${t('designation')}</th>
            <th>Biometric PIN</th>
            <th>${t('shift')}</th>
            <th class="r">${t('salary')}</th>
            <th>${t('status')}</th>
            <th class="r">${t('actions')}</th>
          </tr>
        </thead>
        <tbody id="emp-tbody">
          ${currentUsers.map((u) => html`
            <tr>
              <td class="nameCell" style="cursor:pointer;" data-view="${u.id}" title="Click to view full attendance analytics">
                <div style="display:flex; align-items:center; gap:10px;">
                  <div class="emp-table-avatar">
                    ${u.photo ? html`
                      <img src="${u.photo}" alt="${u.name}" class="emp-table-avatar-img" />
                    ` : (u.name || 'E').slice(0, 2).toUpperCase()}
                  </div>
                  <div>
                    <b style="color:var(--primary); font-size:13.5px; display:block;">${u.name}</b>
                    <span style="font-size:11.5px; color:var(--text-muted); display:block; margin-top:2px;">${u.employee_code || u.employee_id || '—'} · ${u.email}</span>
                  </div>
                </div>
              </td>
              <td>
                <span class="badge waiting">${u.department || 'General'}</span>
                <div class="small muted">${u.designation || 'Staff'}</div>
              </td>
              <td><span class="font-mono num">${u.device_pin || u.biometric_pin || '—'}</span></td>
              <td class="muted">${u.shift_name || html`<span class="badge late">No shift</span>`}</td>
              <td class="r">
                <b>${fmtMoney(u.base_salary || u.basic_salary)}</b>
                <div class="small muted">Gross: ${fmtMoney((Number(u.base_salary || 0) + Number(u.allowances || 0)))}</div>
              </td>
              <td>${badge(u.active !== false && u.status !== 'inactive' ? 'active' : 'inactive')}</td>
              <td class="r">
                <div class="action-btns">
                  <button type="button" class="action-btn primary" data-view="${u.id}">📊 Analytics</button>
                  <button type="button" class="action-btn" data-info="${u.id}">Profile</button>
                  ${canEditEmployees ? html`
                    <button type="button" class="action-btn" data-edit="${u.id}">${icon('edit')} ${t('edit')}</button>
                  ` : ''}
                  ${canDeleteEmployees ? html`
                    <button type="button" class="action-btn" data-reset="${u.id}" data-name="${u.name}">Reset</button>
                    ${u.id !== state.user.id ? html`<button type="button" class="action-btn danger" data-del="${u.id}" data-name="${u.name}">${icon('trash')} ${t('delete')}</button>` : ''}
                  ` : ''}
                </div>
              </td>
            </tr>
          `)}
        </tbody>
      </table>
    `);

    const tbody = $('#emp-tbody', container) || container;

    // Direct event listener attachment (as in roles.js and shifts.js)
    $$('[data-view]', tbody).forEach((b) => {
      b.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        showEmployeeAttendanceProfile(b.dataset.view);
      };
    });

    $$('[data-info]', tbody).forEach((b) => {
      b.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const emp = currentUsers.find((u) => String(u.id) === b.dataset.info);
        if (emp) viewProfile(emp);
      };
    });

    $$('[data-edit]', tbody).forEach((b) => {
      b.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const emp = currentUsers.find((u) => String(u.id) === b.dataset.edit);
        if (emp) edit(emp);
      };
    });

    $$('[data-reset]', tbody).forEach((b) => {
      b.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ok = await confirmDialog('Reset password?', `A temporary password will be generated for ${b.dataset.name}.`, { danger: true });
        if (!ok) return;
        try {
          const r = await post(`/users/${b.dataset.reset}/reset-password`);
          secretDialog('Temporary password', b.dataset.name, r.temporaryPassword);
        } catch (err) {
          toast(err.message, 'bad');
        }
      };
    });

    $$('[data-del]', tbody).forEach((b) => {
      b.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ok = await confirmDialog(
          `${t('delete')} ${b.dataset.name}?`,
          'Are you sure you want to delete this employee? If attendance or payroll records exist, the employee will be deactivated safely to preserve history.',
          { confirmLabel: t('delete'), danger: true }
        );
        if (!ok) return;
        try {
          await del(`/users/${b.dataset.del}`);
          toast('Employee removed');
          load();
        } catch (err) {
          toast(err.message, 'bad');
        }
      };
    });

    // Fallback event delegation on container
    container.onclick = async (e) => {
      const viewBtn = e.target.closest('[data-view]');
      if (viewBtn) {
        e.preventDefault();
        const emp = currentUsers.find((u) => String(u.id) === viewBtn.dataset.view);
        if (emp) viewProfile(emp);
        return;
      }

      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) {
        e.preventDefault();
        const emp = currentUsers.find((u) => String(u.id) === editBtn.dataset.edit);
        if (emp) edit(emp);
        return;
      }

      const resetBtn = e.target.closest('[data-reset]');
      if (resetBtn) {
        e.preventDefault();
        const ok = await confirmDialog('Reset password?', `A temporary password will be generated for ${resetBtn.dataset.name}.`, { danger: true });
        if (!ok) return;
        try {
          const r = await post(`/users/${resetBtn.dataset.reset}/reset-password`);
          secretDialog('Temporary password', resetBtn.dataset.name, r.temporaryPassword);
        } catch (err) {
          toast(err.message, 'bad');
        }
        return;
      }

      const delBtn = e.target.closest('[data-del]');
      if (delBtn) {
        e.preventDefault();
        const ok = await confirmDialog(
          `${t('delete')} ${delBtn.dataset.name}?`,
          'Are you sure you want to delete this employee? If attendance or payroll records exist, the employee will be deactivated safely to preserve history.',
          { confirmLabel: t('delete'), danger: true }
        );
        if (!ok) return;
        try {
          await del(`/users/${delBtn.dataset.del}`);
          toast('Employee removed');
          load();
        } catch (err) {
          toast(err.message, 'bad');
        }
        return;
      }
    };
  };

  const viewProfile = (u) => {
    if (!u) {
      toast('Employee profile not found', 'bad');
      return;
    }

    try {
      modal({
        title: `Employee Profile: ${u.name || ''}`,
        wide: true,
        cancelLabel: t('close'),
        submitLabel: canEditEmployees ? `${t('edit')} Employee` : undefined,
        onSubmit: canEditEmployees ? async (form, close) => {
          close();
          edit(u);
        } : undefined,
        body: html`
          <div class="stack">
            <div class="row between" style="border-bottom: 1px solid var(--line); padding-bottom: 14px; align-items:center;">
              <div style="display:flex; align-items:center; gap:16px;">
                <div class="profile-modal-avatar">
                  ${u.photo ? html`
                    <img src="${u.photo}" alt="${u.name}" class="profile-modal-avatar-img" />
                  ` : (u.name || 'E').slice(0, 2).toUpperCase()}
                </div>
                <div>
                  <h2 style="margin-bottom: 4px;">${u.name}</h2>
                  <span class="badge ${u.active ? 'active' : 'inactive'}">${u.active ? 'Active Employee' : 'Inactive'}</span>
                  <span class="badge waiting" style="margin-left: 6px;">${u.department || 'General'}</span>
                </div>
              </div>
              <div style="text-align: right;">
                <span class="small muted">Employee ID</span>
                <div style="font-size: 16px; font-weight: 700;">${u.employee_code || u.employee_id || '—'}</div>
                <span class="small muted">Biometric PIN: <b>${u.device_pin || u.biometric_pin || '—'}</b></span>
              </div>
            </div>

            <div class="cols-eq">
              <div class="panel">
                <header><b>Personal &amp; Contact Details</b></header>
                <div class="body stack" style="gap: 8px;">
                  <div class="kv"><dt>Email:</dt><dd>${u.email}</dd></div>
                  <div class="kv"><dt>Phone:</dt><dd>${u.phone || '—'}</dd></div>
                  <div class="kv"><dt>Address:</dt><dd>${u.address || '—'}</dd></div>
                  <div class="kv"><dt>NID Number:</dt><dd>${u.nid_number || '—'}</dd></div>
                  <div class="kv"><dt>Blood Group:</dt><dd>${u.blood_group || '—'}</dd></div>
                  <div class="kv"><dt>Emergency Contact:</dt><dd>${formatEmergencyContact(u.emergency_contact) || '—'}</dd></div>
                  ${canViewPw && u.raw_password ? html`
                    <div class="kv">
                      <dt>Password:</dt>
                      <dd style="display:inline-flex; align-items:center; gap:6px;">
                        <span class="font-mono" id="profile-emp-pw" data-pw="${esc(u.raw_password)}" style="font-weight:600; letter-spacing:1px;">••••••••</span>
                        <button type="button" id="btn-toggle-profile-pw" style="background:none; border:none; cursor:pointer; font-size:13px; padding:0 2px;" title="Click to view/hide password">👁️</button>
                      </dd>
                    </div>
                  ` : ''}
                </div>
              </div>

              <div class="panel">
                <header><b>Employment &amp; Compensation</b></header>
                <div class="body stack" style="gap: 8px;">
                  <div class="kv"><dt>Department:</dt><dd>${u.department || '—'}</dd></div>
                  <div class="kv"><dt>Designation:</dt><dd>${u.designation || '—'}</dd></div>
                  <div class="kv"><dt>Shift:</dt><dd>${u.shift_name || 'No Shift Assigned'}</dd></div>
                  <div class="kv"><dt>Overtime:</dt><dd>${u.overtime_eligible !== false ? html`<span class="badge online" style="font-size:11px;">OT Eligible (অনুমোদিত)</span>` : html`<span class="badge offline" style="font-size:11px;">OT Disabled (বন্ধ)</span>`}</dd></div>
                  <div class="kv"><dt>Joined:</dt><dd>${fmtDateLong(u.join_date)}</dd></div>
                  <div class="kv"><dt>Basic Salary:</dt><dd>${fmtMoney(u.base_salary)}</dd></div>
                  <div class="kv"><dt>Allowances:</dt><dd>${fmtMoney(u.allowances)}</dd></div>
                  <div class="kv total"><dt>Gross Salary:</dt><dd>${fmtMoney(Number(u.base_salary || 0) + Number(u.allowances || 0))}</dd></div>
                </div>
              </div>
            </div>
          </div>
        `,
      });

      setTimeout(() => {
        const pwSpan = $('#profile-emp-pw');
        const toggleBtn = $('#btn-toggle-profile-pw');
        if (pwSpan && toggleBtn) {
          toggleBtn.addEventListener('click', () => {
            if (pwSpan.textContent === '••••••••') {
              pwSpan.textContent = pwSpan.dataset.pw;
              pwSpan.style.color = '#0284c7';
              toggleBtn.textContent = '🙈';
              toggleBtn.title = 'Click to hide password';
            } else {
              pwSpan.textContent = '••••••••';
              pwSpan.style.color = 'inherit';
              toggleBtn.textContent = '👁️';
              toggleBtn.title = 'Click to view password';
            }
          });
        }
      }, 50);
    } catch (err) {
      console.error('viewProfile error:', err);
      toast(err.message, 'bad');
    }
  };

  const edit = (u) => {
    const isNew = !u;
    const canRole = isMasterAdmin;

    try {
      modal({
        title: isNew ? 'Quick Add Employee (Name & ID)' : `Edit Employee: ${u.name || ''}`,
        submitLabel: isNew ? 'Save Employee' : 'Save Changes',
        wide: true,
        body: html`
          <div class="stack" style="gap:16px;">
            <!-- Employee Photo Card -->
            <div style="background:var(--paper-2); border:1px solid var(--border); border-radius:10px; padding:14px 16px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:14px;">
              <div style="display:flex; align-items:center; gap:14px;">
                <div id="emp-photo-circle" style="position:relative; width:64px; height:64px; border-radius:50%; overflow:hidden; border:2px solid #0284c7; background:linear-gradient(135deg, #0284c7 0%, #0369a1 100%); color:#fff; display:grid; place-items:center; cursor:pointer; flex-shrink:0;" title="Click to upload/change photo">
                  ${u?.photo ? html`<img src="${u.photo}" id="emp-photo-preview-img" style="width:100%; height:100%; object-fit:cover;" />` : html`<span id="emp-photo-preview-text" style="font-size:20px; font-weight:750;">${(u?.name || 'E').slice(0, 2).toUpperCase()}</span>`}
                  <div style="position:absolute; bottom:0; left:0; right:0; background:rgba(0,0,0,0.6); color:#fff; font-size:9px; text-align:center; padding:1px 0;">📷 Edit</div>
                </div>
                <div>
                  <div style="font-weight:700; font-size:13px; color:var(--text);">Employee Photo / Portrait (কর্মীর ছবি)</div>
                  <div class="small muted">Upload JPG, PNG or WebP. Auto-optimized for crisp display.</div>
                  <div style="display:flex; gap:8px; margin-top:6px;">
                    <button type="button" class="btn sm" id="btn-choose-emp-photo" style="padding:2px 10px; font-size:11.5px; font-weight:600;">📁 Choose Photo</button>
                    <button type="button" class="btn sm danger" id="btn-remove-emp-photo" style="padding:2px 8px; font-size:11.5px; ${u?.photo ? '' : 'display:none;'}">🗑️ Remove</button>
                  </div>
                </div>
              </div>
              <input type="file" id="input-emp-file-upload" accept="image/jpeg,image/png,image/webp,image/gif" style="display:none;">
              <input type="hidden" name="photo" id="input-emp-photo-val" value="${u?.photo || ''}">
            </div>

            <!-- Primary Quick Register Box: Name and ID -->
            <div style="background:var(--paper-2); border:2px solid #2563eb; border-radius:10px; padding:16px; box-shadow:0 2px 8px rgba(37,99,235,0.08);">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                <span style="font-size:14px; font-weight:700; color:#1d4ed8; display:flex; align-items:center; gap:6px;">
                  ${icon('plus')} ${isNew ? 'Quick Add (Enter Name & Machine ID to Save)' : 'Primary Biometric Identity'}
                </span>
                <span class="badge online" style="font-size:11px;">Instant Device Sync</span>
              </div>

              <div class="form-grid" style="grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap:14px;">
                <label class="wide" style="font-weight:700;">
                  Full Name *
                  <input type="text" name="name" required maxlength="120" value="${u?.name || ''}" placeholder="e.g. Md. Rahim" autofocus style="font-size:15px; font-weight:600;">
                </label>

                <label style="font-weight:700;">
                  Biometric PIN / Machine ID *
                  <input type="text" name="devicePin" inputmode="numeric" pattern="[0-9]{1,9}" value="${u?.device_pin || u?.biometric_pin || ''}" placeholder="e.g. 55" style="font-size:15px; font-weight:700; font-family:monospace; color:var(--primary);">
                  <span class="hint" style="color:#2563eb; font-weight:600;">Must match numeric ID registered on uFace800 or SenseFace terminal.</span>
                </label>

                <label style="font-weight:700;">
                  Employee Code / ID
                  <input type="text" name="employeeCode" maxlength="32" value="${u?.employee_code || u?.employee_id || ''}" placeholder="Auto: EMP0055">
                  <span class="hint">Auto-generated from PIN if left blank.</span>
                </label>

                <label class="wide" style="font-weight:700;">
                  Work Shift
                  <select name="shiftId" style="font-weight:600;">
                    ${shifts.map((s) => html`
                      <option value="${s.id}" ${
                        (u?.shift_id === s.id || (!u?.shift_id && s.name && s.name.includes('uFace800'))) ? 'selected' : ''
                      }>${s.name} (${s.start_time} - ${s.end_time})</option>
                    `)}
                  </select>
                  <span class="hint">Default shift: ZK-uFace800 (09:30 AM – 07:00 PM).</span>
                </label>

                <label class="check wide" style="margin-top:4px; font-weight:600; display:flex; align-items:center; gap:8px;">
                  <input type="checkbox" name="overtimeEligible" ${u ? (u.overtime_eligible !== false ? 'checked' : '') : 'checked'} style="transform:scale(1.2);">
                  <span><b>Overtime Eligible</b> (অভারটাইম কার্যকর — টিক চিহ্ন থাকলে অতিরিক্ত কাজের সময় গণ্য হবে)</span>
                </label>
              </div>
            </div>

          <!-- Collapsible Optional & Profile Details -->
          <details style="border:1px solid var(--line); border-radius:8px; padding:12px 16px; background:var(--paper);" ${!isNew ? 'open' : ''}>
            <summary style="font-weight:600; color:var(--text); cursor:pointer; font-size:13px; user-select:none;">
              ▼ Additional Profile &amp; Salary Details (Optional — click to expand)
            </summary>
            <div class="form-grid" style="margin-top:14px;">
              <label>Work Email (Login ID)
                <input type="email" name="email" value="${u?.email || ''}" placeholder="Auto: emp[PIN]@company.local">
              </label>
              <label>Phone Number
                <input type="text" name="phone" value="${u?.phone || ''}" placeholder="+880 1700 000000">
              </label>
              <label>Department
                <select name="department">
                  <option value="General">General</option>
                  ${departments.map((d) => html`
                    <option value="${d.name}" ${(u?.department || 'General') === d.name ? 'selected' : ''}>${d.name}</option>
                  `)}
                </select>
              </label>
              <label>Designation
                <select name="designation">
                  <option value="Staff">Staff</option>
                  ${designations.map((d) => html`
                    <option value="${d.title}" ${(u?.designation || 'Staff') === d.title ? 'selected' : ''}>${d.title}</option>
                  `)}
                </select>
              </label>
              <label>System Role
                <select name="role" ${canRole ? '' : 'disabled'}>
                  ${[
                    ['employee', 'Employee (Staff)'],
                    ['hr', 'HR Staff'],
                    ['hr_manager', 'HR Manager'],
                    ['accounts_manager', 'Accounts Manager'],
                    ['admin', 'Administrator'],
                  ].map(([v, l]) => html`<option value="${v}" ${(u?.role || 'employee') === v ? 'selected' : ''}>${l}</option>`)}
                </select>
              </label>
              <label>Joining Date
                <input type="date" name="joinDate" value="${u?.join_date || state.meta?.today || new Date().toISOString().slice(0, 10)}">
              </label>
              <label>Basic Salary (BDT)
                <input type="number" name="baseSalary" min="0" step="0.01" value="${u?.base_salary ?? 0}">
              </label>
              <label>Allowances (BDT)
                <input type="number" name="allowances" min="0" step="0.01" value="${u?.allowances ?? 0}">
              </label>
              <label class="wide">Address
                <input type="text" name="address" value="${u?.address || ''}" placeholder="Street, City, Postal Code">
              </label>
              <label>Emergency Contact
                <input type="text" name="emergency_contact" value="${formatEmergencyContact(u?.emergency_contact)}" placeholder="Name &amp; Phone">
              </label>
              <label>NID Number
                <input type="text" name="nid_number" value="${u?.nid_number || ''}" placeholder="National Identity Number">
              </label>
              ${isNew ? html`
                <label class="wide">Initial Password
                  <div style="position:relative; display:flex; align-items:center; margin-top:4px;">
                    <input type="password" id="emp-modal-pw" name="password" minlength="4" value="Demo@12345" style="width:100%; padding-right:75px; font-family:monospace; font-size:13.5px; font-weight:600;">
                    <button type="button" id="btn-toggle-emp-modal-pw" class="btn sm" style="position:absolute; right:6px; height:28px; padding:0 8px; font-size:12px; display:inline-flex; align-items:center; gap:4px; background:var(--bg-card,#f1f5f9); border:1px solid var(--border); cursor:pointer;" title="Click to view/hide password">
                      <span id="emp-pw-eye">👁️</span> <span id="emp-pw-text">Show</span>
                    </button>
                  </div>
                  <span class="hint">Default password is Demo@12345. Click 👁️ Show to view.</span>
                </label>
              ` : html`
                <label class="wide">Login Password (optional)
                  <div style="position:relative; display:flex; align-items:center; margin-top:4px;">
                    <input type="password" id="emp-modal-pw" name="password" value="${esc(u?.raw_password || 'Demo@12345')}" placeholder="Enter new password or leave as is" style="width:100%; padding-right:75px; font-family:monospace; font-size:13.5px; font-weight:600;">
                    <button type="button" id="btn-toggle-emp-modal-pw" class="btn sm" style="position:absolute; right:6px; height:28px; padding:0 8px; font-size:12px; display:inline-flex; align-items:center; gap:4px; background:var(--bg-card,#f1f5f9); border:1px solid var(--border); cursor:pointer;" title="Click to view/hide password">
                      <span id="emp-pw-eye">👁️</span> <span id="emp-pw-text">Show</span>
                    </button>
                  </div>
                  <span class="hint">Click 👁️ Show to view current password or verify what you type.</span>
                </label>
                <label class="check" style="align-self:end">
                  <input type="checkbox" name="active" ${u.active !== false ? 'checked' : ''}> Active Employee
                </label>
              `}
            </div>
          </details>
        </div>
      `,
      onSubmit: async (form, close) => {
        const v = formValues(form);
        const pin = String(v.devicePin || v.employeeCode || '').trim();
        const code = String(v.employeeCode || (pin ? 'EMP' + pin.padStart(4, '0') : '')).trim();
        const email = String(v.email || (pin ? `emp${pin}@company.local` : '')).trim();
        const photoVal = (form.querySelector('input[name="photo"]')?.value || '').trim();

        const body = {
          name: v.name.trim(),
          photo: photoVal,
          email: email || undefined,
          phone: v.phone ? v.phone.trim() : '',
          employeeCode: code || undefined,
          devicePin: pin || undefined,
          department: v.department || 'General',
          designation: v.designation || 'Staff',
          shiftId: v.shiftId ? Number(v.shiftId) : null,
          baseSalary: Number(v.baseSalary || 0),
          allowances: Number(v.allowances || 0),
          joinDate: v.joinDate || undefined,
          address: v.address ? v.address.trim() : '',
          emergencyContact: formatEmergencyContact(v.emergency_contact) || '',
          nidNumber: v.nid_number ? v.nid_number.trim() : '',
          overtimeEligible: form.overtimeEligible ? form.overtimeEligible.checked : true,
          ...(canRole ? { role: v.role } : {}),
        };

        if (isNew) {
          const r = await post('/users', { ...body, password: v.password || 'Demo@12345' });
          close();
          toast(`Employee "${v.name}" added successfully`);
          await load();
          if (r.temporaryPassword) secretDialog('Employee Created', v.name, r.temporaryPassword);
        } else {
          const patchBody = { ...body, active: v.active };
          if (v.password) patchBody.password = v.password;
          await patch(`/users/${u.id}`, patchBody);
          close();
          toast('Employee profile updated successfully');
          load();
        }
      },
    });

    // Smart auto-fill listeners and password toggle
    setTimeout(() => {
      const pinInput = document.querySelector('input[name="devicePin"]');
      const codeInput = document.querySelector('input[name="employeeCode"]');
      const emailInput = document.querySelector('input[name="email"]');
      const deptSelect = document.querySelector('select[name="department"]');
      const shiftSelect = document.querySelector('select[name="shiftId"]');
      const otCheckbox = document.querySelector('input[name="overtimeEligible"]');

      if (deptSelect && shiftSelect) {
        deptSelect.addEventListener('change', () => {
          const matchedDept = departments.find((d) => (d.name || '').toLowerCase() === (deptSelect.value || '').toLowerCase());
          if (matchedDept?.default_shift_id) {
            shiftSelect.value = String(matchedDept.default_shift_id);
            if (otCheckbox && matchedDept.overtime_eligible !== undefined) {
              otCheckbox.checked = matchedDept.overtime_eligible !== false;
            }
          }
        });
      }

      if (pinInput && isNew) {
        pinInput.addEventListener('input', () => {
          const val = pinInput.value.trim();
          if (val) {
            if (codeInput && (!codeInput.value || codeInput.value.startsWith('EMP'))) {
              codeInput.value = `EMP${val.padStart(4, '0')}`;
            }
            if (emailInput && (!emailInput.value || emailInput.value.endsWith('@company.local'))) {
              emailInput.value = `emp${val}@company.local`;
            }
          }
        });
      }

      const empPwInput = $('#emp-modal-pw');
      const empToggleBtn = $('#btn-toggle-emp-modal-pw');
      const empEye = $('#emp-pw-eye');
      const empText = $('#emp-pw-text');
      if (empPwInput && empToggleBtn && empEye && empText) {
        empToggleBtn.addEventListener('click', (e) => {
          e.preventDefault();
          if (empPwInput.type === 'password') {
            empPwInput.type = 'text';
            empEye.textContent = '🙈';
            empText.textContent = 'Hide';
            empToggleBtn.title = 'Click to hide password';
          } else {
            empPwInput.type = 'password';
            empEye.textContent = '👁️';
            empText.textContent = 'Show';
            empToggleBtn.title = 'Click to show password';
          }
        });
      }

      // Employee Photo picker and auto-compression (max 320x320 JPEG)
      const photoCircle = $('#emp-photo-circle');
      const choosePhotoBtn = $('#btn-choose-emp-photo');
      const removePhotoBtn = $('#btn-remove-emp-photo');
      const fileInput = $('#input-emp-file-upload');
      const photoHiddenInput = $('#input-emp-photo-val');

      const handleFilePick = (file) => {
        if (!file || !file.type.startsWith('image/')) return;
        const reader = new FileReader();
        reader.onload = (e) => {
          const img = new Image();
          img.onload = () => {
            const maxDim = 320;
            let w = img.width;
            let h = img.height;
            if (w > h) {
              if (w > maxDim) {
                h = Math.round((h * maxDim) / w);
                w = maxDim;
              }
            } else {
              if (h > maxDim) {
                w = Math.round((w * maxDim) / h);
                h = maxDim;
              }
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.82);

            if (photoHiddenInput) photoHiddenInput.value = dataUrl;
            if (photoCircle) {
              photoCircle.innerHTML = `
                <img src="${dataUrl}" id="emp-photo-preview-img" style="width:100%; height:100%; object-fit:cover;" />
                <div style="position:absolute; bottom:0; left:0; right:0; background:rgba(0,0,0,0.6); color:#fff; font-size:9px; text-align:center; padding:1px 0;">📷 Edit</div>
              `;
            }
            if (removePhotoBtn) removePhotoBtn.style.display = 'inline-block';
          };
          img.src = e.target.result;
        };
        reader.readAsDataURL(file);
      };

      if (choosePhotoBtn && fileInput) {
        choosePhotoBtn.addEventListener('click', () => fileInput.click());
      }
      if (photoCircle && fileInput) {
        photoCircle.addEventListener('click', () => fileInput.click());
      }
      if (fileInput) {
        fileInput.addEventListener('change', (e) => {
          if (e.target.files && e.target.files[0]) {
            handleFilePick(e.target.files[0]);
          }
        });
      }
      if (removePhotoBtn) {
        removePhotoBtn.addEventListener('click', () => {
          if (photoHiddenInput) photoHiddenInput.value = '';
          if (photoCircle) {
            const initials = (document.querySelector('input[name="name"]')?.value || 'E').slice(0, 2).toUpperCase();
            photoCircle.innerHTML = `
              <span id="emp-photo-preview-text" style="font-size:20px; font-weight:750;">${initials}</span>
              <div style="position:absolute; bottom:0; left:0; right:0; background:rgba(0,0,0,0.6); color:#fff; font-size:9px; text-align:center; padding:1px 0;">📷 Edit</div>
            `;
          }
          removePhotoBtn.style.display = 'none';
          if (fileInput) fileInput.value = '';
        });
      }
    }, 50);
    } catch (err) {
      console.error('edit error:', err);
      toast(err.message, 'bad');
    }
  };

  // Export to CSV
  const exportEmployees = async () => {
    const { users } = await get(`/users${qs(f)}`);
    if (!users.length) return toast('No employees to export', 'bad');

    const headers = ['Employee ID', 'Name', 'Email', 'Phone', 'Department', 'Designation', 'Biometric PIN', 'Shift', 'Base Salary', 'Allowances', 'Gross Salary', 'Joining Date', 'Status'];
    const rows = users.map((u) => [
      `"${u.employee_code || u.employee_id || ''}"`,
      `"${u.name || ''}"`,
      `"${u.email || ''}"`,
      `"${u.phone || ''}"`,
      `"${u.department || ''}"`,
      `"${u.designation || ''}"`,
      `"${u.device_pin || u.biometric_pin || ''}"`,
      `"${u.shift_name || ''}"`,
      u.base_salary || 0,
      u.allowances || 0,
      Number(u.base_salary || 0) + Number(u.allowances || 0),
      `"${u.join_date || ''}"`,
      `"${u.active ? 'Active' : 'Inactive'}"`,
    ]);

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((e) => e.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `employees_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  setHTML(view, html`
    <div class="stack">
      ${!canEditEmployees ? html`
        <div class="notice" style="background:#fffbeb; border:1px solid #fef3c7; color:#92400e; padding:10px 14px; border-radius:8px; font-size:13px; margin-bottom:12px; display:flex; align-items:center; gap:8px;">
          ${icon('eye')} <span><b>View-Only Access:</b> You have permission to view employee profiles and details, but adding, editing, or deleting employees is restricted.</span>
        </div>
      ` : ''}
      <div class="row between">
        <div>
          <h2>${t('employees')}</h2>
          <p class="muted">Add, manage, and configure staff profiles, biometric IDs, shifts, and salary structures.</p>
        </div>
        <div class="row">
          <button class="btn" id="export-emp">${icon('download')} ${t('exportCsv')}</button>
          ${canEditEmployees ? html`<button class="btn primary" id="add-emp">${icon('plus')} ${t('addEmployee')}</button>` : ''}
        </div>
      </div>

      <form class="filters" id="filters">
        <div class="search-input-wrap">
          ${icon('search')}
          <input type="text" name="q" placeholder="${t('search')} name, code, email...">
        </div>
        <label>
          <select name="department">
            <option value="">${t('all')} ${t('departments')}</option>
            ${departments.map((d) => html`<option value="${d.name}">${d.name}</option>`)}
          </select>
        </label>
        <label>
          <select name="active">
            <option value="true">Active Only</option>
            <option value="false">Inactive Only</option>
            <option value="">${t('all')} Status</option>
          </select>
        </label>
        <button class="btn" type="submit">${t('filter')}</button>
      </form>

      <section class="panel">
        <div class="body flush table-wrap" id="list">
          <p class="empty">${t('loading')}</p>
        </div>
      </section>
    </div>
  `);

  $('#filters')?.addEventListener('submit', (e) => {
    e.preventDefault();
    Object.assign(f, {
      q: e.target.q.value,
      department: e.target.department.value,
      active: e.target.active.value,
    });
    load();
  });

  $('#export-emp')?.addEventListener('click', exportEmployees);
  $('#add-emp')?.addEventListener('click', () => edit(null));

  await load();
}
