
import sqlite3
from pathlib import Path

# Project root:
# Healthcare_RAG_System/
BASE_DIR = Path(__file__).resolve().parents[2]

# Database file:
DATABASE_PATH = BASE_DIR / "data" / "healthcare.db"


def get_connection():
    """
    Creates and returns a connection to the SQLite database.
    Row results can be accessed using column names.
    """
    DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True)

    connection = sqlite3.connect(DATABASE_PATH)
    connection.row_factory = sqlite3.Row

    # Enable foreign key validation.
    connection.execute("PRAGMA foreign_keys = ON")

    return connection


def initialize_database():
    """
    Creates all database tables and indexes if they do not exist.
    """

    connection = get_connection()

    try:
        connection.executescript("""

        CREATE TABLE IF NOT EXISTS hospitals (
            hospital_id INTEGER PRIMARY KEY AUTOINCREMENT,
            hospital_name TEXT NOT NULL,
            hospital_code TEXT NOT NULL UNIQUE,
            address TEXT,
            created_at TEXT NOT NULL
        );


        CREATE TABLE IF NOT EXISTS users (
            user_id INTEGER PRIMARY KEY AUTOINCREMENT,
            hospital_id INTEGER,
            full_name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL
                CHECK (role IN ('admin', 'doctor', 'patient')),
            is_active INTEGER NOT NULL DEFAULT 1
                CHECK (is_active IN (0, 1)),
            created_at TEXT NOT NULL,

            FOREIGN KEY (hospital_id)
                REFERENCES hospitals(hospital_id)
        );


        CREATE TABLE IF NOT EXISTS patients (
            patient_id INTEGER PRIMARY KEY AUTOINCREMENT,
            full_name TEXT NOT NULL,
            date_of_birth TEXT,
            gender TEXT,
            created_at TEXT NOT NULL
        );


        CREATE TABLE IF NOT EXISTS patient_hospitals (
            patient_id INTEGER NOT NULL,
            hospital_id INTEGER NOT NULL,
            local_patient_id TEXT NOT NULL,
            linked_at TEXT NOT NULL,

            PRIMARY KEY (patient_id, hospital_id),
            UNIQUE (hospital_id, local_patient_id),

            FOREIGN KEY (patient_id)
                REFERENCES patients(patient_id),

            FOREIGN KEY (hospital_id)
                REFERENCES hospitals(hospital_id)
        );


        CREATE TABLE IF NOT EXISTS patient_user_links (
            patient_id INTEGER PRIMARY KEY,
            user_id INTEGER NOT NULL UNIQUE,
            linked_at TEXT NOT NULL,

            FOREIGN KEY (patient_id)
                REFERENCES patients(patient_id),

            FOREIGN KEY (user_id)
                REFERENCES users(user_id)
        );


        CREATE TABLE IF NOT EXISTS medical_records (
            record_id INTEGER PRIMARY KEY AUTOINCREMENT,
            patient_id INTEGER NOT NULL,
            hospital_id INTEGER NOT NULL,
            uploaded_by INTEGER NOT NULL,

            record_title TEXT NOT NULL,
            record_type TEXT NOT NULL,
            file_name TEXT NOT NULL,
            file_path TEXT NOT NULL,

            record_date TEXT,
            uploaded_at TEXT NOT NULL,

            FOREIGN KEY (patient_id)
                REFERENCES patients(patient_id),

            FOREIGN KEY (hospital_id)
                REFERENCES hospitals(hospital_id),

            FOREIGN KEY (uploaded_by)
                REFERENCES users(user_id)
        );


        CREATE TABLE IF NOT EXISTS patient_consents (
            consent_id INTEGER PRIMARY KEY AUTOINCREMENT,
            patient_id INTEGER NOT NULL,

            granted_to_hospital_id INTEGER,
            granted_to_user_id INTEGER,

            record_id INTEGER,
            record_type TEXT,

            permission TEXT NOT NULL DEFAULT 'view'
                CHECK (permission IN ('view', 'view_and_analyze')),

            status TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'revoked', 'expired')),

            granted_by_user_id INTEGER NOT NULL,
            granted_at TEXT NOT NULL,
            valid_from TEXT NOT NULL,
            valid_until TEXT,

            CHECK (
                granted_to_hospital_id IS NOT NULL
                OR granted_to_user_id IS NOT NULL
            ),

            FOREIGN KEY (patient_id)
                REFERENCES patients(patient_id),

            FOREIGN KEY (granted_to_hospital_id)
                REFERENCES hospitals(hospital_id),

            FOREIGN KEY (granted_to_user_id)
                REFERENCES users(user_id),

            FOREIGN KEY (record_id)
                REFERENCES medical_records(record_id),

            FOREIGN KEY (granted_by_user_id)
                REFERENCES users(user_id)
        );


        CREATE TABLE IF NOT EXISTS audit_logs (
            audit_id INTEGER PRIMARY KEY AUTOINCREMENT,

            actor_user_id INTEGER NOT NULL,
            actor_hospital_id INTEGER,
            patient_id INTEGER,
            record_id INTEGER,

            action TEXT NOT NULL,
            access_result TEXT NOT NULL
                CHECK (access_result IN ('allowed', 'denied')),

            reason TEXT,
            accessed_at TEXT NOT NULL,

            FOREIGN KEY (actor_user_id)
                REFERENCES users(user_id),

            FOREIGN KEY (actor_hospital_id)
                REFERENCES hospitals(hospital_id),

            FOREIGN KEY (patient_id)
                REFERENCES patients(patient_id),

            FOREIGN KEY (record_id)
                REFERENCES medical_records(record_id)
        );


        CREATE INDEX IF NOT EXISTS idx_users_hospital
        ON users(hospital_id);


        CREATE INDEX IF NOT EXISTS idx_patient_hospitals_hospital
        ON patient_hospitals(hospital_id);


        CREATE INDEX IF NOT EXISTS idx_records_patient_hospital
        ON medical_records(patient_id, hospital_id);


        CREATE INDEX IF NOT EXISTS idx_consents_patient_status
        ON patient_consents(patient_id, status);


        CREATE INDEX IF NOT EXISTS idx_audit_patient
        ON audit_logs(patient_id, accessed_at);

        """)

        connection.commit()

        print("Database initialized successfully!")
        print(f"Database location: {DATABASE_PATH}")

    except Exception:
        connection.rollback()
        raise

    finally:
        connection.close()


if __name__ == "__main__":
    initialize_database()
