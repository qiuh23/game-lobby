import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE_FILES } from './build.mjs';

const ports = { cn: 4173, global: 4174 };
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const paths = new Map([['/', 'index.html'], ...SITE_FILES.map(file => ['/' + file, file])]);
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const [edition, argument, ...rest] = process.argv.slice(2);
const port = Number(argument ?? process.env.PORT ?? ports[edition]);
if (!Object.hasOwn(ports, edition) || rest.length || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw Error('Usage: preview-server.mjs <cn|global> [port]');
}

const directory = fileURLToPath(new URL('../dist/' + edition + '/', import.meta.url));
createServer(async (request, response) => {
  const file = paths.get(request.url.split('?', 1)[0]);
  if (file && ['GET', 'HEAD'].includes(request.method)) {
    try {
      const body = await readFile(resolve(directory, file));
      response.writeHead(200, { ...headers, 'Content-Type': types[extname(file)], 'Content-Length': body.length });
      response.end(request.method === 'HEAD' ? undefined : body);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        response.writeHead(500, headers).end();
        return;
      }
    }
  }
  response.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('Not found\n');
}).listen(port, '127.0.0.1', () => console.log('Lobby preview at http://127.0.0.1:' + port + '/'));
