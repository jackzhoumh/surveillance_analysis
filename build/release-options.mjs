import {parseArgs} from 'node:util';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
export async function options(args = process.argv.slice(2)) {
  const {values, tokens} = parseArgs({
    args,
    tokens: true,
    options: {
      'local-libmedia': {type: 'boolean'},
      'prompt-password': {type: 'boolean'},
      'password-stdin': {type: 'boolean'},
      'integrity-checks': {type: 'string'},
      compression: {type: 'string'},
      output: {type: 'string'},
      file: {type: 'string'},
    },
  });
  const keys = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(keys).size !== keys.length) throw Error('选项重复');
  const config = JSON.parse(
    await readFile(new URL('../config/protection.json', import.meta.url), 'utf8'),
  );
  const checks = (
    values['integrity-checks'] ??
    process.env.SURVEILLANCE_INTEGRITY_CHECKS ??
    config.integrity.checks.join(',')
  ).split(',');
  const order = ['full', 'feishu', 'kdocs'];
  if (
    !checks.length ||
    checks.some((k) => !order.includes(k)) ||
    new Set(checks).size !== checks.length
  )
    throw Error('完整性检查须为 full、feishu、kdocs 的非空组合');
  const compression = values.compression ?? 'mixed';
  if (!['mixed', 'gzip', 'xz'].includes(compression)) throw Error('压缩方案无效');
  if (values['prompt-password'] && values['password-stdin']) throw Error('请选择一个密码输入方式');
  let password = '';
  if (values['password-stdin']) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    password = bytes.toString('utf8').replace(/\r?\n$/, '');
    bytes.fill(0);
    chunks.forEach((c) => c.fill(0));
  } else if (values['prompt-password']) {
    if (!process.stdin.isTTY) throw Error('终端不可用，请使用 --password-stdin');
    const sink = new Writable({
      write(_s, _e, done) {
        done();
      },
    });
    const rl = createInterface({input: process.stdin, output: sink, terminal: true});
    try {
      process.stderr.write('启动密码（输入隐藏）：');
      password = await rl.question('');
      process.stderr.write('\n确认启动密码：');
      if (password !== (await rl.question(''))) throw Error('两次输入不一致');
    } finally {
      rl.close();
      process.stderr.write('\n');
    }
  }
  if (/[\r\n]/.test(password)) throw Error('启动密码必须能在单行密码框中输入');
  if (values['local-libmedia'] && values.output !== undefined)
    throw Error('Local libmedia builds have a fixed output under out/local-libmedia/.');
  return {
    localLibmedia: Boolean(values['local-libmedia']),
    checks: order.filter((k) => checks.includes(k)),
    compression,
    output: values['local-libmedia']
      ? 'out/local-libmedia/surveillance_analysis.html'
      : values.output,
    file: values.file,
    password,
  };
}
