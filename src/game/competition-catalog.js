// Shared by browser and room server; no DOM dependencies.
export const COMP_TYPES = ['timing', 'reaction', 'memory', 'order', 'pour', 'odd', 'steady'];
export const COMP_NAMES = { timing: 'Pressure Cooker', reaction: 'Snap Judgment', memory: 'Signal Recall', order: 'Stack Order', pour: 'Blind Pour', odd: 'Odd One Out', steady: 'Hold Steady', count: 'Signal Recall', circuit: 'Stack Order' };
export function randomCompType() { return COMP_TYPES[Math.floor(Math.random() * COMP_TYPES.length)]; }
