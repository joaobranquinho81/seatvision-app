'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const version=fs.readFileSync(path.join(root,'VERSION'),'utf8').trim();
const commit=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
if(!/^[0-9a-f]{40}$/.test(commit)||!/^F\d+(?:\.\d+){0,2}$/.test(version))throw Error('Invalid build identity');
if(process.env.GITHUB_SHA&&process.env.GITHUB_SHA!==commit)throw Error('CI commit mismatch');
fs.writeFileSync(path.join(root,'app','build-info.js'),'window.__svBuild='+JSON.stringify({version,commit})+';\n');
console.log(version,commit);
