// Fixed reference host markup is inert data for verification and browser-side resealing.
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
const bytes = gunzipSync(readFileSync(new URL('./fixtures/feishu-shell.json.gz', import.meta.url)));
const hash =
  'f2f054aa32893f2c6126795bc449886e10efd3f605437de3387e6251ba0e34253134a8d03a8029672d938fc3646055f941e0ca00fa2f6d7a0fe42ec0662457ae';
if (createHash('sha512').update(bytes).digest('hex') !== hash)
  throw Error('Unexpected host reference capture');
const [policy, guard, style, print] = JSON.parse(bytes).nodes;
function serialize([tag, attributes, children]) {
  const attr = attributes
    .map(
      ([name, value]) =>
        ' ' + name + '="' + value.replaceAll('&', '&amp;').replaceAll('"', '&quot;') + '"',
    )
    .join('');
  return '<' + tag + attr + '>' + (tag === 'meta' ? '' : children.join('') + '</' + tag + '>');
}
export const host = {
  head: [policy, guard, style].map(serialize).join(''),
  print: serialize(print),
  policy: policy[1].find(([k]) => k === 'content')[1],
};
