const PEOPLE = new Set(['person', 'pedestrian', 'people']);
const NON_MOTOR = new Set([
  'bicycle',
  'scooter',
  'tricycle',
  'awning-tricycle',
  'stroller',
  'rickshaw',
  'e-bike',
  'electric bicycle',
]);
const MOTOR = new Set([
  'car',
  'truck',
  'bus',
  'motorcycle',
  'motorbike',
  'motor',
  'suv',
  'van',
  'pickup truck',
  'heavy truck',
  'sports car',
  'fire truck',
  'ambulance',
  'machinery vehicle',
]);
const ANIMALS = new Set([
  'bird',
  'wild bird',
  'cat',
  'dog',
  'horse',
  'sheep',
  'cow',
  'elephant',
  'bear',
  'zebra',
  'giraffe',
]);
export function category(label: string): string {
  const key = label.trim().toLowerCase();
  if (!key) return '';
  if (PEOPLE.has(key)) return '行人';
  if (NON_MOTOR.has(key)) return '非机动车';
  if (MOTOR.has(key)) return '机动车';
  if (ANIMALS.has(key)) return '动物';
  return label;
}
