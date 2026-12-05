
# Healthcare RAG System

A secure, multi-hospital healthcare information retrieval system designed to manage medical records, process PDF reports, and support permission-aware access to patient information.

The system focuses on protecting patient data through hospital-level access restrictions, patient consent management, and controlled medical record retrieval.

## Problem Statement

Healthcare information is often distributed across different hospitals and medical records. Accessing patient information securely across healthcare organizations is challenging.

This project addresses the following problems:

- Unauthorized access to sensitive medical records.
- Difficulty retrieving relevant information from medical documents.
- Lack of patient-controlled consent mechanisms.
- Need for secure access across multiple hospitals.
- Lack of proper tracking of record access activities.

## Key Features

### 1. Multi-Hospital Architecture
- Supports multiple hospitals.
- Associates users and medical records with hospitals.
- Enforces hospital-level record access restrictions.

### 2. Permission-Aware Access Control
- Controls access based on user roles and permissions.
- Checks whether a doctor belongs to the hospital owning a record.
- Supports controlled access to records belonging to other hospitals.

### 3. Patient Consent Management
- Patients can grant doctors permission to access medical records.
- Supports viewing and viewing-with-analysis permissions.
- Patients can revoke previously granted consent.
- Supports consent expiration.

### 4. PDF Document Processing
- Processes medical PDF documents.
- Extracts text from uploaded reports.
- Stores extracted medical information for retrieval.

### 5. BM25-Based Retrieval
- Uses BM25-based lexical retrieval to identify relevant medical information.
- Helps retrieve relevant content from processed documents.

### 6. Audit Logging
- Records permitted and denied access attempts.
- Tracks consent-related activities.
- Stores reasons for access decisions.

## System Architecture

```mermaid
flowchart TD
    A[Doctor / Patient] --> B[FastAPI Application]
    B --> C[Authentication and Authorization]
    C --> D[Hospital and Permission Checks]
    D --> E[Patient Consent Verification]
    E --> F[Medical Record Management]
    F --> G[PDF Document Processing]
    G --> H[Text Extraction]
    H --> I[BM25 Retrieval]
    I --> J[Relevant Medical Information]
    B --> K[SQLite Database]
    D --> L[Audit Logging]
    E --> L
```

## Technology Stack

| Component | Technology |
|---|---|
| Programming Language | Python |
| Backend Framework | FastAPI |
| Database | SQLite |
| Retrieval Algorithm | BM25 |
| Document Processing | PDF text extraction |
| Data Validation | Pydantic |
| API Server | Uvicorn |
| Version Control | Git and GitHub |

## Project Structure

```text
Healthcare_RAG_System/
│
├── app/
│   ├── database/
│   │   ├── database.py
│   │   ├── seed_data.py
│   │   ├── seed_records.py
│   │   └── test_*.py
│   │
│   ├── services/
│   │   ├── bm25_service.py
│   │   ├── consent_service.py
│   │   ├── document_processing_service.py
│   │   └── record_service.py
│   │
│   ├── static/
│   │   ├── css/
│   │   └── js/
│   │
│   ├── templates/
│   ├── __init__.py
│   └── main.py
│
├── requirements.txt
├── .gitignore
└── README.md
```

## Security Features

- Password hashing rather than storing plain-text passwords.
- Hospital-level access restrictions.
- Patient-controlled consent.
- Permission verification before record retrieval.
- Consent revocation.
- Audit logging for access decisions.
- Environment variables for sensitive configuration.
- Exclusion of local databases and uploaded patient documents from Git.

## Project Status

This project is under development. Features and architecture may evolve as additional modules are implemented and tested.

## Disclaimer

This project is an educational software prototype using fictional sample medical records. It is not intended for clinical diagnosis or direct use with real patient data.
