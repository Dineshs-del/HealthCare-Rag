
from pathlib import Path
import sqlite3

from pypdf import PdfReader

from app.services.consent_service import check_record_access


# Project paths
BASE_DIR = Path(__file__).resolve().parents[2]
DATABASE_PATH = BASE_DIR / "data" / "healthcare.db"
UPLOAD_DIR = (BASE_DIR / "uploads").resolve()


def get_authorized_record(
    doctor_user_id: int,
    record_id: int,
    required_permission: str = "view"
):
    """
    Retrieve a medical record only after checking doctor authorization.

    Consent is checked before the PDF file is opened or its contents
    are extracted.
    """

    # STEP 1: Check authorization FIRST
    access_result = check_record_access(
        doctor_user_id=doctor_user_id,
        record_id=record_id,
        required_permission=required_permission
    )

    if not access_result.get("allowed"):
        return {
            "success": False,
            "allowed": False,
            "message": "Access denied.",
            "reason": access_result.get("reason")
        }

    # STEP 2: Fetch record metadata
    connection = sqlite3.connect(DATABASE_PATH)
    connection.row_factory = sqlite3.Row

    try:
        record = connection.execute(
            """
            SELECT
                record_id,
                patient_id,
                hospital_id,
                uploaded_by,
                record_title,
                record_type,
                file_name,
                file_path,
                record_date,
                uploaded_at
            FROM medical_records
            WHERE record_id = ?
            """,
            (record_id,)
        ).fetchone()

    finally:
        connection.close()

    if record is None:
        return {
            "success": False,
            "allowed": True,
            "message": "Record metadata not found."
        }

    # STEP 3: Validate the PDF path
    try:
        pdf_path = (BASE_DIR / record["file_path"]).resolve()

        # Prevent access to files outside the uploads directory
        pdf_path.relative_to(UPLOAD_DIR)

    except (ValueError, TypeError):
        return {
            "success": False,
            "allowed": True,
            "message": "Invalid medical record file path."
        }

    if not pdf_path.is_file():
        return {
            "success": False,
            "allowed": True,
            "message": "Medical record PDF not found."
        }

    # STEP 4: Extract PDF text AFTER authorization
    try:
        reader = PdfReader(str(pdf_path))

        extracted_text = "\n".join(
            page.extract_text() or ""
            for page in reader.pages
        )

        if not extracted_text.strip():
            return {
                "success": False,
                "allowed": True,
                "message": "No readable text found in the PDF."
            }

    except Exception:
        return {
            "success": False,
            "allowed": True,
            "message": "Unable to read the medical record PDF."
        }

    # STEP 5: Return authorized record information
    return {
        "success": True,
        "allowed": True,
        "message": "Medical record retrieved successfully.",
        "record": {
            "record_id": record["record_id"],
            "patient_id": record["patient_id"],
            "hospital_id": record["hospital_id"],
            "record_title": record["record_title"],
            "record_type": record["record_type"],
            "record_date": record["record_date"],
            "extracted_text": extracted_text
        }
    }
