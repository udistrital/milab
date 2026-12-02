/* global window, document */

(function () {
  const widget = document.getElementById('studentNotifications');
  if (!widget) return;

  const endpoint = widget.dataset.endpoint;
  const storageKey = widget.dataset.storageKey;
  const badge = document.getElementById('studentNotificationsCount');
  const list = document.getElementById('studentNotificationsList');
  const markReadButton = document.getElementById('studentNotificationsMarkRead');
  const inMemoryReadKeys = new Set();
  let notifications = [];
  let readKeys = loadReadKeys();

  function loadReadKeys() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : []);
    } catch (error) {
      console.error('No fue posible leer el estado de notificaciones:', error);
      return inMemoryReadKeys;
    }
  }

  function persistReadKeys() {
    try {
      const keys = [...readKeys].slice(-500);
      window.localStorage.setItem(storageKey, JSON.stringify(keys));
      readKeys = new Set(keys);
    } catch (error) {
      console.error('No fue posible guardar el estado de notificaciones:', error);
    }
  }

  function isRead(notification) {
    return readKeys.has(notification.key);
  }

  function formatDate(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('es-CO', {
      timeZone: 'America/Bogota',
      dateStyle: 'short',
      timeStyle: 'short',
    });
  }

  function createNotificationElement(notification) {
    const item = document.createElement('a');
    const destination = new URL(
      notification.href || '/milab/prestamos/mis-solicitudes',
      window.location.origin
    );
    item.href =
      destination.origin === window.location.origin && destination.pathname.startsWith('/milab/')
        ? `${destination.pathname}${destination.search}${destination.hash}`
        : '/milab/prestamos/mis-solicitudes';
    item.className = `app-student-notification${isRead(notification) ? '' : ' is-unread'}`;
    item.addEventListener('click', function () {
      readKeys.add(notification.key);
      persistReadKeys();
    });

    const title = document.createElement('strong');
    title.className = 'app-student-notification-title';
    title.textContent = notification.title || 'Actualización de solicitud';
    item.appendChild(title);

    const message = document.createElement('span');
    message.className = 'app-student-notification-message';
    message.textContent = notification.message || '';
    item.appendChild(message);

    const date = formatDate(notification.createdAt);
    if (date) {
      const timestamp = document.createElement('time');
      timestamp.className = 'app-student-notification-date';
      timestamp.dateTime = notification.createdAt;
      timestamp.textContent = date;
      item.appendChild(timestamp);
    }

    return item;
  }

  function render() {
    const unreadCount = notifications.filter((notification) => !isRead(notification)).length;
    badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
    badge.classList.toggle('d-none', unreadCount === 0);
    badge.setAttribute('aria-label', `${unreadCount} notificaciones sin leer`);

    list.replaceChildren();
    if (!notifications.length) {
      const emptyState = document.createElement('p');
      emptyState.className = 'text-body-secondary small mb-0 px-3 py-3';
      emptyState.textContent = 'No tienes novedades pendientes.';
      list.appendChild(emptyState);
      return;
    }

    notifications.slice(0, 20).forEach((notification) => {
      list.appendChild(createNotificationElement(notification));
    });
    if (notifications.length > 20) {
      const more = document.createElement('p');
      more.className = 'text-body-secondary small mb-0 px-3 py-2';
      more.textContent = `Se muestran las 20 más recientes de ${notifications.length}.`;
      list.appendChild(more);
    }
  }

  async function refresh() {
    try {
      const response = await fetch(endpoint, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      const payload = await response.json();
      if (!response.ok || !payload.success || !Array.isArray(payload.notifications)) {
        throw new Error(payload.message || 'No fue posible consultar las notificaciones.');
      }

      notifications = payload.notifications.filter(
        (notification) =>
          notification &&
          typeof notification.key === 'string' &&
          typeof notification.href === 'string'
      );
      render();
    } catch (error) {
      console.error('Error actualizando notificaciones del estudiante:', error);
      if (!notifications.length) {
        list.textContent =
          'No fue posible cargar las notificaciones. Intenta actualizar la página.';
      }
    }
  }

  markReadButton?.addEventListener('click', function () {
    notifications.forEach((notification) => readKeys.add(notification.key));
    persistReadKeys();
    render();
  });

  refresh();
  window.setInterval(function () {
    if (document.visibilityState === 'visible') refresh();
  }, 15000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') refresh();
  });
})();
