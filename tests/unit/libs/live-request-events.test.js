const test = require('node:test');
const assert = require('node:assert/strict');
const {
  publishIncomingRequest,
  subscribeIncomingRequestEvents,
} = require('../../../src/libs/live-request-events');

function createResponse() {
  const chunks = [];
  return {
    chunks,
    destroyed: false,
    writableEnded: false,
    write(chunk) {
      chunks.push(chunk);
      return true;
    },
  };
}

test('live request events are sent only to subscribers scoped to the request laboratory', () => {
  const allowedResponse = createResponse();
  const unrelatedResponse = createResponse();
  const unsubscribeAllowed = subscribeIncomingRequestEvents(allowedResponse, { ualIds: [4] });
  const unsubscribeUnrelated = subscribeIncomingRequestEvents(unrelatedResponse, { ualIds: [5] });

  try {
    publishIncomingRequest({ ualId: 4, type: 'prestamo', requestId: 21 });

    assert.equal(allowedResponse.chunks.length, 1);
    assert.match(allowedResponse.chunks[0], /"key":"prestamo:21"/);
    assert.equal(unrelatedResponse.chunks.length, 0);
  } finally {
    unsubscribeAllowed();
    unsubscribeUnrelated();
  }
});

test('live request events ignore invalid request details and can broadcast to unrestricted subscribers', () => {
  const response = createResponse();
  const unsubscribe = subscribeIncomingRequestEvents(response, { unrestricted: true });

  try {
    publishIncomingRequest({ ualId: 0, type: 'prestamo', requestId: 21 });
    publishIncomingRequest({ ualId: 4, type: 'unknown', requestId: 21 });
    assert.equal(response.chunks.length, 0);

    publishIncomingRequest({ ualId: 4, type: 'practica', requestId: 32 });
    assert.equal(response.chunks.length, 1);
    assert.match(response.chunks[0], /"key":"practica:32"/);
  } finally {
    unsubscribe();
  }
});
