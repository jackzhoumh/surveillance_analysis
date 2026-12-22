/** Only the SHA-512 of four ordered, serialized nodes is distributed.
 * The markers below exist solely in the canonical input to the page digest.
 * They are never accepted as substitutes for actual preview nodes. */
export const previewDigest = '5373bb78ffe8163cc380bea2a5496e203a2863b346bca1fe7b1c651006b728cdd6cd572b2f6aacecdcf95447854042fd143d70884789fc44667b0b415a518df5';
export const host = {
  head: '<!--feishu-head-v4:' + previewDigest + '-->',
  print: '<!--feishu-print-v4-->',
} as const;

/** Capture the exact host and application in one synchronous operation. */
export function capturePreview(doc: Document) {
  const {documentElement: root, head, body} = doc;
  const [policy, script, style] = Array.from(head.childNodes);
  const print = head.nextSibling;
  if (
    root.firstChild !== head || !(policy instanceof HTMLMetaElement) ||
    policy.httpEquiv.toLowerCase() !== 'content-security-policy' ||
    !(script instanceof HTMLScriptElement) || !(style instanceof HTMLStyleElement) ||
    !(print instanceof HTMLStyleElement) || print.nextSibling !== body
  ) throw Error('飞书预览结构不匹配');

  // Attribute order can vary on the host CSP. Keep every attribute and value.
  const ordered = doc.createElement('meta');
  for (const name of policy.getAttributeNames().sort())
    ordered.setAttribute(name, policy.getAttribute(name)!);
  const parts = [ordered.outerHTML, script.outerHTML, style.outerHTML, print.outerHTML];
  const injected = policy.outerHTML + parts[1] + parts[2];
  const prefix = '<html lang="zh-CN"><head>';
  const html = root.outerHTML;
  const offset = '<html lang="zh-CN">'.length + head.outerHTML.length;
  if (!html.startsWith(prefix + injected) || !html.startsWith(parts[3] + '<body>', offset))
    throw Error('飞书预览节点位置不匹配');
  const snapshot = prefix + host.head + html.slice(prefix.length + injected.length, offset) +
    host.print + html.slice(offset + parts[3].length);
  return {snapshot, proof: JSON.stringify(parts)};
}
