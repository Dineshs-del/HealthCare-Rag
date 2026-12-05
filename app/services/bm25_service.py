
import math
import re

from app.services.document_processing_service import (
    process_authorized_record
)


def tokenize(text: str) -> list:
    """
    Convert text into lowercase word tokens.
    Uses Python's built-in re module.
    """

    if not text:
        return []

    return re.findall(r"\b[a-zA-Z0-9]+\b", text.lower())


def calculate_bm25_score(
    query_tokens: list,
    document_tokens: list,
    document_frequency: dict,
    total_documents: int,
    average_document_length: float,
    k1: float = 1.5,
    b: float = 0.75
) -> float:
    """
    Calculate the BM25 relevance score for one document.
    """

    if not document_tokens or total_documents == 0:
        return 0.0

    if average_document_length <= 0:
        return 0.0

    score = 0.0
    document_length = len(document_tokens)

    # Count occurrences of each word in this document
    term_frequency = {}

    for token in document_tokens:
        term_frequency[token] = term_frequency.get(token, 0) + 1

    for term in set(query_tokens):

        frequency = term_frequency.get(term, 0)

        if frequency == 0:
            continue

        doc_frequency = document_frequency.get(term, 0)

        # BM25 inverse document frequency
        idf = math.log(
            1 + (
                total_documents - doc_frequency + 0.5
            ) / (
                doc_frequency + 0.5
            )
        )

        # BM25 term-frequency normalization
        numerator = frequency * (k1 + 1)

        denominator = frequency + k1 * (
            1 - b + b * (
                document_length / average_document_length
            )
        )

        score += idf * (numerator / denominator)

    return score


def rank_chunks(
    query: str,
    chunks: list,
    top_k: int = 3
) -> list:
    """
    Rank already-authorized chunks using BM25.

    This function does not access the database or medical PDFs.
    It only ranks chunks supplied by the permission-aware service.
    """

    if not query or not query.strip():
        return []

    if not chunks:
        return []

    if top_k <= 0:
        return []

    query_tokens = tokenize(query)

    if not query_tokens:
        return []

    # Tokenize each chunk
    tokenized_documents = []

    for chunk in chunks:
        tokens = tokenize(chunk.get("text", ""))
        tokenized_documents.append(tokens)

    total_documents = len(tokenized_documents)

    # Calculate average document length
    total_words = sum(
        len(document)
        for document in tokenized_documents
    )

    average_document_length = (
        total_words / total_documents
        if total_documents else 0
    )

    # Calculate document frequency for each unique word
    document_frequency = {}

    for document in tokenized_documents:

        for term in set(document):
            document_frequency[term] = (
                document_frequency.get(term, 0) + 1
            )

    # Calculate relevance score for every chunk
    ranked_results = []

    for index, chunk in enumerate(chunks):

        score = calculate_bm25_score(
            query_tokens=query_tokens,
            document_tokens=tokenized_documents[index],
            document_frequency=document_frequency,
            total_documents=total_documents,
            average_document_length=average_document_length
        )

        if score > 0:
            ranked_results.append({
                "chunk_id": chunk["chunk_id"],
                "text": chunk["text"],
                "metadata": chunk["metadata"],
                "relevance_score": round(score, 4)
            })

    # Highest relevance score first
    ranked_results.sort(
        key=lambda item: item["relevance_score"],
        reverse=True
    )

    return ranked_results[:top_k]


def search_authorized_records(
    doctor_user_id: int,
    record_ids: list,
    query: str,
    top_k: int = 3
) -> dict:
    """
    Retrieve and rank chunks from records the doctor is
    authorized to analyze.

    Each record is permission-checked before its PDF is
    extracted and its chunks enter BM25 retrieval.

    Unauthorized records are never added to the search corpus.
    """

    if not query or not query.strip():
        return {
            "success": False,
            "message": "Please provide a search question.",
            "results": []
        }

    if not record_ids:
        return {
            "success": False,
            "message": "No medical records were selected.",
            "results": []
        }

    authorized_chunks = []

    for record_id in record_ids:

        processing_result = process_authorized_record(
            doctor_user_id=doctor_user_id,
            record_id=record_id,
            chunk_size=180,
            overlap=30
        )

        # Never add content from a denied record
        if not processing_result.get("success"):
            continue

        authorized_chunks.extend(
            processing_result.get("chunks", [])
        )

    if not authorized_chunks:
        return {
            "success": False,
            "message": (
                "No authorized medical records were available "
                "for analysis."
            ),
            "results": []
        }

    # Search only the authorized chunks
    results = rank_chunks(
        query=query,
        chunks=authorized_chunks,
        top_k=top_k
    )

    return {
        "success": True,
        "message": (
            "Search completed."
            if results
            else "No relevant information found in the authorized records."
        ),
        "total_authorized_chunks": len(authorized_chunks),
        "total_results": len(results),
        "results": results
    }
