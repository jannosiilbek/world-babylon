import type { ItemPlacement } from '@world/items';

/** World layout. Add an item: one entry here (and one ItemDefinition if the type is new). */
export const ITEMS: ItemPlacement[] = [
  { type: 'stairs', at: [6, 0, 2], steps: 6, width: 2.4 },
  { type: 'block', at: [6, 0, 4.9], size: [2.4, 1.08, 2] },
  { type: 'ramp', at: [6, 0, 7.9], size: [2.4, 1.08, 4], yaw: 180 },
  { type: 'pillar', at: [-5, 0, -4] },
  { type: 'pillar', at: [-5, 0, 4] },
  { type: 'pillar', at: [-9, 0, -4] },
  { type: 'pillar', at: [-9, 0, 4] },
  { type: 'block', at: [-7, 3, 0], size: [5, 0.4, 9.2], color: '#e8e2d6' },
  ...[0, 1, 2, 3, 4, 5].map((i): ItemPlacement => ({ type: 'crate', at: [-2 + (i % 3) * 0.62, Math.floor(i / 3) * 0.62, -6] })),
  { type: 'ball', at: [2, 0, -3] },
  { type: 'ball', at: [3, 0, -5], color: '#2b6fd9', radius: 0.35 },
];

/** Humans: name, spawn [x, z], heading in degrees. */
export const HUMANS: { name: string; at: [number, number]; heading?: number }[] = [
  { name: 'Alex', at: [0, 0], heading: 180 },
  { name: 'Sam', at: [2, 2] },
  { name: 'Robin', at: [-2, 3], heading: 90 },
];
