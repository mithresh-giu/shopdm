const { createEndpoint } = require('../../lib/http');
const { handleAdminUserAction } = require('../../lib/handlers/adminHandlers');
exports.handler = createEndpoint(handleAdminUserAction);
