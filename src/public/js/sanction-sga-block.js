/* global document, window */

(function () {
  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';
  const bulkButton = document.querySelector('[data-sga-block-bulk]');
  const selectionCount = document.querySelector('[data-sga-block-selection-count]');
  const selectAll = document.querySelector('.app-sga-block-select-all');
  const selects = Array.from(document.querySelectorAll('.app-sga-block-select'));
  const toggles = Array.from(document.querySelectorAll('.app-sga-block-toggle:not([disabled])'));
  const pendingRecoveries = Array.from(document.querySelectorAll('.app-sga-block-reconcile'));

  if (!selects.length && !toggles.length && !pendingRecoveries.length && !bulkButton) return;

  const BASE = '/milab/api/get_list_multas';

  function notify(message) {
    const alertDialog = window.MiLabDialogs?.alert;
    if (typeof alertDialog === 'function') return alertDialog(message);
    console.error('MiLabDialogs.alert no está disponible para el bloqueo SGA:', message);
    return Promise.resolve();
  }

  function failureMessage(payload, fallback) {
    const message = payload?.message || fallback;
    if (!payload?.adminErrorDetail) return message;
    return `${message}\n\nDetalle técnico (solo visible para administradores):\n${payload.adminErrorDetail}`;
  }

  function confirmAction(message) {
    const confirmDialog = window.MiLabDialogs?.confirm;
    if (typeof confirmDialog === 'function') return confirmDialog(message);
    console.error('MiLabDialogs.confirm no está disponible para el bloqueo SGA.');
    return Promise.resolve(false);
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

    return { ok: response.ok, payload, status: response.status };
  }

  const debugDialog = document.querySelector('[data-sga-block-debug]');
  const debugSummary = document.querySelector('[data-sga-block-debug-summary]');
  const debugWorking = document.querySelector('[data-sga-block-debug-working]');
  const debugSteps = document.querySelector('[data-sga-block-debug-steps]');
  const debugDetailContainer = document.querySelector('[data-sga-block-debug-detail-container]');
  const debugDetail = document.querySelector('[data-sga-block-debug-detail]');
  const debugRequestContainer = document.querySelector('[data-sga-block-debug-request-container]');
  const debugRequestService = document.querySelector('[data-sga-block-debug-service]');
  const debugRequestMethod = document.querySelector('[data-sga-block-debug-method]');
  const debugRequestUrl = document.querySelector('[data-sga-block-debug-url]');
  const debugRequestContentType = document.querySelector('[data-sga-block-debug-content-type]');
  const debugRequestPayload = document.querySelector('[data-sga-block-debug-payload]');
  const debugClose = document.querySelector('[data-sga-block-debug-close]');
  const periodDialog = document.querySelector('[data-sga-block-period-dialog]');
  const periodOptions = Array.from(document.querySelectorAll('[data-sga-block-period-option]'));
  const periodContext = document.querySelector('[data-sga-block-period-context]');
  const periodError = document.querySelector('[data-sga-block-period-error]');
  const periodConfirm = document.querySelector('[data-sga-block-period-confirm]');
  const periodCancel = document.querySelector('[data-sga-block-period-cancel]');
  let reloadAfterDebugClose = false;

  if (debugDialog) {
    debugDialog.addEventListener('cancel', (event) => event.preventDefault());
    debugDialog.addEventListener('close', () => {
      if (!reloadAfterDebugClose) return;
      reloadAfterDebugClose = false;
      window.location.reload();
    });
  }
  if (debugClose) {
    debugClose.addEventListener('click', () => debugDialog?.close());
  }

  async function chooseReceiptPeriod(sanctionId) {
    if (!periodDialog || !periodOptions.length || !periodConfirm || !periodCancel) {
      console.error('No está disponible el selector de período académico para SGA.');
      await notify(
        'No está disponible el selector de período académico. Actualiza la página e inténtalo de nuevo.'
      );
      return null;
    }

    return new Promise((resolve) => {
      let completed = false;
      const finish = (value) => {
        if (completed) return;
        completed = true;
        periodConfirm.removeEventListener('click', onConfirm);
        periodCancel.removeEventListener('click', onCancel);
        periodDialog.removeEventListener('cancel', onDialogCancel);
        if (periodDialog.open) periodDialog.close();
        resolve(value);
      };
      const onConfirm = () => {
        const selected = String(periodOptions.find((option) => option.checked)?.value || '');
        if (!['1', '2', '3'].includes(selected)) {
          if (periodError) {
            periodError.textContent = 'Selecciona el período académico antes de continuar.';
            periodError.hidden = false;
          }
          periodOptions[0].focus();
          return;
        }
        finish(selected);
      };
      const onCancel = () => finish(null);
      const onDialogCancel = (event) => {
        event.preventDefault();
        finish(null);
      };

      periodOptions.forEach((option) => {
        option.checked = false;
      });
      if (periodContext) {
        periodContext.textContent = sanctionId
          ? `Período académico para la sanción ${sanctionId}.`
          : '';
      }
      if (periodError) {
        periodError.textContent = '';
        periodError.hidden = true;
      }
      periodConfirm.addEventListener('click', onConfirm);
      periodCancel.addEventListener('click', onCancel);
      periodDialog.addEventListener('cancel', onDialogCancel);
      periodDialog.showModal();
      periodOptions[0].focus();
    });
  }

  function renderDebugSteps(steps) {
    if (!debugSteps) return;
    debugSteps.replaceChildren();
    const statusLabels = {
      completed: 'Completado',
      failed: 'Falló',
      in_progress: 'En curso',
      needs_input: 'Requiere selección',
    };
    const statusIcons = {
      completed: 'bi-check-circle-fill text-success',
      failed: 'bi-exclamation-triangle-fill text-danger',
      in_progress: 'spinner-border spinner-border-sm text-primary',
      needs_input: 'bi-info-circle-fill text-warning',
    };

    steps.forEach((step) => {
      const status = statusLabels[step.status] ? step.status : 'failed';
      const item = document.createElement('li');
      item.className = 'list-group-item d-flex align-items-start gap-2';
      const icon = document.createElement('i');
      icon.className = statusIcons[status];
      icon.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.textContent = `${String(step.label || 'Paso sin descripción')} — ${statusLabels[status]}`;
      item.append(icon, label);
      debugSteps.appendChild(item);
    });
  }

  function startAdminDebug() {
    if (!debugDialog || !debugSummary || !debugSteps || !debugClose) return false;
    debugSummary.textContent =
      'La solicitud se está procesando. Al terminar se mostrarán los pasos del servidor.';
    if (debugWorking) debugWorking.hidden = false;
    if (debugDetailContainer) debugDetailContainer.hidden = true;
    if (debugDetail) debugDetail.textContent = '';
    renderAdminRequest(null);
    debugClose.disabled = true;
    debugClose.textContent = 'Procesando...';
    renderDebugSteps([
      { label: 'Enviar solicitud al servidor', status: 'completed' },
      { label: 'Esperar validación y respuesta de SGA', status: 'in_progress' },
    ]);
    if (!debugDialog.open) debugDialog.showModal();
    return true;
  }

  function renderAdminRequest(request) {
    if (!debugRequestContainer) return;
    const available = Boolean(request && typeof request === 'object');
    debugRequestContainer.hidden = !available;
    if (!available) {
      [
        debugRequestService,
        debugRequestMethod,
        debugRequestUrl,
        debugRequestContentType,
        debugRequestPayload,
      ].forEach((element) => {
        if (element) element.textContent = '';
      });
      return;
    }

    if (debugRequestService) debugRequestService.textContent = String(request.serviceName || '');
    if (debugRequestMethod) debugRequestMethod.textContent = String(request.method || '');
    if (debugRequestUrl) debugRequestUrl.textContent = String(request.url || '');
    if (debugRequestContentType) {
      debugRequestContentType.textContent = String(request.contentType || '');
    }
    if (debugRequestPayload) {
      debugRequestPayload.textContent = JSON.stringify(request.body ?? null, null, 2);
    }
  }

  function finishAdminDebug({ ok, payload, status, fallback }) {
    if (!debugDialog || !debugSummary || !debugSteps || !debugClose) return false;
    const trace = Array.isArray(payload?.adminTrace) ? payload.adminTrace : [];
    renderDebugSteps(
      trace.length
        ? trace
        : [
            {
              label: status
                ? `Respuesta HTTP ${status} sin pasos internos del servidor`
                : 'No se recibió respuesta del servidor',
              status: 'failed',
            },
            {
              label:
                'No llegó el diagnóstico del endpoint; el fallo pudo ocurrir antes de procesar la solicitud.',
              status: 'failed',
            },
          ]
    );
    debugSummary.textContent = ok
      ? payload?.message || 'El bloqueo se completó correctamente.'
      : payload?.message || fallback;
    if (debugWorking) debugWorking.hidden = true;

    const detail = String(payload?.adminErrorDetail || '');
    if (debugDetail) debugDetail.textContent = detail;
    if (debugDetailContainer) debugDetailContainer.hidden = !detail;
    renderAdminRequest(payload?.adminRequest);
    reloadAfterDebugClose = ok || payload?.refreshAfterClose === true;
    debugClose.disabled = false;
    debugClose.textContent = ok ? 'Cerrar y actualizar' : 'Cerrar';
    return true;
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
      let selectedPeriod = null;
      const storedPeriod = String(toggle.dataset.sgaBlockPeriod || '');
      if (!isActive && !['1', '2', '3'].includes(storedPeriod)) {
        selectedPeriod = await chooseReceiptPeriod(multaId);
        if (!selectedPeriod) return;
      }
      const accepted = await confirmAction(
        isActive
          ? '¿Inactivar temporalmente en SGA el bloqueo de recibo de pago de esta sanción?'
          : `¿Activar el bloqueo de recibo de pago en SGA para esta sanción?${
              selectedPeriod ? ` Se usará el período ${selectedPeriod}.` : ''
            }`
      );
      if (!accepted) return;

      const showAdminDebug = startAdminDebug();
      toggle.disabled = true;
      let result;
      try {
        result = await postJson(
          `${BASE}/${encodeURIComponent(multaId)}/${isActive ? 'inactivar-recibo' : 'bloquear-recibo'}`,
          selectedPeriod ? { periodo: selectedPeriod } : {}
        );
      } catch (error) {
        toggle.disabled = false;
        console.error('No fue posible enviar la solicitud de bloqueo SGA:', error);
        const message = 'No fue posible conectar con el servidor para procesar el bloqueo.';
        if (showAdminDebug) {
          finishAdminDebug({
            ok: false,
            payload: {
              message,
              adminErrorDetail: error?.message,
              refreshAfterClose: true,
            },
            fallback: message,
          });
        } else {
          await notify(message);
          window.location.reload();
        }
        return;
      }

      const { ok, payload, status } = result;

      if (!ok) {
        toggle.disabled = false;
        const fallback = `No fue posible ${isActive ? 'inactivar' : 'activar'} el bloqueo de recibo de pago en SGA.`;
        if (showAdminDebug) {
          finishAdminDebug({ ok: false, payload, status, fallback });
        } else {
          await notify(failureMessage(payload, fallback));
          if (payload?.refreshAfterClose) window.location.reload();
        }
        return;
      }

      const successMessage = isActive
        ? 'Bloqueo de recibo de pago inactivado en SGA.'
        : payload?.reactivated
          ? 'Bloqueo de recibo de pago reactivado en SGA.'
          : 'Bloqueo de recibo de pago generado en SGA.';
      if (showAdminDebug) {
        finishAdminDebug({ ok: true, payload, status, fallback: successMessage });
      } else {
        await notify(successMessage);
        window.location.reload();
      }
    });
  });

  pendingRecoveries.forEach((button) => {
    button.addEventListener('click', async function () {
      const multaId = button.dataset.multaId;
      const accepted = await confirmAction(
        'Se consultará SGA para esta sanción. Si se encuentra una deuda compatible, se vinculará; si la consulta confirma que no existe, se liberará la reserva para permitir un nuevo intento.'
      );
      if (!accepted) return;

      const showAdminDebug = startAdminDebug();
      button.disabled = true;
      let result;
      try {
        result = await postJson(
          `${BASE}/${encodeURIComponent(multaId)}/revisar-recibo-pendiente`,
          {}
        );
      } catch (error) {
        button.disabled = false;
        console.error('No fue posible verificar la reserva pendiente de SGA:', error);
        const message = 'No fue posible conectar con el servidor para verificar la reserva.';
        if (showAdminDebug) {
          finishAdminDebug({
            ok: false,
            payload: { message, adminErrorDetail: error?.message },
            fallback: message,
          });
        } else {
          await notify(message);
        }
        return;
      }

      const { ok, payload, status } = result;
      if (!ok) {
        button.disabled = false;
        const fallback = 'No fue posible verificar la reserva pendiente en SGA.';
        if (showAdminDebug) {
          finishAdminDebug({ ok: false, payload, status, fallback });
        } else {
          await notify(failureMessage(payload, fallback));
          if (payload?.refreshAfterClose) window.location.reload();
        }
        return;
      }

      if (showAdminDebug) {
        finishAdminDebug({
          ok: true,
          payload,
          status,
          fallback: 'Verificación completada.',
        });
      } else {
        await notify(payload?.message || 'Verificación de la reserva completada.');
        window.location.reload();
      }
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

      const periodos = {};
      for (const checkbox of selectedCheckboxes().filter(
        (item) => item.dataset.sgaBlockEligible === 'true'
      )) {
        const storedPeriod = String(checkbox.dataset.sgaBlockPeriod || '');
        if (['1', '2', '3'].includes(storedPeriod)) continue;
        const selectedPeriod = await chooseReceiptPeriod(checkbox.value);
        if (!selectedPeriod) return;
        periodos[checkbox.value] = selectedPeriod;
      }

      const accepted = await confirmAction(
        `¿Generar el bloqueo de recibo de pago en SGA para ${ids.length} sanción(es)?`
      );
      if (!accepted) return;

      bulkButton.disabled = true;
      const { ok, payload } = await postJson(`${BASE}/bloquear-recibo-masivo`, {
        multa_ids: ids,
        periodos,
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
