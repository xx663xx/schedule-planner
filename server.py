from __future__ import annotations

import csv
from datetime import datetime, timedelta
import io
import json
import os
import secrets
import sqlite3
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse


ROOT = Path(__file__).resolve().parent
DB_PATH = ROOT / "data" / "shift-planner.db"
ACCESS_CODE = "1234"


SEED_DATA = {
    "KFC": {
        "Кухня / Утро": {
            "shift_type": "morning",
            "employees": ["Сизый Александр Петрович", "Сизая Мария Ивановна"],
        },
        "Зал / Вечер": {
            "shift_type": "evening",
            "employees": ["Васильков Иван Сергеевич", "Иванова Анна Николаевна"],
        },
    },
    "Макдональдс": {
        "Касса / День": {
            "shift_type": "day",
            "employees": ["Петьков Дмитрий Алексеевич", "Кузнецов Виктор Михайлович"],
        },
        "Кухня / Ночь": {
            "shift_type": "night",
            "employees": ["Смирнова Наталья Алексеевна", "Попова Ирина Евгеньевна"],
        },
    },
    "Subway": {
        "Сэндвич-линия / День": {
            "shift_type": "day",
            "employees": ["Морозов Андрей Владимирович", "Лебедева Мария Сергеевна"],
        },
        "Сэндвич-линия / Вечер": {
            "shift_type": "evening",
            "employees": ["Козлов Дмитрий Юрьевич", "Соболева Елена Ивановна"],
        },
    },
}

SHIFT_WINDOWS = {
    "morning": {"label": "утро", "start": "06:00", "end": "11:45"},
    "day": {"label": "день", "start": "10:00", "end": "16:45"},
    "evening": {"label": "вечер", "start": "16:00", "end": "22:45"},
    "night": {"label": "ночь", "start": "18:00", "end": "23:45"},
}


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(exist_ok=True)
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def init_db() -> None:
    with connect() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS organizations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE
            );

            CREATE TABLE IF NOT EXISTS teams (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                shift_type TEXT NOT NULL DEFAULT 'day',
                UNIQUE (organization_id, name)
            );

            CREATE TABLE IF NOT EXISTS employees (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                UNIQUE (team_id, name)
            );

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                role TEXT NOT NULL,
                access_code TEXT NOT NULL,
                organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
                employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
                UNIQUE (role, organization_id, employee_id)
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS shifts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
                date TEXT NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT,
                fact INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'booked',
                actual_start_time TEXT,
                actual_end_time TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (employee_id, date)
            );

            CREATE TABLE IF NOT EXISTS audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                action TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                entity_id INTEGER,
                details TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS shift_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                shift_id INTEGER NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
                user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                event_type TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                details TEXT
            );

            CREATE TABLE IF NOT EXISTS schema_migrations (
                version TEXT PRIMARY KEY,
                applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            """
        )
        ensure_shift_columns(db)
        ensure_team_columns(db)

        for org_name, teams in SEED_DATA.items():
            org_id = upsert(db, "organizations", {"name": org_name})
            for team_name, team_data in teams.items():
                team_id = upsert(
                    db,
                    "teams",
                    {
                        "organization_id": org_id,
                        "name": team_name,
                        "shift_type": team_data["shift_type"],
                    },
                )
                for employee_name in team_data["employees"]:
                    upsert(db, "employees", {"team_id": team_id, "name": employee_name})
        placeholders = ", ".join("?" for _ in SEED_DATA)
        db.execute(
            f"DELETE FROM organizations WHERE name NOT IN ({placeholders})",
            tuple(SEED_DATA.keys()),
        )
        seed_users(db)


def seed_users(db: sqlite3.Connection) -> None:
    db.execute(
        "INSERT OR IGNORE INTO users (role, access_code, organization_id, employee_id) VALUES ('admin', ?, NULL, NULL)",
        (ACCESS_CODE,),
    )
    for org in db.execute("SELECT id FROM organizations").fetchall():
        db.execute(
            "INSERT OR IGNORE INTO users (role, access_code, organization_id, employee_id) VALUES ('manager', ?, ?, NULL)",
            (ACCESS_CODE, org["id"]),
        )
    for employee in db.execute(
        """
        SELECT employees.id AS employee_id, teams.organization_id
        FROM employees
        JOIN teams ON teams.id = employees.team_id
        """
    ).fetchall():
        db.execute(
            "INSERT OR IGNORE INTO users (role, access_code, organization_id, employee_id) VALUES ('employee', ?, ?, ?)",
            (ACCESS_CODE, employee["organization_id"], employee["employee_id"]),
        )


def ensure_shift_columns(db: sqlite3.Connection) -> None:
    columns = {row["name"] for row in db.execute("PRAGMA table_info(shifts)").fetchall()}
    migrations = {
        "status": "ALTER TABLE shifts ADD COLUMN status TEXT NOT NULL DEFAULT 'booked'",
        "actual_start_time": "ALTER TABLE shifts ADD COLUMN actual_start_time TEXT",
        "actual_end_time": "ALTER TABLE shifts ADD COLUMN actual_end_time TEXT",
    }
    for column, sql in migrations.items():
        if column not in columns:
            db.execute(sql)


def ensure_team_columns(db: sqlite3.Connection) -> None:
    columns = {row["name"] for row in db.execute("PRAGMA table_info(teams)").fetchall()}
    if "shift_type" not in columns:
        db.execute("ALTER TABLE teams ADD COLUMN shift_type TEXT NOT NULL DEFAULT 'day'")


def upsert(db: sqlite3.Connection, table: str, values: dict[str, object]) -> int:
    keys = list(values)
    placeholders = ", ".join("?" for _ in keys)
    columns = ", ".join(keys)
    updates = ", ".join(f"{key}=excluded.{key}" for key in keys)
    db.execute(
        f"INSERT INTO {table} ({columns}) VALUES ({placeholders}) "
        f"ON CONFLICT DO UPDATE SET {updates}",
        [values[key] for key in keys],
    )
    if table == "organizations":
        row = db.execute("SELECT id FROM organizations WHERE name = ?", (values["name"],)).fetchone()
    elif table == "teams":
        row = db.execute(
            "SELECT id FROM teams WHERE organization_id = ? AND name = ?",
            (values["organization_id"], values["name"]),
        ).fetchone()
    else:
        row = db.execute(
            "SELECT id FROM employees WHERE team_id = ? AND name = ?",
            (values["team_id"], values["name"]),
        ).fetchone()
    return int(row["id"])


def rows_to_dicts(rows: list[sqlite3.Row]) -> list[dict[str, object]]:
    return [dict(row) for row in rows]


def get_bootstrap() -> dict[str, object]:
    with connect() as db:
        org_rows = db.execute("SELECT id, name FROM organizations ORDER BY name").fetchall()
        team_rows = db.execute(
            """
            SELECT teams.id, teams.name, teams.shift_type, teams.organization_id, organizations.name AS organization
            FROM teams
            JOIN organizations ON organizations.id = teams.organization_id
            ORDER BY organizations.name, teams.name
            """
        ).fetchall()
        employee_rows = db.execute(
            """
            SELECT employees.id, employees.name, employees.team_id, teams.name AS team, teams.shift_type,
                   organizations.id AS organization_id, organizations.name AS organization
            FROM employees
            JOIN teams ON teams.id = employees.team_id
            JOIN organizations ON organizations.id = teams.organization_id
            ORDER BY organizations.name, teams.name, employees.name
            """
        ).fetchall()
    return {
        "organizations": rows_to_dicts(org_rows),
        "teams": rows_to_dicts(team_rows),
        "employees": rows_to_dicts(employee_rows),
    }


def login_user(payload: dict[str, object]) -> dict[str, object]:
    if payload.get("code") != ACCESS_CODE:
        raise PermissionError("Неверный код доступа.")
    role = str(payload.get("role", "employee"))
    organization_id = payload.get("organization_id")
    employee_id = payload.get("employee_id")

    with connect() as db:
        if role == "employee":
            user = db.execute(
                """
                SELECT users.*, employees.name AS employee_name, teams.id AS team_id,
                       organizations.name AS organization_name
                FROM users
                JOIN employees ON employees.id = users.employee_id
                JOIN teams ON teams.id = employees.team_id
                JOIN organizations ON organizations.id = teams.organization_id
                WHERE users.role = 'employee' AND users.employee_id = ?
                """,
                (employee_id,),
            ).fetchone()
        elif role == "manager":
            user = db.execute(
                """
                SELECT users.*, NULL AS employee_name, NULL AS team_id,
                       organizations.name AS organization_name
                FROM users
                JOIN organizations ON organizations.id = users.organization_id
                WHERE users.role = 'manager' AND users.organization_id = ?
                """,
                (organization_id,),
            ).fetchone()
        else:
            user = db.execute(
                """
                SELECT users.*, NULL AS employee_name, NULL AS team_id, 'Все фирмы' AS organization_name
                FROM users
                WHERE users.role = 'admin'
                LIMIT 1
                """
            ).fetchone()
        if not user:
            raise PermissionError("Пользователь для выбранных параметров не найден.")

        token = secrets.token_urlsafe(24)
        db.execute("INSERT INTO sessions (token, user_id) VALUES (?, ?)", (token, user["id"]))
        log_action(db, int(user["id"]), "login", "session", None, {"role": role})

    profile = {
        "role": user["role"],
        "organization_id": user["organization_id"],
        "organization_name": user["organization_name"],
        "employee_id": user["employee_id"],
        "employee_name": user["employee_name"],
        "team_id": user["team_id"],
        "token": token,
    }
    return {"ok": True, "profile": profile}


def get_actor(headers) -> sqlite3.Row:
    token = headers.get("X-Session-Token", "")
    return get_actor_by_token(token)


def get_actor_by_token(token: str) -> sqlite3.Row:
    if not token:
        raise PermissionError("Нужен вход в систему.")
    with connect() as db:
        actor = db.execute(
            """
            SELECT users.*, sessions.token
            FROM sessions
            JOIN users ON users.id = sessions.user_id
            WHERE sessions.token = ?
            """,
            (token,),
        ).fetchone()
        if not actor:
            raise PermissionError("Сессия не найдена. Войдите заново.")
        return actor


def log_action(db: sqlite3.Connection, user_id: int | None, action: str, entity_type: str, entity_id: int | None, details: dict[str, object] | None = None) -> None:
    db.execute(
        "INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)",
        (user_id, action, entity_type, entity_id, json.dumps(details or {}, ensure_ascii=False)),
    )


def add_shift_event(db: sqlite3.Connection, shift_id: int, user_id: int | None, event_type: str, details: dict[str, object] | None = None) -> None:
    db.execute(
        "INSERT INTO shift_events (shift_id, user_id, event_type, details) VALUES (?, ?, ?, ?)",
        (shift_id, user_id, event_type, json.dumps(details or {}, ensure_ascii=False)),
    )


def get_shifts(query: dict[str, list[str]], actor: sqlite3.Row | None = None) -> list[dict[str, object]]:
    filters = []
    params: list[object] = []
    for key, column in (
        ("organization_id", "organizations.id"),
        ("team_id", "teams.id"),
        ("employee_id", "employees.id"),
    ):
        value = query.get(key, [""])[0]
        if value:
            filters.append(f"{column} = ?")
            params.append(value)
    status = query.get("status", [""])[0]
    if status:
        filters.append("shifts.status = ?")
        params.append(status)

    if query.get("from", [""])[0]:
        filters.append("shifts.date >= ?")
        params.append(query["from"][0])
    if query.get("to", [""])[0]:
        filters.append("shifts.date <= ?")
        params.append(query["to"][0])
    if actor:
        if actor["role"] == "employee":
            filters.append("employees.id = ?")
            params.append(actor["employee_id"])
        elif actor["role"] == "manager":
            filters.append("organizations.id = ?")
            params.append(actor["organization_id"])

    where = f"WHERE {' AND '.join(filters)}" if filters else ""
    sql = f"""
        SELECT shifts.id, shifts.date, shifts.start_time, shifts.end_time, shifts.fact,
               shifts.status, shifts.actual_start_time, shifts.actual_end_time,
               employees.id AS employee_id, employees.name AS employee,
               teams.id AS team_id, teams.name AS team, teams.shift_type,
               organizations.id AS organization_id, organizations.name AS organization
        FROM shifts
        JOIN employees ON employees.id = shifts.employee_id
        JOIN teams ON teams.id = employees.team_id
        JOIN organizations ON organizations.id = teams.organization_id
        {where}
        ORDER BY shifts.date, employees.name
    """
    with connect() as db:
        return rows_to_dicts(db.execute(sql, params).fetchall())


def create_shift(payload: dict[str, object], actor: sqlite3.Row) -> dict[str, object]:
    required = ("employee_id", "date", "start_time")
    if any(not payload.get(key) for key in required):
        raise ValueError("Заполните сотрудника, дату и начало смены.")
    if payload["start_time"] != "Выходной" and not payload.get("end_time"):
        raise ValueError("Укажите конец смены.")

    with connect() as db:
        employee = db.execute(
            """
            SELECT employees.id, teams.shift_type
            FROM employees
            JOIN teams ON teams.id = employees.team_id
            WHERE employees.id = ?
            """,
            (payload["employee_id"],),
        ).fetchone()
        if not employee:
            raise ValueError("Сотрудник не найден.")
        assert_can_manage_employee(actor, db, int(payload["employee_id"]), allow_employee_self=True)
        validate_shift_window(str(employee["shift_type"]), str(payload["start_time"]))
        validate_shift_rules(db, int(payload["employee_id"]), str(payload["date"]), str(payload["start_time"]), str(payload.get("end_time") or ""))
        db.execute(
            """
            INSERT INTO shifts (employee_id, date, start_time, end_time, fact, status, actual_start_time, actual_end_time)
            VALUES (?, ?, ?, ?, 0, 'booked', NULL, NULL)
            ON CONFLICT (employee_id, date)
            DO UPDATE SET start_time = excluded.start_time,
                          end_time = excluded.end_time,
                          fact = 0,
                          status = 'booked',
                          actual_start_time = NULL,
                          actual_end_time = NULL
            """,
            (
                payload["employee_id"],
                payload["date"],
                payload["start_time"],
                payload.get("end_time") or "",
            ),
        )
        row = db.execute("SELECT id FROM shifts WHERE employee_id = ? AND date = ?", (payload["employee_id"], payload["date"])).fetchone()
        shift_id = int(row["id"])
        add_shift_event(db, shift_id, int(actor["id"]), "booked", payload)
        log_action(db, int(actor["id"]), "create_or_update", "shift", shift_id, payload)
    return {"ok": True, "id": shift_id}


def validate_shift_window(shift_type: str, start_time: str) -> None:
    if start_time == "Выходной":
        return
    window = SHIFT_WINDOWS.get(shift_type, SHIFT_WINDOWS["day"])
    if not (window["start"] <= start_time <= window["end"]):
        raise ValueError(
            f"Для этого места работы доступно время начала {window['start']}-{window['end']} ({window['label']})."
        )


def validate_shift_rules(db: sqlite3.Connection, employee_id: int, date_text: str, start_time: str, end_time: str) -> None:
    if start_time == "Выходной":
        return
    duration = shift_minutes(start_time, end_time)
    if duration <= 0:
        raise ValueError("Время окончания должно быть позже начала.")
    if duration > 12 * 60:
        raise ValueError("Смена не может быть длиннее 12 часов.")

    same_week = db.execute(
        """
        SELECT date, start_time, end_time
        FROM shifts
        WHERE employee_id = ?
        """
        ,
        (employee_id,),
    ).fetchall()
    new_date = datetime.strptime(date_text, "%Y-%m-%d")
    week_hours = duration
    dates = {date_text}
    for shift in same_week:
        if shift["start_time"] == "Выходной":
            continue
        shift_date = datetime.strptime(shift["date"], "%Y-%m-%d")
        if abs((shift_date - new_date).days) < 7 and shift["date"] != date_text:
            week_hours += shift_minutes(shift["start_time"], shift["end_time"])
        dates.add(shift["date"])
        if shift["date"] != date_text:
            ensure_rest_gap(shift["date"], shift["start_time"], shift["end_time"], date_text, start_time, end_time)
    if week_hours > 40 * 60:
        raise ValueError("Нельзя поставить больше 40 плановых часов в 7-дневном окне.")
    if max_consecutive_dates(sorted(dates)) > 6:
        raise ValueError("Нельзя ставить больше 6 рабочих смен подряд.")


def shift_minutes(start_time: str, end_time: str) -> int:
    start = to_minutes(start_time)
    end = to_minutes(end_time)
    if end <= start:
        end += 24 * 60
    return end - start


def to_minutes(value: str) -> int:
    hour, minute = [int(part) for part in value.split(":")]
    return hour * 60 + minute


def ensure_rest_gap(old_date: str, old_start: str, old_end: str, new_date: str, new_start: str, new_end: str) -> None:
    old_start_dt = datetime.strptime(f"{old_date} {old_start}", "%Y-%m-%d %H:%M")
    old_end_dt = datetime.strptime(f"{old_date} {old_end}", "%Y-%m-%d %H:%M")
    new_start_dt = datetime.strptime(f"{new_date} {new_start}", "%Y-%m-%d %H:%M")
    new_end_dt = datetime.strptime(f"{new_date} {new_end}", "%Y-%m-%d %H:%M")
    if old_end_dt <= old_start_dt:
        old_end_dt = old_end_dt + timedelta(days=1)
    if new_end_dt <= new_start_dt:
        new_end_dt = new_end_dt + timedelta(days=1)
    if 0 < (new_start_dt - old_end_dt).total_seconds() < 11 * 3600:
        raise ValueError("Между сменами должно быть минимум 11 часов отдыха.")
    if 0 < (old_start_dt - new_end_dt).total_seconds() < 11 * 3600:
        raise ValueError("Между сменами должно быть минимум 11 часов отдыха.")


def max_consecutive_dates(dates: list[str]) -> int:
    max_count = 0
    current = 0
    previous = None
    for date_text in dates:
        current_date = datetime.strptime(date_text, "%Y-%m-%d")
        if previous and (current_date - previous).days == 1:
            current += 1
        else:
            current = 1
        max_count = max(max_count, current)
        previous = current_date
    return max_count


def assert_can_manage_employee(actor: sqlite3.Row, db: sqlite3.Connection, employee_id: int, allow_employee_self: bool = False) -> None:
    if actor["role"] == "admin":
        return
    employee = db.execute(
        """
        SELECT employees.id, teams.organization_id
        FROM employees
        JOIN teams ON teams.id = employees.team_id
        WHERE employees.id = ?
        """,
        (employee_id,),
    ).fetchone()
    if not employee:
        raise PermissionError("Сотрудник не найден.")
    if actor["role"] == "manager" and employee["organization_id"] == actor["organization_id"]:
        return
    if allow_employee_self and actor["role"] == "employee" and employee["id"] == actor["employee_id"]:
        return
    raise PermissionError("Недостаточно прав для этого действия.")


def update_shift_state(shift_id: int, payload: dict[str, object], actor: sqlite3.Row) -> dict[str, object]:
    action = str(payload.get("action", "approve"))
    now = datetime.now().strftime("%H:%M")
    today = datetime.now().strftime("%Y-%m-%d")
    with connect() as db:
        shift = db.execute(
            """
            SELECT shifts.*, employees.id AS employee_id, teams.organization_id
            FROM shifts
            JOIN employees ON employees.id = shifts.employee_id
            JOIN teams ON teams.id = employees.team_id
            WHERE shifts.id = ?
            """,
            (shift_id,),
        ).fetchone()
        if not shift:
            raise ValueError("Смена не найдена.")
        if action == "approve":
            assert_manager_or_admin(actor, shift["organization_id"])
            db.execute("UPDATE shifts SET status = 'approved', fact = 1 WHERE id = ?", (shift_id,))
            add_shift_event(db, shift_id, int(actor["id"]), "approved", {})
        elif action == "unapprove":
            assert_manager_or_admin(actor, shift["organization_id"])
            db.execute(
                "UPDATE shifts SET status = 'booked', fact = 0, actual_start_time = NULL, actual_end_time = NULL WHERE id = ?",
                (shift_id,),
            )
            add_shift_event(db, shift_id, int(actor["id"]), "unapproved", {})
        elif action == "start":
            if actor["role"] != "employee" or actor["employee_id"] != shift["employee_id"]:
                raise PermissionError("Начать смену может только назначенный сотрудник.")
            if shift["date"] != today:
                raise ValueError("Начать можно только сегодняшнюю смену.")
            if shift["status"] != "approved":
                raise ValueError("Сначала руководитель должен утвердить смену.")
            db.execute("UPDATE shifts SET status = 'in_progress', actual_start_time = ? WHERE id = ?", (now, shift_id))
            add_shift_event(db, shift_id, int(actor["id"]), "started", {"actual_start_time": now})
        elif action == "finish":
            if actor["role"] != "employee" or actor["employee_id"] != shift["employee_id"]:
                raise PermissionError("Завершить смену может только назначенный сотрудник.")
            if shift["date"] != today:
                raise ValueError("Завершить можно только сегодняшнюю смену.")
            if shift["status"] != "in_progress":
                raise ValueError("Смена еще не начата.")
            db.execute("UPDATE shifts SET status = 'completed', actual_end_time = ? WHERE id = ?", (now, shift_id))
            add_shift_event(db, shift_id, int(actor["id"]), "finished", {"actual_end_time": now})
        else:
            raise ValueError("Неизвестное действие со сменой.")
        log_action(db, int(actor["id"]), action, "shift", shift_id, {})
    return {"ok": True}


def delete_shift(shift_id: int, actor: sqlite3.Row) -> dict[str, object]:
    with connect() as db:
        shift = db.execute(
            """
            SELECT shifts.id, teams.organization_id
            FROM shifts
            JOIN employees ON employees.id = shifts.employee_id
            JOIN teams ON teams.id = employees.team_id
            WHERE shifts.id = ?
            """,
            (shift_id,),
        ).fetchone()
        if not shift:
            return {"ok": True}
        assert_manager_or_admin(actor, shift["organization_id"])
        db.execute("DELETE FROM shifts WHERE id = ?", (shift_id,))
        log_action(db, int(actor["id"]), "delete", "shift", shift_id, {})
    return {"ok": True}


def assert_manager_or_admin(actor: sqlite3.Row, organization_id: int) -> None:
    if actor["role"] == "admin":
        return
    if actor["role"] == "manager" and actor["organization_id"] == organization_id:
        return
    raise PermissionError("Недостаточно прав для этого действия.")


def make_csv(query: dict[str, list[str]]) -> bytes:
    return make_csv_with_actor(query, None)


def make_csv_with_actor(query: dict[str, list[str]], actor: sqlite3.Row | None) -> bytes:
    output = io.StringIO()
    writer = csv.writer(output, delimiter=";")
    writer.writerow(["День", "Дата", "Время смены", "Организация", "Место работы", "Сотрудник", "План начало", "План конец", "Факт начало", "Факт конец", "Статус"])
    current_date = None
    for shift in get_shifts(query, actor):
        if shift["date"] != current_date:
            current_date = shift["date"]
            writer.writerow([weekday_name(str(shift["date"])), shift["date"], "", "", "", "", "", "", "", "", ""])
        time_slot = "Выходной" if shift["start_time"] == "Выходной" else f"{shift['start_time']}-{shift['end_time']}"
        writer.writerow(
            [
                "",
                shift["date"],
                time_slot,
                shift["organization"],
                shift["team"],
                shift["employee"],
                shift["start_time"],
                shift["end_time"],
                shift["actual_start_time"],
                shift["actual_end_time"],
                status_label(str(shift["status"])),
            ]
        )
    return ("\ufeff" + output.getvalue()).encode("utf-8")


def get_notifications(actor: sqlite3.Row) -> dict[str, object]:
    shifts = get_shifts({}, actor)
    pending = sum(1 for shift in shifts if shift["status"] == "booked")
    mismatches = sum(1 for shift in shifts if not plan_matches_fact(shift))
    today = datetime.now().strftime("%Y-%m-%d")
    today_ready = sum(1 for shift in shifts if shift["date"] == today and shift["status"] == "approved")
    items = []
    if pending:
        items.append(f"{pending} смен(ы) ждут утверждения.")
    if mismatches:
        items.append(f"{mismatches} смен(ы) с расхождением план/факт.")
    if today_ready and actor["role"] == "employee":
        items.append("Есть утвержденная смена на сегодня. Можно начать работу.")
    return {"items": items, "pending": pending, "mismatches": mismatches, "today_ready": today_ready}


def plan_matches_fact(shift: dict[str, object] | sqlite3.Row) -> bool:
    if shift["start_time"] == "Выходной":
        return True
    return (
        shift["status"] == "completed"
        and shift["actual_start_time"] == shift["start_time"]
        and shift["actual_end_time"] == shift["end_time"]
    )


def weekday_name(date_text: str) -> str:
    names = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"]
    return names[datetime.strptime(date_text, "%Y-%m-%d").weekday()]


def status_label(status: str) -> str:
    labels = {
        "booked": "забронировано",
        "approved": "утверждено",
        "in_progress": "смена идет",
        "completed": "завершено",
    }
    return labels.get(status, status)


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        if self.path.startswith("/static/"):
            self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()

    def translate_path(self, path: str) -> str:
        parsed = urlparse(path)
        if parsed.path == "/":
            return str(ROOT / "templates" / "login.html")
        if parsed.path in ("/login", "/login.html"):
            return str(ROOT / "templates" / "login.html")
        if parsed.path in ("/app", "/app.html"):
            return str(ROOT / "templates" / "app.html")
        return str(ROOT / parsed.path.lstrip("/"))

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        if parsed.path == "/api/bootstrap":
            self.send_json(get_bootstrap())
            return
        if parsed.path == "/api/shifts":
            try:
                self.send_json({"shifts": get_shifts(query, get_actor(self.headers))})
            except PermissionError as error:
                self.send_json({"ok": False, "message": str(error)}, HTTPStatus.UNAUTHORIZED)
            return
        if parsed.path == "/api/notifications":
            try:
                self.send_json(get_notifications(get_actor(self.headers)))
            except PermissionError as error:
                self.send_json({"ok": False, "message": str(error)}, HTTPStatus.UNAUTHORIZED)
            return
        if parsed.path == "/api/report.csv":
            actor = self.actor_from_query_or_header(query)
            if actor is None:
                self.send_json({"ok": False, "message": "Нужен вход в систему."}, HTTPStatus.UNAUTHORIZED)
                return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/csv; charset=utf-8")
            self.send_header("Content-Disposition", "attachment; filename=schedule.csv")
            self.end_headers()
            self.wfile.write(make_csv_with_actor(query, actor))
            return
        super().do_GET()

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        try:
            payload = self.read_json()
            if parsed.path == "/api/login":
                try:
                    self.send_json(login_user(payload))
                except PermissionError as error:
                    self.send_json({"ok": False, "message": str(error)}, HTTPStatus.UNAUTHORIZED)
                return
            if parsed.path == "/api/shifts":
                self.send_json(create_shift(payload, get_actor(self.headers)), HTTPStatus.CREATED)
                return
            self.send_error(HTTPStatus.NOT_FOUND)
        except ValueError as error:
            self.send_json({"ok": False, "message": str(error)}, HTTPStatus.BAD_REQUEST)
        except PermissionError as error:
            self.send_json({"ok": False, "message": str(error)}, HTTPStatus.FORBIDDEN)

    def do_PATCH(self) -> None:
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        if len(parts) == 3 and parts[:2] == ["api", "shifts"]:
            try:
                self.send_json(update_shift_state(int(parts[2]), self.read_json(), get_actor(self.headers)))
            except ValueError as error:
                self.send_json({"ok": False, "message": str(error)}, HTTPStatus.BAD_REQUEST)
            except PermissionError as error:
                self.send_json({"ok": False, "message": str(error)}, HTTPStatus.FORBIDDEN)
            return
        self.send_error(HTTPStatus.NOT_FOUND)

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        if len(parts) == 3 and parts[:2] == ["api", "shifts"]:
            try:
                self.send_json(delete_shift(int(parts[2]), get_actor(self.headers)))
            except PermissionError as error:
                self.send_json({"ok": False, "message": str(error)}, HTTPStatus.FORBIDDEN)
            return
        self.send_error(HTTPStatus.NOT_FOUND)

    def read_json(self) -> dict[str, object]:
        length = int(self.headers.get("Content-Length", "0"))
        if not length:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def send_json(self, payload: dict[str, object], status: HTTPStatus = HTTPStatus.OK) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def optional_actor(self) -> sqlite3.Row | None:
        try:
            return get_actor(self.headers)
        except PermissionError:
            return None

    def actor_from_query_or_header(self, query: dict[str, list[str]]) -> sqlite3.Row | None:
        token = query.get("token", [""])[0]
        if token:
            try:
                return get_actor_by_token(token)
            except PermissionError:
                return None
        return self.optional_actor()


def main() -> None:
    init_db()
    preferred_port = int(os.environ.get("PORT", "8000"))
    server = None
    for port in range(preferred_port, preferred_port + 20):
        try:
            server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            continue
    if server is None:
        raise RuntimeError("Не удалось найти свободный порт для сервера.")
    print(f"Server started: http://127.0.0.1:{server.server_port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
