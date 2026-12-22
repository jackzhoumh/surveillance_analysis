import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {build} from 'vite';

// The downloaded report must work without the workbench or any external URL.
export async function reportTemplates() {
  const style = (await readFile('components/results/preview.css', 'utf8')).replace(/\s+/g, ' ');
  const license = await readFile('node_modules/@alttiri/base85/license', 'utf8');
  async function reader(use85) {
    const output = await build({
      configFile: false,
      publicDir: false,
      logLevel: 'error',
      define: {__USE_85__: String(use85)},
      build: {
        write: false,
        target: 'es2022',
        minify: true,
        reportCompressedSize: false,
        lib: {entry: 'components/results/preview.ts', name: 'EventPreview', formats: ['iife']},
      },
    });
    const chunks = [output]
      .flat()
      .flatMap((v) => v.output)
      .filter((v) => v.type === 'chunk');
    if (chunks.length !== 1) throw Error('Expected a single offline event reader');
    const script = ((use85 ? '/*! ' + license + ' */\n' : '') + chunks[0].code)
      .replace(/\r\n?/g, '\n')
      .replace(/<\/script/gi, '<\\/script');
    return {hash: createHash('sha256').update(script).digest('base64'), script};
  }
  return {style, b64: await reader(false), b85: await reader(true)};
}
