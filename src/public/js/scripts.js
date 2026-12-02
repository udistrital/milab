/* global window, document */

(function (window, document) {
  const $ = window.jQuery;

  if (!$ || !$.fn || !$.fn.DataTable) {
    return;
  }

  const GRID_SELECTOR = 'table.js-data-grid';
  const language = {
    decimal: ',',
    thousands: '.',
    processing: 'Procesando...',
    search: 'Buscar global:',
    lengthMenu: 'Mostrar _MENU_ registros',
    info: 'Mostrando _START_ a _END_ de _TOTAL_ registros',
    infoEmpty: 'Mostrando 0 a 0 de 0 registros',
    infoFiltered: '(filtrados de _MAX_ registros)',
    loadingRecords: 'Cargando...',
    zeroRecords: 'No se encontraron resultados',
    emptyTable: 'No hay datos disponibles en esta tabla',
    paginate: {
      first: 'Primera',
      previous: 'Anterior',
      next: 'Siguiente',
      last: 'Última',
    },
  };

  function ensureTableId($table, index) {
    if ($table.attr('id')) {
      return $table.attr('id');
    }

    const generatedId = `appDataGrid-${index + 1}`;
    $table.attr('id', generatedId);
    return generatedId;
  }

  function buildFilterRow($table) {
    if ($table.data('gridColumnFilters') === false) {
      return;
    }

    const $thead = $table.find('thead');
    const $headerRow = $thead.find('tr').first();

    if ($headerRow.length === 0 || $thead.find('tr.data-grid-filters').length > 0) {
      return;
    }

    const $filterRow = $('<tr class="data-grid-filters"></tr>');

    $headerRow.children('th').each(function () {
      const $headerCell = $(this);
      const title = $headerCell.text().replace(/\s+/g, ' ').trim();
      const filterable = $headerCell.data('gridFilter') !== false;
      const $filterCell = $('<th class="data-grid-filter-cell"></th>');

      if (!filterable) {
        $filterCell.append('<span class="app-grid-filter-placeholder">Sin filtro</span>');
        $filterRow.append($filterCell);
        return;
      }

      const $input = $('<input type="text" class="app-grid-filter-input" autocomplete="off" />');
      $input.attr('placeholder', title ? `Filtrar ${title}` : 'Filtrar columna');
      $input.attr('aria-label', title ? `Filtrar ${title}` : 'Filtrar columna');
      $filterCell.append($input);
      $filterRow.append($filterCell);
    });

    $thead.append($filterRow);
  }

  function getActionColumnIndex(table) {
    const headerRow = table.tHead && table.tHead.rows[0];

    if (!headerRow || headerRow.cells.length === 0) {
      return -1;
    }

    const lastColumnIndex = headerRow.cells.length - 1;
    const lastHeading = headerRow.cells[lastColumnIndex].textContent
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/:$/, '')
      .toLocaleLowerCase();

    return ['acciones', 'acción', 'accion', 'opciones'].includes(lastHeading)
      ? lastColumnIndex
      : -1;
  }

  function applyStickyActionColumn(table, columnIndex) {
    if (columnIndex < 0) {
      return;
    }

    Array.from(table.tHead ? table.tHead.rows : []).forEach(function (row) {
      if (row.cells[columnIndex]) {
        row.cells[columnIndex].classList.add('app-grid-sticky-action');
      }
    });

    Array.from(table.tBodies).forEach(function (body) {
      Array.from(body.rows).forEach(function (row) {
        if (row.cells[columnIndex]) {
          row.cells[columnIndex].classList.add('app-grid-sticky-action');
        }
      });
    });
  }

  function initializeStickyActionColumns() {
    document.querySelectorAll('table:not(.js-data-grid)').forEach(function (table) {
      if (table.closest('.dashboard-detail-table-wrap')) {
        return;
      }

      applyStickyActionColumn(table, getActionColumnIndex(table));
    });
  }

  function resolveColumnDefs($table, stickyActionColumn) {
    const nonOrderable = [];
    const nonSearchable = [];

    $table
      .find('thead tr')
      .first()
      .children('th')
      .each(function (index) {
        const $headerCell = $(this);

        if ($headerCell.data('gridOrderable') === false) {
          nonOrderable.push(index);
        }

        if ($headerCell.data('gridFilter') === false) {
          nonSearchable.push(index);
        }
      });

    const defs = [];

    if (nonOrderable.length > 0) {
      defs.push({ targets: nonOrderable, orderable: false });
    }

    if (nonSearchable.length > 0) {
      defs.push({ targets: nonSearchable, searchable: false });
    }

    if (stickyActionColumn >= 0) {
      defs.push({ targets: stickyActionColumn, className: 'app-grid-sticky-action' });
    }

    return defs;
  }

  function resolveInitialOrder($table) {
    const $headers = $table.find('thead tr').first().children('th');

    for (let index = 0; index < $headers.length; index += 1) {
      const $header = $($headers[index]);
      if ($header.data('gridOrderable') !== false) {
        return [[index, 'asc']];
      }
    }

    return [];
  }

  function resolveScrollX($table) {
    const configuredValue = $table.data('gridScrollX');

    if (configuredValue === undefined) {
      return false;
    }

    if (typeof configuredValue === 'string') {
      return configuredValue !== 'false';
    }

    return Boolean(configuredValue);
  }

  function attachColumnFilters(dataTable, $table) {
    const $wrapper = $table.closest('.dataTables_wrapper');
    const filterSelector = 'thead tr.data-grid-filters input';

    if ($wrapper.length === 0) {
      return;
    }

    $wrapper
      .off('.appColumnFilters', filterSelector)
      .on('click.appColumnFilters', filterSelector, function (event) {
        event.stopPropagation();
      })
      .on(
        'keyup.appColumnFilters change.appColumnFilters input.appColumnFilters',
        filterSelector,
        function (event) {
          event.stopPropagation();

          const columnIndex = $(this).closest('th').index();
          const column = dataTable.column(columnIndex);

          if (column.search() !== this.value) {
            column.search(this.value).draw();
          }
        }
      );
  }

  function attachResetButton(dataTable, $table) {
    const tableId = $table.attr('id');
    const wrapperSelector = `#${tableId}_wrapper .dataTables_filter`;
    const $filterContainer = $(wrapperSelector);
    const $wrapper = $table.closest('.dataTables_wrapper');

    if (
      $filterContainer.length === 0 ||
      $filterContainer.find('.app-grid-reset-button').length > 0
    ) {
      return;
    }

    const $button = $(
      '<button type="button" class="app-grid-reset-button">Limpiar filtros</button>'
    );

    $button.on('click', function () {
      const $globalInput = $filterContainer.find('input[type="search"]');
      const $columnInputs = $wrapper.find('thead tr.data-grid-filters input');

      $globalInput.val('');
      $columnInputs.val('');
      dataTable.search('');
      dataTable.columns().search('');
      dataTable.order(resolveInitialOrder($table));
      dataTable.page('first').draw();
    });

    $filterContainer.append($button);
  }

  function initializeDataGrid(index, table) {
    const $table = $(table);

    if ($.fn.dataTable.isDataTable(table)) {
      return;
    }

    ensureTableId($table, index);
    buildFilterRow($table);
    const stickyActionColumn = getActionColumnIndex(table);
    applyStickyActionColumn(table, stickyActionColumn);

    const pageLength = Number($table.data('gridPageLength')) || 10;
    const dataTable = $table.DataTable({
      dom: $table.hasClass('app-grid-contained')
        ? '<"app-contained-grid"<"app-grid-toolbar"lf><"app-grid-scroll"t><"app-grid-footer"ip>>'
        : 'lfrtip',
      language,
      pageLength,
      lengthMenu: [10, 25, 50, 100],
      order: resolveInitialOrder($table),
      orderCellsTop: true,
      autoWidth: false,
      scrollX: resolveScrollX($table),
      searchDelay: 250,
      columnDefs: resolveColumnDefs($table, stickyActionColumn),
    });

    attachColumnFilters(dataTable, $table);
    attachResetButton(dataTable, $table);
  }

  function adjustTablesInTab(event) {
    const targetSelector = event.target && event.target.getAttribute('data-bs-target');

    if (!targetSelector) {
      return;
    }

    const tabPane = document.querySelector(targetSelector);

    if (!tabPane) {
      return;
    }

    const tables = tabPane.querySelectorAll(GRID_SELECTOR);

    tables.forEach(function (table) {
      if ($.fn.dataTable.isDataTable(table)) {
        $(table).DataTable().columns.adjust();
      }
    });
  }

  function initializeLaboratorioCellToggle() {
    document.addEventListener('click', function (event) {
      const toggleButton = event.target.closest('[data-labs-toggle="true"]');

      if (!toggleButton) {
        return;
      }

      const cell = toggleButton.closest('td');

      if (!cell) {
        return;
      }

      const textElement = cell.querySelector('[data-labs-text="true"]');

      if (!textElement) {
        return;
      }

      const isCollapsed = textElement.classList.contains('is-collapsed');

      if (isCollapsed) {
        textElement.classList.remove('is-collapsed');
        toggleButton.textContent = 'Ver menos';
        toggleButton.setAttribute('aria-expanded', 'true');
      } else {
        textElement.classList.add('is-collapsed');
        toggleButton.textContent = 'Ver más';
        toggleButton.setAttribute('aria-expanded', 'false');
      }
    });
  }

  function initializeEmailEditor() {
    const modalElement = document.querySelector('[data-email-editor-modal]');

    if (!modalElement || !window.bootstrap) {
      return;
    }

    if (modalElement.parentElement !== document.body) {
      document.body.appendChild(modalElement);
    }

    const form = modalElement.querySelector('[data-email-editor-form]');
    const feedbackElement = modalElement.querySelector('[data-email-editor-feedback]');
    const pageFeedbackElement = document.querySelector('[data-email-editor-page-feedback]');
    const saveButton = modalElement.querySelector('[data-email-editor-save]');
    const titleElement = modalElement.querySelector('[data-email-editor-title]');
    const subtitleElement = modalElement.querySelector('[data-email-editor-subtitle]');
    const hiddenDocumentInput = modalElement.querySelector('[data-email-editor-hidden-document]');
    const nameInput = modalElement.querySelector('[data-email-editor-name]');
    const documentInput = modalElement.querySelector('[data-email-editor-document]');
    const currentEmailInput = modalElement.querySelector('[data-email-editor-current]');
    const emailInput = modalElement.querySelector('[data-email-editor-input]');
    const modal = window.bootstrap.Modal.getOrCreateInstance(modalElement);
    let activeTrigger = null;

    function hideFeedback() {
      if (feedbackElement) {
        feedbackElement.classList.add('d-none');
        feedbackElement.textContent = '';
      }
    }

    function showFeedback(message) {
      if (!feedbackElement) {
        return;
      }

      feedbackElement.textContent = message;
      feedbackElement.classList.remove('d-none');
    }

    function showPageFeedback(message) {
      if (!pageFeedbackElement) {
        return;
      }

      pageFeedbackElement.textContent = message;
      pageFeedbackElement.classList.remove('d-none');
    }

    function resetModal() {
      hideFeedback();
      form.reset();
      activeTrigger = null;
      saveButton.disabled = false;
      saveButton.textContent = 'Guardar correo';
    }

    document.addEventListener('click', function (event) {
      const trigger = event.target.closest('[data-email-editor-trigger]');

      if (!trigger) {
        return;
      }

      activeTrigger = trigger;
      hideFeedback();

      const documentValue = trigger.getAttribute('data-email-editor-document') || '';
      const nameValue = trigger.getAttribute('data-email-editor-name') || '';
      const currentEmailValue = trigger.getAttribute('data-email-editor-current-email') || '';
      const labelValue = trigger.getAttribute('data-email-editor-label') || 'usuario';
      const endpointValue = trigger.getAttribute('data-email-editor-endpoint') || form.action;

      form.setAttribute('action', endpointValue);
      hiddenDocumentInput.value = documentValue;
      nameInput.value = nameValue;
      documentInput.value = documentValue;
      currentEmailInput.value = currentEmailValue;
      emailInput.value = currentEmailValue;
      titleElement.textContent = `Editar correo de ${labelValue}`;
      subtitleElement.textContent = 'Actualiza el correo institucional asociado a esta cuenta.';

      modal.show();
    });

    modalElement.addEventListener('hidden.bs.modal', function () {
      resetModal();
    });

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      hideFeedback();

      if (!activeTrigger) {
        showFeedback(
          'No encontramos la fila seleccionada. Cierra el modal e inténtalo nuevamente.'
        );
        return;
      }

      saveButton.disabled = true;
      saveButton.textContent = 'Guardando...';

      try {
        const formData = new window.FormData(form);
        const payload = new window.URLSearchParams(formData);
        const response = await window.fetch(form.action, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'X-Requested-With': 'fetch',
          },
          body: payload.toString(),
        });

        let result;

        try {
          result = await response.json();
        } catch {
          result = {
            ok: false,
            message: 'No fue posible procesar la respuesta del servidor.',
          };
        }

        if (!response.ok || !result.ok) {
          showFeedback(result.message || 'No fue posible actualizar el correo.');
          saveButton.disabled = false;
          saveButton.textContent = 'Guardar correo';
          return;
        }

        const row = activeTrigger.closest('tr');
        const emailCell = row ? row.querySelector('[data-email-cell]') : null;
        const nextEmail = result.correo || emailInput.value.trim();

        if (emailCell) {
          emailCell.textContent = nextEmail;
        }

        activeTrigger.setAttribute('data-email-editor-current-email', nextEmail);
        showPageFeedback('Correo actualizado correctamente.');
        modal.hide();
      } catch {
        showFeedback(
          'No fue posible actualizar el correo. Verifica la conexión e inténtalo nuevamente.'
        );
        saveButton.disabled = false;
        saveButton.textContent = 'Guardar correo';
      }
    });
  }

  function initializeFirstVisitGuide() {
    const body = document.body;
    const isAuthenticated = body && body.getAttribute('data-is-authenticated') === 'true';
    const storageKey = 'milab-guided-help-v1';

    if (!isAuthenticated || !window.driver || !window.driver.js) {
      return;
    }

    function hasSeenGuide() {
      try {
        return window.localStorage.getItem(storageKey) === 'true';
      } catch {
        return false;
      }
    }

    function markGuideAsSeen() {
      try {
        window.localStorage.setItem(storageKey, 'true');
      } catch {
        // Ignore storage restrictions.
      }
    }

    function resolveStepElement(selectors) {
      for (let index = 0; index < selectors.length; index += 1) {
        const element = document.querySelector(selectors[index]);
        if (element) {
          return element;
        }
      }

      return null;
    }

    function createStep(selectors, title, description, side, align) {
      return {
        selectors,
        popover: {
          title,
          description,
          side: side || 'bottom',
          align: align || 'center',
        },
      };
    }

    function resolveGuideModule(element) {
      const explicitModule = element
        .closest('[data-guide-module]')
        ?.getAttribute('data-guide-module')
        ?.trim();
      if (explicitModule) {
        return explicitModule;
      }

      const group = element.closest('.app-sidebar-group');
      const groupTitle = group
        ?.querySelector('.app-sidebar-group-toggle > span')
        ?.textContent.replace(/\s+/g, ' ')
        .trim();

      if (groupTitle) {
        return groupTitle;
      }

      const primaryLink = element.closest('.app-sidebar-primary .app-sidebar-link');
      const primaryTitle = primaryLink
        ?.querySelector('span')
        ?.textContent.replace(/\s+/g, ' ')
        .trim();

      return primaryTitle || 'General';
    }

    function expandNavigationForGuide(moduleId) {
      const expandedState = {
        collapses: [],
        dropdowns: [],
      };

      document.querySelectorAll('.app-sidebar .collapse').forEach(function (collapse) {
        const toggle = collapse.id
          ? document.querySelector(`[data-bs-target="#${collapse.id}"]`)
          : null;
        const group = collapse.closest('.app-sidebar-group');
        const groupLabel = group
          ?.querySelector('.app-sidebar-group-toggle > span')
          ?.textContent.trim();
        const shouldExpand =
          collapse.id === 'appSidebarNavigation' || !moduleId || groupLabel === moduleId;

        expandedState.collapses.push({
          element: collapse,
          wasShown: collapse.classList.contains('show'),
          toggle,
          previousExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
        });

        if (shouldExpand && !collapse.classList.contains('show')) {
          collapse.classList.add('show');
        }

        if (shouldExpand && toggle) {
          toggle.setAttribute('aria-expanded', 'true');
        }
      });

      return expandedState;
    }

    function restoreGuideDropdown(entry) {
      if (!entry.toggleWasShown) {
        entry.toggle.classList.remove('show');
      }

      if (!entry.menuWasShown) {
        entry.menu.classList.remove('show');
      }

      if (entry.previousExpanded === null) {
        entry.toggle.removeAttribute('aria-expanded');
      } else {
        entry.toggle.setAttribute('aria-expanded', entry.previousExpanded);
      }
    }

    function syncGuideDropdownForTarget(target, expandedState) {
      const dropdown = target ? target.closest('.dropdown') : null;
      const toggle = dropdown?.querySelector('[data-bs-toggle="dropdown"]');
      const menu = dropdown?.querySelector('.dropdown-menu');
      const activeDropdown = toggle && menu ? dropdown : null;

      expandedState.dropdowns.slice().forEach(function (entry) {
        if (entry.dropdown !== activeDropdown) {
          restoreGuideDropdown(entry);
          expandedState.dropdowns.splice(expandedState.dropdowns.indexOf(entry), 1);
        }
      });

      if (!activeDropdown) {
        return;
      }

      let entry = expandedState.dropdowns.find(function (item) {
        return item.dropdown === activeDropdown;
      });

      if (!entry) {
        entry = {
          dropdown: activeDropdown,
          toggle,
          menu,
          toggleWasShown: toggle.classList.contains('show'),
          menuWasShown: menu.classList.contains('show'),
          previousExpanded: toggle.getAttribute('aria-expanded'),
        };
        expandedState.dropdowns.push(entry);
      }

      toggle.classList.add('show');
      toggle.setAttribute('aria-expanded', 'true');
      menu.classList.add('show');
    }

    function scrollGuideTargetIntoView(element) {
      if (!element || typeof element.scrollIntoView !== 'function') {
        return;
      }

      const prefersReducedMotion =
        window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      element.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    }

    function restoreNavigationAfterGuide(expandedState) {
      if (!expandedState) {
        return;
      }

      expandedState.collapses.forEach(function (entry) {
        if (!entry.wasShown) {
          entry.element.classList.remove('show');
        }

        if (entry.toggle) {
          if (entry.previousExpanded === null) {
            entry.toggle.removeAttribute('aria-expanded');
          } else {
            entry.toggle.setAttribute('aria-expanded', entry.previousExpanded);
          }
        }
      });

      expandedState.dropdowns.forEach(function (entry) {
        restoreGuideDropdown(entry);
      });
    }

    function buildSteps(moduleId) {
      const candidateSteps = [
        createStep(
          ['[data-guide="main-navigation"]'],
          'Tu mapa de MiLab',
          'El menú reúne las áreas habilitadas para tu perfil. Abre un módulo para ver sus submódulos; este recorrido explica los accesos, pero no inicia trámites ni cambia datos.',
          'bottom',
          'start'
        ),
        createStep(
          ['[data-guide="nav-inicio"]'],
          'Punto de partida',
          'Usa Inicio para volver al punto de partida y localizar los accesos principales disponibles para tu perfil.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-solicitar-certificado"]'],
          'Tu paz y salvo, paso a paso',
          'Consulta tu estado frente a los laboratorios y sigue el flujo de verificación para obtener el certificado que corresponde a tu perfil. Revisa el resultado y cualquier requisito pendiente antes de continuar.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-monitoreo"]'],
          'El pulso de la operación',
          'Consulta los indicadores operativos disponibles para tu rol. Usa los filtros y el detalle de cada sección para identificar pendientes y decidir qué gestión requiere seguimiento.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-hojas-vida-monitoreo"]'],
          'Seguimiento técnico de los equipos',
          'Revisa indicadores de hojas de vida y mantenimientos para detectar equipos con actividades pendientes o próximas. Abre el registro correspondiente para consultar su detalle.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-registro"]'],
          'Personas y roles, en orden',
          'Este módulo concentra el registro de los perfiles que participan en la operación. Elige el tipo de persona, completa sus datos y verifica su alcance antes de guardar.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-registro-coordinadores"]'],
          'Coordinación con alcance claro',
          'Registra o actualiza coordinadores y define las facultades bajo su responsabilidad. Ese alcance determina qué laboratorios y gestiones podrán consultar.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-registro-laboratoristas"]'],
          'Equipo de laboratorio',
          'Registra laboratoristas y asígnales las UAL que atenderán. Comprueba las asignaciones antes de guardar, porque delimitan los laboratorios que verán en sus tareas diarias.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-registro-monitores"]'],
          'Monitores listos para apoyar',
          'Registra monitores vinculados a la operación de préstamos y prácticas. Asigna únicamente los laboratorios y permisos que necesitan para apoyar esos servicios.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-gestores-laboratorio"]'],
          'Gestión con mirada universitaria',
          'Registra o actualiza gestores de laboratorio, responsables de apoyar la operación con alcance institucional. Revisa el rol asignado antes de habilitar la cuenta.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-registro-admin"]'],
          'Accesos administrativos',
          'Crea o consulta cuentas administradoras para las personas autorizadas a configurar y supervisar la plataforma. Este perfil puede afectar accesos de otros usuarios.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-consulta-control"]'],
          'Encuentra la información clave',
          'Reúne consultas de personas, certificados, sanciones, estructura institucional y trazabilidad. Entra al submódulo correspondiente para buscar o verificar información sin iniciar un registro nuevo.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-certificados"]'],
          'Certificados bajo control',
          'Busca los registros relacionados con certificados y revisa sus datos antes de atender una consulta. Si necesitas verificar una persona, usa el submódulo de Paz y Salvos correspondiente.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-consulta-masiva"]'],
          'De una consulta a una vista completa',
          'Ingresa varios documentos separados por coma para consultar sus registros en una sola operación. La pantalla muestra el avance y el resultado de cada consulta; revisa los datos antes de continuar con cada caso.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-coordinadores-registrados"]'],
          'Coordinadores registrados',
          'Consulta los coordinadores registrados y la información asociada a su responsabilidad. Usa esta vista para confirmar a quién corresponde una gestión antes de escalarla.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-estudiantes-docentes-registrados"]'],
          'Comunidad académica',
          'Busca estudiantes y docentes registrados para comprobar sus datos de identificación y perfil antes de atender solicitudes o verificaciones.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-laboratoristas-registrados"]'],
          'Laboratoristas registrados',
          'Consulta las cuentas de laboratoristas y sus datos de referencia. Verifica sus asignaciones cuando necesites confirmar quién atiende una UAL.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-monitores-registrados"]'],
          'Monitores registrados',
          'Revisa los monitores registrados y sus datos para identificar quiénes pueden apoyar las actividades de los laboratorios.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-facultades-ual"]'],
          'El mapa institucional',
          'Consulta y administra la relación entre facultades y unidades académicas de laboratorio (UAL). Mantén esta estructura coherente con las asignaciones y filtros usados por los demás módulos.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-logs"]'],
          'Trazabilidad cuando importa',
          'Busca eventos registrados para identificar qué acción ocurrió y cuándo. Usa la trazabilidad como apoyo de seguimiento; los cambios operativos deben hacerse desde su módulo de origen.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-sanciones"]'],
          'Una ruta clara para las sanciones',
          'Elige entre consultar casos, registrar sanciones o atender reclamaciones. Cada submódulo tiene un flujo distinto; confirma primero la persona y el laboratorio involucrados.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-mis-sanciones"]'],
          'Consulta tus sanciones',
          'Revisa desde tu cuenta las sanciones asociadas a tu perfil y su estado. Si tienes dudas sobre un registro, usa el canal de reclamaciones disponible en tu menú.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-listado-sanciones"]'],
          'Panorama de sanciones',
          'Filtra los registros existentes por los datos disponibles y revisa su estado para localizar un caso. Esta vista es de consulta; usa el submódulo de registro si necesitas crear una sanción.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-sanciones-estudiantes"]'],
          'Consulta de sanciones de estudiantes',
          'Busca al estudiante por documento, confirma su identidad y revisa sus sanciones de laboratorio antes de registrar una novedad. Si eres administrador, “Otras multas SGA” permite consultar conceptos externos al catálogo de laboratorio.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-sanciones-docentes"]'],
          'Consulta de sanciones de docentes',
          'Busca al docente y confirma sus datos antes de consultar o registrar una sanción. Usa este flujo para mantener separados los casos de docentes y los de estudiantes.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-reclamaciones"]'],
          'Reclamaciones, de principio a fin',
          'Revisa las reclamaciones recibidas, su estado y la información aportada. Atiende los casos pendientes desde su registro y conserva el seguimiento de la respuesta.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-paz-y-salvos"]'],
          'Antes de emitir, verifica',
          'Verifica primero el estado de la persona frente a los laboratorios. Puedes revisar estudiantes, docentes o procesar varios documentos; usa el resultado para determinar si el certificado puede generarse.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-verificar-estudiante"]'],
          'Verificación de estudiante',
          'Ingresa el documento del estudiante y revisa los registros que afectan su Paz y Salvo. Si el resultado lo permite, continúa con la generación del certificado desde esta misma ruta.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-verificar-docente"]'],
          'Verificación de docente',
          'Ingresa el documento del docente y consulta su estado frente a los laboratorios. Revisa las observaciones antes de generar o entregar el certificado.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-generar-pys-masivo"]'],
          'Paz y salvos, en lote',
          'Pega hasta 50 documentos o códigos separados por coma para procesarlos en una sola consulta. Revisa el resultado individual de cada persona antes de usarlo para continuar un trámite.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-administracion"]'],
          'Herramientas para la gestión diaria',
          'Aquí se agrupan las tareas operativas de sanciones disponibles para tu perfil. Abre el submódulo de estudiantes o docentes según el caso que debas atender.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-configuracion"]'],
          'La plataforma, a tu medida',
          'Reúne la configuración de roles, permisos, catálogos y calendarios. Antes de guardar cambios, confirma su alcance porque pueden afectar el acceso y la operación de otros usuarios.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-roles"]'],
          'Roles y responsabilidades',
          'Administra los roles que representan funciones dentro de MiLab. Asigna permisos acordes con las responsabilidades reales y revisa el resultado antes de habilitarlos.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-permisos-menus"]'],
          'Cada perfil, sus herramientas',
          'Define qué menús y acciones puede ver o usar cada rol. Ajusta solo los permisos necesarios y comprueba el menú resultante con un perfil autorizado.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-catalogo-sanciones"]'],
          'Un catálogo consistente',
          'Administra los conceptos disponibles al registrar sanciones. Los cambios se aplican a nuevos registros; el historial conserva la descripción guardada en cada caso.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-esquema-bd"]'],
          'Conoce la estructura de MiLab',
          'Consulta las tablas y relaciones del esquema de MiLab para entender cómo se organiza la información. Esta herramienta es de lectura y no modifica la base de datos.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-configuracion-festivos"]'],
          'Calendario de días festivos',
          'Consulta y actualiza los festivos colombianos que MiLab usa como referencia al organizar actividades. Verifica el año y la fecha antes de guardar cambios.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-configuracion-periodo"]'],
          'Período académico',
          'Define o revisa el período académico vigente para mantener coordinadas las actividades que dependen del calendario institucional. Confirma las fechas antes de activarlo.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-inventarios"]'],
          'Inventario, con trazabilidad',
          'Aquí se administran los bienes, las cargas por revisar, las conciliaciones con ARKA y las hojas de vida. Entra al submódulo que corresponda al tipo de actualización que necesitas realizar.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-inventario-gestion"]'],
          'Gestión del inventario',
          'Busca y actualiza los bienes registrados o prepara una carga de inventario. Revisa la vista previa y los identificadores antes de confirmar para evitar duplicados o asignaciones incorrectas.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-inventario-aprobaciones"]'],
          'Aprobaciones de inventario',
          'Abre las cargas pendientes, valida sus filas y observaciones y decide si corresponde aprobarlas o devolverlas. La aprobación incorpora los registros aceptados al inventario disponible.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-inventario-arka"]'],
          'Conciliación con ARKA',
          'Compara la información de inventario de ARKA con los registros de MiLab. Usa las diferencias encontradas para revisar los datos antes de completar la conciliación.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos"]'],
          'Préstamos y prácticas, conectados',
          'Este módulo acompaña el ciclo de los equipos y las prácticas: consulta de disponibilidad, solicitudes, decisiones, entrega, devolución y seguimiento. Elige el submódulo según tu rol en cada etapa.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-prestamos-firma"]'],
          'Firma del coordinador',
          'Registra o actualiza la firma institucional que se incorpora en los comprobantes y reglamentos del módulo de Préstamos. Revisa la vista previa y guarda una firma legible.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-inventario"]'],
          'Inventario para préstamos',
          'Consulta los recursos registrados para identificar qué equipos pueden solicitarse. La disponibilidad que ves depende del inventario activo y de las fechas seleccionadas.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-equipos"]'],
          'Equipos',
          'Consulta las fichas del catálogo de equipos y sus datos operativos. Usa esta referencia para identificar el equipo correcto antes de solicitarlo o gestionarlo.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-solicitar-equipo"]'],
          'Solicitar equipo',
          'Selecciona el equipo y las fechas de uso, completa la información solicitada y envía la solicitud. Después podrás seguir su estado en “Mis solicitudes”.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-mis-solicitudes"]'],
          'Mis solicitudes',
          'Consulta las solicitudes que enviaste, su estado y los datos del préstamo. Si una solicitud requiere información o una acción tuya, revisa el detalle antes de responder.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-gestion-solicitudes"]'],
          'Gestión de solicitudes',
          'Revisa las solicitudes asignadas a tu alcance, valida disponibilidad y datos de uso y registra la decisión correspondiente. Las solicitudes aprobadas continúan al flujo de entrega.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-entrega-devolucion"]'],
          'Entrega y devolución',
          'Registra la entrega del equipo y verifica su estado al momento de salida; al retorno, documenta la devolución y cualquier novedad observada para conservar la trazabilidad.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-incidencias"]'],
          'Incidencias',
          'Consulta las incidencias reportadas y registra la información necesaria para su seguimiento. Incluye una descripción concreta del problema y actualiza el caso según las opciones habilitadas para tu rol.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-solicitar-practica"]'],
          'Reserva una práctica',
          'Selecciona el tipo de práctica, el espacio y el horario disponible; completa los datos de la actividad y envía la solicitud para que pueda revisarse.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-mis-practicas"]'],
          'Mis prácticas',
          'Consulta las prácticas que solicitaste, sus fechas y estado. Abre el detalle para revisar las condiciones de la reserva y las acciones disponibles para tu solicitud.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-gestion-practicas"]'],
          'Gestión de prácticas',
          'Revisa las solicitudes de práctica dentro de tu alcance y gestiona su avance. Usa el detalle para confirmar horario, espacio y condiciones antes de registrar una decisión.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-salas"]'],
          'Salas',
          'Consulta y administra los espacios y sus horarios disponibles para las actividades. Mantén actualizada la capacidad y la disponibilidad antes de que se soliciten reservas.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-reportes"]'],
          'Reportes',
          'Genera el reporte de gestión del laboratorista por período o histórico y el reporte de estado de un laboratorio. Los resultados se descargan en PDF y se limitan según el rol y el alcance del usuario.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-auditoria"]'],
          'Auditoría',
          'Consulta los eventos de Préstamos registrados para dar soporte y reconstruir el avance de una gestión. Filtra los resultados con los datos disponibles y usa el detalle del evento como referencia.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-parametrizaciones"]'],
          'Parametrizaciones',
          'Define los límites mensuales de horas para préstamos de equipos y prácticas libres. El valor 0 significa que no hay límite; confirma el efecto antes de guardar, porque se aplica a solicitudes futuras.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-prestamos-configuracion-practicas"]'],
          'Configuración de prácticas',
          'Ajusta las reglas de reserva —anticipación, cancelación, cupos e inasistencia— y los campos adicionales que se solicitan para las prácticas de cada laboratorio. Verifica la facultad y la UAL seleccionadas antes de guardar.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-hojas-vida-mantenimientos"]'],
          'La historia de cada equipo',
          'Abre la hoja de vida de un equipo para consultar su información técnica e historial. Desde sus opciones relacionadas puedes registrar, programar y revisar mantenimientos y sus alertas.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-capacitacion"]'],
          'Aprender también es parte del laboratorio',
          'Capacitación reúne el catálogo de cursos, su relación con equipos, la programación de sesiones y la consulta de tus inscripciones y certificados.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-capacitacion-cursos"]'],
          'Diseña la formación',
          'Crea o actualiza la ficha de un curso con su objetivo, descripción y requisitos. Una ficha clara permite que las personas identifiquen si la capacitación responde a sus necesidades.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-capacitacion-asociacion-equipos"]'],
          'Cursos conectados con equipos',
          'Relaciona cada curso con los equipos que se utilizarán en la formación. Verifica que la asociación corresponda al contenido y a la práctica prevista.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-capacitacion-gestion"]'],
          'De curso a experiencia',
          'Programa las sesiones de los cursos y administra inscripciones, asistencia y resultados. Usa esta vista para dar seguimiento a la ejecución y consultar sus evidencias.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-capacitacion-mis"]'],
          'Tu ruta de aprendizaje',
          'Consulta las capacitaciones disponibles, revisa tus inscripciones y sigue el estado de cada sesión. Al completar los requisitos, vuelve aquí para consultar las certificaciones emitidas.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="mis-cursos"]'],
          'Cursos certificados',
          'Consulta desde tu menú personal los cursos certificados asociados a tu perfil. Usa esta vista para revisar los cursos que ya completaste y sus constancias.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-encuentros"]'],
          'Encuentros que dejan huella',
          'Encuentros permite organizar actividades y experiencias de proyección, gestionar su participación y dar seguimiento a la asistencia y los reconocimientos asociados.',
          'bottom',
          'center'
        ),
        createStep(
          ['[data-guide="nav-gestionar-encuentros"]'],
          'Coordina cada encuentro',
          'Crea o actualiza la información del encuentro, incluida su imagen y plantilla, y administra participantes y asistencia. Usa el detalle del evento para revisar sus resultados y certificados.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="nav-mis-logros"]'],
          'Tus logros, siempre a mano',
          'Revisa las medallas y reconocimientos asociados a tu participación en encuentros. Abre cada elemento para consultar la actividad que lo originó.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="account-menu"]'],
          'Tu espacio personal',
          'Abre este menú para consultar tu perfil, las opciones de cuenta y, cuando corresponda, información personal como el uso mensual o tus sanciones.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="help-manuals"]'],
          'Ayuda cuando la necesites',
          'Desde aquí puedes reiniciar el recorrido guiado o abrir los manuales disponibles para tu perfil. Usa los manuales cuando necesites instrucciones detalladas de un trámite.',
          'right',
          'start'
        ),
        createStep(
          ['[data-guide="logout-action"]'],
          'Cierra tu sesión con seguridad',
          'Usa esta opción para cerrar tu sesión cuando termines. Si compartes el equipo, confirma la salida antes de dejarlo.',
          'right',
          'start'
        ),
        createStep(
          ['.app-frame', '.dashboard-page', '.app-page-shell', '.container'],
          'Tu área de trabajo',
          'Al abrir un acceso, su contenido aparece aquí. Revisa el título y las indicaciones de la página, completa los campos requeridos y confirma los resultados antes de salir.',
          'top',
          'center'
        ),
      ];

      return candidateSteps
        .map(function (step) {
          const element = resolveStepElement(step.selectors);

          if (!element || !step.popover.title.trim() || !step.popover.description.trim()) {
            return null;
          }

          const module = resolveGuideModule(element);
          if (moduleId && module !== moduleId) {
            return null;
          }

          return {
            element,
            module,
            popover: step.popover,
          };
        })
        .filter(Boolean);
    }

    function startGuide(options) {
      const settings = options || {};
      const forceGuide = Boolean(settings.force);

      if (!forceGuide && hasSeenGuide()) {
        return;
      }

      const expandedNavigationState = expandNavigationForGuide(settings.module);
      const steps = buildSteps(settings.module);

      if (steps.length === 0) {
        restoreNavigationAfterGuide(expandedNavigationState);
        return;
      }

      const driver = window.driver.js.driver({
        allowClose: true,
        showProgress: true,
        animate: true,
        overlayOpacity: 0.55,
        nextBtnText: 'Siguiente',
        prevBtnText: 'Anterior',
        doneBtnText: 'Finalizar',
        progressText: '{{current}} de {{total}}',
        steps,
        onHighlighted: function (element) {
          syncGuideDropdownForTarget(element, expandedNavigationState);
          scrollGuideTargetIntoView(element);
        },
        onDestroyStarted: function () {
          markGuideAsSeen();
          driver.destroy();
        },
        onDestroyed: function () {
          restoreNavigationAfterGuide(expandedNavigationState);
          if (settings.cleanUrl) {
            cleanTourParameter();
          }
        },
      });

      markGuideAsSeen();
      window.setTimeout(function () {
        driver.drive();
      }, settings.delay || 350);
    }

    function cleanTourParameter() {
      const url = new window.URL(window.location.href);
      url.searchParams.delete('tour');
      window.history.replaceState({}, document.title, url.toString());
    }

    function getAvailableGuideModules() {
      return Array.from(
        new Set(
          buildSteps()
            .map(function (step) {
              return step.module;
            })
            .filter(Boolean)
        )
      );
    }

    function getGuideModuleDescription(moduleId) {
      const moduleSteps = buildSteps(moduleId);
      return moduleSteps[0]?.popover.description || '';
    }

    let introModalInstance = null;
    let introSettings = null;
    let pendingGuideOptions = null;

    function showGuideIntro(options) {
      const modalElement = document.getElementById('milabTourIntroModal');
      const moduleSelect = modalElement?.querySelector('#milabTourModuleSelect');
      const moduleDescription = modalElement?.querySelector('#milabTourModuleDescription');
      const moduleButton = modalElement?.querySelector('[data-guide-start="module"]');
      const allButton = modalElement?.querySelector('[data-guide-start="all"]');

      if (
        !modalElement ||
        !moduleSelect ||
        !moduleDescription ||
        !moduleButton ||
        !allButton ||
        !window.bootstrap ||
        !window.bootstrap.Modal
      ) {
        startGuide({ ...(options || {}), force: true });
        return;
      }

      const modules = getAvailableGuideModules();
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Selecciona un módulo disponible';
      moduleSelect.replaceChildren(placeholder);

      modules.forEach(function (module) {
        const option = document.createElement('option');
        option.value = module;
        option.textContent = module;
        moduleSelect.appendChild(option);
      });

      moduleSelect.disabled = modules.length === 0;
      moduleButton.disabled = true;
      allButton.disabled = modules.length === 0;
      moduleDescription.textContent = '';

      if (!modalElement.hasAttribute('data-guide-intro-bound')) {
        modalElement.setAttribute('data-guide-intro-bound', 'true');

        moduleSelect.addEventListener('change', function () {
          moduleButton.disabled = !moduleSelect.value;
          moduleDescription.textContent = moduleSelect.value
            ? getGuideModuleDescription(moduleSelect.value)
            : '';
        });

        modalElement.addEventListener('click', function (event) {
          const actionButton = event.target.closest('[data-guide-start]');
          if (!actionButton) {
            return;
          }

          const mode = actionButton.getAttribute('data-guide-start');
          const moduleId = mode === 'module' ? moduleSelect.value : null;
          if (mode === 'module' && !moduleId) {
            return;
          }

          event.preventDefault();
          pendingGuideOptions = {
            force: true,
            module: moduleId,
            cleanUrl: Boolean(introSettings && introSettings.cleanUrl),
            delay: (introSettings && introSettings.delay) || 350,
          };
          introModalInstance.hide();
        });

        modalElement.addEventListener('hidden.bs.modal', function () {
          const guideOptions = pendingGuideOptions;
          const settings = introSettings || {};
          pendingGuideOptions = null;
          introSettings = null;

          if (guideOptions) {
            startGuide(guideOptions);
            return;
          }

          markGuideAsSeen();
          if (settings.cleanUrl) {
            cleanTourParameter();
          }
        });
      }

      introSettings = options || {};
      introModalInstance = window.bootstrap.Modal.getOrCreateInstance(modalElement);
      introModalInstance.show();
    }

    window.MiLabGuide = {
      start: showGuideIntro,
      run: startGuide,
    };

    document.addEventListener('click', function (event) {
      const trigger = event.target.closest?.('[data-guide-restart="true"]');

      if (!trigger) {
        return;
      }

      event.preventDefault();
      showGuideIntro({ force: true, delay: 120 });
    });

    if (new window.URL(window.location.href).searchParams.get('tour') === '1') {
      showGuideIntro({ force: true, cleanUrl: true });
      return;
    }

    if (!hasSeenGuide()) {
      window.setTimeout(function () {
        showGuideIntro();
      }, 350);
    }
  }

  function initializeOatiLoadingIndicator() {
    const DEFAULT_MESSAGE = 'Consultando información en la OATI...';
    const DEFAULT_HINT =
      'El tiempo de espera depende de la respuesta del servicio externo, no de MILab.';
    let overlay = null;

    function buildOverlay() {
      const element = document.createElement('div');
      element.className =
        'position-fixed top-0 start-0 w-100 h-100 d-flex align-items-center justify-content-center bg-dark bg-opacity-50';
      element.style.zIndex = '4000';
      element.setAttribute('role', 'status');
      element.setAttribute('aria-live', 'polite');
      element.innerHTML =
        '<div class="bg-white rounded-3 shadow p-4 text-center" style="max-width: 22rem;">' +
        '<div class="spinner-border text-primary mb-3" aria-hidden="true"></div>' +
        '<p class="fw-semibold mb-1 text-dark" data-oati-loading-message></p>' +
        '<p class="text-muted small mb-0">' +
        DEFAULT_HINT +
        '</p>' +
        '</div>';
      document.body.appendChild(element);
      return element;
    }

    function showOverlay(message) {
      if (!overlay) {
        overlay = buildOverlay();
      }

      const messageElement = overlay.querySelector('[data-oati-loading-message]');
      if (messageElement) {
        messageElement.textContent = message || DEFAULT_MESSAGE;
      }

      overlay.classList.remove('d-none');
    }

    document.addEventListener('submit', function (event) {
      const form = event.target;

      if (!form || form.getAttribute('data-oati-loading') !== 'true' || event.defaultPrevented) {
        return;
      }

      showOverlay(form.getAttribute('data-oati-loading-message'));
      const submitButtons = Array.from(form.querySelectorAll('button[type="submit"]'));
      if (submitButtons.includes(event.submitter) && !event.submitter.disabled) {
        window.MiLabSubmitLock.preserveSubmitter(form, event.submitter);
      }
      submitButtons.forEach(function (button) {
        button.disabled = true;
      });
    });
  }

  function initializeSingleSubmitGuard() {
    document.addEventListener('submit', function (event) {
      const form = event.target;

      if (!form || form.getAttribute('data-submit-once') !== 'true' || event.defaultPrevented) {
        return;
      }

      if (form.dataset.isSubmitting === 'true') {
        event.preventDefault();
        return;
      }

      form.dataset.isSubmitting = 'true';
      form.setAttribute('aria-busy', 'true');

      const submitButtons = Array.from(
        form.querySelectorAll('button[type="submit"], input[type="submit"]')
      );
      const submitter =
        event.submitter && submitButtons.includes(event.submitter) ? event.submitter : null;

      if (submitter && !submitter.disabled) {
        window.MiLabSubmitLock.preserveSubmitter(form, submitter);
      }
      submitButtons.forEach(function (button) {
        button.disabled = true;
      });

      if (submitter && submitter.tagName === 'BUTTON') {
        const loadingLabel = submitter.getAttribute('data-submit-loading-label') || 'Procesando...';
        submitter.dataset.originalLabel = submitter.innerHTML;
        submitter.innerHTML = loadingLabel;
      }

      if (submitter && submitter.tagName === 'INPUT') {
        const loadingLabel = submitter.getAttribute('data-submit-loading-label') || 'Procesando...';
        submitter.dataset.originalLabel = submitter.value;
        submitter.value = loadingLabel;
      }
    });
  }

  $(document).ready(function () {
    $(GRID_SELECTOR).each(initializeDataGrid);
    initializeStickyActionColumns();
    $('.ocultar-columna').hide();
    initializeLaboratorioCellToggle();
    initializeEmailEditor();
    initializeFirstVisitGuide();
    initializeOatiLoadingIndicator();
    initializeSingleSubmitGuard();
  });

  document.addEventListener('milab:initialize-data-grids', function (event) {
    const root = event.detail?.root || document;
    const tables = root.matches?.(GRID_SELECTOR)
      ? [root]
      : Array.from(root.querySelectorAll(GRID_SELECTOR));

    tables.forEach(initializeDataGrid);
    initializeStickyActionColumns();
  });

  document.addEventListener('shown.bs.tab', adjustTablesInTab);
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;

    const shouldRefreshSanctionActions = document.querySelector(
      '[data-sanction-person-actions-page="true"]'
    );
    const shouldRefreshDataGrid = document.querySelector(
      'table[data-grid-refresh-on-restore="true"]'
    );

    if (shouldRefreshSanctionActions || shouldRefreshDataGrid) window.location.reload();
  });
})(window, document);
