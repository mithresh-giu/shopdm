const { createEndpoint } = require('../../lib/http');
exports.handler = createEndpoint(require('../../lib/sessions').handleRefresh);
