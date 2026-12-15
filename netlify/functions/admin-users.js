const { createEndpoint } = require('../../lib/http');
const { handleAdminUsers } = require('../../lib/handlers/adminHandlers');
exports.handler = createEndpoint(handleAdminUsers);
