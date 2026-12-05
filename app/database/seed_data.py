
import hashlib
import os
from datetime import datetime, timezone

from dotenv import load_dotenv

from app.database.database import get_connection


# Load environment variables from .env
load_dotenv()


def current_timestamp():
    """Return the current UTC timestamp."""
    return datetime.now(timezone.utc).isoformat()


def get_demo_passwords():
    """Read and validate demo account passwords."""

    admin_password = os.getenv("DEMO_ADMIN_PASSWORD")
    patient_password = os.getenv("DEMO_PATIENT_PASSWORD")

    if not admin_password:
        raise ValueError(
            "DEMO_ADMIN_PASSWORD is missing from the .env file."
        )

    if not patient_password:
        raise ValueError(
            "DEMO_PATIENT_PASSWORD is missing from the .env file."
        )

    if len(admin_password) < 12:
        raise ValueError(
            "DEMO_ADMIN_PASSWORD must contain at least 12 characters."
        )

    if len(patient_password) < 12:
        raise ValueError(
            "DEMO_PATIENT_PASSWORD must contain at least 12 characters."
        )

    return admin_password, patient_password


def hash_password(password):
    """Securely hash a password using scrypt."""

    salt = os.urandom(16)

    password_hash = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=16384,
        r=8,
        p=1
    )

    return f"scrypt${salt.hex()}${password_hash.hex()}"


def seed_hospitals(connection):
    """Insert sample hospitals."""

    hospitals = [
        (
            "City Care Hospital",
            "HOSP001",
            "Bengaluru, Karnataka"
        ),
        (
            "Green Valley Hospital",
            "HOSP002",
            "Mysuru, Karnataka"
        )
    ]

    for name, code, address in hospitals:
        connection.execute(
            """
            INSERT OR IGNORE INTO hospitals
            (hospital_name, hospital_code, address, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (name, code, address, current_timestamp())
        )


def seed_users(connection, admin_password, patient_password):
    """Insert hospital administrators, doctors, and patients."""

    hospital_users = [
        (
            "City Care Admin",
            "admin.citycare@example.com",
            "admin",
            "HOSP001"
        ),
        (
            "Dr. Arjun Rao",
            "arjun.citycare@example.com",
            "doctor",
            "HOSP001"
        ),
        (
            "Green Valley Admin",
            "admin.greenvalley@example.com",
            "admin",
            "HOSP002"
        ),
        (
            "Dr. Nisha Kumar",
            "nisha.greenvalley@example.com",
            "doctor",
            "HOSP002"
        )
    ]

    for full_name, email, role, hospital_code in hospital_users:

        hospital = connection.execute(
            """
            SELECT hospital_id
            FROM hospitals
            WHERE hospital_code = ?
            """,
            (hospital_code,)
        ).fetchone()

        if not hospital:
            raise ValueError(f"Hospital not found: {hospital_code}")

        connection.execute(
            """
            INSERT OR IGNORE INTO users
            (hospital_id, full_name, email, password_hash, role, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                hospital["hospital_id"],
                full_name,
                email,
                hash_password(admin_password),
                role,
                current_timestamp()
            )
        )

    # Create patient login accounts.
    patient_accounts = [
        ("Aarav Sharma", "aarav.patient@example.com"),
        ("Meera Iyer", "meera.patient@example.com")
    ]

    for full_name, email in patient_accounts:
        connection.execute(
            """
            INSERT OR IGNORE INTO users
            (hospital_id, full_name, email, password_hash, role, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                None,
                full_name,
                email,
                hash_password(patient_password),
                "patient",
                current_timestamp()
            )
        )


def seed_patients(connection):
    """Insert patient profiles and hospital mappings."""

    patients = [
        ("Aarav Sharma", "1995-04-12", "Male"),
        ("Meera Iyer", "2000-09-21", "Female")
    ]

    for full_name, dob, gender in patients:
        connection.execute(
            """
            INSERT INTO patients
            (full_name, date_of_birth, gender, created_at)
            SELECT ?, ?, ?, ?
            WHERE NOT EXISTS (
                SELECT 1
                FROM patients
                WHERE full_name = ?
                  AND date_of_birth = ?
            )
            """,
            (
                full_name,
                dob,
                gender,
                current_timestamp(),
                full_name,
                dob
            )
        )

    # Link patients to their hospitals.
    hospital_links = [
        ("Aarav Sharma", "1995-04-12", "HOSP001", "CC-P001"),
        ("Aarav Sharma", "1995-04-12", "HOSP002", "GV-P001"),
        ("Meera Iyer", "2000-09-21", "HOSP002", "GV-P002")
    ]

    for full_name, dob, hospital_code, local_patient_id in hospital_links:

        patient = connection.execute(
            """
            SELECT patient_id
            FROM patients
            WHERE full_name = ?
              AND date_of_birth = ?
            """,
            (full_name, dob)
        ).fetchone()

        hospital = connection.execute(
            """
            SELECT hospital_id
            FROM hospitals
            WHERE hospital_code = ?
            """,
            (hospital_code,)
        ).fetchone()

        if not patient or not hospital:
            raise ValueError(
                f"Patient or hospital missing for {full_name}"
            )

        connection.execute(
            """
            INSERT OR IGNORE INTO patient_hospitals
            (patient_id, hospital_id, local_patient_id, linked_at)
            VALUES (?, ?, ?, ?)
            """,
            (
                patient["patient_id"],
                hospital["hospital_id"],
                local_patient_id,
                current_timestamp()
            )
        )

    # Link each patient profile to its patient login account.
    patient_accounts = [
        ("Aarav Sharma", "1995-04-12", "aarav.patient@example.com"),
        ("Meera Iyer", "2000-09-21", "meera.patient@example.com")
    ]

    for full_name, dob, email in patient_accounts:

        patient = connection.execute(
            """
            SELECT patient_id
            FROM patients
            WHERE full_name = ?
              AND date_of_birth = ?
            """,
            (full_name, dob)
        ).fetchone()

        user = connection.execute(
            """
            SELECT user_id
            FROM users
            WHERE email = ?
              AND role = 'patient'
            """,
            (email,)
        ).fetchone()

        if not patient or not user:
            raise ValueError(
                f"Patient profile or login account missing for {full_name}"
            )

        connection.execute(
            """
            INSERT OR IGNORE INTO patient_user_links
            (patient_id, user_id, linked_at)
            VALUES (?, ?, ?)
            """,
            (
                patient["patient_id"],
                user["user_id"],
                current_timestamp()
            )
        )


def seed_all_data():
    """Insert all sample data into the database."""

    # Validate passwords before opening the database.
    admin_password, patient_password = get_demo_passwords()

    connection = get_connection()

    try:
        seed_hospitals(connection)

        seed_users(
            connection,
            admin_password,
            patient_password
        )

        seed_patients(connection)

        connection.commit()

        print("Sample data inserted successfully!")

    except Exception:
        connection.rollback()
        raise

    finally:
        connection.close()


if __name__ == "__main__":
    seed_all_data()
