
from datetime import datetime, timezone

from app.database.database import get_connection


VALID_PERMISSIONS = ("view", "view_and_analyze")


def current_time():
    """Return the current UTC time as an ISO-formatted string."""
    return datetime.now(timezone.utc).isoformat()


def parse_time(value):
    """Convert an ISO timestamp into a timezone-aware datetime."""
    if not value:
        return None

    parsed = datetime.fromisoformat(value)

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)

    return parsed.astimezone(timezone.utc)


def write_audit_log(
    connection,
    actor_user_id,
    actor_hospital_id,
    patient_id,
    record_id,
    action,
    access_result,
    reason
):
    """Save an allowed or denied action in the audit log."""

    connection.execute(
        """
        INSERT INTO audit_logs (
            actor_user_id,
            actor_hospital_id,
            patient_id,
            record_id,
            action,
            access_result,
            reason,
            accessed_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            actor_user_id,
            actor_hospital_id,
            patient_id,
            record_id,
            action,
            access_result,
            reason,
            current_time()
        )
    )


def grant_record_consent(
    patient_user_id,
    patient_id,
    record_id,
    doctor_user_id,
    permission="view",
    valid_until=None
):
    """
    Allow a patient to grant a specific doctor access
    to one of the patient's medical records.
    """

    if permission not in VALID_PERMISSIONS:
        raise ValueError(
            "Permission must be 'view' or 'view_and_analyze'."
        )

    expiry = None

    if valid_until is not None:
        expiry = parse_time(valid_until)

        if expiry <= datetime.now(timezone.utc):
            raise ValueError("Consent expiry must be in the future.")

    connection = get_connection()

    try:
        # 1. Verify the patient login is linked to this patient profile.
        patient_link = connection.execute(
            """
            SELECT pul.patient_id, u.user_id, u.hospital_id
            FROM patient_user_links pul
            JOIN users u ON u.user_id = pul.user_id
            WHERE pul.patient_id = ?
              AND pul.user_id = ?
              AND u.role = 'patient'
              AND u.is_active = 1
            """,
            (patient_id, patient_user_id)
        ).fetchone()

        if not patient_link:
            raise PermissionError(
                "This login account is not authorized for this patient."
            )

        # 2. Verify the target doctor is active.
        doctor = connection.execute(
            """
            SELECT user_id, hospital_id
            FROM users
            WHERE user_id = ?
              AND role = 'doctor'
              AND is_active = 1
            """,
            (doctor_user_id,)
        ).fetchone()

        if not doctor:
            raise ValueError("Active doctor account not found.")

        # 3. Verify the medical record belongs to this patient.
        record = connection.execute(
            """
            SELECT record_id, patient_id
            FROM medical_records
            WHERE record_id = ?
              AND patient_id = ?
            """,
            (record_id, patient_id)
        ).fetchone()

        if not record:
            raise ValueError(
                "The requested medical record does not belong to this patient."
            )

        now = current_time()

        # 4. Insert consent for this specific doctor and record.
        cursor = connection.execute(
            """
            INSERT INTO patient_consents (
                patient_id,
                granted_to_hospital_id,
                granted_to_user_id,
                record_id,
                record_type,
                permission,
                status,
                granted_by_user_id,
                granted_at,
                valid_from,
                valid_until
            )
            VALUES (?, NULL, ?, ?, NULL, ?, 'active', ?, ?, ?, ?)
            """,
            (
                patient_id,
                doctor_user_id,
                record_id,
                permission,
                patient_user_id,
                now,
                now,
                expiry.isoformat() if expiry else None
            )
        )

        consent_id = cursor.lastrowid

        # 5. Record the consent grant in the audit log.
        write_audit_log(
            connection,
            patient_user_id,
            patient_link["hospital_id"],
            patient_id,
            record_id,
            "consent_granted",
            "allowed",
            f"Consent granted to doctor user {doctor_user_id}"
        )

        connection.commit()

        return {
            "success": True,
            "consent_id": consent_id,
            "message": "Medical record access granted successfully."
        }

    except Exception:
        connection.rollback()
        raise

    finally:
        connection.close()


def check_record_access(
    doctor_user_id,
    record_id,
    required_permission="view"
):
    """
    Check whether a doctor can access a medical record.

    Policy:
    1. Same-hospital doctors can view records directly.
    2. Same-hospital analysis requires explicit patient consent.
    3. Cross-hospital access requires explicit patient consent.
    4. Consent must be active, valid, and sufficient for the requested action.
    """

    if required_permission not in VALID_PERMISSIONS:
        raise ValueError("Invalid required permission.")

    connection = get_connection()

    try:
        # 1. Find the doctor account.
        doctor = connection.execute(
            """
            SELECT user_id, hospital_id, is_active, role
            FROM users
            WHERE user_id = ?
            """,
            (doctor_user_id,)
        ).fetchone()

        # Audit logs require an existing user ID.
        if not doctor:
            connection.commit()

            return {
                "allowed": False,
                "reason": "Doctor account does not exist."
            }

        # 2. Find the requested medical record.
        record = connection.execute(
            """
            SELECT record_id, patient_id, hospital_id, record_title
            FROM medical_records
            WHERE record_id = ?
            """,
            (record_id,)
        ).fetchone()

        if not record:
            write_audit_log(
                connection,
                doctor_user_id,
                doctor["hospital_id"],
                None,
                record_id,
                "record_access",
                "denied",
                "Medical record not found."
            )

            connection.commit()

            return {
                "allowed": False,
                "reason": "Medical record not found."
            }

        patient_id = record["patient_id"]
        reason = None
        allowed = False

        # 3. Check doctor account status.
        if doctor["role"] != "doctor" or doctor["is_active"] != 1:
            reason = "Doctor account is inactive or invalid."

        # 4. Same-hospital doctors can view records directly.
        elif (
            doctor["hospital_id"] == record["hospital_id"]
            and required_permission == "view"
        ):
            allowed = True
            reason = "Doctor belongs to the hospital owning this record."

        else:
            # Explicit patient consent is required for:
            # - Cross-hospital record access.
            # - Same-hospital record analysis.

            consent = connection.execute(
                """
                SELECT consent_id, permission, valid_from, valid_until
                FROM patient_consents
                WHERE patient_id = ?
                  AND record_id = ?
                  AND granted_to_user_id = ?
                  AND status = 'active'
                ORDER BY consent_id DESC
                LIMIT 1
                """,
                (
                    patient_id,
                    record_id,
                    doctor_user_id
                )
            ).fetchone()

            if not consent:
                reason = "No active patient consent exists."

            else:
                now = datetime.now(timezone.utc)
                start = parse_time(consent["valid_from"])
                expiry = parse_time(consent["valid_until"])

                if start and now < start:
                    reason = "Consent is not valid yet."

                elif expiry and now >= expiry:
                    connection.execute(
                        """
                        UPDATE patient_consents
                        SET status = 'expired'
                        WHERE consent_id = ?
                        """,
                        (consent["consent_id"],)
                    )

                    reason = "Patient consent has expired."

                elif (
                    required_permission == "view_and_analyze"
                    and consent["permission"] != "view_and_analyze"
                ):
                    reason = "Consent does not allow record analysis."

                else:
                    allowed = True
                    reason = "Valid patient consent found."

        # 5. Log every access decision.
        write_audit_log(
            connection,
            doctor_user_id,
            doctor["hospital_id"],
            patient_id,
            record_id,
            "record_access",
            "allowed" if allowed else "denied",
            reason
        )

        connection.commit()

        return {
            "allowed": allowed,
            "reason": reason
        }

    except Exception:
        connection.rollback()
        raise

    finally:
        connection.close()


def revoke_consent(
    patient_user_id,
    patient_id,
    consent_id
):
    """Allow a patient to revoke one of their own consent grants."""

    connection = get_connection()

    try:
        # 1. Verify patient identity.
        patient_link = connection.execute(
            """
            SELECT pul.patient_id, u.hospital_id
            FROM patient_user_links pul
            JOIN users u ON u.user_id = pul.user_id
            WHERE pul.patient_id = ?
              AND pul.user_id = ?
              AND u.role = 'patient'
              AND u.is_active = 1
            """,
            (patient_id, patient_user_id)
        ).fetchone()

        if not patient_link:
            raise PermissionError(
                "This login account is not authorized for this patient."
            )

        # 2. Find consent belonging to this patient.
        consent = connection.execute(
            """
            SELECT consent_id, record_id
            FROM patient_consents
            WHERE consent_id = ?
              AND patient_id = ?
            """,
            (consent_id, patient_id)
        ).fetchone()

        if not consent:
            raise ValueError(
                "Consent not found for this patient."
            )

        # 3. Revoke the consent.
        if connection.execute(
            """
            UPDATE patient_consents
            SET status = 'revoked'
            WHERE consent_id = ?
              AND status = 'active'
            """,
            (consent_id,)
        ).rowcount == 0:
            raise ValueError(
                "This consent is already revoked or expired."
            )

        # 4. Log the revocation.
        write_audit_log(
            connection,
            patient_user_id,
            patient_link["hospital_id"],
            patient_id,
            consent["record_id"],
            "consent_revoked",
            "allowed",
            f"Consent {consent_id} revoked by patient."
        )

        connection.commit()

        return {
            "success": True,
            "message": "Patient consent revoked successfully."
        }

    except Exception:
        connection.rollback()
        raise

    finally:
        connection.close()
