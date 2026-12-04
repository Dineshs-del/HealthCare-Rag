
import re

from app.services.record_service import get_authorized_record


def clean_extracted_text(text: str) -> str:
    """
    Clean PDF-extracted text while preserving paragraph boundaries.
    """

    if not text or not text.strip():
        return ""

    # Normalize line endings
    text = text.replace("\r\n", "\n").replace("\r", "\n")

    # Remove repeated spaces and tabs
    text = re.sub(r"[ \t]+", " ", text)

    # Remove unnecessary spaces around line breaks
    text = re.sub(r" *\n *", "\n", text)

    # Limit excessive blank lines
    text = re.sub(r"\n{3,}", "\n\n", text)

    return text.strip()


def split_into_chunks(
    text: str,
    chunk_size: int = 180,
    overlap: int = 30
) -> list:
    """
    Split text into word-based chunks with overlapping words.

    chunk_size: Maximum number of words in each chunk.
    overlap: Number of words repeated between consecutive chunks.
    """

    if chunk_size <= 0:
        raise ValueError("chunk_size must be greater than zero.")

    if overlap < 0 or overlap >= chunk_size:
        raise ValueError(
            "overlap must be non-negative and smaller than chunk_size."
        )

    words = text.split()

    if not words:
        return []

    chunks = []
    start = 0
    chunk_index = 0

    while start < len(words):
        end = min(start + chunk_size, len(words))

        chunk_text = " ".join(words[start:end])

        chunks.append({
            "chunk_index": chunk_index,
            "text": chunk_text,
            "word_count": len(words[start:end])
        })

        chunk_index += 1

        if end == len(words):
            break

        start = end - overlap

    return chunks


def process_authorized_record(
    doctor_user_id: int,
    record_id: int,
    chunk_size: int = 180,
    overlap: int = 30
):
    """
    Securely retrieve and process a medical record.

    The doctor must have view_and_analyze permission.
    PDF extraction and chunking happen only after authorization.
    """

    # STEP 1: Retrieve the record with analysis permission
    result = get_authorized_record(
        doctor_user_id=doctor_user_id,
        record_id=record_id,
        required_permission="view_and_analyze"
    )

    # Stop immediately if access is denied or retrieval fails
    if not result.get("success"):
        return {
            "success": False,
            "allowed": result.get("allowed", False),
            "message": result.get("message", "Record processing failed."),
            "reason": result.get("reason"),
            "chunks": []
        }

    record = result["record"]

    # STEP 2: Clean extracted PDF text
    cleaned_text = clean_extracted_text(
        record.get("extracted_text", "")
    )

    if not cleaned_text:
        return {
            "success": False,
            "allowed": True,
            "message": "The record contains no readable text.",
            "chunks": []
        }

    # STEP 3: Split the text into overlapping chunks
    raw_chunks = split_into_chunks(
        text=cleaned_text,
        chunk_size=chunk_size,
        overlap=overlap
    )

    # STEP 4: Attach source and tenant metadata to every chunk
    processed_chunks = []

    for chunk in raw_chunks:
        processed_chunks.append({
            "chunk_id": (
                f"record_{record['record_id']}"
                f"_chunk_{chunk['chunk_index']}"
            ),
            "text": chunk["text"],
            "metadata": {
                "record_id": record["record_id"],
                "patient_id": record["patient_id"],
                "hospital_id": record["hospital_id"],
                "record_title": record["record_title"],
                "record_type": record["record_type"],
                "record_date": record["record_date"],
                "chunk_index": chunk["chunk_index"]
            },
            "word_count": chunk["word_count"]
        })

    # STEP 5: Return processed content
    return {
        "success": True,
        "allowed": True,
        "message": "Authorized medical record processed successfully.",
        "record_id": record["record_id"],
        "total_chunks": len(processed_chunks),
        "chunks": processed_chunks
    }
