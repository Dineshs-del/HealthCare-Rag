import { Router, type Request } from "express";
import { ConsentPermission, store } from "../store.js";
import { AuthenticatedUser } from "../services/authService.js";
import { isConsentCurrentlyValid } from "../services/consentService.js";
import { getAuthorizedRecord } from "../services/recordService.js";
import { createCsrfToken } from "../middleware/session.js";
import { getCurrentUser } from "./authRoutes.js";

function requireDoctor(req: Request): AuthenticatedUser | null {
  const user = getCurrentUser(req);
  if (!user || user.role !== "doctor" || !user.hospital_id) {
    return null;
  }
  return user;
}

export const doctorRouter = Router();

doctorRouter.get("/doctor", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor || !doctor.hospital_id) {
    return res.redirect(303, "/login");
  }

  const hospitalId = doctor.hospital_id;
  const doctorUserId = doctor.user_id;
  const now = new Date();

  const patients = store.patientHospitals
    .filter((ph) => ph.hospital_id === hospitalId)
    .map((ph) => {
      const patient = store.patients.find((p) => p.patient_id === ph.patient_id);
      return {
        patient_id: ph.patient_id,
        full_name: patient ? patient.full_name : "Unknown",
        local_patient_id: ph.local_patient_id,
        linked_at: ph.linked_at,
      };
    })
    .sort((a, b) => a.full_name.localeCompare(b.full_name));

  const records = store.medicalRecords
    .filter((mr) => {
      if (mr.hospital_id !== hospitalId) return false;
      return store.patientHospitals.some(
        (ph) => ph.patient_id === mr.patient_id && ph.hospital_id === mr.hospital_id
      );
    })
    .map((mr) => {
      const patient = store.patients.find((p) => p.patient_id === mr.patient_id);
      const link = store.patientHospitals.find(
        (ph) => ph.patient_id === mr.patient_id && ph.hospital_id === mr.hospital_id
      );
      return {
        record_id: mr.record_id,
        patient_id: mr.patient_id,
        record_title: mr.record_title,
        record_type: mr.record_type,
        record_date: mr.record_date,
        uploaded_at: mr.uploaded_at,
        patient_name: patient ? patient.full_name : "Unknown",
        local_patient_id: link ? link.local_patient_id : null,
      };
    })
    .sort(
      (a, b) =>
        b.uploaded_at.localeCompare(a.uploaded_at) || b.record_id - a.record_id
    );

  interface SharedRecordView {
    record_id: number;
    patient_id: number;
    record_title: string;
    record_type: string;
    record_date: string | null;
    uploaded_at: string;
    patient_name: string;
    owning_hospital_name: string;
    permission: ConsentPermission;
  }

  const sharedByRecord = new Map<number, SharedRecordView>();

  for (const consent of store.patientConsents) {
    if (
      consent.granted_to_user_id !== doctorUserId ||
      consent.status !== "active" ||
      consent.record_id === null
    ) {
      continue;
    }

    if (!isConsentCurrentlyValid(consent.valid_from, consent.valid_until, now)) {
      continue;
    }

    const mr = store.medicalRecords.find(
      (r) => r.record_id === consent.record_id && r.patient_id === consent.patient_id
    );
    if (!mr || mr.hospital_id === hospitalId) {
      continue;
    }

    const existing = sharedByRecord.get(mr.record_id);
    if (existing) {
      if (
        consent.permission === "view_and_analyze" &&
        existing.permission !== "view_and_analyze"
      ) {
        existing.permission = "view_and_analyze";
      }
      continue;
    }

    const patient = store.patients.find((p) => p.patient_id === mr.patient_id);
    const hospital = store.hospitals.find(
      (h) => h.hospital_id === mr.hospital_id
    );

    sharedByRecord.set(mr.record_id, {
      record_id: mr.record_id,
      patient_id: mr.patient_id,
      record_title: mr.record_title,
      record_type: mr.record_type,
      record_date: mr.record_date,
      uploaded_at: mr.uploaded_at,
      patient_name: patient ? patient.full_name : "Unknown",
      owning_hospital_name: hospital ? hospital.hospital_name : "Unknown",
      permission: consent.permission,
    });
  }

  const sharedRecords = Array.from(sharedByRecord.values()).sort(
    (a, b) =>
      b.uploaded_at.localeCompare(a.uploaded_at) || b.record_id - a.record_id
  );

  const stats = {
    patients: patients.length,
    records: records.length,
    shared_records: sharedRecords.length,
  };

  return res.render("doctor_dashboard", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    stats,
    patients,
    records,
    shared_records: sharedRecords,
  });
});

doctorRouter.get("/doctor/records/:recordId", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  const recordId = Number(req.params.recordId);
  if (!Number.isInteger(recordId) || recordId <= 0) {
    return res.status(404).render("doctor_record", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      record: null,
      error: "Medical record not found.",
    });
  }

  const result = getAuthorizedRecord(doctor.user_id, recordId, "view");

  if (!result.success || !result.record) {
    let statusCode = 404;
    let errorMessage = result.message || "Unable to open medical record.";

    if (result.notFound) {
      statusCode = 404;
      errorMessage = result.reason || result.message;
    } else if (!result.allowed) {
      statusCode = 403;
      errorMessage = result.reason || "Access denied.";
    }

    return res.status(statusCode).render("doctor_record", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      record: null,
      error: errorMessage,
    });
  }

  const record = { ...result.record };
  const patient = store.patients.find((p) => p.patient_id === record.patient_id);
  const hospital = store.hospitals.find(
    (h) => h.hospital_id === record.hospital_id
  );

  record.patient_name = patient ? patient.full_name : "Unknown";
  record.hospital_name = hospital ? hospital.hospital_name : "Unknown";

  return res.render("doctor_record", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    record,
    error: null,
  });
});
