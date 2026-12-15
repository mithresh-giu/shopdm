const { createEndpoint } = require('../../lib/http');
const { handleClaimAdmin } = require('../../lib/handlers/adminHandlers');
exports.handler = createEndpoint(handleClaimAdmin);
