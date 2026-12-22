import JavascriptObfuscator from 'javascript-obfuscator';
import {Container} from 'inversify';
import {parse} from 'acorn';
import postcss from 'postcss';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';

// Inversify 8 made synchronous methods the default. The obfuscator's Node entry still calls the v7 names.
Container.prototype.loadSync ??= Container.prototype.load;
Container.prototype.unbindAllSync ??= Container.prototype.unbindAll;
const hash = (text) => createHash('sha256').update(text).digest('hex');
export function obfuscate(code, id) {
  return JavascriptObfuscator.obfuscate(code, {
    target: 'browser',
    compact: true,
    seed: hash(code),
    identifiersPrefix: 'j' + hash(id).slice(0, 8),
    renameGlobals: false,
    renameProperties: false,
    ignoreImports: true,
    sourceMap: false,
    stringArray: true,
    stringArrayThreshold: 0.55,
    stringArrayRotate: false,
    stringArrayShuffle: false,
    controlFlowFlattening: false,
    deadCodeInjection: false,
    selfDefending: false,
    debugProtection: false,
    disableConsoleOutput: false,
    log: false,
  }).getObfuscatedCode();
}
const stylefile = 'analyzer/webui/workbench.css';
const token = /\.([a-zA-Z_][\w-]*)/g;
const css = postcss.parse(readFileSync(stylefile, 'utf8'));
const names = new Set();
css.walkRules((rule) => {
  for (const [, name] of rule.selector.matchAll(token))
    if (!name.startsWith('ant-') && !name.startsWith('css-')) names.add(name);
});
export const domNames = Object.fromEntries(
  [...names].sort().map((n) => [n, 's' + hash(n).slice(0, 10)]),
);
if (Object.keys(domNames).length !== new Set(Object.values(domNames)).size)
  throw Error('DOM name collision');
const selector = (s) => s.replace(token, (full, n) => (domNames[n] ? '.' + domNames[n] : full));
const classes = (s) => s.replace(/\S+/g, (n) => domNames[n] ?? n);
function translate(source) {
  const edits = [];
  let usesMapper = false;
  function visit(n) {
    if (!n || typeof n !== 'object') return;
    if (
      n.type === 'Property' &&
      ['className', 'popupClassName'].includes(n.key.name ?? n.key.value)
    ) {
      const v = n.value;
      if (typeof v.value === 'string')
        edits.push([v.start, v.end, JSON.stringify(classes(v.value))]);
      else {
        edits.push([v.start, v.start, '__deskDom('], [v.end, v.end, ')']);
        usesMapper = true;
      }
      return;
    }
    if (n.type === 'Literal' && typeof n.value === 'string' && /^[.#]/.test(n.value)) {
      const mapped = selector(n.value);
      if (mapped !== n.value) edits.push([n.start, n.end, JSON.stringify(mapped)]);
    }
    for (const child of Object.values(n))
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
  }
  visit(parse(source, {ecmaVersion: 'latest', sourceType: 'module'}));
  let output = source;
  for (const [a, b, replacement] of edits.sort((x, y) => y[0] - x[0]))
    output = output.slice(0, a) + replacement + output.slice(b);
  if (usesMapper)
    output +=
      '\nfunction __deskDom(s){return typeof s==="string"?s.replace(/\\S+/g,n=>__deskNames[n]??n):s}const __deskNames=' +
      JSON.stringify(domNames) +
      ';';
  return output;
}
export function protectionPlugins() {
  return [
    {
      name: 'private-styles',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/' + stylefile)) {
          const sheet = postcss.parse(code);
          sheet.walkRules((r) => {
            r.selector = selector(r.selector);
          });
          return sheet.toString();
        }
      },
    },
    {
      name: 'private-javascript',
      enforce: 'post',
      transform(code, id) {
        const file = path.relative(process.cwd(), id).replaceAll('\\', '/');
        if (
          !/^(?:analyzer|components|base|ui|media|config)\//.test(file) ||
          !/\.([tm]s[x]?|js[x]?)$/.test(file) ||
          file.includes('/native/') ||
          file.includes('/test/')
        )
          return;
        const js = /^(ui\/|analyzer\/webui\/)/.test(file) ? translate(code) : code;
        return {code: obfuscate(js, file), map: null};
      },
    },
  ];
}
