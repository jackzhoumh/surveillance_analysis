import type {ModelGroup, ModelQuantization, ModelSpec, Profile} from '../../../contracts/types';
import {groupCatalogModels} from '../../../model_store/catalog-sort';
import manifest from './catalog.json';
import verifiedPairs from './litert.json';
const pairs = new Map(
  (
    verifiedPairs as {
      id: string;
      onnx: string;
      digest: string;
      bytes: number;
      filename: string;
      source?: string;
    }[]
  ).map((v) => [
    v.onnx,
    {
      filename: v.filename,
      digest: v.digest,
      byteLength: v.bytes,
      onnxDigest: v.onnx,
      source: v.source,
    },
  ]),
);

export const COCO =
  'person,bicycle,car,motorcycle,airplane,bus,train,truck,boat,traffic light,fire hydrant,stop sign,parking meter,bench,bird,cat,dog,horse,sheep,cow,elephant,bear,zebra,giraffe,backpack,umbrella,handbag,tie,suitcase,frisbee,skis,snowboard,sports ball,kite,baseball bat,baseball glove,skateboard,surfboard,tennis racket,bottle,wine glass,cup,fork,knife,spoon,bowl,banana,apple,sandwich,orange,broccoli,carrot,hot dog,pizza,donut,cake,chair,couch,potted plant,bed,dining table,toilet,tv,laptop,mouse,remote,keyboard,cell phone,microwave,oven,toaster,sink,refrigerator,book,clock,vase,scissors,teddy bear,hair drier,toothbrush'.split(
    ',',
  );

export const COCO91 = [
  '',
  'person',
  'bicycle',
  'car',
  'motorcycle',
  'airplane',
  'bus',
  'train',
  'truck',
  'boat',
  'traffic light',
  'fire hydrant',
  '',
  'stop sign',
  'parking meter',
  'bench',
  'bird',
  'cat',
  'dog',
  'horse',
  'sheep',
  'cow',
  'elephant',
  'bear',
  'zebra',
  'giraffe',
  '',
  'backpack',
  'umbrella',
  '',
  '',
  'handbag',
  'tie',
  'suitcase',
  'frisbee',
  'skis',
  'snowboard',
  'sports ball',
  'kite',
  'baseball bat',
  'baseball glove',
  'skateboard',
  'surfboard',
  'tennis racket',
  'bottle',
  '',
  'wine glass',
  'cup',
  'fork',
  'knife',
  'spoon',
  'bowl',
  'banana',
  'apple',
  'sandwich',
  'orange',
  'broccoli',
  'carrot',
  'hot dog',
  'pizza',
  'donut',
  'cake',
  'chair',
  'couch',
  'potted plant',
  'bed',
  '',
  'dining table',
  '',
  '',
  'toilet',
  '',
  'tv',
  'laptop',
  'mouse',
  'remote',
  'keyboard',
  'cell phone',
  'microwave',
  'oven',
  'toaster',
  'sink',
  'refrigerator',
  '',
  'book',
  'clock',
  'vase',
  'scissors',
  'teddy bear',
  'hair drier',
  'toothbrush',
];

type ManifestRow = (typeof manifest)[number] & {
  normalizedBoxes?: boolean;
  ioDtype?: 'float32' | 'float16';
  labelSpace?: 'coco80' | 'coco91';
  resize?: 'letterbox' | 'stretch';
};

export const CATALOG: ModelSpec[] = (manifest as ManifestRow[]).map(
  ({bytes, profile, quantization, labelSpace, ioDtype, resize, ...m}) => ({
    ...m,
    profile: profile as Profile,
    quantization: quantization as ModelQuantization | undefined,
    labelSpace,
    ioDtype,
    resize,
    labels: labelSpace === 'coco91' ? COCO91 : COCO,
    byteLength: bytes,
    ...(pairs.has(m.digest) ? {liteRt: pairs.get(m.digest)} : {}),
    ...(profile === 'nanodet'
      ? {scale: 1, mean: [103.53, 116.28, 123.675], std: [57.375, 57.12, 58.395]}
      : {}),
    ...(profile === 'yolox' ? {scale: 1} : {}),
  }),
);

export const BUILTIN = CATALOG.reduce((a, b) => (a.byteLength! <= b.byteLength! ? a : b));

export const MODEL_GROUPS: ModelGroup[] = groupCatalogModels(CATALOG, BUILTIN.id);
