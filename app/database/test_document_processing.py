
from app.services.consent_service import (
    grant_record_consent,
    revoke_consent
)

from app.services.document_processing_service import (
    process_authorized_record
)


PATIENT_USER_ID = 9
PATIENT_ID = 1
DOCTOR_USER_ID = 2
RECORD_ID = 1


def run_tests():

    print("\n===== PERMISSION-AWARE DOCUMENT PROCESSING TEST =====")

    # TEST 1: Grant analysis consent
    print("\nTEST 1: Patient grants analysis consent")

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

    try:

        # TEST 2: Process the authorized PDF
        print("\nTEST 2: Process authorized medical record")

        result = process_authorized_record(
            doctor_user_id=DOCTOR_USER_ID,
            record_id=RECORD_ID
        )

        print("\nProcessing result:")
        print("Success:", result["success"])
        print("Allowed:", result["allowed"])
        print("Message:", result["message"])

        assert result["success"] is True
        assert result["allowed"] is True
        assert result["total_chunks"] > 0

        print("Total chunks:", result["total_chunks"])

        print("\nTEST 3: Verify chunk metadata")

        for chunk in result["chunks"]:

            print("\nChunk ID:", chunk["chunk_id"])
            print("Metadata:", chunk["metadata"])
            print("Word count:", chunk["word_count"])
            print("Text:", chunk["text"][:300])

            metadata = chunk["metadata"]

            assert metadata["record_id"] == RECORD_ID
            assert metadata["patient_id"] == PATIENT_ID
            assert metadata["hospital_id"] is not None
            assert chunk["text"].strip()

        print("\nPASS: All chunks contain the correct metadata.")

    finally:

        # TEST 4: Revoke consent after processing
        print("\nTEST 4: Revoke analysis consent")

        revoke_result = revoke_consent(
            patient_user_id=PATIENT_USER_ID,
            patient_id=PATIENT_ID,
            consent_id=consent_id
        )

        print(revoke_result)

        assert revoke_result["success"] is True

        print("PASS: Analysis consent revoked.")

    print("\n===== ALL DOCUMENT PROCESSING TESTS PASSED =====")


if __name__ == "__main__":
    run_tests()
