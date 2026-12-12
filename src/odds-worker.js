// One share of the paths for oddsFor (odds.js): each path's most you could spend.
import { parentPort, workerData } from 'node:worker_threads';
import { drawdown } from './drawdown.js';
import { pathMaxes } from './odds.js';

const { args, from, to, years, ret, idioIds, hi, o } = workerData;
const lasts = (monthly, path) => drawdown({ ...args, monthly, path }).runsOut == null;
parentPort.postMessage(pathMaxes({ lasts, from, to, years, ret, idioIds, hi, o }));
