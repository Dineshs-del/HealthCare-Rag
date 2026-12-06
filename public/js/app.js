/**
 * Healthcare RAG Platform — CSP-Safe Vanilla JS (/static/js/app.js)
 * Handles:
 *   1. Light / Dark theme persistence (localStorage key: "hrag_theme")
 *   2. Mobile slide-over sidebar toggle
 *   3. Native <dialog> open / close / cancel handlers (confirm modals & staff modals)
 *   4. Password show / hide toggle buttons
 *   5. Form submit loading state (prevents double-submit) & AI skeleton loader
 *   6. Grant Consent live review summary
 *   7. Client-side .txt FileReader on Record Intake (/staff/patients/:id/records/new)
 *   8. Editable & removable rows + manual observation adder on Record Intake Review screen
 *   9. Citation chip smooth scroll & card highlight
 *  10. Flash banner dismiss buttons
 */
(function () {
  var THEME_KEY = "hrag_theme";

  function getPreferredTheme() {
    try {
      var saved = localStorage.getItem(THEME_KEY);
      if (saved === "dark" || saved === "light") {
        return saved;
      }
    } catch (_e) {
      // Ignore storage access errors
    }
    if (
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    ) {
      return "dark";
    }
    return "light";
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    var toggleBtns = document.querySelectorAll("[data-theme-toggle]");
    toggleBtns.forEach(function (btn) {
      var labelEl = btn.querySelector("[data-theme-label]");
      if (labelEl) {
        labelEl.textContent = theme === "dark" ? "Light theme" : "Dark theme";
      }
      btn.setAttribute(
        "aria-label",
        theme === "dark" ? "Switch to light theme" : "Switch to dark theme"
      );
    });
  }

  // Apply theme immediately on script parse
  applyTheme(getPreferredTheme());

  document.addEventListener("DOMContentLoaded", function () {
    applyTheme(getPreferredTheme());

    // 1. Theme toggle buttons
    document.querySelectorAll("[data-theme-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var current =
          document.documentElement.getAttribute("data-theme") || "light";
        var next = current === "dark" ? "light" : "dark";
        try {
          localStorage.setItem(THEME_KEY, next);
        } catch (_e) {
          // Ignore storage errors
        }
        applyTheme(next);
      });
    });

    // 2. Mobile sidebar slide-over toggle
    var sidebarToggles = document.querySelectorAll("[data-sidebar-toggle]");
    var backdrop = document.querySelector("[data-sidebar-backdrop]");
    sidebarToggles.forEach(function (btn) {
      btn.addEventListener("click", function () {
        var isOpen = document.body.classList.toggle("sidebar-open");
        btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
      });
    });
    if (backdrop) {
      backdrop.addEventListener("click", function () {
        document.body.classList.remove("sidebar-open");
      });
    }

    // 3. Landing page Explore Features scroll button
    var exploreBtn = document.getElementById("exploreBtn");
    var innovationsSection = document.getElementById("innovationsSection");
    if (exploreBtn && innovationsSection) {
      exploreBtn.addEventListener("click", function () {
        innovationsSection.scrollIntoView({ behavior: "smooth" });
      });
    }

    // 4. Native <dialog> open / close handlers
    document.querySelectorAll("[data-dialog-open]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var targetId = btn.getAttribute("data-dialog-open");
        var dialog = targetId ? document.getElementById(targetId) : null;
        if (dialog && typeof dialog.showModal === "function") {
          dialog.showModal();
        }
      });
    });

    document.querySelectorAll("[data-dialog-close]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var dialog = btn.closest("dialog");
        if (dialog && typeof dialog.close === "function") {
          dialog.close();
        }
      });
    });

    document
      .querySelectorAll("dialog.modal-dialog-native")
      .forEach(function (dialog) {
        dialog.addEventListener("click", function (event) {
          var rect = dialog.getBoundingClientRect();
          var clickedInDialog =
            rect.top <= event.clientY &&
            event.clientY <= rect.top + rect.height &&
            rect.left <= event.clientX &&
            event.clientX <= rect.left + rect.width;
          if (!clickedInDialog && typeof dialog.close === "function") {
            dialog.close();
          }
        });
      });

    // 5. Password show/hide toggles
    document.querySelectorAll("[data-password-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var targetId = btn.getAttribute("data-password-toggle");
        var input = targetId ? document.getElementById(targetId) : null;
        if (!input) return;
        var isPassword = input.getAttribute("type") === "password";
        input.setAttribute("type", isPassword ? "text" : "password");
        btn.textContent = isPassword ? "Hide" : "Show";
        btn.setAttribute(
          "aria-label",
          isPassword ? "Hide password" : "Show password"
        );
      });
    });

    // 6. Grant Consent 4-step wizard + Bulk/Group selection (/patient/consents/new)
    var consentForm = document.getElementById("grantConsentForm");
    if (consentForm) {
      var groupsData = [];
      try {
        groupsData = JSON.parse(
          consentForm.getAttribute("data-groups") || "[]"
        );
      } catch (_e) {
        groupsData = [];
      }

      var recordSelect = document.getElementById("record_id");
      var groupSelect = document.getElementById("group_id");
      var filterType = document.getElementById("filter_record_type");
      var filterHospital = document.getElementById("filter_hospital_id");
      var filterDateFrom = document.getElementById("filter_date_from");
      var filterDateTo = document.getElementById("filter_date_to");
      var confirmAllBox = document.getElementById("confirm_all_records");

      var panelSingle = document.getElementById("modePanelSingle");
      var panelGroup = document.getElementById("modePanelGroup");
      var panelFilter = document.getElementById("modePanelFilter");
      var panelAll = document.getElementById("modePanelAll");

      var matchedCountEl = document.getElementById("matchedRecordsCount");
      var selectAllBtn = document.getElementById("selectAllWizardRecordsBtn");
      var clearAllBtn = document.getElementById("clearAllWizardRecordsBtn");

      var doctorSelect = document.getElementById("doctor_user_id");
      var validFromInput = document.getElementById("valid_from");
      var validUntilInput = document.getElementById("valid_until");
      var summaryRecord = document.getElementById("summaryRecordText");
      var summaryDoctor = document.getElementById("summaryDoctorText");
      var summaryPermission = document.getElementById("summaryPermissionText");
      var summaryWindow = document.getElementById("summaryWindowText");
      var summaryRecordsBody = document.getElementById(
        "summarySelectedRecordsBody"
      );

      var recordRows = Array.prototype.slice.call(
        consentForm.querySelectorAll("[data-wizard-record-row]")
      );

      function getCurrentMode() {
        var checked = consentForm.querySelector(
          'input[name="selection_mode"]:checked'
        );
        return checked ? checked.value : "single";
      }

      function updateModeVisibility() {
        var mode = getCurrentMode();
        if (panelSingle)
          panelSingle.classList.toggle("d-none", mode !== "single");
        if (panelGroup) panelGroup.classList.toggle("d-none", mode !== "group");
        if (panelFilter)
          panelFilter.classList.toggle("d-none", mode !== "filter");
        if (panelAll) panelAll.classList.toggle("d-none", mode !== "all");
        if (confirmAllBox) {
          confirmAllBox.required = mode === "all";
          if (mode !== "all") {
            confirmAllBox.checked = false;
          }
        }
      }

      function applyModeToCheckboxes() {
        var mode = getCurrentMode();
        if (mode === "single" && recordSelect) {
          var singleId = recordSelect.value;
          recordRows.forEach(function (row) {
            var cb = row.querySelector("[data-wizard-record-checkbox]");
            if (cb) cb.checked = row.getAttribute("data-record-id") === singleId;
          });
        } else if (mode === "group") {
          var selectedGroupId = groupSelect ? Number(groupSelect.value) : 0;
          var grp = null;
          for (var i = 0; i < groupsData.length; i++) {
            if (Number(groupsData[i].id) === selectedGroupId) {
              grp = groupsData[i];
              break;
            }
          }
          var memberSet = new Set(
            grp && Array.isArray(grp.record_ids)
              ? grp.record_ids.map(String)
              : []
          );
          recordRows.forEach(function (row) {
            var cb = row.querySelector("[data-wizard-record-checkbox]");
            if (cb)
              cb.checked = memberSet.has(row.getAttribute("data-record-id"));
          });
        } else if (mode === "filter") {
          var wantType = filterType ? filterType.value : "all";
          var wantHosp = filterHospital ? filterHospital.value : "";
          var fromDate = filterDateFrom ? filterDateFrom.value : "";
          var toDate = filterDateTo ? filterDateTo.value : "";
          recordRows.forEach(function (row) {
            var rType = row.getAttribute("data-record-type") || "";
            var rHosp = row.getAttribute("data-hospital-id") || "";
            var rDate = row.getAttribute("data-record-date") || "";
            var matches = true;
            if (wantType && wantType !== "all" && rType !== wantType)
              matches = false;
            if (wantHosp && rHosp !== wantHosp) matches = false;
            if (fromDate && (!rDate || rDate < fromDate)) matches = false;
            if (toDate && (!rDate || rDate > toDate)) matches = false;
            var cb = row.querySelector("[data-wizard-record-checkbox]");
            if (cb) cb.checked = matches;
          });
        } else if (mode === "all") {
          recordRows.forEach(function (row) {
            var cb = row.querySelector("[data-wizard-record-checkbox]");
            if (cb) cb.checked = true;
          });
        }
      }

      function syncWizardSummary() {
        var selectedRows = recordRows.filter(function (row) {
          var cb = row.querySelector("[data-wizard-record-checkbox]");
          return Boolean(cb && cb.checked);
        });

        if (matchedCountEl) {
          matchedCountEl.textContent = String(selectedRows.length);
        }

        if (summaryRecord) {
          var mode = getCurrentMode();
          if (selectedRows.length === 0) {
            summaryRecord.textContent = "0 records selected";
          } else if (selectedRows.length === 1) {
            summaryRecord.textContent =
              selectedRows[0].getAttribute("data-record-title") ||
              "1 record selected";
          } else if (mode === "group" && groupSelect) {
            var gOpt = groupSelect.options[groupSelect.selectedIndex];
            summaryRecord.textContent =
              selectedRows.length +
              " records (" +
              (gOpt ? gOpt.text : "Group") +
              ")";
          } else {
            summaryRecord.textContent =
              selectedRows.length + " records selected";
          }
        }

        if (summaryRecordsBody) {
          while (summaryRecordsBody.firstChild) {
            summaryRecordsBody.removeChild(summaryRecordsBody.firstChild);
          }
          if (selectedRows.length === 0) {
            var emptyTr = document.createElement("tr");
            var emptyTd = document.createElement("td");
            emptyTd.colSpan = 4;
            emptyTd.className = "small text-muted";
            emptyTd.textContent =
              "No records selected yet. Tick at least one record in Step 2.";
            emptyTr.appendChild(emptyTd);
            summaryRecordsBody.appendChild(emptyTr);
          } else {
            selectedRows.forEach(function (row) {
              var tr = document.createElement("tr");
              var tdTitle = document.createElement("td");
              tdTitle.className = "fw-semibold small";
              tdTitle.textContent =
                row.getAttribute("data-record-title") || "";

              var tdDate = document.createElement("td");
              tdDate.className = "small";
              var codeEl = document.createElement("code");
              codeEl.textContent =
                row.getAttribute("data-record-date") || "—";
              tdDate.appendChild(codeEl);

              var tdType = document.createElement("td");
              tdType.className = "small";
              tdType.textContent = row.getAttribute("data-record-type") || "";

              var tdHosp = document.createElement("td");
              tdHosp.className = "small";
              tdHosp.textContent =
                row.getAttribute("data-hospital-name") || "";

              tr.appendChild(tdTitle);
              tr.appendChild(tdDate);
              tr.appendChild(tdType);
              tr.appendChild(tdHosp);
              summaryRecordsBody.appendChild(tr);
            });
          }
        }

        if (doctorSelect && summaryDoctor) {
          var dOpt = doctorSelect.options[doctorSelect.selectedIndex];
          summaryDoctor.textContent =
            dOpt && dOpt.value ? dOpt.text : "Not selected yet";
        }
        if (summaryPermission) {
          var checkedPerm = consentForm.querySelector(
            'input[name="permission"]:checked'
          );
          summaryPermission.textContent =
            checkedPerm && checkedPerm.value === "view_and_analyze"
              ? "View and Analyze (view_and_analyze)"
              : "View Only (view)";
        }
        if (validFromInput && validUntilInput && summaryWindow) {
          summaryWindow.textContent =
            (validFromInput.value || "—") +
            " UTC to " +
            (validUntilInput.value || "—") +
            " UTC";
        }
      }

      consentForm
        .querySelectorAll('input[name="selection_mode"]')
        .forEach(function (radio) {
          radio.addEventListener("change", function () {
            updateModeVisibility();
            applyModeToCheckboxes();
            syncWizardSummary();
          });
        });

      [
        recordSelect,
        groupSelect,
        filterType,
        filterHospital,
        filterDateFrom,
        filterDateTo,
      ].forEach(function (el) {
        if (!el) return;
        el.addEventListener("change", function () {
          applyModeToCheckboxes();
          syncWizardSummary();
        });
      });

      if (selectAllBtn) {
        selectAllBtn.addEventListener("click", function () {
          recordRows.forEach(function (row) {
            var cb = row.querySelector("[data-wizard-record-checkbox]");
            if (cb) cb.checked = true;
          });
          syncWizardSummary();
        });
      }

      if (clearAllBtn) {
        clearAllBtn.addEventListener("click", function () {
          recordRows.forEach(function (row) {
            var cb = row.querySelector("[data-wizard-record-checkbox]");
            if (cb) cb.checked = false;
          });
          syncWizardSummary();
        });
      }

      consentForm.addEventListener("change", syncWizardSummary);
      consentForm.addEventListener("input", syncWizardSummary);

      updateModeVisibility();
      if (getCurrentMode() !== "single") {
        applyModeToCheckboxes();
      }
      syncWizardSummary();
    }

    // 6b. Patient Access Request Review quick Group/Filter selection (/patient/requests/:id/review)
    var reqApproveForm = document.getElementById("requestApproveForm");
    if (reqApproveForm) {
      var reqGroupsData = [];
      try {
        reqGroupsData = JSON.parse(
          reqApproveForm.getAttribute("data-groups") || "[]"
        );
      } catch (_e) {
        reqGroupsData = [];
      }
      var reqPanelGroup = document.getElementById("reqModePanelGroup");
      var reqPanelFilter = document.getElementById("reqModePanelFilter");
      var reqGroupSelect = document.getElementById("req_group_id");
      var applyReqGroupBtn = document.getElementById("applyReqGroupBtn");
      var reqFilterType = document.getElementById("req_filter_record_type");
      var reqFilterHospital = document.getElementById("req_filter_hospital_id");
      var reqFilterFrom = document.getElementById("req_filter_date_from");
      var reqFilterTo = document.getElementById("req_filter_date_to");
      var applyReqFilterBtn = document.getElementById("applyReqFilterBtn");
      var reqValidUntil = document.getElementById("valid_until");

      var reqSumCount = document.getElementById("reqSummaryCount");
      var reqSumPerm = document.getElementById("reqSummaryPermission");
      var reqSumUntil = document.getElementById("reqSummaryUntil");

      var reqRows = Array.prototype.slice.call(
        reqApproveForm.querySelectorAll("[data-req-record-row]")
      );

      function updateReqSummary() {
        var checkedCount = reqRows.filter(function (row) {
          var cb = row.querySelector("[data-req-record-checkbox]");
          return Boolean(cb && cb.checked);
        }).length;
        if (reqSumCount) {
          reqSumCount.textContent =
            checkedCount +
            " record" +
            (checkedCount === 1 ? "" : "s") +
            " selected";
        }
        if (reqSumPerm) {
          var pRadio = reqApproveForm.querySelector(
            'input[name="permission"]:checked'
          );
          reqSumPerm.textContent =
            pRadio && pRadio.value === "view_and_analyze"
              ? "View & Analyze"
              : "View Only";
        }
        if (reqSumUntil && reqValidUntil) {
          reqSumUntil.textContent = reqValidUntil.value || "—";
        }
      }

      function applyReqGroup() {
        if (!reqGroupSelect) return;
        var gId = Number(reqGroupSelect.value);
        var grp = null;
        for (var i = 0; i < reqGroupsData.length; i++) {
          if (Number(reqGroupsData[i].id) === gId) {
            grp = reqGroupsData[i];
            break;
          }
        }
        var memberSet = new Set(
          grp && Array.isArray(grp.record_ids)
            ? grp.record_ids.map(String)
            : []
        );
        reqRows.forEach(function (row) {
          var cb = row.querySelector("[data-req-record-checkbox]");
          if (cb)
            cb.checked = memberSet.has(row.getAttribute("data-record-id"));
        });
        updateReqSummary();
      }

      function applyReqFilter() {
        var wantType = reqFilterType ? reqFilterType.value : "all";
        var wantHosp = reqFilterHospital ? reqFilterHospital.value : "";
        var fromDate = reqFilterFrom ? reqFilterFrom.value : "";
        var toDate = reqFilterTo ? reqFilterTo.value : "";
        reqRows.forEach(function (row) {
          var rType = row.getAttribute("data-record-type") || "";
          var rHosp = row.getAttribute("data-hospital-id") || "";
          var rDate = row.getAttribute("data-record-date") || "";
          var matches = true;
          if (wantType && wantType !== "all" && rType !== wantType)
            matches = false;
          if (wantHosp && rHosp !== wantHosp) matches = false;
          if (fromDate && (!rDate || rDate < fromDate)) matches = false;
          if (toDate && (!rDate || rDate > toDate)) matches = false;
          var cb = row.querySelector("[data-req-record-checkbox]");
          if (cb) cb.checked = matches;
        });
        updateReqSummary();
      }

      reqApproveForm
        .querySelectorAll('input[name="selection_mode"]')
        .forEach(function (radio) {
          radio.addEventListener("change", function () {
            var mode = radio.value;
            if (reqPanelGroup)
              reqPanelGroup.classList.toggle("d-none", mode !== "group");
            if (reqPanelFilter)
              reqPanelFilter.classList.toggle("d-none", mode !== "filter");
          });
        });

      if (applyReqGroupBtn) {
        applyReqGroupBtn.addEventListener("click", applyReqGroup);
      }
      if (reqGroupSelect) {
        reqGroupSelect.addEventListener("change", applyReqGroup);
      }
      if (applyReqFilterBtn) {
        applyReqFilterBtn.addEventListener("click", applyReqFilter);
      }

      reqApproveForm.addEventListener("change", updateReqSummary);
      reqApproveForm.addEventListener("input", updateReqSummary);
      updateReqSummary();
    }

    // 7. Client-side .txt FileReader for Record Intake (/staff/patients/:id/records/new)
    var txtInput = document.getElementById("txt_file_input");
    var intakeTextarea = document.getElementById("intake_content");
    var txtStatusEl = document.getElementById("txtFileReadStatus");
    if (txtInput && intakeTextarea) {
      txtInput.addEventListener("change", function () {
        var file = txtInput.files && txtInput.files[0];
        if (!file) return;
        if (file.size > 2 * 1024 * 1024) {
          if (txtStatusEl) {
            txtStatusEl.textContent =
              "Text file is too large (maximum 2 MB for .txt client-side load).";
          }
          return;
        }
        var reader = new FileReader();
        reader.onload = function (evt) {
          var resultText =
            evt && evt.target && typeof evt.target.result === "string"
              ? evt.target.result
              : "";
          intakeTextarea.value = resultText;
          if (txtStatusEl) {
            txtStatusEl.textContent =
              'Loaded "' +
              file.name +
              '" (' +
              resultText.length +
              " characters) into the document content box.";
          }
        };
        reader.onerror = function () {
          if (txtStatusEl) {
            txtStatusEl.textContent = "Unable to read the selected .txt file.";
          }
        };
        reader.readAsText(file);
      });
    }

    // If a PDF file is selected, make textarea optional so form can submit for server-side PDF extraction
    var pdfInput = document.getElementById("pdf_file_input");
    if (pdfInput && intakeTextarea) {
      pdfInput.addEventListener("change", function () {
        var hasPdf = Boolean(pdfInput.files && pdfInput.files.length > 0);
        intakeTextarea.required = !hasPdf;
      });
    }

    // 8. Record Intake Review Screen: remove rows & add manual observation rows
    function bindRemoveRowButton(btn) {
      btn.addEventListener("click", function () {
        var row = btn.closest("tr");
        if (!row) return;
        var hiddenRemove = row.querySelector("[data-remove-flag]");
        if (hiddenRemove) {
          hiddenRemove.value = "1";
        }
        row.classList.add("d-none");
        row.querySelectorAll("input, select").forEach(function (inp) {
          if (inp !== hiddenRemove) {
            inp.required = false;
          }
        });
      });
    }

    document
      .querySelectorAll("[data-remove-review-row]")
      .forEach(bindRemoveRowButton);

    var addObsBtn = document.getElementById("addManualObservationBtn");
    var obsTableBody = document.getElementById("reviewObservationsTbody");
    var obsCountInput = document.getElementById("obs_count");
    if (addObsBtn && obsTableBody && obsCountInput) {
      addObsBtn.addEventListener("click", function () {
        var nextIdx = Number(obsCountInput.value || "0");
        obsCountInput.value = String(nextIdx + 1);
        var defaultDate =
          addObsBtn.getAttribute("data-default-date") ||
          new Date().toISOString().slice(0, 10);

        var tr = document.createElement("tr");

        function makeCellInput(name, value, type, placeholder, required) {
          var td = document.createElement("td");
          var inp = document.createElement("input");
          inp.type = type || "text";
          if (type === "number") {
            inp.step = "any";
          }
          inp.className = "form-control";
          inp.name = name;
          inp.value = value || "";
          if (placeholder) inp.placeholder = placeholder;
          if (required) inp.required = true;
          td.appendChild(inp);
          return td;
        }

        tr.appendChild(
          makeCellInput(
            "obs_name_" + nextIdx,
            "",
            "text",
            "e.g. hemoglobin",
            true
          )
        );
        tr.appendChild(
          makeCellInput("obs_value_" + nextIdx, "", "number", "e.g. 13.4", true)
        );
        tr.appendChild(
          makeCellInput("obs_unit_" + nextIdx, "", "text", "e.g. g/dL", false)
        );
        tr.appendChild(
          makeCellInput(
            "obs_date_" + nextIdx,
            defaultDate,
            "date",
            "",
            true
          )
        );
        tr.appendChild(
          makeCellInput("obs_ref_low_" + nextIdx, "", "number", "Low", false)
        );
        tr.appendChild(
          makeCellInput("obs_ref_high_" + nextIdx, "", "number", "High", false)
        );
        tr.appendChild(
          makeCellInput(
            "obs_snippet_" + nextIdx,
            "Manually added by staff during intake review",
            "text",
            "Source line",
            false
          )
        );

        var actionTd = document.createElement("td");
        var removeFlag = document.createElement("input");
        removeFlag.type = "hidden";
        removeFlag.name = "obs_remove_" + nextIdx;
        removeFlag.value = "0";
        removeFlag.setAttribute("data-remove-flag", "1");
        actionTd.appendChild(removeFlag);

        var removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-sm btn-danger";
        removeBtn.setAttribute("data-remove-review-row", "1");
        removeBtn.textContent = "Remove";
        bindRemoveRowButton(removeBtn);
        actionTd.appendChild(removeBtn);

        tr.appendChild(actionTd);
        obsTableBody.appendChild(tr);
      });
    }

    // 9. Form submit loading state & AI skeleton loader (prevents double-submit)
    document.querySelectorAll("form").forEach(function (form) {
      form.addEventListener("submit", function () {
        var submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn && !submitBtn.disabled) {
          var loadingText =
            submitBtn.getAttribute("data-loading-text") || "Processing...";
          submitBtn.disabled = true;
          submitBtn.classList.add("is-loading");
          submitBtn.textContent = loadingText;
        }
        if (form.id === "aiSummaryForm") {
          var skel = document.getElementById("aiSkeletonLoader");
          if (skel) {
            skel.classList.add("is-active");
          }
        }
      });
    });

    // 10. Citation chip click highlight
    document.querySelectorAll("[data-cite-target], .evidence-chip").forEach(function (chip) {
      chip.addEventListener("click", function () {
        var targetId =
          chip.getAttribute("data-cite-target") ||
          chip.getAttribute("data-evidence-target");
        var card = targetId ? document.getElementById(targetId) : null;
        if (card) {
          var detailsEl = card.closest("details");
          if (detailsEl) {
            detailsEl.open = true;
          }
          card.scrollIntoView({ behavior: "smooth", block: "center" });
          card.classList.add("evidence-target-highlight");
          setTimeout(function () {
            card.classList.remove("evidence-target-highlight");
          }, 2200);
        }
      });
    });

    // 11. Alert dismiss buttons
    document.querySelectorAll("[data-alert-dismiss]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var alertEl = btn.closest(".alert");
        if (alertEl) {
          alertEl.remove();
        }
      });
    });
  });
})();
