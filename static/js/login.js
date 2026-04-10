const roleSelect = document.getElementById('roleSelect');
const employeeSelect = document.getElementById('employeeSelect');
const organizationSelect = document.getElementById('organizationSelect');
const teamSelect = document.getElementById('teamSelect');
const employeeLabel = document.getElementById('employeeLabel');
const organizationLabel = document.getElementById('organizationLabel');
const teamLabel = document.getElementById('teamLabel');
const loginForm = document.getElementById('loginForm');
const loginMessage = document.getElementById('loginMessage');
const codeInput = document.getElementById('codeInput');

let bootstrap = { organizations: [], teams: [], employees: [] };
const prettySelects = new Map();

initLogin();

async function initLogin() {
    bootstrap = await fetch('/api/bootstrap').then((response) => response.json());
    fillOptions();
    updateRoleFields();
    initPrettySelects();
    syncPrettySelects();
}

function fillOptions() {
    organizationSelect.innerHTML = '';

    bootstrap.organizations.forEach((organization) => {
        const option = document.createElement('option');
        option.value = organization.id;
        option.textContent = organization.name;
        organizationSelect.appendChild(option);
    });

    if (!employeeSelect.value && bootstrap.employees.length) {
        employeeSelect.value = String(bootstrap.employees[0].id);
    }
    if (!organizationSelect.value && bootstrap.organizations.length) {
        organizationSelect.value = String(bootstrap.organizations[0].id);
    }
    fillTeams();
    fillEmployees();
    syncPrettySelect(organizationSelect);
}

function fillTeams() {
    const organizationId = Number(organizationSelect.value);
    const teams = bootstrap.teams.filter((team) => team.organization_id === organizationId);
    teamSelect.innerHTML = '';

    teams.forEach((team) => {
        const option = document.createElement('option');
        option.value = team.id;
        option.textContent = `${team.name} (${shiftTypeLabel(team.shift_type)})`;
        teamSelect.appendChild(option);
    });

    if (!teams.some((team) => String(team.id) === String(teamSelect.value)) && teams.length) {
        teamSelect.value = String(teams[0].id);
    }
    syncPrettySelect(teamSelect);
}

function fillEmployees() {
    const teamId = Number(teamSelect.value);
    const employees = bootstrap.employees.filter((employee) => employee.team_id === teamId);
    employeeSelect.innerHTML = '';

    employees.forEach((employee) => {
        const option = document.createElement('option');
        option.value = employee.id;
        option.textContent = employee.name;
        employeeSelect.appendChild(option);
    });

    if (!employees.some((employee) => String(employee.id) === String(employeeSelect.value)) && employees.length) {
        employeeSelect.value = String(employees[0].id);
    }
    syncPrettySelect(employeeSelect);
}

function updateRoleFields() {
    const isEmployee = roleSelect.value === 'employee';
    employeeLabel.classList.toggle('hidden', !isEmployee);
    teamLabel.classList.toggle('hidden', !isEmployee);
    organizationLabel.classList.remove('hidden');
}

function clearLoginMessage() {
    loginMessage.textContent = '';
    loginMessage.className = 'message';
}

roleSelect.addEventListener('change', () => {
    clearLoginMessage();
    updateRoleFields();
});
codeInput.addEventListener('input', clearLoginMessage);
employeeSelect.addEventListener('change', clearLoginMessage);
teamSelect.addEventListener('change', () => {
    clearLoginMessage();
    fillEmployees();
});
organizationSelect.addEventListener('change', () => {
    clearLoginMessage();
    fillTeams();
    fillEmployees();
});

loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearLoginMessage();

    const response = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            code: codeInput.value,
            role: roleSelect.value,
            organization_id: Number(organizationSelect.value),
            employee_id: Number(employeeSelect.value)
        })
    });
    const payload = await response.json();

    if (!response.ok) {
        loginMessage.textContent = payload.message || 'Не удалось войти.';
        loginMessage.className = 'message error';
        return;
    }

    const role = roleSelect.value;
    const employee = bootstrap.employees.find((item) => String(item.id) === employeeSelect.value) || bootstrap.employees[0];
    if (!employee) {
        loginMessage.textContent = 'Список сотрудников не загрузился. Обновите страницу.';
        loginMessage.className = 'message error';
        return;
    }
    const profile = payload.profile;

    sessionStorage.setItem('shift-planner-profile', JSON.stringify(profile));
    window.location.href = '/app';
});

function shiftTypeLabel(type) {
    const labels = {
        morning: 'утро',
        day: 'день',
        evening: 'вечер',
        night: 'ночь'
    };
    return labels[type] || type;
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
