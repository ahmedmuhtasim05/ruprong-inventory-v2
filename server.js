// Startup file for cPanel "Setup Node.js App" (Passenger/Phusion).
// cPanel sets PORT and starts this file with: node server.js
const http = require('http');
const next = require('next');

const dev = process.env.NODE_ENV !== 'production';
const hostname = '127.0.0.1';
const port = Number(process.env.PORT || 3000);

const app = next({ dev, dir: __dirname });
const handle = app.getRequestHandler();

const BASE_PATH = '/inventory';

app.prepare().then(() => {
  http.createServer((req, res) => {
    // Next expects req.url to include basePath. Ensure it is present whether
    // or not Passenger strips the mount URI before proxying to this server.
    if (req.url !== BASE_PATH && !req.url.startsWith(BASE_PATH + '/')) {
      req.url = BASE_PATH + (req.url.startsWith('/') ? req.url : '/' + req.url);
    }
    handle(req, res);
  }).listen(port, hostname, () => {
    console.log(`RupRong Inventory ready on http://${hostname}:${port}`);
  });
}).catch((err) => {
  console.error('Failed to start Next.js:', err);
  process.exit(1);
});
