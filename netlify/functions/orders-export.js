const { createEndpoint } = require('../../lib/http');
const { handleExportOrdersCsv } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleExportOrdersCsv);
