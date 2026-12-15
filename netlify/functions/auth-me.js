const { createEndpoint } = require('../../lib/http');
const { handleMe } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleMe);
