const http = require('http');
const net = require('net');

// Starts the app on a random port.
function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, port: server.address().port }));
  });
}

function close(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

// Sends a raw GET and reports the declared Content-Length and the number of body
// bytes that actually arrived. HTTP client libraries hide a body that is longer
// than Content-Length, so this reads the socket directly.
function rawGet(port, path, waitMs = 700) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    socket.on('data', (d) => { buf = Buffer.concat([buf, d]); });
    socket.write(`GET ${path} HTTP/1.1\r\nHost: test\r\nConnection: keep-alive\r\n\r\n`);
    setTimeout(() => {
      socket.destroy();
      const end = buf.indexOf('\r\n\r\n');
      const head = buf.subarray(0, end).toString();
      const match = /content-length: (\d+)/i.exec(head);
      resolve({ declared: match ? Number(match[1]) : null, actual: buf.length - end - 4, status: Number(head.split(' ')[1]) });
    }, waitMs);
  });
}

// Opens a GET and stops reading after the headers, so the server stays busy with it.
function hold(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ port, path, agent: false }, (res) => {
      res.pause();
      resolve({ status: res.statusCode, release: () => req.destroy() });
    });
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { listen, close, rawGet, hold, sleep };
