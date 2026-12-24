// Local-only benchmark assets. CLOCKSP is taken from the checkout's test
// disc, not bundled in the production emulator/Owlet static packages.
import {readFile, writeFile, cp, mkdir} from "node:fs/promises";
import {detokenise} from "../src/detokenise.js";
import {dialectFor} from "../src/parser/dialect.js";
import {tokeniseBasicII} from "../src/tokenise-basic-ii.js";

const root = new URL("../../beebjit/",import.meta.url);
const output = new URL("dist/perf-test/",root);
const disc = await readFile(new URL("test/perf/clocksp.ssd",root));
const offset = 8, catalog = 256+offset;
if (disc.subarray(offset,offset+7).toString().trim() !== "CLOCKSP")
    throw new Error("Unexpected CLOCKSP catalogue");
const length = disc[catalog+4] | disc[catalog+5]<<8 | ((disc[catalog+6]>>4)&3)<<16;
const sector = disc[catalog+7] | (disc[catalog+6]&3)<<8;
const raw = disc.subarray(sector*256,sector*256+length);
const lines=[];
for(let i=0;i+4<=raw.length && raw[i]===13 && raw[i+1]!==255;) {
    const size=raw[i+3];
    if(size<4 || i+size>raw.length) throw new Error("Invalid CLOCKSP BASIC records");
    lines.push((raw[i+1]*256+raw[i+2])+" "+raw.subarray(i+4,i+size).toString("latin1"));
    i+=size;
}
const clock = detokenise(lines.join("\n"),dialectFor({isMaster:false},false))
    // Record the original combined result and completion outside all timed loops.
    .replace(/^190 .*$/m,'190 PRINT"Combined Average    ";:K%=FNspeed:PROCp(K%)')
    .replace(/^210 END$/m,"210 Z%=12345678:END");
if (!clock.includes("K%=FNspeed") || !clock.includes("Z%=12345678"))
    throw new Error("Unexpected CLOCKSP source");
// Quick comparison invokes the unchanged combined FNspeed directly,
// avoiding the duplicate preliminary timing suite and its warm-up.
const combined = clock.replace(/^30 .*$/m,'30 GOTO190');
const graphics = [
    "10 MODE 4:Z%=1",
    "20 REPEAT",
    "30 FOR Y%=0 TO 47:FOR X%=0 TO 63",
    "40 A=X%/22-2.2:B=Y%/20-1.2:U=0:V=0:I%=0",
    "50 REPEAT:T=U*U-V*V+A:V=2*U*V+B:U=T:I%=I%+1",
    "60 UNTIL I%=20 OR U*U+V*V>4",
    "70 GCOL 0,I% MOD 2:PLOT 69,X%*20,Y%*20",
    "80 NEXT:NEXT:Z%=Z%+1",
    "90 UNTIL FALSE",
].join("\n");
const keys = "10 MODE 7:A%=0:B%=0\n20 REPEAT:A%=GET:B%=B%+1:UNTIL FALSE";
const workload = (source) => ({source,bytes:Array.from(tokeniseBasicII(source),c=>c.charCodeAt(0))});
await mkdir(output,{recursive:true});
await Promise.all([
    cp(new URL("web-perf.html",root),new URL("index.html",output)),
    cp(new URL("web-perf.mjs",root),new URL("perf.mjs",output)),
    writeFile(new URL("workloads.json",output),JSON.stringify({clock:workload(clock),combined:workload(combined),graphics:workload(graphics),keys:workload(keys)})),
]);
console.log("Local benchmark prepared:",output.pathname);
