/*
 * Node 侧回归辅助：按 compare.py 传入的参数生成 FIT 文件。
 * 用法：node compare.js '<options-json>' <out.fit> [out.summary.json]
 */
'use strict';
const fs = require('fs');
const core = require('../gpx2fit.js');

const opts = JSON.parse(process.argv[2]);
const outFit = process.argv[3];
const outSummary = process.argv[4];
const gpxPath = opts.gpx;
delete opts.gpx;

const text = fs.readFileSync(gpxPath, 'utf8');
const result = core.convertGpxToFit(text, opts);
fs.writeFileSync(outFit, Buffer.from(result.fitBytes));
if (outSummary) fs.writeFileSync(outSummary, JSON.stringify(result.summary, null, 2));
console.log(JSON.stringify({ size: result.fitBytes.length, points: result.summary.points }));
