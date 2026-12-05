
from app.database.database import get_connection
from app.services.consent_service import (
    grant_record_consent,
    check_record_access,
    revoke_consent
)


# Verified demo IDs
AARAV_USER_ID = 9
AARAV_PATIENT_ID = 1
CITY_CARE_RECORD_ID = 1
DR_NISHA_USER_ID = 4
DR_ARJUN_USER_ID = 2


def run_consent_test():
    print("\n========== CONSENT MANAGEMENT TEST ==========\n")

    # Clean up an earlier active demo consent, if one exists.
    conn = get_connection()

    existing = conn.execute(
        """
        SELECT consent_id
        FROM patient_consents
        WHERE patient_id = ?
          AND record_id = ?
          AND granted_to_user_id = ?
          AND status = 'active'
        """,
        (AARAV_PATIENT_ID, CITY_CARE_RECORD_ID, DR_NISHA_USER_ID)
    ).fetchall()

    conn.close()

    for consent in existing:
        revoke_consent(
            AARAV_USER_ID,
            AARAV_PATIENT_ID,
            consent["consent_id"]
        )

    # TEST 1: Dr. Nisha should initially be denied access.
    print("TEST 1: Checking access before consent")

    result = check_record_access(
        DR_NISHA_USER_ID,
        CITY_CARE_RECORD_ID,
        "view"
    )

    print(result)
    assert result["allowed"] is False, "Expected access to be denied!"

    print("PASS: Access denied before consent.\n")

    # TEST 2: Aarav grants Dr. Nisha access.
    print("TEST 2: Aarav grants consent to Dr. Nisha")

    grant_result = grant_record_consent(
        AARAV_USER_ID,
        AARAV_PATIENT_ID,
        CITY_CARE_RECORD_ID,
        DR_NISHA_USER_ID,
        permission="view"
    )

    print(grant_result)

    assert grant_result["success"] is True, "Consent grant failed!"

    consent_id = grant_result["consent_id"]

    print(f"PASS: Consent granted. Consent ID: {consent_id}\n")

    # TEST 3: Dr. Nisha should now have access.
    print("TEST 3: Checking access after consent")

    result = check_record_access(
        DR_NISHA_USER_ID,
        CITY_CARE_RECORD_ID,
        "view"
    )

    print(result)
    assert result["allowed"] is True, "Expected access to be allowed!"

    print("PASS: Access allowed after consent.\n")

    # TEST 4: Dr. Arjun belongs to the record-owning hospital.
    print("TEST 4: Checking same-hospital doctor access")

    result = check_record_access(
        DR_ARJUN_USER_ID,
        CITY_CARE_RECORD_ID,
        "view"
    )

    print(result)
    assert result["allowed"] is True, "Expected same-hospital access!"

    print("PASS: Same-hospital doctor access allowed.\n")

    # TEST 5: Aarav revokes Dr. Nisha's consent.
    print("TEST 5: Aarav revokes consent")

    revoke_result = revoke_consent(
        AARAV_USER_ID,
        AARAV_PATIENT_ID,
        consent_id
    )

    print(revoke_result)
    assert revoke_result["success"] is True, "Consent revocation failed!"

    print("PASS: Consent revoked.\n")

    # TEST 6: Dr. Nisha should now be denied access again.
    print("TEST 6: Checking access after revocation")

    result = check_record_access(
        DR_NISHA_USER_ID,
        CITY_CARE_RECORD_ID,
        "view"
    )

    print(result)
    assert result["allowed"] is False, "Expected access to be denied after revocation!"

    print("PASS: Access denied after revocation.\n")

    print("========== ALL CONSENT TESTS PASSED ==========")


if __name__ == "__main__":
    run_consent_test()
