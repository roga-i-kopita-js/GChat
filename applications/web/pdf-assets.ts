import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import type { Plugin } from 'vite';

/** Keep all PDF decoding resources on the application origin in both deployments. */
export function pdfAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const files = new Map<string, string>();

  return {
    name: 'gchat-pdf-assets',
    async buildStart() {
      for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        for (const name of await readdir(join(root, dir))) {
          if (/\.(bcmap|pfb|ttf|wasm|icc|js)$/.test(name) || name.startsWith('LICENSE')) {
            files.set(`${dir}/${name}`, join(root, dir, name));
          }
        }
      }
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const match = req.url?.match(/\/pdf-assets\/([^?]+)(?:\?.*)?$/);
        const path = match && files.get(match[1]);

        if (!path) {
          next();

          return;
        }

        try {
          const body = await readFile(path);

          let type = 'application/octet-stream';

          if (path.endsWith('.wasm')) {
            type = 'application/wasm';
          } else if (path.endsWith('.js')) {
            type = 'application/javascript';
          }

          res.setHeader('Content-Type', type);
          res.end(body);
        } catch {
          next();
        }
      });
    },
    async generateBundle() {
      for (const [name, path] of files) {
        const source = await readFile(path);

        this.emitFile({ type: 'asset', fileName: `pdf-assets/${name}`, source });
      }
    },
  };
}
