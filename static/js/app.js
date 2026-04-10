const profile = JSON.parse(sessionStorage.getItem('shift-planner-profile') || 'null');

if (!profile) {
    window.location.href = '/login';
}

const state = {
    bootstrap: { organizations: [], teams: [], employees: [] },
    shifts: [],
    range: null,
    notifications: []
};

const prettySelects = new Map();
const seenNotifications = new Set();
const notificationTimes = new Map();

const shiftWindows = {
    morning: { label: 'утро', start: '06:00', end: '11:45' },
    day: { label: 'день', start: '10:00', end: '16:45' },
    evening: { label: 'вечер', start: '16:00', end: '22:45' },
    night: { label: 'ночь', start: '18:00', end: '23:45' }
};

const els = {
    userMeta: document.getElementById('userMeta'),
    logoutBtn: document.getElementById('logoutBtn'),
    organization: document.getElementById('organizationSelect'),
    team: document.getElementById('teamSelect'),
    employee: document.getElementById('employeeSelect'),
    date: document.getElementById('dateInput'),
    start: document.getElementById('startInput'),
    end: document.getElementById('endInput'),
    form: document.getElementById('scheduleForm'),
    formMessage: document.getElementById('formMessage'),
    modal: document.getElementById('shiftModal'),
    modalDateText: document.getElementById('modalDateText'),
    closeModal: document.getElementById('closeShiftModal'),
    period: document.getElementById('periodSelect'),
    view: document.getElementById('viewSelect'),
    status: document.getElementById('statusFilter'),
    exportBtn: document.getElementById('exportBtn'),
    notifications: document.getElementById('notifications'),
    notificationToggle: document.getElementById('notificationToggle'),
    notificationCount: document.getElementById('notificationCount'),
    notificationPanel: document.getElementById('notificationPanel'),
    notificationList: document.getElementById('notificationList'),
    clearNotifications: document.getElementById('clearNotifications'),
    toastStack: document.getElementById('toastStack'),
    stats: document.getElementById('stats'),
    calendar: document.getElementById('calendar'),
    hoursTable: document.getElementById('hoursTable'),
    employeesTable: document.getElementById('employeesTable'),
    reportTable: document.getElementById('reportTable')
};

function apiFetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (profile?.token) {
        headers['X-Session-Token'] = profile.token;
    }
    return fetch(url, { ...options, headers });
}

async function initApp() {
    try {
        state.bootstrap = await apiFetch('/api/bootstrap').then((response) => response.json());
        hydrateControls();
        bindEvents();
        initPrettySelects();
        syncPrettySelects();
        await refresh();
    } catch (error) {
        console.error(error);
        if (els.formMessage) {
            showMessage('Панель не загрузилась. Перезапустите сервер и обновите страницу.', 'error');
        }
    }
}

function bindEvents() {
    els.logoutBtn.addEventListener('click', () => {
        sessionStorage.removeItem('shift-planner-profile');
        window.location.href = '/login';
    });
    els.organization.addEventListener('change', () => {
        fillTeams();
        fillEmployees();
        refresh();
    });
    els.team.addEventListener('change', () => {
        fillEmployees();
        fillStartOptions();
        refresh();
    });
    els.employee.addEventListener('change', refresh);
    els.period.addEventListener('change', refresh);
    els.view.addEventListener('change', refresh);
    els.status.addEventListener('change', refresh);
    els.start.addEventListener('change', updateEndOptions);
    els.form.addEventListener('submit', saveShift);
    els.exportBtn.addEventListener('click', exportCsv);
    els.closeModal.addEventListener('click', closeShiftModal);
    els.notificationToggle.addEventListener('click', () => {
        els.notificationPanel.classList.toggle('hidden');
    });
    els.clearNotifications.addEventListener('click', () => {
        state.notifications = [];
        seenNotifications.clear();
        notificationTimes.clear();
        renderNotificationPanel();
    });
    els.modal.addEventListener('click', (event) => {
        if (event.target === els.modal) closeShiftModal();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closeShiftModal();
    });

    document.querySelectorAll('.tab').forEach((tab) => {
        tab.addEventListener('click', () => showTab(tab.dataset.tab));
    });
}

function hydrateControls() {
    const roleText = profile.role === 'employee' ? 'Сотрудник' : profile.role === 'manager' ? 'Руководитель' : 'Администратор';
    els.userMeta.textContent = `${roleText} · ${profile.role === 'employee' ? profile.employee_name : profile.organization_name}`;
    fillOrganizations();
    fillTeams();
    fillEmployees();
    fillStartOptions();

    const today = new Date();
    els.date.value = toDateInput(today);

    if (profile.role === 'employee') {
        els.organization.value = String(profile.organization_id);
        fillTeams();
        els.team.value = String(profile.team_id);
        fillEmployees();
        els.employee.value = String(profile.employee_id);
        fillStartOptions();
        els.organization.disabled = true;
        els.team.disabled = true;
        els.employee.disabled = true;
        document.querySelectorAll('.manager-tab').forEach((tab) => tab.classList.add('hidden'));
    } else if (profile.role === 'manager') {
        els.organization.value = String(profile.organization_id);
        fillTeams();
        fillEmployees();
        fillStartOptions();
        els.organization.disabled = true;
    }
}

function fillOrganizations() {
    els.organization.innerHTML = state.bootstrap.organizations.map((org) => (
        `<option value="${org.id}">${escapeHtml(org.name)}</option>`
    )).join('');
    syncPrettySelect(els.organization);
}

function fillTeams() {
    const organizationId = Number(els.organization.value || profile.organization_id);
    const teams = state.bootstrap.teams.filter((team) => team.organization_id === organizationId);
    els.team.innerHTML = teams.map((team) => (
        `<option value="${team.id}">${escapeHtml(team.name)} (${shiftTypeLabel(team.shift_type)})</option>`
    )).join('');
    if (!teams.some((team) => String(team.id) === String(els.team.value)) && teams.length) {
        els.team.value = String(teams[0].id);
    }
    syncPrettySelect(els.team);
}

function fillEmployees() {
    const teamId = Number(els.team.value);
    const employees = state.bootstrap.employees.filter((employee) => employee.team_id === teamId);
    els.employee.innerHTML = employees.map((employee) => (
        `<option value="${employee.id}">${escapeHtml(employee.name)}</option>`
    )).join('');
    if (!employees.some((employee) => String(employee.id) === String(els.employee.value)) && employees.length) {
        els.employee.value = String(employees[0].id);
    }
    syncPrettySelect(els.employee);
}

function fillStartOptions() {
    const team = selectedTeam();
    const window = shiftWindows[team?.shift_type] || shiftWindows.day;
    els.start.innerHTML = '<option value="">Выберите</option><option value="Выходной">Выходной</option>';
    const from = timeToMinutes(window.start);
    const to = timeToMinutes(window.end);
    for (let minutes = from; minutes <= to; minutes += 15) {
        const hour = Math.floor(minutes / 60);
        const minute = minutes % 60;
        const value = formatTime(hour, minute);
        els.start.insertAdjacentHTML('beforeend', `<option value="${value}">${value} · ${window.label}</option>`);
    }
    syncPrettySelect(els.start);
    updateEndOptions();
}

function selectedTeam() {
    return state.bootstrap.teams.find((team) => String(team.id) === String(els.team.value));
}

function updateEndOptions() {
    const start = els.start.value;
    els.end.innerHTML = '<option value="">Выберите</option>';
    els.end.disabled = !start || start === 'Выходной';
    if (els.end.disabled) {
        syncPrettySelect(els.end);
        return;
    }

    const startMinutes = timeToMinutes(start);
    for (let minutes = startMinutes + 60; minutes <= startMinutes + 720; minutes += 15) {
        const normalized = minutes % 1440;
        const hour = Math.floor(normalized / 60);
        const minute = normalized % 60;
        if (minutes >= 1440 && hour > 2) break;
        const value = formatTime(hour, minute);
        const label = minutes >= 1440 ? `${value} · след. день` : value;
        els.end.insertAdjacentHTML('beforeend', `<option value="${value}">${label}</option>`);
    }
    syncPrettySelect(els.end);
}

async function refresh() {
    state.range = getRange();
    const params = new URLSearchParams({
        from: toDateInput(state.range.from),
        to: toDateInput(state.range.to)
    });

    if (profile.role === 'employee') {
        params.set('employee_id', profile.employee_id);
    } else if (profile.role === 'manager') {
        params.set('organization_id', profile.organization_id);
    } else {
        params.set('organization_id', els.organization.value);
    }
    if (els.status.value) {
        params.set('status', els.status.value);
    }

    const response = await apiFetch(`/api/shifts?${params.toString()}`);
    if (!response.ok) {
        sessionStorage.removeItem('shift-planner-profile');
        window.location.href = '/login';
        return;
    }
    const payload = await response.json();
    state.shifts = payload.shifts;
    await renderNotifications();
    render();
}

async function renderNotifications() {
    const response = await apiFetch('/api/notifications');
    if (!response.ok) return;
    const data = await response.json();
    const items = data.items || [];
    if (els.notifications) els.notifications.innerHTML = '';

    const activeItems = new Set(items);
    seenNotifications.forEach((item) => {
        if (!activeItems.has(item)) seenNotifications.delete(item);
    });
    notificationTimes.forEach((_, item) => {
        if (!activeItems.has(item)) notificationTimes.delete(item);
    });

    items.forEach((item) => {
        if (seenNotifications.has(item)) return;
        seenNotifications.add(item);
        notificationTimes.set(item, formatNotificationTime());
        showToast(item);
    });

    state.notifications = items.map((item) => ({
        id: item,
        text: item,
        time: notificationTimes.get(item) || formatNotificationTime()
    }));

    renderNotificationPanel();
}

function renderNotificationPanel() {
    if (!els.notificationList || !els.notificationCount) return;
    els.notificationCount.textContent = String(state.notifications.length);
    els.notificationCount.classList.toggle('hidden', state.notifications.length === 0);
    els.notificationList.innerHTML = state.notifications.length
        ? state.notifications.map((item) => `<div class="notice"><strong>${escapeHtml(item.time)}</strong><br>${escapeHtml(item.text)}</div>`).join('')
        : '<div class="notification-empty">Новых уведомлений пока нет.</div>';
}

function showToast(text) {
    if (!els.toastStack) return;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = text;
    els.toastStack.appendChild(toast);
    window.setTimeout(() => toast.classList.add('toast--leaving'), 3600);
    window.setTimeout(() => toast.remove(), 4300);
}

function formatNotificationTime() {
    return new Date().toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function render() {
    renderStats();
    renderCalendar();
    renderHours();
    renderEmployees();
    renderReport();
}

function renderStats() {
    const working = state.shifts.filter((shift) => shift.start_time !== 'Выходной');
    const hours = working.reduce((sum, shift) => sum + shiftHours(shift), 0);
    const approved = working.filter((shift) => shift.status !== 'booked').length;
    const completed = working.filter((shift) => shift.status === 'completed').length;
    const people = new Set(state.shifts.map((shift) => shift.employee_id)).size;
    els.stats.innerHTML = [
        stat('Плановых смен', working.length),
        stat('Утверждено', approved),
        stat('Завершено', completed),
        stat('Часов по плану', hours.toFixed(1)),
        stat('Сотрудников', people),
        stat('План/факт не сходится', working.filter((shift) => !planMatchesFact(shift)).length)
    ].join('');
}

function stat(label, value) {
    return `<div class="stat"><strong>${value}</strong><span>${label}</span></div>`;
}

function renderCalendar() {
    const days = daysBetween(state.range.from, state.range.to);
    els.calendar.innerHTML = weekdayHeadings();

    if (els.view.value === 'weeks') {
        renderDayCells(days);
        return;
    }

    if (els.view.value === 'month') {
        const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
        const monthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0);
        const monthDays = daysBetween(mondayOf(monthStart), sundayOf(monthEnd));
        renderDayCells(monthDays);
        return;
    }

    renderDayCells(days);
}

function weekdayHeadings() {
    return ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
        .map((day) => `<div class="calendar-heading">${day}</div>`)
        .join('');
}

function renderDayCells(days) {
    days.forEach((day) => {
        const key = toDateInput(day);
        const shifts = state.shifts.filter((shift) => shift.date === key);
        const node = document.createElement('article');
        node.className = `day ${isWeekend(day) ? 'weekend' : ''}`;
        node.innerHTML = `<div class="day-head"><span>${formatDay(day)}</span><span>${formatDateShort(day)}</span></div>`;
        const addButton = document.createElement('button');
        addButton.type = 'button';
        addButton.className = 'secondary add-shift-day';
        addButton.textContent = '+ Смена';
        addButton.addEventListener('click', () => openShiftModal(day));
        node.appendChild(addButton);
        shifts.forEach((shift) => node.appendChild(shiftCard(shift)));
        els.calendar.appendChild(node);
    });
}

function openShiftModal(day) {
    const value = toDateInput(day);
    els.date.value = value;
    els.modalDateText.textContent = `Дата: ${formatDay(day)}, ${formatDateShort(day)}`;
    showMessage('', '');
    fillStartOptions();
    els.modal.classList.remove('hidden');
}

function closeShiftModal() {
    els.modal.classList.add('hidden');
}

function shiftCard(shift) {
    const node = document.createElement('div');
    node.className = `shift ${shift.status === 'completed' ? 'fact' : ''} ${shift.start_time === 'Выходной' ? 'day-off' : ''}`;
    const time = shift.start_time === 'Выходной' ? 'Выходной' : `${shift.start_time}-${shift.end_time}`;
    const actual = shift.actual_start_time || shift.actual_end_time
        ? `<br>Факт: ${actualTime(shift)}`
        : '';
    const badgeClass = statusBadgeClass(shift);
    node.innerHTML = `<strong>${escapeHtml(shift.employee)}</strong><br>${escapeHtml(shift.team)}<br>План: ${time}${actual}<br><span class="badge ${badgeClass}">${statusLabel(shift)}</span>`;

    if (profile.role !== 'employee') {
        const actions = document.createElement('div');
        actions.className = 'shift-actions';

        const approveButton = document.createElement('button');
        approveButton.className = 'secondary';
        approveButton.textContent = shift.status === 'booked' ? 'Утвердить' : 'Снять утверждение';
        approveButton.addEventListener('click', () => approveShift(shift));

        const deleteButton = document.createElement('button');
        deleteButton.className = 'danger';
        deleteButton.textContent = 'Удалить';
        deleteButton.addEventListener('click', () => removeShift(shift));

        actions.append(approveButton, deleteButton);
        node.appendChild(actions);
    } else if (canEmployeeAct(shift)) {
        const actions = document.createElement('div');
        actions.className = 'shift-actions';
        const actionButton = document.createElement('button');
        actionButton.className = 'secondary';
        actionButton.textContent = shift.status === 'approved' ? 'Начать смену' : 'Закрыть смену';
        actionButton.addEventListener('click', () => workShift(shift));
        actions.appendChild(actionButton);
        node.appendChild(actions);
    } else if (profile.role === 'employee' && shift.employee_id === profile.employee_id) {
        const hint = employeeShiftHint(shift);
        if (hint) {
            const hintNode = document.createElement('div');
            hintNode.className = 'shift-hint';
            hintNode.textContent = hint;
            node.appendChild(hintNode);
        }
    }
    return node;
}

function employeeShiftHint(shift) {
    if (shift.start_time === 'Выходной') return '';
    if (shift.status === 'booked') return 'Ждет утверждения руководителем.';
    if (shift.status === 'completed') return 'Смена закрыта.';
    if (!isToday(parseDate(shift.date))) return 'Начать и закрыть смену можно в день смены.';
    return '';
}

function renderHours() {
    const rows = rowsByEmployee().map((row) => (
        `<tr><td>${escapeHtml(row.employee)}</td><td>${escapeHtml(row.team)}</td><td>${row.shifts}</td><td>${row.approved}</td><td>${row.completed}</td><td>${row.hours.toFixed(1)}</td><td>${row.actualHours.toFixed(1)}</td><td>${row.mismatches}</td></tr>`
    )).join('');
    els.hoursTable.innerHTML = `<table><thead><tr><th>Сотрудник</th><th>Подразделение</th><th>Смен</th><th>Утверждено</th><th>Завершено</th><th>План, ч</th><th>Факт, ч</th><th>Расхождения</th></tr></thead><tbody>${rows || '<tr><td colspan="8">Нет данных.</td></tr>'}</tbody></table>`;
}

function renderEmployees() {
    const rows = rowsByEmployee().map((row) => {
        const badge = row.maxConsecutive > 5 ? 'warn' : 'ok';
        return `<tr><td>${escapeHtml(row.organization)}</td><td>${escapeHtml(row.team)}</td><td>${escapeHtml(row.employee)}</td><td>${row.shifts}</td><td>${row.approved}</td><td>${row.weekend}</td><td>${row.hours.toFixed(1)}</td><td><span class="badge ${badge}">${row.maxConsecutive} подряд</span></td></tr>`;
    }).join('');
    els.employeesTable.innerHTML = `<table><thead><tr><th>Организация</th><th>Подразделение</th><th>Сотрудник</th><th>Смен</th><th>Утверждено</th><th>Выходных</th><th>Часы</th><th>Риск</th></tr></thead><tbody>${rows || '<tr><td colspan="8">Нет данных.</td></tr>'}</tbody></table>`;
}

function renderReport() {
    const rows = state.shifts.map((shift) => {
        const plan = shift.start_time === 'Выходной' ? 'Выходной' : `${shift.start_time}-${shift.end_time}`;
        const fact = actualTime(shift);
        const match = planMatchesFact(shift);
        return `<tr><td>${shift.date}</td><td>${escapeHtml(shift.organization)}</td><td>${escapeHtml(shift.team)}</td><td>${escapeHtml(shift.employee)}</td><td>${plan}</td><td>${fact}</td><td>${statusLabel(shift)}</td><td><span class="badge ${match ? 'ok' : 'warn'}">${match ? 'сходится' : 'не сходится'}</span></td><td>${shiftHours(shift).toFixed(1)}</td><td>${actualShiftHours(shift).toFixed(1)}</td></tr>`;
    }).join('');
    els.reportTable.innerHTML = `<table><thead><tr><th>Дата</th><th>Организация</th><th>Подразделение</th><th>Сотрудник</th><th>План</th><th>Факт</th><th>Статус</th><th>План/факт</th><th>План, ч</th><th>Факт, ч</th></tr></thead><tbody>${rows || '<tr><td colspan="10">Нет данных.</td></tr>'}</tbody></table>`;
}

function rowsByEmployee() {
    const map = new Map();
    state.shifts.forEach((shift) => {
        const row = map.get(shift.employee_id) || {
            organization: shift.organization,
            team: shift.team,
            employee: shift.employee,
            shifts: 0,
            approved: 0,
            completed: 0,
            weekend: 0,
            hours: 0,
            actualHours: 0,
            mismatches: 0,
            dates: []
        };
        row.shifts += 1;
        row.approved += shift.status !== 'booked' ? 1 : 0;
        row.completed += shift.status === 'completed' ? 1 : 0;
        row.weekend += isWeekend(parseDate(shift.date)) ? 1 : 0;
        row.hours += shiftHours(shift);
        row.actualHours += actualShiftHours(shift);
        row.mismatches += planMatchesFact(shift) ? 0 : 1;
        if (shift.start_time !== 'Выходной') row.dates.push(shift.date);
        map.set(shift.employee_id, row);
    });

    return [...map.values()].map((row) => ({
        ...row,
        maxConsecutive: maxConsecutive(row.dates)
    }));
}

async function saveShift(event) {
    event.preventDefault();
    showMessage('', '');

    const payload = {
        employee_id: Number(els.employee.value),
        date: els.date.value,
        start_time: els.start.value,
        end_time: els.start.value === 'Выходной' ? '' : els.end.value
    };

    const validation = validateShift(payload);
    if (!validation.ok) {
        showMessage(validation.message, 'error');
        return;
    }

    const response = await apiFetch('/api/shifts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok) {
        showMessage(result.message || 'Смена не сохранена.', 'error');
        return;
    }
    els.start.value = '';
    updateEndOptions();
    showMessage('Смена сохранена.', 'ok');
    await refresh();
    closeShiftModal();
}

function validateShift(payload) {
    if (!payload.employee_id || !payload.date || !payload.start_time) {
        return { ok: false, message: 'Заполните сотрудника, дату и начало смены.' };
    }
    if (payload.start_time !== 'Выходной' && !payload.end_time) {
        return { ok: false, message: 'Укажите конец смены.' };
    }
    if (payload.start_time !== 'Выходной' && !startFitsTeamWindow(payload.start_time)) {
        const team = selectedTeam();
        const window = shiftWindows[team?.shift_type] || shiftWindows.day;
        return { ok: false, message: `Для этого места работы доступно начало ${window.start}-${window.end}.` };
    }
    if (payload.start_time !== 'Выходной' && wouldExceedConsecutive(payload.employee_id, payload.date)) {
        return { ok: false, message: 'Нельзя ставить больше 6 рабочих смен подряд.' };
    }
    return { ok: true };
}

function startFitsTeamWindow(startTime) {
    const team = selectedTeam();
    const window = shiftWindows[team?.shift_type] || shiftWindows.day;
    return startTime >= window.start && startTime <= window.end;
}

function wouldExceedConsecutive(employeeId, date) {
    const dates = state.shifts
        .filter((shift) => shift.employee_id === employeeId && shift.start_time !== 'Выходной')
        .map((shift) => shift.date);
    dates.push(date);
    return maxConsecutive([...new Set(dates)]) > 6;
}

async function approveShift(shift) {
    const action = shift.status === 'booked' ? 'approve' : 'unapprove';
    await apiFetch(`/api/shifts/${shift.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
    });
    await refresh();
}

async function workShift(shift) {
    const action = shift.status === 'approved' ? 'start' : 'finish';
    const response = await apiFetch(`/api/shifts/${shift.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
    });
    if (!response.ok) {
        const result = await response.json();
        showMessage(result.message || 'Не удалось обновить смену.', 'error');
        return;
    }
    await refresh();
}

async function removeShift(shift) {
    if (!confirm('Удалить смену?')) return;
    await apiFetch(`/api/shifts/${shift.id}`, { method: 'DELETE' });
    await refresh();
}

function exportCsv() {
    const params = new URLSearchParams({
        from: toDateInput(state.range.from),
        to: toDateInput(state.range.to)
    });
    if (profile.role === 'employee') params.set('employee_id', profile.employee_id);
    else if (profile.role === 'manager') params.set('organization_id', profile.organization_id);
    else params.set('organization_id', els.organization.value);
    if (els.status.value) params.set('status', els.status.value);
    if (profile.token) params.set('token', profile.token);
    window.location.href = `/api/report.csv?${params.toString()}`;
}

function showTab(name) {
    document.querySelectorAll('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === name));
    for (const tabName of ['calendar', 'hours', 'employees', 'report']) {
        document.getElementById(`${tabName}Tab`).classList.toggle('hidden', tabName !== name);
    }
}

function showMessage(text, type) {
    els.formMessage.textContent = text;
    els.formMessage.className = type ? `message ${type}` : 'message';
}

function initPrettySelects() {
    document.querySelectorAll('select').forEach((select) => {
        if (prettySelects.has(select)) return;
        const wrapper = document.createElement('div');
        wrapper.className = 'pretty-select';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'pretty-select__button';
        const list = document.createElement('div');
        list.className = 'pretty-select__list hidden';

        select.classList.add('native-select');
        select.parentNode.insertBefore(wrapper, select);
        wrapper.append(select, button, list);
        prettySelects.set(select, { wrapper, button, list });

        button.addEventListener('click', () => {
            if (select.disabled) return;
            closePrettySelects(select);
            positionPrettySelect(select);
            list.classList.toggle('hidden');
        });
        select.addEventListener('change', () => syncPrettySelect(select));
    });

    document.addEventListener('click', (event) => {
        prettySelects.forEach(({ wrapper, list }) => {
            if (!wrapper.contains(event.target)) list.classList.add('hidden');
        });
    });
}

function syncPrettySelects() {
    prettySelects.forEach((_, select) => syncPrettySelect(select));
}

function syncPrettySelect(select) {
    const pretty = prettySelects.get(select);
    if (!pretty) return;
    const selected = select.options[select.selectedIndex];
    pretty.button.disabled = select.disabled;
    pretty.button.textContent = selected ? selected.textContent : 'Выберите';
    pretty.list.innerHTML = '';

    Array.from(select.options).forEach((option) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `pretty-select__option ${option.value === select.value ? 'active' : ''}`;
        item.textContent = option.textContent;
        item.addEventListener('click', () => {
            select.value = option.value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            pretty.list.classList.add('hidden');
            syncPrettySelect(select);
        });
        pretty.list.appendChild(item);
    });
}

function closePrettySelects(exceptSelect = null) {
    prettySelects.forEach(({ list }, select) => {
        if (select !== exceptSelect) list.classList.add('hidden');
    });
}

function positionPrettySelect(select) {
    const pretty = prettySelects.get(select);
    if (!pretty) return;
    const rect = pretty.button.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    pretty.list.classList.toggle('pretty-select__list--up', spaceBelow < 260 && spaceAbove > spaceBelow);
}

function getRange() {
    const now = new Date();
    if (els.period.value === 'month' || els.view.value === 'month') {
        const start = new Date(now.getFullYear(), now.getMonth(), 1);
        const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
        return { from: mondayOf(start), to: sundayOf(end) };
    }
    const from = mondayOf(now);
    const to = new Date(from);
    to.setDate(from.getDate() + (els.period.value === 'week' ? 6 : 13));
    return { from, to };
}

function mondayOf(date) {
    const result = stripTime(date);
    const day = result.getDay() || 7;
    result.setDate(result.getDate() - day + 1);
    return result;
}

function sundayOf(date) {
    const result = mondayOf(date);
    result.setDate(result.getDate() + 6);
    return result;
}

function daysBetween(from, to) {
    const days = [];
    const cursor = stripTime(from);
    while (cursor <= to) {
        days.push(new Date(cursor));
        cursor.setDate(cursor.getDate() + 1);
    }
    return days;
}

function maxConsecutive(dates) {
    const sorted = [...new Set(dates)].sort();
    let max = 0;
    let current = 0;
    let previous = null;
    sorted.forEach((dateText) => {
        const currentDate = parseDate(dateText);
        current = previous && Math.round((currentDate - previous) / 86400000) === 1 ? current + 1 : 1;
        max = Math.max(max, current);
        previous = currentDate;
    });
    return max;
}

function canEmployeeAct(shift) {
    return shift.start_time !== 'Выходной'
        && shift.employee_id === profile.employee_id
        && isToday(parseDate(shift.date))
        && (shift.status === 'approved' || shift.status === 'in_progress');
}

function statusLabel(shift) {
    const labels = {
        booked: 'забронировано',
        approved: 'утверждено',
        in_progress: 'смена идет',
        completed: 'завершено'
    };
    return labels[shift.status] || shift.status || 'забронировано';
}

function statusBadgeClass(shift) {
    if (shift.status === 'completed') return 'done';
    if (shift.status === 'approved') return 'approved';
    if (shift.status === 'in_progress') return 'active';
    return planMatchesFact(shift) ? 'ok' : 'warn';
}

function actualTime(shift) {
    if (!shift.actual_start_time && !shift.actual_end_time) return 'не начата';
    return `${shift.actual_start_time || 'не начата'}-${shift.actual_end_time || 'не завершена'}`;
}

function planMatchesFact(shift) {
    if (shift.start_time === 'Выходной') return true;
    return shift.status === 'completed'
        && shift.actual_start_time === shift.start_time
        && shift.actual_end_time === shift.end_time;
}

function shiftHours(shift) {
    if (shift.start_time === 'Выходной' || !shift.end_time) return 0;
    let start = timeToMinutes(shift.start_time);
    let end = timeToMinutes(shift.end_time);
    if (end <= start) end += 1440;
    return (end - start) / 60;
}

function actualShiftHours(shift) {
    if (!shift.actual_start_time || !shift.actual_end_time) return 0;
    let start = timeToMinutes(shift.actual_start_time);
    let end = timeToMinutes(shift.actual_end_time);
    if (end < start) end += 1440;
    return (end - start) / 60;
}

function timeToMinutes(value) {
    const [hour, minute] = value.split(':').map(Number);
    return hour * 60 + minute;
}

function formatTime(hour, minute) {
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function parseDate(value) {
    const [year, month, day] = value.split('-').map(Number);
    return new Date(year, month - 1, day);
}

function stripTime(date) {
    const result = new Date(date);
    result.setHours(0, 0, 0, 0);
    return result;
}

function toDateInput(date) {
    const local = stripTime(date);
    return `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
}

function formatDay(date) {
    return date.toLocaleDateString('ru-RU', { weekday: 'short' });
}

function formatDateShort(date) {
    return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

function isWeekend(date) {
    return date.getDay() === 0 || date.getDay() === 6;
}

function isToday(date) {
    return toDateInput(date) === toDateInput(new Date());
}

function shiftTypeLabel(type) {
    const window = shiftWindows[type];
    return window ? window.label : type;
}

function escapeHtml(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

if (profile) {
    initApp();
}
