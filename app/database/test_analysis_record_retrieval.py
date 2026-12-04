from app.services.consent_service import (
    grant_record_consent,
    revoke_consent
)

from app.services.record_service import get_authorized_record


PATIENT_USER_ID = 9
PATIENT_ID = 1
DOCTOR_USER_ID = 2
RECORD_ID = 1


def run_tests():

    print("\n===== ANALYSIS-BASED PDF RETRIEVAL TEST =====")

    # TEST 1: Analysis without consent
    print("\nTEST 1: Doctor requests analysis without consent")

    result = get_authorized_record(
        doctor_user_id=DOCTOR_USER_ID,
        record_id=RECORD_ID,
        required_permission="view_and_analyze"
    )

    print(result)

    assert result["allowed"] is False
    assert "record" not in result

    print("PASS: PDF content not returned without analysis consent.")

    # TEST 2: Patient grants analysis consent
    print("\nTEST 2: Patient grants analysis consent")

    grant_result = grant_record_consent(
        patient_user_id=PATIENT_USER_ID,
        patient_id=PATIENT_ID,
        record_id=RECORD_ID,
        doctor_user_id=DOCTOR_USER_ID,
        permission="view_and_analyze"
    )

    print(grant_result)

    assert grant_result["success"] is True

    consent_id = grant_result["consent_id"]

    print("PASS: Analysis consent granted.")

    # TEST 3: Retrieve PDF after consent
    print("\nTEST 3: Doctor retrieves PDF for analysis")

    result = get_authorized_record(
        doctor_user_id=DOCTOR_USER_ID,
        record_id=RECORD_ID,
        required_permission="view_and_analyze"
    )

    print(result)

    assert result["allowed"] is True
    assert "record" in result
    assert result["record"]["extracted_text"]

    print("PASS: Authorized PDF retrieved for analysis.")

    # TEST 4: Patient revokes consent
    print("\nTEST 4: Patient revokes analysis consent")

    revoke_result = revoke_consent(
        patient_user_id=PATIENT_USER_ID,
        patient_id=PATIENT_ID,
        consent_id=consent_id
    )

    print(revoke_result)

    assert revoke_result["success"] is True

    print("PASS: Analysis consent revoked.")

    # TEST 5: Attempt analysis after revocation
    print("\nTEST 5: Doctor requests PDF after revocation")

    result = get_authorized_record(
        doctor_user_id=DOCTOR_USER_ID,
        record_id=RECORD_ID,
        required_permission="view_and_analyze"
    )

    print(result)

    assert result["allowed"] is False
    assert "record" not in result

    print("PASS: PDF content blocked after consent revocation.")

    print("\n===== ALL ANALYSIS RETRIEVAL TESTS PASSED =====")


if __name__ == "__main__":
    run_tests()
