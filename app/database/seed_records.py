
from datetime import datetime, timezone

from app.database.database import get_connection


def seed_medical_records():
    """Insert fictional medical-record metadata for testing."""

    records = [
        {
            "patient_name": "Aarav Sharma",
            "dob": "1995-04-12",
            "hospital_code": "HOSP001",
            "doctor_email": "arjun.citycare@example.com",
            "title": "Aarav - Blood Test Report",
            "record_type": "lab_report",
            "file_name": "aarav_blood_test.pdf",
            "file_path": "uploads/aarav_blood_test.pdf",
            "record_date": "2026-11-15"
        },
        {
            "patient_name": "Aarav Sharma",
            "dob": "1995-04-12",
            "hospital_code": "HOSP002",
            "doctor_email": "nisha.greenvalley@example.com",
            "title": "Aarav - General Consultation",
            "record_type": "consultation",
            "file_name": "aarav_consultation.pdf",
            "file_path": "uploads/aarav_consultation.pdf",
            "record_date": "2026-11-25"
        },
        {
            "patient_name": "Meera Iyer",
            "dob": "2000-09-21",
            "hospital_code": "HOSP002",
            "doctor_email": "nisha.greenvalley@example.com",
            "title": "Meera - Lab Report",
            "record_type": "lab_report",
            "file_name": "meera_lab_report.pdf",
            "file_path": "uploads/meera_lab_report.pdf",
            "record_date": "2026-11-20"
        }
    ]

    connection = get_connection()

    try:
        for record in records:

            # 1. Find the patient.
            patient = connection.execute(
                """
                SELECT patient_id
                FROM patients
                WHERE full_name = ?
                  AND date_of_birth = ?
                """,
                (
                    record["patient_name"],
                    record["dob"]
                )
            ).fetchone()

            # 2. Find the hospital.
            hospital = connection.execute(
                """
                SELECT hospital_id
                FROM hospitals
                WHERE hospital_code = ?
                """,
                (record["hospital_code"],)
            ).fetchone()

            # 3. Find the doctor who uploads the record.
            doctor = connection.execute(
                """
                SELECT user_id
                FROM users
                WHERE email = ?
                  AND role = 'doctor'
                  AND is_active = 1
                """,
                (record["doctor_email"],)
            ).fetchone()

            # 4. Validate all related records.
            if not patient:
                raise ValueError(
                    f"Patient not found: {record['patient_name']}"
                )

            if not hospital:
                raise ValueError(
                    f"Hospital not found: {record['hospital_code']}"
                )

            if not doctor:
                raise ValueError(
                    f"Active doctor not found: {record['doctor_email']}"
                )

            # 5. Check whether this medical record already exists.
            existing = connection.execute(
                """
                SELECT record_id
                FROM medical_records
                WHERE patient_id = ?
                  AND hospital_id = ?
                  AND record_title = ?
                """,
                (
                    patient["patient_id"],
                    hospital["hospital_id"],
                    record["title"]
                )
            ).fetchone()

            if existing:
                print(
                    f"Already exists: {record['title']}"
                )
                continue

            # 6. Insert the medical record.
            connection.execute(
                """
                INSERT INTO medical_records (
                    patient_id,
                    hospital_id,
                    uploaded_by,
                    record_title,
                    record_type,
                    file_name,
                    file_path,
                    record_date,
                    uploaded_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    patient["patient_id"],
                    hospital["hospital_id"],
                    doctor["user_id"],
                    record["title"],
                    record["record_type"],
                    record["file_name"],
                    record["file_path"],
                    record["record_date"],
                    datetime.now(timezone.utc).isoformat()
                )
            )

            print(f"Inserted: {record['title']}")

        connection.commit()

        print("\nSample medical records processed successfully.")

    except Exception:
        connection.rollback()
        raise

    finally:
        connection.close()


if __name__ == "__main__":
    seed_medical_records()
