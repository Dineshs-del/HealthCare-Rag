import hashlib
import hmac

from app.database.database import get_connection


def verify_password(password, stored_hash):
    """Verify a password against the existing scrypt hash."""

    try:
        algorithm, salt_hex, hash_hex = stored_hash.split("$")

        if algorithm != "scrypt":
            return False

        salt = bytes.fromhex(salt_hex)
        expected_hash = bytes.fromhex(hash_hex)

        actual_hash = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=16384,
            r=8,
            p=1
        )

        return hmac.compare_digest(actual_hash, expected_hash)

    except (ValueError, TypeError, AttributeError):
        return False


def authenticate_user(email, password):
    """Authenticate an active user using their email and password."""

    connection = get_connection()

    try:
        user = connection.execute(
            """
            SELECT
                user_id,
                full_name,
                email,
                password_hash,
                role,
                hospital_id,
                is_active
            FROM users
            WHERE email = ?
            """,
            (email.strip().lower(),)
        ).fetchone()

        if not user:
            return None

        if user["is_active"] != 1:
            return None

        if not verify_password(password, user["password_hash"]):
            return None

        return {
            "user_id": user["user_id"],
            "full_name": user["full_name"],
            "email": user["email"],
            "role": user["role"],
            "hospital_id": user["hospital_id"]
        }

    finally:
        connection.close()
