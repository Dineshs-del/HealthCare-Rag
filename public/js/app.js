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

    // 6. Grant Consent stepper live review summary (/patient/consents/new)
    var consentForm = document.getElementById("grantConsentForm");
    if (consentForm) {
      var recordSelect = document.getElementById("record_id");
      var doctorSelect = document.getElementById("doctor_user_id");
      var validFromInput = document.getElementById("valid_from");
      var validUntilInput = document.getElementById("valid_until");
      var summaryRecord = document.getElementById("summaryRecordText");
      var summaryDoctor = document.getElementById("summaryDoctorText");
      var summaryPermission = document.getElementById("summaryPermissionText");
      var summaryWindow = document.getElementById("summaryWindowText");

      var updateConsentSummary = function () {
        if (recordSelect && summaryRecord) {
          var rOpt = recordSelect.options[recordSelect.selectedIndex];
          summaryRecord.textContent =
            rOpt && rOpt.value ? rOpt.text : "Not selected yet";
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
      };

      consentForm.addEventListener("change", updateConsentSummary);
      consentForm.addEventListener("input", updateConsentSummary);
      updateConsentSummary();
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
