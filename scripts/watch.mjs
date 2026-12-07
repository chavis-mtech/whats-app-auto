// Rebuilds public/ whenever a build input is saved. Development only.
import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root=fileURLToPath(new URL('..',import.meta.url));
const inputs=['app.js','api-examples.js','index.html','input.css'];
const snapshot=()=>Promise.all(inputs.map(name=>readFile(join(root,'public',name),'utf8')));
const build=()=>new Promise(done=>{
  spawn(process.execPath,[join(root,'scripts','build.mjs')],{cwd:root,stdio:'inherit'}).on('close',code=>done(code===0));
});

let built='',busy=false,timer;
const schedule=()=>{clearTimeout(timer);timer=setTimeout(rebuild,200);};
async function rebuild(){
  if(busy)return schedule();
  busy=true;
  try{
    const before=await snapshot();
    if(JSON.stringify(before)===built)return;
    const ok=await build();
    // build.mjs rewrites app.js itself; record that result so it does not trigger another build.
    // The other inputs keep their pre-build content, so a save made during the build is not lost.
    if(ok)before[0]=(await snapshot())[0];
    built=JSON.stringify(before);
    console.log(`${new Date().toLocaleTimeString()} ${ok?'Build OK. Refresh the browser.':'Build FAILED. Fix the error and save again. (Missing package? Run: npm ci --ignore-scripts)'}`);
    schedule();
  }catch(error){
    console.error(`Could not read build inputs: ${error.message}`);
  }finally{busy=false;}
}

watch(join(root,'public'),(event,name)=>{if(!name||inputs.includes(name))schedule();});
console.log('Watching public/ for changes. Press Ctrl+C to stop.');
rebuild();
