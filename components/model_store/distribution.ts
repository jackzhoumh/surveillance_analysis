import type {ModelSpec} from '../contracts/types';

// Remote model files come from the registry, never from restored settings.
// Repository and CI redistribution is checked independently by tools/model_git.py.
export function upstreamSource(model: Pick<ModelSpec, 'source' | 'digest' | 'byteLength'>) {
  if (
    !/^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/[a-f0-9]{40}\//.test(model.source) ||
    !/^[a-f0-9]{64}$/.test(model.digest) ||
    !model.byteLength
  )
    return undefined;
  return model.source;
}

// A parentless release cannot pin a URL to its own commit. The catalog pins
// the bytes and the ONNX pairing. Only these two public paths may use main.
const companionBase =
  'https://raw.githubusercontent.com/jackzhoumh/surveillance_analysis/main/components/analysis/detection/models/';

export function projectCompanion(
  model: Pick<ModelSpec, 'id' | 'quantization' | 'license' | 'digest' | 'liteRt'>,
) {
  const pair = model.liteRt;
  if (
    (model.id !== 'nanodet' && model.id !== 'yolox-s') ||
    model.quantization !== 'fp32' ||
    model.license !== 'Apache-2.0' ||
    !pair ||
    pair.filename !== model.id + '.tflite' ||
    pair.source !== companionBase + pair.filename ||
    pair.onnxDigest !== model.digest ||
    !/^[a-f0-9]{64}$/.test(model.digest) ||
    !/^[a-f0-9]{64}$/.test(pair.digest) ||
    !Number.isSafeInteger(pair.byteLength) ||
    pair.byteLength <= 0
  )
    return undefined;
  return pair.source;
}
