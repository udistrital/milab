const subscribers = new Set();

const heartbeat = setInterval(() => {
  for (const subscriber of subscribers) {
    if (subscriber.response.destroyed || subscriber.response.writableEnded) {
      subscribers.delete(subscriber);
      continue;
    }

    try {
      subscriber.response.write(': keep-alive\n\n');
    } catch (error) {
      subscribers.delete(subscriber);
      console.error('No fue posible mantener la notificación en tiempo real:', error);
    }
  }
}, 25000);
heartbeat.unref();

function writeEvent(subscriber, eventName, payload) {
  if (subscriber.response.destroyed || subscriber.response.writableEnded) {
    subscribers.delete(subscriber);
    return;
  }

  try {
    subscriber.response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch (error) {
    subscribers.delete(subscriber);
    console.error('No fue posible enviar una notificación en tiempo real:', error);
  }
}

function subscribeIncomingRequestEvents(response, { unrestricted = false, ualIds = [] } = {}) {
  const subscriber = {
    response,
    unrestricted: Boolean(unrestricted),
    ualIds: new Set(ualIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)),
  };
  subscribers.add(subscriber);

  return function unsubscribe() {
    subscribers.delete(subscriber);
  };
}

function publishIncomingRequest({ ualId, type, requestId }) {
  const normalizedUalId = Number(ualId);
  if (
    !Number.isInteger(normalizedUalId) ||
    normalizedUalId < 1 ||
    !['prestamo', 'practica'].includes(type) ||
    !requestId
  ) {
    return;
  }

  const payload = {
    key: `${type}:${requestId}`,
    type,
  };

  for (const subscriber of subscribers) {
    if (subscriber.unrestricted || subscriber.ualIds.has(normalizedUalId)) {
      writeEvent(subscriber, 'request', payload);
    }
  }
}

module.exports = {
  publishIncomingRequest,
  subscribeIncomingRequestEvents,
};
