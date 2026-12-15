const { Readable } = require('node:stream');

// Exercise the same HTTP request listener in environments without TCP loopback.
function inProcessFetch(server) {
  return async (url, options) => {
    const request = new Request(url, options);
    const bytes = Buffer.from(await request.arrayBuffer());
    const req = Readable.from([bytes]);
    req.method = request.method;
    req.url = new URL(url).pathname + new URL(url).search;
    req.headers = Object.fromEntries(request.headers);
    req.headers.host = new URL(url).host;
    const headers = new Headers();
    return new Promise((resolve, reject) => {
      let status;
      const res = {
        setHeader(name, value) {
          for (const item of [value].flat()) headers.append(name, item);
        },
        writeHead(code, values) {
          status = code;
          for (const [key,value] of Object.entries(values || {})) this.setHeader(key,value);
        },
        end(body) {
          resolve(new Response(status === 204 ? null : body, {status, headers}));
        }
      };
      server.listeners('request')[0](req,res).catch(reject);
    });
  };
}
module.exports = { inProcessFetch };
