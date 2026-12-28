/* ===========================================================
   Tenant Application — Step navigation, validation,
   save-and-resume, signature handling.
   No framework. Vanilla JS.
   =========================================================== */
(function(){
  'use strict';

  /* ---------- File-size budgets (pure, testable units) ----------
     Netlify Forms caps the ENTIRE submission (all fields + all files) at
     8 MB total — not per file. These three files previously each allowed
     "up to 8 MB", so three real documents could jointly exceed the true
     cap and the submission would fail silently. Budgets below sum to
     7.0 MB, leaving ~1 MB of headroom for the other ~30 text fields plus
     multipart encoding overhead.

     Defined at the top of the IIFE (and exported here) so the Node test can
     require() these names before the DOM-dependent early-return below — an
     export guard at the file's end would be unreachable in Node, where
     `document` is undefined and `if(!form) return;` fires first. In a
     browser this block runs identically; `module` is simply undefined. */
  var FILE_FIELD_BUDGETS = {
    'upload-credit-report': 4.0 * 1024 * 1024,
    'upload-drivers-license': 1.5 * 1024 * 1024,
    'upload-articles': 1.5 * 1024 * 1024,
  };
  var AGGREGATE_BUDGET_BYTES = 7.0 * 1024 * 1024;

  function sumSelectedBytes(inputs) {
    var total = 0;
    inputs.forEach(function (input) {
      if (input.files && input.files[0]) total += input.files[0].size;
    });
    return total;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { FILE_FIELD_BUDGETS: FILE_FIELD_BUDGETS, AGGREGATE_BUDGET_BYTES: AGGREGATE_BUDGET_BYTES, sumSelectedBytes: sumSelectedBytes };
  }

  var form = (typeof document !== 'undefined') ? document.getElementById('applicationForm') : null;
  if(!form) return;

  var STORAGE_KEY = 'ora_lease_app_draft_v1';
  var TOTAL_STEPS = 4;
  var currentStep = 1;

  var steps        = form.querySelectorAll('.app-step');
  var btnNext      = document.getElementById('btnNext');
  var btnBack      = document.getElementById('btnBack');
  var btnSubmit    = document.getElementById('btnSubmit');
  var btnSaveDraft = document.getElementById('btnSaveDraft');
  var stepLabel    = document.getElementById('stepLabel');
  var progressFill = document.getElementById('progressFill');
  var draftStatus  = document.getElementById('draftStatus');

  /* ---------- Init: dates, hidden context ---------- */
  function todayPretty(){
    var d = new Date();
    return d.toLocaleDateString('en-US',{year:'numeric',month:'long',day:'numeric'});
  }
  var sigDate = document.getElementById('signature-date');
  function stampSignatureDate(){ if(sigDate) sigDate.value = todayPretty(); }
  stampSignatureDate();
  var sigIp = document.getElementById('signature-ip');
  if(sigIp) sigIp.value = 'Timestamp: ' + new Date().toISOString();
  // submission-timestamp is set in the submit handler (see below) so it captures actual submit time
  var ref = document.getElementById('referrer-url');
  if(ref) ref.value = document.referrer || '(direct)';

  /* Property dropdown is static markup. A populator that read a global listings
     array lived here, but nothing on the site ever defined one (listings.js keeps
     its array private and is not loaded on this page), so it was dead code. */

  // Show "specify" field when "Other" is selected
  var buildingSel = document.getElementById('building-unit');
  var otherGroup  = document.getElementById('buildingUnitOtherGroup');
  if(buildingSel && otherGroup){
    buildingSel.addEventListener('change', function(){
      var show = this.value === 'Not sure / Other';
      otherGroup.style.display = show ? '' : 'none';
      var specInput = document.getElementById('building-unit-other');
      if(specInput) specInput.required = show;
    });
  }

  // Show broker info fields when "Yes" is selected
  var brokerRadios = form.querySelectorAll('input[name="working-with-broker"]');
  var brokerGroup  = document.getElementById('brokerInfoGroup');
  brokerRadios.forEach(function(r){
    r.addEventListener('change', function(){
      var show = (form.querySelector('input[name="working-with-broker"]:checked') || {}).value === 'Yes';
      if(brokerGroup) brokerGroup.style.display = show ? '' : 'none';
    });
  });

  // Show personal-email field when "Use a different email" is checked
  var diffEmailCb = document.getElementById('use-different-email');
  var personalEmailGroup = document.getElementById('personalEmailGroup');
  if(diffEmailCb && personalEmailGroup){
    diffEmailCb.addEventListener('change', function(){
      personalEmailGroup.style.display = this.checked ? '' : 'none';
    });
  }

  /* ---------- File type and size preflight (DOM wiring) ----------
     FILE_FIELD_BUDGETS / AGGREGATE_BUDGET_BYTES / sumSelectedBytes are defined
     at the top of this IIFE (see the rationale there). This block wires the
     type, per-field and aggregate checks to the file inputs' change events.

     The type check has to live here: accept only filters the file picker, and
     script.js's check attaches to form[data-netlify="true"], an attribute Netlify
     strips from the deployed page. The server rejects any other type after the
     applicant has already been told the application was received. */
  function fmtMB(bytes) { return (bytes / 1048576).toFixed(1) + ' MB'; }

  var fileInputs = Array.prototype.slice.call(form.querySelectorAll('input[type="file"]'));

  var WRONG_TYPE = 'File type not accepted.'; // errorText() tells it from the size limits by this

  function isAcceptedType(input, file) {
    var name = file.name.toLowerCase();
    return input.accept.toLowerCase().split(',').some(function (ext) { return name.endsWith(ext.trim()); });
  }

  function revalidateFiles() {
    var aggregate = sumSelectedBytes(fileInputs);
    var overAggregate = aggregate > AGGREGATE_BUDGET_BYTES;
    fileInputs.forEach(function (input) {
      var hint = input.parentElement.querySelector('.file-upload-hint');
      var perFieldCap = FILE_FIELD_BUDGETS[input.name] || AGGREGATE_BUDGET_BYTES;
      var f = input.files && input.files[0];
      if (!f) { input.setCustomValidity(''); return; }
      if (!isAcceptedType(input, f)) {
        if (hint) { hint.textContent = '✗ ' + f.name + ' is not a file type we can accept. Please attach a PDF, JPG, or PNG.'; hint.style.color = '#B0432F'; }
        input.classList.add('invalid');
        input.setCustomValidity(WRONG_TYPE);
      } else if (f.size > perFieldCap) {
        if (hint) { hint.textContent = '✗ ' + f.name + ' is ' + fmtMB(f.size) + ' — too large (' + fmtMB(perFieldCap) + ' max for this field). Please compress or re-scan.'; hint.style.color = '#B0432F'; }
        input.classList.add('invalid');
        input.setCustomValidity('File exceeds the per-field limit.');
      } else if (overAggregate) {
        if (hint) { hint.textContent = '✗ Combined uploads are ' + fmtMB(aggregate) + ' — must total under ' + fmtMB(AGGREGATE_BUDGET_BYTES) + '. Please compress one or more files.'; hint.style.color = '#B0432F'; }
        input.classList.add('invalid');
        input.setCustomValidity('Combined uploads exceed the total limit.');
      } else {
        if (hint) { hint.textContent = '✓ ' + f.name + ' (' + fmtMB(f.size) + ')'; hint.style.color = '#3A7D44'; }
        input.classList.remove('invalid');
        input.setCustomValidity('');
      }
    });
  }

  fileInputs.forEach(function (input) {
    input.addEventListener('change', revalidateFiles);
  });

  /* ---------- Phone input mask (cell + landlord refs) ---------- */
  function applyPhoneMask(el){
    el.addEventListener('input', function(e){
      var d = e.target.value.replace(/\D/g,'').slice(0,10);
      if(d.length > 6) e.target.value = '(' + d.slice(0,3) + ') ' + d.slice(3,6) + '-' + d.slice(6);
      else if(d.length > 3) e.target.value = '(' + d.slice(0,3) + ') ' + d.slice(3);
      else if(d.length > 0) e.target.value = '(' + d;
      else e.target.value = '';
    });
  }
  var phone = document.getElementById('cell-phone');
  if(phone) applyPhoneMask(phone);
  document.querySelectorAll('input[data-mask="phone"]').forEach(applyPhoneMask);

  /* ---------- Naming what is missing ---------- */
  var stepErrors = document.getElementById('stepErrors'); // role="alert": screen readers read it out

  function fieldLabel(f){
    if(f.dataset.shortLabel) return f.dataset.shortLabel;
    var label = form.querySelector('label[for="' + f.id + '"]').cloneNode(true);
    label.querySelectorAll('.required, .optional').forEach(function(s){ s.remove(); });
    return label.textContent.replace(/\(.*\)/, '').trim();
  }

  function errorText(f){
    var v = f.validity;
    if(v.customError){ // only the upload checks set one
      if(f.validationMessage === WRONG_TYPE) return 'Attach your ' + fieldLabel(f) + ' as a PDF, JPG, or PNG.';
      return 'Choose a smaller file for ' + fieldLabel(f) + '.';
    }
    if(v.valueMissing){
      if(f.type === 'radio') return 'Choose Yes or No.';
      if(f.type === 'checkbox') return 'Tick this box to continue.';
      if(f.type === 'file') return 'Attach your ' + fieldLabel(f) + '.';
      return fieldLabel(f) + ' is required.';
    }
    if(v.typeMismatch) return 'Enter a valid email address, such as you@company.com.';
    return f.title || f.validationMessage;
  }

  function clearError(f){
    f.classList.remove('invalid');
    f.removeAttribute('aria-invalid');
    var note = document.getElementById(f.getAttribute('aria-describedby') || '');
    f.removeAttribute('aria-describedby');
    if(note) note.remove();
  }

  function showError(f, text){
    clearError(f);
    var id = f.name + '-error';
    f.classList.add('invalid');
    f.setAttribute('aria-invalid', 'true');
    f.setAttribute('aria-describedby', id);
    if(document.getElementById(id)) return; // the other half of a Yes/No pair already shows it
    var note = document.createElement('span');
    note.className = 'field-error is-visible';
    note.id = id;
    note.textContent = text;
    note.dataset.reason = errorText(f);
    f.closest('.form-group, .file-upload-group').appendChild(note);
  }

  function refreshErrors(e){
    if(e.type === 'input' && e.target.type === 'file') return; // its size is checked on the change event that follows
    form.querySelectorAll('[aria-invalid]').forEach(function(f){
      var note = document.getElementById(f.getAttribute('aria-describedby'));
      if(hiddenInStep(f) || f.checkValidity()){
        clearError(f);
        stepErrors.textContent = ''; // its list is out of date now
      } else if(note && note.dataset.reason !== errorText(f)) showError(f, errorText(f));
    });
  }
  form.addEventListener('input', refreshErrors);
  form.addEventListener('change', refreshErrors);

  /* ---------- Step navigation ---------- */
  function showStep(n){
    stepErrors.textContent = '';
    form.querySelectorAll('[aria-invalid]').forEach(clearError);
    currentStep = Math.max(1, Math.min(TOTAL_STEPS, n));
    steps.forEach(function(s){
      s.style.display = (parseInt(s.dataset.step,10) === currentStep) ? '' : 'none';
    });
    btnBack.style.display    = currentStep > 1 ? '' : 'none';
    btnNext.style.display    = currentStep < TOTAL_STEPS ? '' : 'none';
    btnSubmit.style.display  = currentStep === TOTAL_STEPS ? '' : 'none';
    stepLabel.textContent    = 'Step ' + currentStep + ' of ' + TOTAL_STEPS;
    progressFill.style.width = (currentStep / TOTAL_STEPS * 100) + '%';
    // Scroll to top of form
    var section = document.querySelector('.app-form-section');
    if(section) window.scrollTo({top: section.offsetTop - 80, behavior:'smooth'});
  }

  function validateStep(n){
    var stepEl = form.querySelector('.app-step[data-step="' + n + '"]');
    if(!stepEl) return true;
    var fields = stepEl.querySelectorAll('input, select, textarea');
    var ok = true; var firstBad = null; var names = [];
    fields.forEach(clearError);
    fields.forEach(function(f){
      if(f.type === 'hidden') return;
      if(f.offsetParent === null) return; // skip hidden fields
      if(!f.checkValidity()){
        showError(f, errorText(f));
        var name = fieldLabel(f);
        if(names.indexOf(name) < 0) names.push(name);
        if(!firstBad) firstBad = f;
        ok = false;
      }
    });
    stepErrors.textContent = ok ? '' : 'Not finished yet. Please check: ' + names.join(', ') + '.';
    if(!ok && firstBad){
      firstBad.focus();
      firstBad.scrollIntoView({behavior:'smooth', block:'center'});
    }
    return ok;
  }

  btnNext.addEventListener('click', function(){
    if(!validateStep(currentStep)) return;
    saveDraft(true);
    showStep(currentStep + 1);
  });
  btnBack.addEventListener('click', function(){
    showStep(currentStep - 1);
  });

  /* ---------- Save & resume (localStorage) ---------- */
  function getDraftPayload(){
    var data = {};
    var fields = form.querySelectorAll('input, select, textarea');
    fields.forEach(function(f){
      if(f.type === 'file' || f.type === 'password') return;
      if(f.name === 'bot-field') return;
      if(f.name === 'g-recaptcha-response') return; // expires in two minutes; restoring it would look solved
      if(f.hasAttribute('data-lead-source')) return; // session-only by policy (script.js fills it each visit)
      if(f.type === 'checkbox' || f.type === 'radio'){
        if(f.checked) data[f.name] = f.value;
      } else if(f.name) {
        data[f.name] = f.value;
      }
    });
    data.__step = currentStep;
    data.__savedAt = new Date().toISOString();
    return data;
  }

  var sent = false; // a late blur must not save the draft again once the application has gone
  window.addEventListener('pageshow', function(e){ if(e.persisted) sent = false; });

  function saveDraft(silent){
    if(sent && silent) return; // the Save draft button always saves
    try{
      var payload = getDraftPayload();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      if(!silent && draftStatus){
        draftStatus.textContent = 'Draft saved at ' + new Date().toLocaleTimeString();
        setTimeout(function(){ if(draftStatus) draftStatus.textContent = ''; }, 4000);
      }
    } catch(e){ /* localStorage unavailable */ }
  }

  function hiddenInStep(f){
    for(var el = f; !el.classList.contains('app-step'); el = el.parentElement){
      if(el.style.display === 'none') return true;
    }
    return false;
  }

  // The first step before n with an answer missing, or n. These steps are off screen, so offsetParent
  // (which validateStep uses) would call every field hidden.
  function firstUnfinishedStep(n){
    for(var i = 1; i < n; i++){
      var fields = form.querySelectorAll('.app-step[data-step="' + i + '"] :is(input, select, textarea)');
      for(var j = 0; j < fields.length; j++){
        if(!hiddenInStep(fields[j]) && !fields[j].checkValidity()) return i;
      }
    }
    return n;
  }

  function restoreDraft(){
    try{
      var raw = localStorage.getItem(STORAGE_KEY);
      if(!raw) return;
      var data = JSON.parse(raw);
      if(!data || typeof data !== 'object') return;
      var ageHours = (Date.now() - new Date(data.__savedAt).getTime()) / 3600000;
      if(ageHours > 168) { localStorage.removeItem(STORAGE_KEY); return; } // 7 days
      var ok = window.confirm('We found a saved draft from ' + new Date(data.__savedAt).toLocaleString() + '. Restore it?');
      if(!ok){ localStorage.removeItem(STORAGE_KEY); return; }
      Object.keys(data).forEach(function(k){
        if(k.indexOf('__') === 0 || k === 'g-recaptcha-response') return;
        var el = form.querySelector('[name="' + CSS.escape(k) + '"]');
        if(!el) return;
        if(el.type === 'checkbox') el.checked = !!data[k];
        else if(el.type === 'radio'){
          var radios = form.querySelectorAll('[name="' + CSS.escape(k) + '"]');
          radios.forEach(function(r){ if(r.value === data[k]) r.checked = true; });
        } else {
          el.value = data[k];
          if(el.selectedIndex === -1) el.selectedIndex = 0; // that choice has left the list: show the placeholder
        }
      });
      stampSignatureDate(); // the draft holds the day it was saved
      // Re-trigger conditional fields
      if(buildingSel) buildingSel.dispatchEvent(new Event('change'));
      var brokerChecked = form.querySelector('input[name="working-with-broker"]:checked');
      if(brokerChecked) brokerChecked.dispatchEvent(new Event('change'));
      if(diffEmailCb && diffEmailCb.checked) diffEmailCb.dispatchEvent(new Event('change'));
      // Only the step on screen is checked before sending, so never reopen past one that is unfinished.
      var savedStep = data.__step || 1;
      showStep(firstUnfinishedStep(savedStep));
      if(currentStep < savedStep) validateStep(currentStep);
      var buildingGone = buildingSel && data[buildingSel.name] && !buildingSel.value;
      var goneMsg = 'The building in your draft is no longer listed. Please choose a building again.';
      if(buildingGone){
        showError(buildingSel, goneMsg);
        stepErrors.textContent = goneMsg + (form.querySelectorAll('[aria-invalid]').length > 1 ? ' ' + stepErrors.textContent : '');
      }
      // Notify about non-restorable file inputs
      var hasFiles = form.querySelector('input[type="file"]');
      var noticeMsg = 'Draft restored. ' + (buildingGone ? goneMsg + ' ' : '') + 'Note: uploaded documents weren\'t saved with your draft — please re-attach them in Step 4 before submitting.';
      if(draftStatus) draftStatus.textContent = noticeMsg;
      if(hasFiles) window.alert(noticeMsg);
    } catch(e){ /* ignore */ }
  }

  // Auto-save on blur
  form.addEventListener('blur', function(){ saveDraft(true); }, true);
  // Save button
  if(btnSaveDraft){
    btnSaveDraft.addEventListener('click', function(){ saveDraft(false); });
  }

  // Submit handler — final validation + capture actual submit time + clear draft
  form.addEventListener('submit', function(e){
    // Enter on an earlier step means Continue. Only step 4 sends: validateStep skips hidden fields, so
    // from here it would pass whatever is missing.
    if(currentStep < TOTAL_STEPS){
      e.preventDefault();
      var blocked = document.getElementById('recaptcha-message'); // sits on step 4, out of sight
      if(blocked) blocked.remove();
      btnNext.click();
      return;
    }
    if(!validateStep(TOTAL_STEPS)){ e.preventDefault(); return; }
    if(e.defaultPrevented) return; // script.js blocked it (reCAPTCHA unsolved): keep the saved draft
    // script.js blocks an unsolved reCAPTCHA first, with a fuller message; this covers script.js not loading.
    if(!(new FormData(form).get('g-recaptcha-response') || '').trim()){
      e.preventDefault();
      if(draftStatus) draftStatus.textContent = 'Not sent yet: please tick “I’m not a robot”, then submit again. If you do not see it, email info@oxfordra.net or call 301.512.6125.';
      return;
    }
    var sig = document.getElementById('typed-signature');
    var name = document.getElementById('full-legal-name');
    if(sig && name && sig.value.trim() && name.value.trim()){
      if(sig.value.trim().toLowerCase() !== name.value.trim().toLowerCase()){
        var ok = window.confirm('Your typed signature does not match the legal name you entered. Submit anyway?');
        if(!ok){ e.preventDefault(); sig.focus(); return; }
      }
    }
    // Capture actual submit time (not page-load time)
    var ts = document.getElementById('submission-timestamp');
    if(ts) ts.value = new Date().toISOString();
    stampSignatureDate(); // the page may have been open since yesterday
    try{ localStorage.removeItem(STORAGE_KEY); } catch(e){}
    sent = true;
  });

  /* ---------- Init ---------- */
  showStep(1);
  restoreDraft();
})();
