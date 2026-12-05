
import sqlite3

from app.services.record_service import get_authorized_record
from app.services.consent_service import (
    grant_record_consent,
    revoke_consent
)

DATABASE_PATH = "data/healthcare.db"

PATIENT_USER_ID = 9       # Aarav
PATIENT_ID = 1
DOCTOR_NISHA_ID = 4       # Green Valley Hospital
DOCTOR_ARJUN_ID = 2       # City Care Hospital
RECORD_ID = 1             # Aarav's blood test


def cleanup_existing_consent():
    """Revoke any previous active test consent to make tests repeatable."""

    connection = sqlite3.connect(DATABASE_PATH)

    try:
        rows = connection.execute(
            """
            SELECT consent_id
            FROM patient_consents
            WHERE patient_id = ?
              AND record_id = ?
              AND granted_to_user_id = ?
              AND status = 'active'
            """,
            (PATIENT_ID, RECORD_ID, DOCTOR_NISHA_ID)
        ).fetchall()

    finally:
        connection.close()

    for row in rows:
        revoke_consent(
            patient_user_id=PATIENT_USER_ID,
            patient_id=PATIENT_ID,
            consent_id=row[0]
        )


def run_tests():

    print("\n========== SECURE RECORD RETRIEVAL TEST ==========")

    # Clean up consent left by an earlier test run
    cleanup_existing_consent()

    # TEST 1: Access before consent
    print("\nTEST 1: Dr. Nisha tries to access Aarav's record without consent")

    result = get_authorized_record(
        doctor_user_id=DOCTOR_NISHA_ID,
        record_id=RECORD_ID
    )

    print(result)

    assert result["success"] is False
    assert result["allowed"] is False
    assert "record" not in result

    print("PASS: Access denied without consent.")

    # TEST 2: Aarav grants consent
    print("\nTEST 2: Aarav grants consent to Dr. Nisha")

    grant_result = grant_record_consent(
        patient_user_id=PATIENT_USER_ID,
        patient_id=PATIENT_ID,
        record_id=RECORD_ID,
        doctor_user_id=DOCTOR_NISHA_ID,
        permission="view"
    )

    print(grant_result)

    assert grant_result["success"] is True

    consent_id = grant_result["consent_id"]

    print("PASS: Consent granted.")

    # TEST 3: Access after consent
    print("\nTEST 3: Dr. Nisha retrieves the PDF after consent")

    result = get_authorized_record(
        doctor_user_id=DOCTOR_NISHA_ID,
        record_id=RECORD_ID
    )

    print(result)

    assert result["success"] is True
    assert result["allowed"] is True
    assert result["record"]["extracted_text"].strip()

    print("PASS: Authorized PDF retrieved successfully.")

    # TEST 4: Aarav revokes consent
    print("\nTEST 4: Aarav revokes Dr. Nisha's consent")

    revoke_result = revoke_consent(
        patient_user_id=PATIENT_USER_ID,
        patient_id=PATIENT_ID,
        consent_id=consent_id
    )

    print(revoke_result)

    assert revoke_result["success"] is True

    print("PASS: Consent revoked.")

    # TEST 5: Access after revocation
    print("\nTEST 5: Dr. Nisha tries accessing the record after revocation")

    result = get_authorized_record(
        doctor_user_id=DOCTOR_NISHA_ID,
        record_id=RECORD_ID
    )

    print(result)

    assert result["success"] is False
    assert result["allowed"] is False
    assert "record" not in result

    print("PASS: Access denied after revocation.")

    # TEST 6: Same-hospital doctor access
    print("\nTEST 6: Dr. Arjun accesses his hospital's own record")

    result = get_authorized_record(
        doctor_user_id=DOCTOR_ARJUN_ID,
        record_id=RECORD_ID
    )

    print(result)

    assert result["success"] is True
    assert result["allowed"] is True

    print("PASS: Same-hospital access works under current policy.")

    print("\n========== ALL RECORD RETRIEVAL TESTS PASSED ==========")


if __name__ == "__main__":
    run_tests()
