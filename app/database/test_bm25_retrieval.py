
from app.services.consent_service import (
    grant_record_consent,
    revoke_consent
)

from app.services.bm25_service import (
    search_authorized_records
)


PATIENT_USER_ID = 9
PATIENT_ID = 1
DOCTOR_USER_ID = 2
RECORD_ID = 1


def run_tests():

    print("\n===== BM25 SECURE RETRIEVAL TEST =====")

    # TEST 1: Grant analysis consent
    print("\nTEST 1: Grant analysis consent")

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

        # TEST 2: Search the authorized medical record
        print("\nTEST 2: Search using BM25")

        query = "hemoglobin blood glucose platelet count"

        result = search_authorized_records(
            doctor_user_id=DOCTOR_USER_ID,
            record_ids=[RECORD_ID],
            query=query,
            top_k=3
        )

        print("\nSearch question:", query)
        print("Success:", result["success"])
        print("Message:", result["message"])

        assert result["success"] is True

        print(
            "Authorized chunks:",
            result["total_authorized_chunks"]
        )

        print("Relevant results:", result["total_results"])

        # TEST 3: Display ranked results
        print("\nTEST 3: Display ranked chunks")

        for item in result["results"]:

            print("\nChunk ID:", item["chunk_id"])
            print("Relevance score:", item["relevance_score"])
            print("Metadata:", item["metadata"])
            print("Text:", item["text"][:300])

            assert item["metadata"]["record_id"] == RECORD_ID
            assert item["relevance_score"] > 0

        print("\nPASS: BM25 returned ranked authorized chunks.")

    finally:

        # TEST 4: Revoke analysis consent
        print("\nTEST 4: Revoke analysis consent")

        revoke_result = revoke_consent(
            patient_user_id=PATIENT_USER_ID,
            patient_id=PATIENT_ID,
            consent_id=consent_id
        )

        print(revoke_result)

        assert revoke_result["success"] is True

        print("PASS: Analysis consent revoked.")

    # TEST 5: Search after revocation
    print("\nTEST 5: Search after consent revocation")

    denied_result = search_authorized_records(
        doctor_user_id=DOCTOR_USER_ID,
        record_ids=[RECORD_ID],
        query="hemoglobin blood glucose",
        top_k=3
    )

    print(denied_result)

    assert denied_result["success"] is False
    assert denied_result["results"] == []

    print("PASS: No chunks returned after consent revocation.")

    print("\n===== ALL BM25 RETRIEVAL TESTS PASSED =====")


if __name__ == "__main__":
    run_tests()
