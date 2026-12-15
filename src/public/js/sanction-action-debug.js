/* global document, window */

(function () {
  const form = document.querySelector('[data-sanction-action-form="defer"]');
  const dialog = document.querySelector('[data-sanction-action-debug]');
  const summary = document.querySelector('[data-sanction-action-debug-summary]');
  const working = document.querySelector('[data-sanction-action-debug-working]');
  const steps = document.querySelector('[data-sanction-action-debug-steps]');
  const detailContainer = document.querySelector('[data-sanction-action-debug-detail-container]');
  const detail = document.querySelector('[data-sanction-action-debug-detail]');
  const closeButton = document.querySelector('[data-sanction-action-debug-close]');

  if (!form || !dialog || !summary || !steps || !closeButton) return;

  let submitting = false;
  let redirectAfterClose = '';

  dialog.addEventListener('cancel', (event) => {
    if (closeButton.disabled) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    if (!redirectAfterClose) return;
    window.location.assign(redirectAfterClose);
  });
  closeButton.addEventListener('click', () => dialog.close());

  function renderSteps(trace, request) {
    steps.replaceChildren();
    const requestStepLabel = 'Preparar endpoint y payload de OATI';
    const visibleSteps =
      request && !trace.some((step) => step.label === requestStepLabel)
        ? [...trace, { label: requestStepLabel, status: 'completed' }]
        : trace;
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

    visibleSteps.forEach((step) => {
      const status = statusLabels[step.status] ? step.status : 'failed';
      const item = document.createElement('li');
      item.className = 'list-group-item d-flex align-items-start gap-2';
      const icon = document.createElement('i');
      icon.className = statusIcons[status];
      icon.setAttribute('aria-hidden', 'true');
      const content = document.createElement('div');
      content.className = 'app-sanction-action-debug-step-content';
      const label = document.createElement('span');
      label.textContent = `${String(step.label || 'Paso sin descripción')} — ${statusLabels[status]}`;
      content.appendChild(label);

      if (request && step.label === requestStepLabel) {
        const requestDetails = document.createElement('div');
        requestDetails.className = 'app-sanction-action-debug-request mt-2';
        [
          `Servicio: ${String(request.serviceName || '')}`,
          `Endpoint: ${String(request.method || '')} ${String(request.url || request.path || '')}`,
          `Contenido: ${String(request.contentType || '')}`,
        ].forEach((value) => {
          const line = document.createElement('div');
          line.textContent = value;
          requestDetails.appendChild(line);
        });
        const payloadLabel = document.createElement('strong');
        payloadLabel.textContent = 'Payload enviado (JSON)';
        const payload = document.createElement('pre');
        payload.className = 'app-sanction-action-debug-request-body mt-1 mb-0';
        payload.textContent = JSON.stringify(request.body ?? null, null, 2);
        requestDetails.append(payloadLabel, payload);
        content.appendChild(requestDetails);
      }

      item.append(icon, content);
      steps.appendChild(item);
    });
  }

  function start() {
    summary.textContent =
      'La solicitud se está procesando. Al terminar se mostrarán los pasos del servidor.';
    if (working) working.hidden = false;
    if (detailContainer) detailContainer.hidden = true;
    if (detail) detail.textContent = '';
    closeButton.disabled = true;
    closeButton.textContent = 'Procesando...';
    redirectAfterClose = '';
    renderSteps([
      { label: 'Enviar solicitud al servidor', status: 'completed' },
      { label: 'Esperar validación y actualización en SGA', status: 'in_progress' },
    ]);
    if (!dialog.open) dialog.showModal();
  }

  function finish({ ok, payload, status, fallback, networkError = '' }) {
    const trace = Array.isArray(payload?.adminTrace) ? payload.adminTrace : [];
    const request = payload?.adminRequest || payload?.adminSgaRequest?.request;
    renderSteps(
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
          ],
      request
    );
    summary.textContent = [payload?.message || fallback, payload?.message2]
      .filter(Boolean)
      .join(' ');
    if (working) working.hidden = true;
    const errorDetail = String(payload?.adminErrorDetail || networkError);
    if (detail) detail.textContent = errorDetail;
    if (detailContainer) detailContainer.hidden = !errorDetail;

    redirectAfterClose = ok ? String(payload?.redirectTo || window.location.href) : '';
    closeButton.disabled = false;
    closeButton.textContent = ok ? 'Cerrar y actualizar' : 'Cerrar';
    submitting = false;
    if (!ok) {
      const submitButton = form.querySelector('button[type="submit"]');
      if (submitButton) submitButton.disabled = false;
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    submitting = true;
    const submitButton = form.querySelector('button[type="submit"]');
    if (submitButton) submitButton.disabled = true;
    start();

    let response;
    let payload;
    try {
      const body = new URLSearchParams(new FormData(form));
      response = await fetch(form.action, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body,
      });
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      finish({
        ok: response.ok && payload?.ok === true,
        payload,
        status: response.status,
        fallback: 'No fue posible aplazar la sanción.',
      });
    } catch (error) {
      console.error('No fue posible procesar el aplazamiento de la sanción:', error);
      finish({
        ok: false,
        payload: { message: 'No fue posible conectar con el servidor.' },
        fallback: 'No fue posible aplazar la sanción.',
        networkError: error?.message || '',
      });
    }
  });
})();
