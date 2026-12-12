/* global document, window */

(function () {
  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';
  const bulkButton = document.querySelector('[data-sga-block-bulk]');
  const selectionCount = document.querySelector('[data-sga-block-selection-count]');
  const selectAll = document.querySelector('.app-sga-block-select-all');
  const selects = Array.from(document.querySelectorAll('.app-sga-block-select'));
  const toggles = Array.from(document.querySelectorAll('.app-sga-block-toggle:not([disabled])'));

  if (!selects.length && !toggles.length && !bulkButton) return;

  const BASE = '/milab/api/get_list_multas';
  const dialogs = window.MiLabDialogs || {};

  function notify(message) {
    return dialogs.alert ? dialogs.alert(message) : Promise.resolve();
  }

  function failureMessage(payload, fallback) {
    const message = payload?.message || fallback;
    if (!payload?.adminErrorDetail) return message;
    return `${message}\n\nDetalle técnico (solo visible para administradores):\n${payload.adminErrorDetail}`;
  }

  function confirmAction(message) {
    return dialogs.confirm ? dialogs.confirm(message) : Promise.resolve(true);
  }

  async function postJson(path, body) {
    const response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify(body),
    });

    let payload;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    return { ok: response.ok, payload };
  }

  function selectedCheckboxes() {
    return selects.filter((checkbox) => checkbox.checked && !checkbox.disabled);
  }

  function selectedIds(flag) {
    return selectedCheckboxes()
      .filter((checkbox) => checkbox.dataset[flag] === 'true')
      .map((checkbox) => Number(checkbox.value));
  }

  function refreshSelectionState() {
    const checked = selectedCheckboxes();

    if (selectionCount) {
      selectionCount.textContent = `${checked.length} seleccionada(s)`;
    }
    if (bulkButton) {
      bulkButton.disabled = !checked.some(
        (checkbox) => checkbox.dataset.sgaBlockEligible === 'true'
      );
    }
    if (selectAll) {
      const available = selects.filter((checkbox) => !checkbox.disabled);
      selectAll.checked = available.length > 0 && checked.length === available.length;
      selectAll.indeterminate = checked.length > 0 && checked.length < available.length;
    }
  }

  selects.forEach((checkbox) => checkbox.addEventListener('change', refreshSelectionState));

  if (selectAll) {
    selectAll.addEventListener('change', function () {
      selects.forEach((checkbox) => {
        if (!checkbox.disabled) checkbox.checked = selectAll.checked;
      });
      refreshSelectionState();
    });
  }

  toggles.forEach((toggle) => {
    toggle.addEventListener('click', async function () {
      const multaId = toggle.dataset.multaId;
      const isActive = toggle.dataset.sgaBlockActive === 'true';
      const accepted = await confirmAction(
        isActive
          ? '¿Inactivar temporalmente en SGA el bloqueo de recibo de pago de esta sanción?'
          : '¿Activar el bloqueo de recibo de pago en SGA para esta sanción?'
      );
      if (!accepted) return;

      toggle.disabled = true;
      const { ok, payload } = await postJson(
        `${BASE}/${encodeURIComponent(multaId)}/${isActive ? 'inactivar-recibo' : 'bloquear-recibo'}`,
        {}
      );

      if (!ok) {
        toggle.disabled = false;
        await notify(
          failureMessage(
            payload,
            `No fue posible ${isActive ? 'inactivar' : 'activar'} el bloqueo de recibo de pago en SGA.`
          )
        );
        return;
      }

      await notify(
        isActive
          ? 'Bloqueo de recibo de pago inactivado en SGA.'
          : payload?.reactivated
            ? 'Bloqueo de recibo de pago reactivado en SGA.'
            : 'Bloqueo de recibo de pago generado en SGA.'
      );
      window.location.reload();
    });
  });

  function bulkMessage(payload, ids, appliedVerb) {
    const total = payload?.total ?? ids.length;
    const applied = payload?.applied ?? 0;
    const failed = Array.isArray(payload?.results)
      ? payload.results.filter((result) => !result.ok)
      : [];
    let message = `Se ${appliedVerb} ${applied} de ${total} sanción(es).`;
    if (failed.length) {
      message += ` No aplicadas: ${failed
        .map((result) => `${result.multa_id} (${result.message})`)
        .join('; ')}`;
    }
    return message;
  }

  if (bulkButton) {
    bulkButton.addEventListener('click', async function () {
      const ids = selectedIds('sgaBlockEligible');
      if (!ids.length) {
        await notify('No hay sanciones seleccionadas que se puedan bloquear.');
        return;
      }

      const accepted = await confirmAction(
        `¿Generar el bloqueo de recibo de pago en SGA para ${ids.length} sanción(es)?`
      );
      if (!accepted) return;

      bulkButton.disabled = true;
      const { ok, payload } = await postJson(`${BASE}/bloquear-recibo-masivo`, {
        multa_ids: ids,
      });

      if (!ok) {
        bulkButton.disabled = false;
        await notify(
          payload?.message || 'No fue posible generar los bloqueos de recibo de pago en SGA.'
        );
        return;
      }

      await notify(bulkMessage(payload, ids, 'generó el bloqueo en'));
      window.location.reload();
    });
  }

  refreshSelectionState();
})();
