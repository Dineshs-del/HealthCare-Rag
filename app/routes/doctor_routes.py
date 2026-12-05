import hmac
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import RedirectResponse
from fastapi.templating import Jinja2Templates

from app.database.database import get_connection
from app.routes.auth_routes import get_current_user, create_csrf_token
from app.services.record_service import get_authorized_record

router = APIRouter()

templates = Jinja2Templates(
    directory=Path(__file__).resolve().parents[1] / "templates"
)


def require_doctor(request):
    user = get_current_user(request)

    if (
        not user
        or user["role"] != "doctor"
        or not user["hospital_id"]
    ):
        return None

    return user


@router.get("/doctor")
async def doctor_dashboard(request: Request):
    doctor = require_doctor(request)

    if not doctor:
        return RedirectResponse("/login", status_code=303)

    connection = get_connection()

    try:
        hospital_id = doctor["hospital_id"]

        stats = {
            "patients": connection.execute(
                """
                SELECT COUNT(*)
                FROM patient_hospitals
                WHERE hospital_id = ?
                """,
                (hospital_id,)
            ).fetchone()[0],

            "records": connection.execute(
                """
                SELECT COUNT(*)
                FROM medical_records mr
                JOIN patient_hospitals ph
                  ON ph.patient_id = mr.patient_id
                 AND ph.hospital_id = mr.hospital_id
                WHERE mr.hospital_id = ?
                """,
                (hospital_id,)
            ).fetchone()[0]
        }

        patients = connection.execute(
            """
            SELECT
                p.patient_id,
                p.full_name,
                ph.local_patient_id,
                ph.linked_at
            FROM patient_hospitals ph
            JOIN patients p
              ON p.patient_id = ph.patient_id
            WHERE ph.hospital_id = ?
            ORDER BY p.full_name
            """,
            (hospital_id,)
        ).fetchall()

        records = connection.execute(
            """
            SELECT
                mr.record_id,
                mr.patient_id,
                mr.record_title,
                mr.record_type,
                mr.record_date,
                mr.uploaded_at,
                p.full_name AS patient_name,
                ph.local_patient_id
            FROM medical_records mr
            JOIN patients p
              ON p.patient_id = mr.patient_id
            JOIN patient_hospitals ph
              ON ph.patient_id = mr.patient_id
             AND ph.hospital_id = mr.hospital_id
            WHERE mr.hospital_id = ?
            ORDER BY mr.uploaded_at DESC, mr.record_id DESC
            """,
            (hospital_id,)
        ).fetchall()

        return templates.TemplateResponse(
            request=request,
            name="doctor_dashboard.html",
            context={
                "user": doctor,
                "csrf_token": create_csrf_token(request),
                "stats": stats,
                "patients": patients,
                "records": records
            }
        )

    finally:
        connection.close()


@router.get("/doctor/records/{record_id}")
async def view_doctor_record(
    request: Request,
    record_id: int
):
    doctor = require_doctor(request)

    if not doctor:
        return RedirectResponse("/login", status_code=303)

    # This service checks consent and writes the access audit log
    # BEFORE opening or extracting the PDF.
    result = get_authorized_record(
        doctor_user_id=doctor["user_id"],
        record_id=record_id,
        required_permission="view"
    )

    if not result.get("success"):
        return templates.TemplateResponse(
            request=request,
            name="doctor_record.html",
            context={
                "user": doctor,
                "csrf_token": create_csrf_token(request),
                "record": None,
                "error": (
                    result.get("reason")
                    if not result.get("allowed")
                    else result.get("message")
                )
            },
            status_code=403 if not result.get("allowed") else 404
        )

    record = result["record"]

    # Fetch display-only patient and hospital names after authorization.
    connection = get_connection()

    try:
        details = connection.execute(
            """
            SELECT p.full_name AS patient_name,
                   h.hospital_name
            FROM medical_records mr
            JOIN patients p
              ON p.patient_id = mr.patient_id
            JOIN hospitals h
              ON h.hospital_id = mr.hospital_id
            WHERE mr.record_id = ?
            """,
            (record_id,)
        ).fetchone()

        if details:
            record["patient_name"] = details["patient_name"]
            record["hospital_name"] = details["hospital_name"]

    finally:
        connection.close()

    return templates.TemplateResponse(
        request=request,
        name="doctor_record.html",
        context={
            "user": doctor,
            "csrf_token": create_csrf_token(request),
            "record": record,
            "error": None
        }
    )
