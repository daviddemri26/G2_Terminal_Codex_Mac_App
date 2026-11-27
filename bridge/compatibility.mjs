import { existsSync, readFileSync } from 'node:fs';

// The builder packages an exact copy next to this module. Source runs use the
// repository policy. An invalid packaged policy never falls back to another one.
const packaged = new URL('./compatibility.json', import.meta.url);
const path = existsSync(packaged) ? packaged : new URL('../compatibility.json', import.meta.url);
export const compatibility = Object.freeze(JSON.parse(readFileSync(path, 'utf8')));
if (compatibility.desktopPolicy !== 'observe') throw new Error('Invalid bridge compatibility policy');
export const BRIDGE_VERSION = `G2 Desktop Bridge ${compatibility.bridgeVersion}`;
export const IPC_VERSIONS = Object.freeze({ ...compatibility.desktopMethods });
