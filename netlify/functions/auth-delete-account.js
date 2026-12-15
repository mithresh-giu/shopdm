const { createEndpoint } = require('../../lib/http');
const { handleDeleteAccount } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleDeleteAccount);
