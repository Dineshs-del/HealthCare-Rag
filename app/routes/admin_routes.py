import hashlib
import secrets
import hmac

from fastapi import APIRouter, Form, Request
from fastapi.responses import RedirectResponse
from fastapi.templating import Jinja2Templates
from pathlib import Path
from sqlite3 import IntegrityError

from app.database.database import get_connection
from app.routes.auth_routes import get_current_user, create_csrf_token

router = APIRouter()
templates = Jinja2Templates(
    directory=Path(__file__).resolve().parents[1] / "templates"
)


def require_admin(request):
    user = get_current_user(request)
    if not user or user["role"] != "admin" or not user["hospital_id"]:
        return None
    return user


def hash_password(password):
    salt = secrets.token_bytes(16)
    password_hash = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=16384,
        r=8,
        p=1
    )
    return f"scrypt${salt.hex()}${password_hash.hex()}"


@router.get("/admin")
async def admin_dashboard(request: Request, message: str = ""):
    admin = require_admin(request)
    if not admin:
        return RedirectResponse("/login", status_code=303)

    connection = get_connection()
    try:
        hospital_id = admin["hospital_id"]

        stats = {
            "doctors": connection.execute(
                "SELECT COUNT(*) FROM users WHERE hospital_id=? AND role='doctor'",
                (hospital_id,)
            ).fetchone()[0],
            "active_users": connection.execute(
                "SELECT COUNT(*) FROM users WHERE hospital_id=? AND is_active=1",
                (hospital_id,)
            ).fetchone()[0],
            "patients": connection.execute(
                "SELECT COUNT(*) FROM patient_hospitals WHERE hospital_id=?",
                (hospital_id,)
            ).fetchone()[0],
            "records": connection.execute(
                "SELECT COUNT(*) FROM medical_records WHERE hospital_id=?",
                (hospital_id,)
            ).fetchone()[0],
            "active_consents": connection.execute(
                """
                SELECT COUNT(*) FROM patient_consents
                WHERE granted_to_hospital_id=? AND status='active'
                """,
                (hospital_id,)
            ).fetchone()[0]
        }

        doctors = connection.execute(
            """
            SELECT user_id, full_name, email, is_active, created_at
            FROM users
            WHERE hospital_id=? AND role='doctor'
            ORDER BY full_name
            """,
            (hospital_id,)
        ).fetchall()

        patients = connection.execute(
            """
            SELECT p.patient_id, p.full_name,
                   ph.local_patient_id, ph.linked_at
            FROM patient_hospitals ph
            JOIN patients p ON p.patient_id=ph.patient_id
            WHERE ph.hospital_id=?
            ORDER BY p.full_name
            """,
            (hospital_id,)
        ).fetchall()

        return templates.TemplateResponse(
            request=request,
            name="admin_dashboard.html",
            context={
                "user": admin,
                "stats": stats,
                "doctors": doctors,
                "patients": patients,
                "csrf_token": create_csrf_token(request),
                "message": message
            }
        )
    finally:
        connection.close()


@router.post("/admin/doctors/add")
async def add_doctor(
    request: Request,
    full_name: str = Form(...),
    email: str = Form(...),
    password: str = Form(...),
    csrf_token: str = Form(...)
):
    admin = require_admin(request)
    if not admin:
        return RedirectResponse("/login", status_code=303)

    expected = request.session.get("csrf_token", "")
    if not expected or not hmac.compare_digest(expected, csrf_token):
        return RedirectResponse("/admin?message=Session+expired", status_code=303)

    full_name = full_name.strip()
    email = email.strip().lower()

    if not full_name or len(password) < 12:
        return RedirectResponse(
            "/admin?message=Name+required+and+password+must+be+at+least+12+characters",
            status_code=303
        )

    connection = get_connection()
    try:
        connection.execute(
            """
            INSERT INTO users
                (hospital_id, full_name, email, password_hash, role, is_active, created_at)
            VALUES (?, ?, ?, ?, 'doctor', 1, datetime('now'))
            """,
            (
                admin["hospital_id"],
                full_name,
                email,
                hash_password(password)
            )
        )

        connection.execute(
            """
            INSERT INTO audit_logs
                (actor_user_id, actor_hospital_id, action, access_result,
                 reason, accessed_at)
            VALUES (?, ?, 'doctor_account_created', 'allowed',
                    'Admin created a doctor account', datetime('now'))
            """,
            (admin["user_id"], admin["hospital_id"])
        )

        connection.commit()
        message = "Doctor+account+created+successfully"
    except IntegrityError:
        connection.rollback()
        message = "Email+already+exists"
    finally:
        connection.close()

    return RedirectResponse(f"/admin?message={message}", status_code=303)


@router.post("/admin/doctors/{doctor_id}/toggle")
async def toggle_doctor(
    request: Request,
    doctor_id: int,
    csrf_token: str = Form(...)
):
    admin = require_admin(request)
    if not admin:
        return RedirectResponse("/login", status_code=303)

    expected = request.session.get("csrf_token", "")
    if not expected or not hmac.compare_digest(expected, csrf_token):
        return RedirectResponse("/admin?message=Session+expired", status_code=303)

    connection = get_connection()
    try:
        doctor = connection.execute(
            """
            SELECT user_id, is_active FROM users
            WHERE user_id=? AND hospital_id=? AND role='doctor'
            """,
            (doctor_id, admin["hospital_id"])
        ).fetchone()

        if not doctor:
            return RedirectResponse(
                "/admin?message=Doctor+not+found+in+your+hospital",
                status_code=303
            )

        new_status = 0 if doctor["is_active"] else 1

        connection.execute(
            "UPDATE users SET is_active=? WHERE user_id=?",
            (new_status, doctor_id)
        )

        connection.execute(
            """
            INSERT INTO audit_logs
                (actor_user_id, actor_hospital_id, action, access_result,
                 reason, accessed_at)
            VALUES (?, ?, 'doctor_account_status_changed', 'allowed',
                    ?, datetime('now'))
            """,
            (
                admin["user_id"],
                admin["hospital_id"],
                f"Doctor account active status changed to {new_status}"
            )
        )

        connection.commit()
        message = "Doctor+account+status+updated"
    finally:
        connection.close()

    return RedirectResponse(f"/admin?message={message}", status_code=303)
