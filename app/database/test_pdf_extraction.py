
from pathlib import Path
from pypdf import PdfReader

BASE_DIR = Path(__file__).resolve().parents[2]
UPLOAD_DIR = BASE_DIR / "uploads"

pdf_files = [
    "aarav_blood_test.pdf",
    "aarav_consultation.pdf",
    "meera_lab_report.pdf"
]

for file_name in pdf_files:
    pdf_path = UPLOAD_DIR / file_name

    print("\n" + "=" * 55)
    print("FILE:", file_name)

    reader = PdfReader(str(pdf_path))

    extracted_text = ""

    for page in reader.pages:
        extracted_text += page.extract_text() or ""

    print("EXTRACTED TEXT:")
    print(extracted_text)

    if extracted_text.strip():
        print("\nSTATUS: TEXT EXTRACTION SUCCESSFUL")
    else:
        print("\nSTATUS: NO TEXT EXTRACTED")
