
from pathlib import Path
from pypdf import PdfWriter
from pypdf.generic import (
    NameObject,
    DictionaryObject,
    DecodedStreamObject
)

BASE_DIR = Path(__file__).resolve().parents[2]
UPLOAD_DIR = BASE_DIR / "uploads"

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)


def create_pdf(file_name, title, content):
    """Create a simple text-based PDF using pypdf."""

    writer = PdfWriter()
    page = writer.add_blank_page(width=595, height=842)

    # Create a basic PDF text stream.
    text = f"BT /F1 12 Tf 50 780 Td ({title}) Tj ET"

    for line in content.splitlines():
        safe_line = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        text += f" BT /F1 10 Tf 50 750 Td ({safe_line}) Tj ET"

    stream = DecodedStreamObject()
    stream.set_data(text.encode("latin-1", errors="replace"))

    # Add a basic font resource.
    font = DictionaryObject({
        NameObject("/Type"): NameObject("/Font"),
        NameObject("/Subtype"): NameObject("/Type1"),
        NameObject("/BaseFont"): NameObject("/Helvetica")
    })

    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({
            NameObject("/F1"): writer._add_object(font)
        })
    })

    page[NameObject("/Contents")] = writer._add_object(stream)

    output_path = UPLOAD_DIR / file_name

    with open(output_path, "wb") as pdf_file:
        writer.write(pdf_file)

    print(f"Created: {output_path}")


def main():
    create_pdf(
        "aarav_blood_test.pdf",
        "BLOOD TEST REPORT",
        """Patient: Aarav Sharma
Date of Birth: 1995-04-12
Report Date: 2026-11-15
Hospital: City Care Hospital

Hemoglobin: 13.8 g/dL
White Blood Cell Count: 7200 cells/mcL
Platelet Count: 250000 cells/mcL
Fasting Blood Glucose: 96 mg/dL

Note: Fictional sample data for software testing.
This report is not a real medical record."""
    )

    create_pdf(
        "aarav_consultation.pdf",
        "GENERAL CONSULTATION",
        """Patient: Aarav Sharma
Date of Birth: 1995-04-12
Consultation Date: 2026-11-25
Hospital: Green Valley Hospital

Reason for Visit: Routine health consultation.
Reported Symptoms: Occasional fatigue.
Medication History: No medication details recorded.
Follow-up: Routine follow-up advised.

Note: Fictional sample data for software testing.
This report is not a real medical record."""
    )

    create_pdf(
        "meera_lab_report.pdf",
        "LABORATORY REPORT",
        """Patient: Meera Iyer
Date of Birth: 2000-09-21
Report Date: 2026-11-20
Hospital: Green Valley Hospital

Hemoglobin: 12.5 g/dL
White Blood Cell Count: 6800 cells/mcL
Platelet Count: 230000 cells/mcL
Fasting Blood Glucose: 89 mg/dL

Note: Fictional sample data for software testing.
This report is not a real medical record."""
    )


if __name__ == "__main__":
    main()
