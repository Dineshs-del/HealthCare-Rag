from app.services.consent_service import (
    check_record_access,
    grant_record_consent,
    revoke_consent
)

PATIENT_USER_ID = 9
PATIENT_ID = 1
DOCTOR_ARJUN_ID = 2
RECORD_ID = 1


def run_tests():

    print("\n===== ANALYSIS PERMISSION TEST =====")

    # TEST 1: Same-hospital doctor can view
    print("\nTEST 1: Same-hospital doctor views record")

    result = check_record_access(
        doctor_user_id=DOCTOR_ARJUN_ID,
        record_id=RECORD_ID,
        required_permission="view"
    )

    print(result)
    assert result["allowed"] is True

    print("PASS: Same-hospital viewing allowed.")

    # TEST 2: Analysis without explicit consent
    print("\nTEST 2: Same-hospital doctor attempts analysis")

    result = check_record_access(
        doctor_user_id=DOCTOR_ARJUN_ID,
        record_id=RECORD_ID,
        required_permission="view_and_analyze"
    )

    print(result)
    assert result["allowed"] is False

    print("PASS: Analysis denied without explicit consent.")

    # TEST 3: Patient grants analysis permission
    print("\nTEST 3: Patient grants analysis permission")

    grant_result = grant_record_consent(
        patient_user_id=PATIENT_USER_ID,
        patient_id=PATIENT_ID,
        record_id=RECORD_ID,
        doctor_user_id=DOCTOR_ARJUN_ID,
        permission="view_and_analyze"
    )

    print(grant_result)
    assert grant_result["success"] is True

    consent_id = grant_result["consent_id"]

    print("PASS: Analysis consent granted.")

    # TEST 4: Analysis after consent
    print("\nTEST 4: Same-hospital doctor attempts analysis again")

    result = check_record_access(
        doctor_user_id=DOCTOR_ARJUN_ID,
        record_id=RECORD_ID,
        required_permission="view_and_analyze"
    )

    print(result)
    assert result["allowed"] is True

    print("PASS: Analysis allowed after consent.")

    # TEST 5: Revoke analysis consent
    print("\nTEST 5: Patient revokes analysis consent")

    revoke_result = revoke_consent(
        patient_user_id=PATIENT_USER_ID,
        patient_id=PATIENT_ID,
        consent_id=consent_id
    )

    print(revoke_result)
    assert revoke_result["success"] is True

    print("PASS: Analysis consent revoked.")

    # TEST 6: Analysis after revocation
    print("\nTEST 6: Analysis attempted after revocation")

    result = check_record_access(
        doctor_user_id=DOCTOR_ARJUN_ID,
        record_id=RECORD_ID,
        required_permission="view_and_analyze"
    )

    print(result)
    assert result["allowed"] is False

    print("PASS: Analysis denied after revocation.")

    print("\n===== ALL ANALYSIS PERMISSION TESTS PASSED =====")


if __name__ == "__main__":
    run_tests()
