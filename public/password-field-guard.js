'use strict';

/**
 * Keeps a page's hidden modal password fields disabled until their modal
 * opens (#3645). Safari, Chrome and macOS iCloud Passwords ignore
 * `autocomplete="off"` while an enabled `<input type="password">` exists
 * anywhere in the document, and then offer saved logins on ordinary text
 * inputs.
 *
 * Only fields that opt in with `data-tc-modal-password-guard` are touched,
 * and each ships `disabled` in its HTML, so the safe state holds before this
 * runs or if it never loads. A modal opens by gaining the `open` class on
 * its `.modal-backdrop`; watching that class leaves every opener unchanged.
 * The guard re-enables only a field it disabled itself, never one disabled
 * by anything else.
 */
(function (root) {
  const FIELD_SELECTOR = 'input[type="password"][data-tc-modal-password-guard]';
  const GUARD_MARK = 'tcGuardDisabled';

  /**
   * Bring one modal's guarded fields in step with whether it is open.
   * @param {Element} backdrop - A `.modal-backdrop` element.
   * @returns {void}
   */
  function syncBackdrop(backdrop) {
    const open = backdrop.classList.contains('open');
    Array.from(backdrop.querySelectorAll(FIELD_SELECTOR)).forEach((input) => {
      if (open) {
        if (input.dataset[GUARD_MARK] === '1') {
          delete input.dataset[GUARD_MARK];
          input.disabled = false;
        }
      } else if (!input.disabled) {
        input.disabled = true;
        input.dataset[GUARD_MARK] = '1';
      }
    });
  }

  /**
   * Take ownership of the guarded fields' declared `disabled` state, sync each
   * modal now, and keep every modal in step as it opens and closes.
   * @param {Document} doc - The page document.
   * @param {Function} [Observer] - A `MutationObserver` constructor.
   * @returns {MutationObserver|null} The observer, or null when there is none,
   *   in which case every guarded field keeps its declared `disabled`.
   */
  function tcGuardModalPasswordFields(doc, Observer) {
    if (typeof Observer !== 'function') return null;
    const backdrops = Array.from(doc.querySelectorAll('.modal-backdrop'))
      .filter((backdrop) => backdrop.querySelector(FIELD_SELECTOR));
    backdrops.forEach((backdrop) => {
      // The HTML's own `disabled` on a guarded field is the guard's state to lift.
      Array.from(backdrop.querySelectorAll(FIELD_SELECTOR)).forEach((input) => {
        if (input.disabled) input.dataset[GUARD_MARK] = '1';
      });
      syncBackdrop(backdrop);
    });
    const observer = new Observer((records) => {
      records.forEach((record) => syncBackdrop(record.target));
    });
    backdrops.forEach((backdrop) => observer.observe(backdrop, { attributes: true, attributeFilter: ['class'] }));
    return observer;
  }

  root.tcGuardModalPasswordFields = tcGuardModalPasswordFields;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { tcGuardModalPasswordFields, FIELD_SELECTOR };
  } else if (root.document) {
    tcGuardModalPasswordFields(root.document, root.MutationObserver);
  }
})(typeof window !== 'undefined' ? window : globalThis);
